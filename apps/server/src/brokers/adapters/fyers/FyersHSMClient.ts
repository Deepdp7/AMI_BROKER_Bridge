
function isMarketOpen() {
  const d = new Date()
  const options = { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: 'numeric', hour12: false, weekday: 'short' } as any
  const parts = new Intl.DateTimeFormat('en-US', options).formatToParts(d)
  let hour = 0, min = 0, weekday = ''
  for (const part of parts) {
    if (part.type === 'hour') hour = parseInt(part.value, 10)
    if (part.type === 'minute') min = parseInt(part.value, 10)
    if (part.type === 'weekday') weekday = part.value
  }
  if (weekday === 'Sat' || weekday === 'Sun') return false
  const time = hour * 100 + min
  return time >= 900 && time <= 2355
}

import WebSocket from 'ws'
import { EventEmitter } from 'events'
import { isMarketSession } from '../../../market/MarketCalendar'

/** Silence that means a dead live socket: during NSE's session, and otherwise */
export const WATCHDOG_SESSION_MS = 90_000
const WATCHDOG_QUIET_MS = 5 * 60_000
const WATCHDOG_CHECK_MS = 15_000

/**
 * Fyers' answer to the live-feed login (message type 1):
 *   u16 length · u8 type (1) · u8 field count · fields of u8 id, u16 length, value
 * The first field's text is "K" when the login was taken; otherwise it is the reason, e.g.
 * "authentication failed" (seen 2026-10-29 for a token whose REST calls still worked).
 */
export function hsmAuthAnswer(data: Buffer): { refused: boolean; text: string } {
  try {
    if (data.length < 7 || data.readUInt8(3) < 1) return { refused: false, text: '' }
    const len = data.readUInt16BE(5)
    const text = data.subarray(7, 7 + len).toString('utf8').trim()
    return { refused: /fail|invalid|expire|denied|error|unauthori/i.test(text), text }
  } catch {
    return { refused: false, text: '' }
  }
}

export interface HSMMappedTick {
  instrumentId: string // e.g. NSE:BRITANNIA-EQ
  lastPrice: number
  volume: number          // last traded quantity (size of the latest trade only)
  totalVolume?: number    // cumulative volume traded today (vol_traded_today)
  timestamp: number
  open?: number
  high?: number
  low?: number
  prevClose?: number
  bid?: number
  ask?: number
  bidQty?: number
  askQty?: number
  /** Open interest (F&O), a plain count */
  openInterest?: number
  updateType: 'snapshot' | 'live'
}

// Field order on the wire, as Fyers' own SDK reads it (fyers_apiv3 3.2.0, FyersWebsocket/map.json
// "data_val" / "index_val"). Field 13 is open interest; it used to be read as a circuit limit,
// which is why no OI ever arrived.
const DATA_FIELDS = [
  "ltp",
  "vol_traded_today",
  "last_traded_time",
  "exch_feed_time",
  "bid_size",
  "ask_size",
  "bid_price",
  "ask_price",
  "last_traded_qty",
  "tot_buy_qty",
  "tot_sell_qty",
  "avg_trade_price",
  "OI",
  "low_price",
  "high_price",
  "Yhigh",
  "Ylow",
  "lower_ckt",
  "upper_ckt",
  "open_price",
  "prev_close_price",
]

const INDEX_FIELDS = [
  "ltp",
  "prev_close_price",
  "exch_feed_time",
  "high_price",
  "low_price",
  "open_price",
]

export class FyersHSMClient extends EventEmitter {
  private ws: WebSocket | null = null
  private hsmKey: string = ''
  private accessToken: string
  private isConnecting = false
  public authenticated = false
  private pendingSubscriptions = new Set<string>()
  private activeSubscriptions = new Set<string>()
  
  private symbolMappings = new Map<string, string>() // HSM token -> DataBridge Ticker (e.g., sf|nse_cm|16921 -> NSE:BRITANNIA-EQ)
  private reverseMappings = new Map<string, string>() // DataBridge Ticker -> HSM token

  private subscriptions = new Map<number, string>() // topic_id -> HSM token
  private scripsData = new Map<number, any>() // topic_id -> normalized snapshot
  private indexData = new Map<number, any>() // topic_id -> normalized snapshot

  // Dedup state: token -> { ltp, timestamp }
  private lastTickState = new Map<string, { ltp: number, time: number, vol?: number, oi?: number, bidAsk?: string }>()

  private lastMessageTime = 0
  private watchdogTimer: NodeJS.Timeout | null = null

  private tickQueue: HSMMappedTick[] = []
  private isProcessingQueue = false
  private lastTickLogTime = 0

  private tickStats = new Map<string, { ticks: number, lastTime: number }>()
  /** Checks how many of the asked-for symbols Fyers took, once subscribing settles */
  private capCheckTimer: ReturnType<typeof setTimeout> | null = null
  private statsTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null

  private hsmUrl = "wss://socket.fyers.in/hsm/v1-5/prod"
  private source = "DataBridgePro"
  private reconnectAttempts = 0
  /** Logins Fyers refused in a row (see onAuthRefused) */
  private authRefusals = 0

  /** disconnect() was called: nothing reconnects until connect() is called again */
  private stopped = false

  constructor(accessToken: string) {
    super()
    this.accessToken = accessToken
  }

  /** The 30-second "[System Status]" line; stopped in disconnect() (it used to run forever) */
  private startStats() {
    if (this.statsTimer) return
    this.statsTimer = setInterval(() => {
      if (!this.authenticated) return
      
      const receiving: string[] = []
      const notReceiving: string[] = []
      const subbed = Array.from(this.subscriptions.values()).map(h => this.symbolMappings.get(h)).filter(Boolean) as string[]
      
      for (const sym of subbed) {
        if (this.tickStats.has(sym)) {
          receiving.push(sym)
        } else {
          notReceiving.push(sym)
        }
      }
      
      console.log(`[System Status] Total Symbols Active: ${subbed.length} | Receiving Live Ticks: ${receiving.length}`)
      if (notReceiving.length > 0) {
        console.log(`[Warning] No Live Data for: ${notReceiving.slice(0, 10).join(',')}...`)
      }

    }, 30000)
    this.statsTimer.unref?.()
  }

  private extractHsmKey(): boolean {
    try {
      const token = this.accessToken.includes(':') ? this.accessToken.split(':')[1] : this.accessToken
      const parts = token.split('.')
      if (parts.length !== 3) return false
      
      const payloadBase64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
      const payloadJson = Buffer.from(payloadBase64, 'base64').toString('utf8')
      const payload = JSON.parse(payloadJson)
      
      if (payload.hsm_key) {
        const expTime = payload.exp || 0
        const currentTime = Math.floor(Date.now() / 1000)
        if (expTime < currentTime) {
          this.emitLog('error', 'Token expired.')
          return false
        }
        this.hsmKey = payload.hsm_key
        return true
      }
    } catch (e: any) {
      this.emitLog('error', `Failed to parse token: ${e.message}`)
    }
    return false
  }

  private emitLog(level: string, message: string) {
    console.log(message)
    this.emit('log_entry', { level, component: 'FyersHSM', message })
  }

  public setSymbolMapping(dbTicker: string, hsmToken: string) {
    this.symbolMappings.set(hsmToken, dbTicker)
    this.reverseMappings.set(dbTicker, hsmToken)
  }

  public connect() {
    this.stopped = false
    if (this.isConnecting || this.ws?.readyState === WebSocket.OPEN) return
    this.startStats()
    
    // Re-read the token on every (re)connect: it expires daily, and a cached key let the stream
    // reconnect with a dead token forever without ever reporting it
    if (!this.extractHsmKey()) {
      this.emit('auth_failed')
      return
    }

    this.isConnecting = true
    this.emitLog('info', '[FYERS_HSM_STATUS] starting')
    this.emitLog('info', `[FYERS_HSM_CONNECT] Connecting to ${this.hsmUrl}...`)
    
    const ws = new WebSocket(this.hsmUrl)
    this.ws = ws
    this.ws.binaryType = 'nodebuffer'

    this.ws.on('open', () => {
      this.isConnecting = false
      this.reconnectAttempts = 0
      this.emitLog('info', '[FYERS_HSM_CONNECT] Connected.')
      this.emitLog('info', '[FYERS_HSM_STATUS] connected')
      this.authenticate()
    })

    this.ws.on('message', (data: Buffer) => {
      this.lastMessageTime = Date.now()
      this.parseBinaryMessage(data)
    })

    this.ws.on('close', (code: number, reason: Buffer) => {
      const wasLive = this.authenticated
      this.isConnecting = false
      this.authenticated = false
      // This socket is finished: a later subscribe() or the reconnect opens a new one (a dead
      // socket left here made subscribe() think one was still on its way, so nothing reconnected)
      if (this.ws === ws) this.ws = null
      // The app shows "disconnected", and the catch-up for the missed minutes runs once the
      // feed is back (BrokerLifecycle); Fyers never said so before
      if (wasLive) this.emit('disconnected')
      // Into the stored log too: only printing it hid why the feed kept dropping
      this.emitLog('warn', `[FYERS_HSM_CONNECT] Disconnected (code ${code}${reason?.length ? `, "${reason.toString()}"` : ''}). Reconnecting...`)
      
      // BUG #8 FIX: Re-queue active subscriptions — but do NOT clear symbolMappings!
      // symbolMappings (HSM token -> ticker) must survive reconnect or ticks will be dropped
      // after re-authentication because queueNormalizedTick won't find the dbTicker.
      this.activeSubscriptions.forEach(t => this.pendingSubscriptions.add(t))
      
      // Only trigger reconnect if not already scheduled (prevent double reconnect from watchdog)
      if (!this.reconnectTimer && !this.stopped) {
        if (this.activeSubscriptions.size === 0 && this.pendingSubscriptions.size === 0) {
          console.log('[FYERS_HSM_CONNECT] No active subscriptions. Halting reconnect loop until new symbols are added.')
        } else {
          this.triggerReconnect()
        }
      }
    })

    this.ws.on('error', (err) => {
      const msg = err?.message || err?.toString() || 'Unknown error'
      this.emitLog('error', `[FYERS_HSM_CONNECT] Socket error: ${msg}`)
    })

    this.startWatchdog()
  }

  public disconnect() {
    this.stopped = true
    this.stopWatchdog()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    if (this.statsTimer) clearInterval(this.statsTimer)
    this.statsTimer = null
    if (this.capCheckTimer) clearTimeout(this.capCheckTimer)
    this.capCheckTimer = null
    if (this.ws) {
      this.ws.removeAllListeners()
      this.ws.close()
      this.ws = null
    }
    this.isConnecting = false
    this.authenticated = false
    this.subscriptions.clear()
    this.scripsData.clear()
    this.indexData.clear()
  }

  private triggerReconnect() {
    this.stopWatchdog()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.stopped) return
    this.reconnectAttempts++
    // Never gives up: it used to stop after 10 tries (about 6 minutes without internet, or a PC
    // waking from sleep), and live prices stayed off for the rest of the day. After a while it
    // tries once a minute.
    if (this.reconnectAttempts === 10) {
      this.emitLog('warn', '[FYERS_HSM_CONNECT] Still no connection to Fyers live prices; trying again every minute.')
    }
    const delay = Math.min(5000 * Math.pow(1.5, Math.min(this.reconnectAttempts, 20) - 1), 60000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  private authenticate() {
    this.emitLog('info', '[FYERS_HSM_AUTH] Authenticating binary stream...')
    const hsmKeyBuf = Buffer.from(this.hsmKey, 'utf8')
    const sourceBuf = Buffer.from(this.source, 'utf8')
    const modeBuf = Buffer.from('P', 'utf8')

    const bufferSize = 18 + hsmKeyBuf.length + sourceBuf.length
    const buf = Buffer.alloc(bufferSize + 2) // +2 for initial size field
    
    let offset = 0
    buf.writeUInt16BE(bufferSize - 2, offset); offset += 2
    buf.writeUInt8(1, offset); offset += 1 // Request type = 1
    buf.writeUInt8(4, offset); offset += 1 // Field count = 4

    // Field 1: HSM Key
    buf.writeUInt8(1, offset); offset += 1
    buf.writeUInt16BE(hsmKeyBuf.length, offset); offset += 2
    hsmKeyBuf.copy(buf, offset); offset += hsmKeyBuf.length

    // Field 2: Mode
    buf.writeUInt8(2, offset); offset += 1
    buf.writeUInt16BE(1, offset); offset += 2
    modeBuf.copy(buf, offset); offset += 1

    // Field 3: Unknown flag
    buf.writeUInt8(3, offset); offset += 1
    buf.writeUInt16BE(1, offset); offset += 2
    buf.writeUInt8(1, offset); offset += 1

    // Field 4: Source
    buf.writeUInt8(4, offset); offset += 1
    buf.writeUInt16BE(sourceBuf.length, offset); offset += 2
    sourceBuf.copy(buf, offset); offset += sourceBuf.length

    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(buf)
    }
  }

  public subscribe(dbTickers: string[]) {
    // FIX: Track active subscriptions for auto-reconnect
    dbTickers.forEach(t => this.activeSubscriptions.add(t))

    if (!this.authenticated) {
      dbTickers.forEach(t => this.pendingSubscriptions.add(t))
      this.emitLog('info', `[FYERS_HSM_STATUS] queued ${dbTickers.length} symbols pending auth.`)
      
      // Auto-connect if socket was halted due to 0 subscriptions
      if (!this.isConnecting && !this.ws && !this.stopped) {
        this.connect()
      }
      return
    }

    const hsmTokens: string[] = []
    for (const t of dbTickers) {
      const hsm = this.reverseMappings.get(t)
      if (hsm) hsmTokens.push(hsm)
    }
    
    if (hsmTokens.length === 0) return

    this.emitLog('info', `[FYERS_HSM_SUBSCRIBE] Subscribing to ${hsmTokens.length} topics...`)
    this.emitLog('info', `[FYERS_HSM_STATUS] subscribed symbols=${dbTickers.join(',')}`)
    
    // Batch into chunks of 50 asynchronously
    const chunkSize = 50
    let currentIndex = 0
    let batchNumber = 1

    const processNextBatch = () => {
      if (currentIndex >= hsmTokens.length || !this.authenticated) return
      
      const chunk = hsmTokens.slice(currentIndex, currentIndex + chunkSize)
      this.submitSubscriptionBatch(chunk, 'S', batchNumber)
      
      currentIndex += chunkSize
      batchNumber++
      
      if (currentIndex < hsmTokens.length) {
        setTimeout(processNextBatch, 50) // Yield event loop
      } else {
        this.scheduleCapCheck()
      }
    }
    
    processNextBatch()
  }

  /**
   * Fyers answers each symbol it takes with a snapshot; past the plan's limit (Standard: 100
   * symbols, per account) the rest are silently left out. A while after subscribing, the symbols
   * that got no snapshot are reported ('live_cap') and taken off this socket's list, so that a
   * reconnect asks for the ones that stream rather than whichever come first.
   */
  private scheduleCapCheck() {
    if (this.capCheckTimer) clearTimeout(this.capCheckTimer)
    this.capCheckTimer = setTimeout(() => {
      this.capCheckTimer = null
      if (!this.authenticated) return
      const accepted = new Set<string>()
      for (const topic of this.subscriptions.values()) {
        const t = this.symbolMappings.get(topic)
        if (t) accepted.add(t)
      }
      const asked = [...this.activeSubscriptions].filter(t => this.reverseMappings.has(t))
      const live = asked.filter(t => accepted.has(t))
      const waiting = asked.filter(t => !accepted.has(t))
      if (live.length === 0) return   // nothing taken at all: a different problem (login, symbols)
      this.emit('live_cap', { accepted: live.length, asked: asked.length, live, waiting })
      if (waiting.length === 0) return
      this.emitLog('warn', `[FYERS_HSM_LIMIT] Fyers streams ${live.length} of ${asked.length} symbols: the account's API plan allows ${live.length} live symbols (Standard plan: 100, Prime: 5,000). The others are kept up to date from history; symbols open in AmiBroker get the live places first.`)
      for (const t of waiting) {
        this.activeSubscriptions.delete(t)
        this.pendingSubscriptions.delete(t)
      }
    }, 10_000)
  }

  public unsubscribe(dbTickers: string[]) {
    dbTickers.forEach(t => {
      this.activeSubscriptions.delete(t)
      this.pendingSubscriptions.delete(t)
      this.tickStats.delete(t)
      this.lastTickState.delete(t)
    })
    const hsmTokens: string[] = []
    for (const t of dbTickers) {
      const hsm = this.reverseMappings.get(t)
      if (hsm) hsmTokens.push(hsm)
    }
    // Forget their topics: the count of symbols streaming (and the plan check) must not include them
    const gone = new Set(hsmTokens)
    for (const [topicId, topic] of this.subscriptions) {
      if (!gone.has(topic)) continue
      this.subscriptions.delete(topicId)
      this.scripsData.delete(topicId)
      this.indexData.delete(topicId)
    }
    if (this.authenticated && hsmTokens.length > 0) {
      this.submitSubscriptionBatch(hsmTokens, 'U')
    }
  }

  private submitSubscriptionBatch(hsmTokens: string[], type: 'S' | 'U' = 'S', batchNumber: number = 1) {
    const buffers: Buffer[] = []
    let totalLen = 2
    const countBuf = Buffer.alloc(2)
    countBuf.writeUInt16BE(hsmTokens.length, 0)
    buffers.push(countBuf)

    for (const token of hsmTokens) {
      const tBuf = Buffer.from(token, 'ascii')
      const lenBuf = Buffer.alloc(1)
      lenBuf.writeUInt8(tBuf.length, 0)
      buffers.push(lenBuf, tBuf)
      totalLen += 1 + tBuf.length
    }

    const scripsData = Buffer.concat(buffers)
    
    // Payload length = (request type:1) + (field count:1) + (field 1:1) + (field 1 len:2) + scripsData.length + (field 2:1) + (field 2 len:2) + (field 2 val:1)
    // Payload length = 9 + scripsData.length
    const payloadLen = 9 + scripsData.length
    const msgBuf = Buffer.alloc(payloadLen + 2)
    
    let offset = 0
    msgBuf.writeUInt16BE(payloadLen, offset); offset += 2
    msgBuf.writeUInt8(4, offset); offset += 1 // Request type = 4
    msgBuf.writeUInt8(2, offset); offset += 1 // Field count = 2
    
    // Field 1: Symbols
    msgBuf.writeUInt8(1, offset); offset += 1
    msgBuf.writeUInt16BE(scripsData.length, offset); offset += 2
    scripsData.copy(msgBuf, offset); offset += scripsData.length

    // Field 2: Channel
    msgBuf.writeUInt8(2, offset); offset += 1
    msgBuf.writeUInt16BE(1, offset); offset += 2
    msgBuf.writeUInt8(11, offset); offset += 1 // channel 11

    this.emitLog('info', `[HSM_SUB_BATCH] batch=${batchNumber} symbols=${hsmTokens.length} bytes=${scripsData.length}`)
    this.emitLog('info', `[HSM_SUB_SEND] count=${hsmTokens.length} firstToken=${hsmTokens[0]} lastToken=${hsmTokens[hsmTokens.length-1]} packetBytes=${msgBuf.length}`)

    if (this.ws?.readyState === 1) { // 1 = OPEN
      this.ws.send(msgBuf)
    }
  }

  private parseBinaryMessage(data: Buffer) {
    if (data.length < 3) return
    const msgType = data.readUInt8(2)

    if (msgType === 1) {
      // Fyers answers every login with type 1, whether it took it or not: its first field says
      // which ("K" when it did, "authentication failed" when it didn't). Reading only the type
      // logged "Auth successful" for a refused login, then Fyers dropped the socket at the first
      // subscribe and the client reconnected every 6 seconds all day, with no live prices.
      const answer = hsmAuthAnswer(data)
      if (answer.refused) {
        this.onAuthRefused(answer.text)
        return
      }
      this.authRefusals = 0
      this.emitLog('info', '[FYERS_HSM_AUTH] Auth successful.')
      this.emitLog('info', '[FYERS_HSM_STATUS] authenticated')
      this.authenticated = true
      this.emit('connected')
      if (this.pendingSubscriptions.size > 0) {
        const toSub = Array.from(this.pendingSubscriptions)
        this.pendingSubscriptions.clear()
        this.emitLog('info', `[FYERS_HSM_STATUS] Flushing ${toSub.length} pending subscriptions...`)
        this.subscribe(toSub)
      }
    } else if (msgType === 4) {
      this.emitLog('info', `[HSM_SUB_ACK] received status=ACK`)
    } else if (msgType === 6) {
      this.parseDataFeed(data)
    }
  }

  /**
   * Fyers refused the live-feed login. Once can be a hiccup: one more try in a few seconds. Twice
   * in a row means this token's live feed is dead (a newer login of the same Fyers app replaced
   * it, or it expired): stop instead of looping, and say so; the app then asks for a new login.
   */
  private onAuthRefused(text: string) {
    this.authRefusals++
    this.authenticated = false
    this.emitLog('error', `[FYERS_HSM_AUTH] Fyers refused the live price login: "${text}" (attempt ${this.authRefusals})`)
    const ws = this.ws
    this.ws = null
    this.isConnecting = false
    if (ws) { ws.removeAllListeners(); try { ws.close() } catch { /* already closed */ } }
    this.activeSubscriptions.forEach(t => this.pendingSubscriptions.add(t))
    if (this.authRefusals >= 2) {
      this.stopWatchdog()
      this.emitLog('error', '[FYERS_HSM_AUTH] Live prices stopped: log in to Fyers again in Broker Connection (history downloads use the same login).')
      this.emit('auth_failed')
      return
    }
    this.triggerReconnect()
  }

  private parseDataFeed(data: Buffer) {
    if (data.length < 9) return
    const scripCount = data.readUInt16BE(7)
    let offset = 9

    for (let i = 0; i < scripCount; i++) {
      if (offset >= data.length) break
      const dataType = data.readUInt8(offset); offset++
      
      if (dataType === 83) { // Snapshot
        offset = this.parseSnapshot(data, offset)
      } else if (dataType === 85) { // Update
        offset = this.parseUpdate(data, offset)
      } else {
        break
      }
    }
  }

  private parseSnapshot(data: Buffer, offset: number): number {
    const startOffset = offset

    if (offset + 3 > data.length) return offset
    const topicId = data.readUInt16BE(offset); offset += 2
    const nameLen = data.readUInt8(offset); offset += 1
    if (offset + nameLen > data.length) return offset
    
    const topicName = data.toString('utf8', offset, offset + nameLen)

    offset += nameLen

    this.subscriptions.set(topicId, topicName)
    
    if (topicName.startsWith('sf|')) {
      return this.parseScripSnapshot(data, offset, topicId, topicName)
    } else if (topicName.startsWith('if|')) {
      return this.parseIndexSnapshot(data, offset, topicId, topicName)
    }
    // skip dp| (depth) - for now just return offset (it would break parser if we don't skip properly,
    // but we only subscribe to sf| and if| so it's fine).
    return offset
  }

  private parseScripSnapshot(data: Buffer, offset: number, topicId: number, topicName: string): number {
    if (offset + 1 > data.length) return offset
    const fieldCount = data.readUInt8(offset); offset += 1

    const scripData: any = { type: 'sf', hsm_token: topicName }
    
    // Check if it's an index
    const dbTicker = this.symbolMappings.get(topicName) || ''
    const isIndex = dbTicker.endsWith('-INDEX')
    const fieldsToParse = isIndex ? INDEX_FIELDS : DATA_FIELDS

    for (let i = 0; i < fieldCount; i++) {
      if (offset + 4 > data.length) break
      const val = data.readInt32BE(offset); offset += 4
      if (val !== -2147483648 && i < fieldsToParse.length) {
        scripData[fieldsToParse[i]] = val
      }
    }

    if (isIndex) {
      this.indexData.set(topicId, scripData)
      this.queueNormalizedTick(scripData, 'snapshot')
      return offset
    }

    // Skip 2 bytes for equities/derivatives
    offset += 2
    if (offset + 3 > data.length) return offset
    scripData.multiplier = data.readUInt16BE(offset); offset += 2
    scripData.precision = data.readUInt8(offset); offset += 1
    
    // Strings
    const stringFields = ["exchange", "exchange_token", "symbol"]
    for (const field of stringFields) {
      if (offset + 1 > data.length) break
      const slen = data.readUInt8(offset); offset += 1
      if (offset + slen > data.length) break
      scripData[field] = data.toString('utf8', offset, offset + slen)
      offset += slen
    }
    
    this.scripsData.set(topicId, scripData)
    this.queueNormalizedTick(scripData, 'snapshot')
    return offset
  }

  private parseIndexSnapshot(data: Buffer, offset: number, topicId: number, topicName: string): number {
    if (offset + 1 > data.length) return offset
    const fieldCount = data.readUInt8(offset); offset += 1

    const indexData: any = { type: 'if', hsm_token: topicName }
    for (let i = 0; i < fieldCount; i++) {
      if (offset + 4 > data.length) break
      const val = data.readInt32BE(offset); offset += 4
      if (val !== -2147483648 && i < INDEX_FIELDS.length) {
        indexData[INDEX_FIELDS[i]] = val
      }
    }
    
    this.indexData.set(topicId, indexData)
    this.queueNormalizedTick(indexData, 'snapshot')
    return offset
  }

  private parseUpdate(data: Buffer, offset: number): number {
    const startOffset = offset
    if (offset + 3 > data.length) return offset
    const topicId = data.readUInt16BE(offset); offset += 2
    const fieldCount = data.readUInt8(offset); offset += 1
    
    const topicName = this.subscriptions.get(topicId)
    const dbTicker = topicName ? (this.symbolMappings.get(topicName) || 'UNKNOWN') : 'UNKNOWN'

    if (!topicName) return offset // skip unknown

    let store = topicName.startsWith('sf|') ? this.scripsData.get(topicId) : this.indexData.get(topicId)
    const fieldNames = topicName.startsWith('sf|') ? DATA_FIELDS : INDEX_FIELDS
    
    if (store) {
      let changed = false
      for (let i = 0; i < fieldCount; i++) {
        if (offset + 4 > data.length) break
        const val = data.readInt32BE(offset); offset += 4
        if (val !== -2147483648 && i < fieldNames.length) {
          if (store[fieldNames[i]] !== val) {
            store[fieldNames[i]] = val
            changed = true
          }
        }
      }
      if (changed) {
        this.queueNormalizedTick(store, 'live')
      }
    }
    return offset
  }

  private queueNormalizedTick(rawData: any, updateType: 'snapshot' | 'live') {
    const dbTicker = this.symbolMappings.get(rawData.hsm_token)
    if (!dbTicker) return // Ignore unmapped

    const hsmSegment = rawData.hsm_token ? rawData.hsm_token.split('|')[1] : '';
    let totalDivisor = 100;
    if (hsmSegment === 'cds_fo' || hsmSegment === 'bcd_fo') {
      totalDivisor = 10000000;
    }

    const ltp = rawData.ltp !== undefined ? rawData.ltp / totalDivisor : undefined
    if (ltp === undefined) return // Ignore ticks without price

    // Handle timestamps (unix seconds); anything that isn't a believable clock time (a field
    // read from the wrong place) falls back to now rather than putting a candle in 1970
    const nowSec = Math.floor(Date.now() / 1000)
    const plausible = (t: any) => typeof t === 'number' && t > nowSec - 7 * 86_400 && t < nowSec + 86_400
    const rawTs = plausible(rawData.exch_feed_time) ? rawData.exch_feed_time : plausible(rawData.last_traded_time) ? rawData.last_traded_time : nowSec
    const tsMs = rawTs * 1000

    // Dedup logic
    const dedup = this.lastTickState.get(dbTicker)
    const cumVol = typeof rawData.vol_traded_today === 'number' ? rawData.vol_traded_today : undefined
    // Best bid / ask count too: an update that only moves them is news for the quote window
    const bidAsk = `${rawData.bid_price}|${rawData.ask_price}|${rawData.bid_size}|${rawData.ask_size}`
    if (dedup && dedup.ltp === ltp && dedup.time === tsMs && dedup.vol === cumVol && dedup.oi === rawData.OI && dedup.bidAsk === bidAsk) {
      return // Duplicate
    }
    this.lastTickState.set(dbTicker, { ltp, time: tsMs, vol: cumVol, oi: rawData.OI, bidAsk })
    
    const stat = this.tickStats.get(dbTicker) || { ticks: 0, lastTime: 0 }
    stat.ticks++
    stat.lastTime = Date.now()
    this.tickStats.set(dbTicker, stat)

    const normalized: HSMMappedTick = {
      instrumentId: dbTicker,
      lastPrice: ltp,
      volume: rawData.last_traded_qty || 0,
      totalVolume: cumVol,
      timestamp: tsMs,
      open: rawData.open_price !== undefined ? rawData.open_price / totalDivisor : undefined,
      high: rawData.high_price !== undefined ? rawData.high_price / totalDivisor : undefined,
      low: rawData.low_price !== undefined ? rawData.low_price / totalDivisor : undefined,
      prevClose: rawData.prev_close_price !== undefined ? rawData.prev_close_price / totalDivisor : undefined,
      bid: rawData.bid_price > 0 ? rawData.bid_price / totalDivisor : undefined,
      ask: rawData.ask_price > 0 ? rawData.ask_price / totalDivisor : undefined,
      bidQty: rawData.bid_size > 0 ? rawData.bid_size : undefined,
      askQty: rawData.ask_size > 0 ? rawData.ask_size : undefined,
      openInterest: rawData.OI > 0 ? rawData.OI : undefined,
      updateType
    }
    
    this.tickQueue.push(normalized)
    
    if (this.tickQueue.length === 1 && !this.isProcessingQueue) {
      this.isProcessingQueue = true
      setImmediate(() => this.processQueue())
    }
  }

  private processQueue() {
    if (this.tickQueue.length === 0) {
      this.isProcessingQueue = false
      return
    }
    // Process up to 100 ticks per event loop iteration
    const batch = this.tickQueue.splice(0, 100)
    
    for (const tick of batch) {
      this.emit('tick', tick)
      
      const now = Date.now()
      if (tick.updateType === 'live' && now - this.lastTickLogTime > 1000) {
        this.lastTickLogTime = now
        const dateStr = new Date(tick.timestamp).toISOString().split('T')[0]
        const timeStr = new Date(tick.timestamp).toISOString().split('T')[1].split('.')[0]
        console.log(`[Live Tick] ${dateStr} ${timeStr} | ${tick.instrumentId} | ₹ ${tick.lastPrice.toFixed(2)} | Vol: ${tick.volume}`)
      }
    }

    if (this.tickQueue.length > 0) {
      setImmediate(() => this.processQueue())
    } else {
      this.isProcessingQueue = false
    }
  }

  /**
   * A socket that stops delivering without closing (Wi-Fi switch, a router or proxy dropping the
   * connection quietly) is closed and opened again. During NSE's session the feed sends something
   * every second for any list of symbols, so 90 silent seconds mean it is dead: it used to wait
   * 5 minutes there too, checked once a minute, and live candles stood still for up to 6 minutes.
   * Outside the session a quiet socket is normal: 5 minutes.
   */
  private startWatchdog() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer)
    this.lastMessageTime = Date.now()
    this.watchdogTimer = setInterval(() => {
      const now = Date.now()
      const inactive = now - this.lastMessageTime
      const session = this.subscriptions.size > 0 && isMarketSession(now, 'NSE')
      const limit = session ? WATCHDOG_SESSION_MS : WATCHDOG_QUIET_MS
      if (this.authenticated && inactive > limit) {
        console.log(`[FYERS_HSM_CONNECT] No data for ${Math.round(inactive / 1000)} s${session ? ' during the market' : ' (market likely closed)'}: closing the socket and connecting again...`)
        this.authenticated = false
        // In trading hours a silent socket is a dropped feed (the catch-up looks for what it
        // missed); after the close it is only a quiet socket being renewed
        if (isMarketOpen()) this.emit('disconnected')
        this.isConnecting = false
        if (this.ws) {
          this.ws.removeAllListeners()
          const oldWs = this.ws
          this.ws = null
          try { oldWs.terminate() } catch {}

          // Re-queue active subscriptions manually since we removed listeners
          this.activeSubscriptions.forEach(t => this.pendingSubscriptions.add(t))
        }
        this.triggerReconnect()
      }
    }, WATCHDOG_CHECK_MS)
  }

  private stopWatchdog() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer)
    this.watchdogTimer = null
  }
}
