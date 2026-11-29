/**
 * BackfillQueue.ts
 *
 * Production-grade, rate-limited FIFO queue for historical candle backfilling.
 *
 * Features:
 * - Incremental backfill (only missing range, not full history)
 * - Configurable chunk size, delay, and retry count (from AppSettings)
 * - Exponential backoff on 429 rate-limit errors
 * - Per-ticker backfill lock (prevents duplicate downloads)
 * - OHLCV data validation before storage
 * - Emits WS events: backfill_progress, backfill_completed, backfill_failed
 * - Gap-fill support: accepts arbitrary from/to date ranges
 * - Bulk upsert via upsertBarsToHistory (dedup + compact in one pass)
 */

import { EventEmitter } from 'events'
import {
  stmts,
  flushPendingBars,
  deduplicateAndCompactDiskBars,
  upsertBarsToHistory,
  validateBar,
  repairBar,
  getAllSettings,
  getOldestBarTimestampSec,
  upsertSettings,
} from '../db'
import { brokerManager } from '../brokers/BrokerManager'
import { backfilledTickers } from './state/backfillState'
import { getVerifiedThroughMs, setVerifiedThroughMs, getHistoryFloorMs, setHistoryFloorMs } from './state/coverageState'
import { detectGaps, formatGapSummary } from './GapDetector'
import { learnClosedDays, isMarketSession } from './MarketCalendar'
import type { BackfillStatus, BackfillJobStatus } from '../types'
import path from 'path'
import fs from 'fs'

/** Exchange of a tracked symbol (NSE when unknown) */
function exchangeOf(ticker: string): string {
  const sym = (stmts.getSymbols.all() as any[]).find(s => (s.amiBrokerTicker || s.amibroker_ticker) === ticker)
  return sym?.exchange || 'NSE'
}

export interface BackfillTask {
  ticker: string
  brokerId: string
  brokerToken: string
  targetTo: Date            // Absolute newest date we want (end boundary)
  currentFrom: Date         // Oldest date we want (start boundary)
  cursorTo?: Date           // End of the next chunk: walks backwards from targetTo (newest first)
  retryCount: number
  depthDays: number
  isGapFill: boolean        // True if this is a gap-fill task (not initial/incremental)
  gapFrom?: Date            // For gap fills: the exact start of the gap
  pass?: GapPass            // Gap-detection pass this task belongs to
  skippedChunk?: boolean    // A chunk was given up after max retries (range not fully filled)
  floorMs?: number          // On full success, history is known complete back to here
  /** Cancel generation it was queued under: a cancel since then makes a chunk in flight a no-op */
  gen?: string
}

const DAY_MS = 24 * 60 * 60 * 1000
/** During the market, holes starting this recently are the live feed's to fill (it is still closing them) */
const LIVE_OWNS_MS = 2 * 60_000
/** A gap scan never marks the last minutes as verified: they are scanned again next time */
const UNVERIFIED_RECENT_MS = 5 * 60_000
/** Futures history window (days): near-month contracts only have about two months of trading worth keeping */
export const FUTURES_HISTORY_DAYS = 60
const FUTURES_RE = /\d{2}(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)FUT$/i
/** Deepest history the app will request (10 years). Fyers' 1-minute data starts around 2017-18. */
export const MAX_HISTORY_DAYS = 3650

/** The broker says it has no such symbol (Fyers -300 "Invalid symbol provided", a contract not in a list) */
export function isInvalidSymbolError(err: any): boolean {
  return err?.code === -300 || /invalid symbol/i.test(String(err?.message || ''))
}

/** All gaps found by one detection scan of a ticker; when every one fills, the scan range is verified. */
interface GapPass {
  ticker: string
  scanToMs: number
  remaining: number
  ok: boolean
}

// ===== Exported status store (used by /api/backfill routes) =====
export const backfillStatusMap = new Map<string, BackfillStatus>()

/** Where one chunk is fetched from: the symbol's own broker, or another connected broker helping out */
interface ChunkRoute {
  id: string
  adapter: any
  token: string
  helper: boolean
  /** Gives back the download slot taken for this chunk (safe to call more than once) */
  release?: () => void
}

/** A full download that found no bars is tried again automatically after this long (a broker outage, a new listing) */
const NO_DATA_RETRY_MS = 6 * 3600_000

/** A helper broker that failed (expired login, refused requests) sits out this long */
const HELPER_COOLDOWN_MS = 10 * 60_000

class BackfillQueueService extends EventEmitter {
  private queue: BackfillTask[] = []
  /** Parallel chunk downloads per connected broker; each adapter's rate limiter keeps them within its limits */
  private readonly SLOTS_PER_BROKER = 6
  private workers = 0
  private busyByBroker = new Map<string, number>()
  /** `${brokerId}:${ticker}` → the symbol's token on that broker, or null when it can't serve it */
  private helperTokens = new Map<string, string | null>()
  /** `${brokerId}:${ticker}` → that helper returned nothing for a chunk ending here; older chunks go elsewhere */
  private helperEmptyAt = new Map<string, number>()
  private helperCooldownUntil = new Map<string, number>()
  /** Completion times of recent chunks, for the time-left estimate */
  private chunkDoneAt: number[] = []
  private busyTickers = new Set<string>()
  private priorityTickers = new Set<string>()  // open in AmiBroker: download before the rest
  private kickTimer: NodeJS.Timeout | null = null
  private activeTickers = new Set<string>()
  // Login trouble, per broker account: one account's expired token used to pause (and after 5
  // errors stop for good) every account's downloads
  /** brokerId → auth errors in a row */
  private authErrors = new Map<string, number>()
  /** brokerId → its downloads wait until then */
  private authPausedUntil = new Map<string, number>()
  /** Accounts whose downloads wait for a new login (resumeAfterAuth) */
  private authStopped = new Set<string>()
  private readonly MAX_CONSECUTIVE_AUTH_ERRORS = 3
  private readonly MAX_ABSOLUTE_AUTH_ERRORS = 5  // after this, stop until manual re-auth
  private readonly TOKEN_PAUSE_MS = 60_000 // 1 minute pause if token is dead

  // ===== Cancel generations =====
  // A chunk already downloading when its symbol is cancelled or deleted used to finish anyway:
  // write its bars (bringing a deleted symbol back) and put its task back in the queue, so the
  // symbol's whole history kept downloading. Each task carries the generation it was queued
  // under; cancel() moves it on, and the chunk in flight then drops its result.
  private cancelGens = new Map<string, number>()
  private allGen = 0
  private genOf(ticker: string): string { return `${this.allGen}:${this.cancelGens.get(ticker) ?? 0}` }
  private isCancelled(task: BackfillTask): boolean { return task.gen !== undefined && task.gen !== this.genOf(task.ticker) }

  public getStatus(ticker: string): BackfillStatus | undefined {
    return backfillStatusMap.get(ticker)
  }

  public getAllStatuses(): BackfillStatus[] {
    return Array.from(backfillStatusMap.values())
  }

  /**
   * Enqueue an incremental or initial backfill for a ticker.
   * If the ticker is already in the active set, it is skipped (lock).
   */
  private _isValidTicker(ticker: string): boolean {
    if (!ticker || ticker.trim().length < 2) return false
    // Reject headers/garbage like "SYMBOL NAME", "Symbol", strings with spaces that aren't futures
    if (/\s/.test(ticker) && !ticker.includes('26') && !ticker.includes('27')) return false
    return true
  }

  public enqueue(ticker: string, brokerId: string, brokerToken: string | number = '', depthDays: number = 365) {
    if (!ticker) {
      console.warn(`[BackfillQueue] Skipping invalid ticker: "${ticker}"`)
      return
    }
    
    let safeBrokerToken = typeof brokerToken === 'string' ? brokerToken : String(brokerToken)
    // Cancelled by the user: callers that mean it (manual download) call allowHistory() first
    if (this.isSkipped(ticker)) return
    if (this.unknownTickers.has(ticker)) return
    // The broker had no history at all for it a short while ago: not asked again on every chart
    // request (each one used to queue the whole depth again)
    if ((this.noDataUntil.get(ticker) ?? 0) > Date.now()) return
    if (this.activeTickers.has(ticker) || backfilledTickers.has(ticker)) return
    // History already downloaded and verified once — newer gaps are handled by the
    // startup/daily gap passes. (Manual re-download and symbol delete clear the watermark.)
    if (getVerifiedThroughMs(ticker)) return

    const adapter = brokerManager.getAdapter(brokerId)
    if (!adapter) return

    this.activeTickers.add(ticker)
    const gen = this.genOf(ticker)

    Promise.resolve().then(async () => {
      try {
        // We now receive exact brokerToken directly; no regex guesswork needed!
        let resolvedToken = safeBrokerToken;
        if ((!resolvedToken || resolvedToken === ticker) && adapter.resolveSymbol) {
          const symRecord = (stmts.getSymbols.all() as any[]).find((s: any) => (s.amiBrokerTicker || s.amibroker_ticker) === ticker);
          resolvedToken = await adapter.resolveSymbol(ticker, symRecord?.exchange);
        }
        if (!resolvedToken) resolvedToken = ticker;
        // Cancelled (or the symbol deleted) while its name was being looked up: not queued
        if (this.genOf(ticker) !== gen) return
        // Futures contracts only trade ~3 months and are tracked for the near month: history = last 2 months
        if (FUTURES_RE.test(ticker)) depthDays = Math.min(depthDays, FUTURES_HISTORY_DAYS)
        const targetTo = new Date()
        const currentFrom = new Date(Date.now() - depthDays * 24 * 60 * 60 * 1000)
        const totalChunks = Math.ceil(depthDays / this.chunkDaysFor(adapter))

        this.queue.push({
          ticker,
          brokerId,
          brokerToken: resolvedToken,
          targetTo,
          currentFrom,
          retryCount: 0,
          depthDays,
          isGapFill: false,
          floorMs: currentFrom.getTime(),
          gen,
        })

        backfillStatusMap.set(ticker, {
          ticker,
          brokerId,
          status: 'pending',
          progress: 0,
          candlesFetched: 0,
          totalChunks,
          completedChunks: 0,
          fromDate: currentFrom.toISOString().split('T')[0],
          toDate: targetTo.toISOString().split('T')[0],
          startedAt: Date.now(),
          retryCount: 0,
        })

        console.log(`[Backfill] ${ticker} : Queued for backfill (${depthDays} days)`)
        this.emit('backfill_progress', { ticker, ...backfillStatusMap.get(ticker) })
        this.processNext()
      } catch (err) {
        console.error(`[BackfillQueue] Failed to resolve symbol for ${ticker}:`, err)
        this.activeTickers.delete(ticker)
      }
    })
  }

  /**
   * Enqueue a targeted gap-fill for a specific date range.
   * Used by GapDetector results.
   */
  public enqueueGapFill(ticker: string, brokerId: string, brokerToken: string | number = '', fromMs: number, toMs: number, forceEvenDuringMarket = false, pass?: GapPass, floorMs?: number) {
    const gapKey = `${ticker}:gap:${fromMs}`
    // Cancelled by the user; the manual "Today" button (forceEvenDuringMarket) still works
    if (this.isSkipped(ticker) && !forceEvenDuringMarket) { this.settlePass(pass, false); return }
    if (this.unknownTickers.has(ticker)) { this.settlePass(pass, false); return }
    if (this.activeTickers.has(gapKey)) { this.settlePass(pass, false); return }
    
    let safeBrokerToken = typeof brokerToken === 'string' ? brokerToken : String(brokerToken)

    const adapter = brokerManager.getAdapter(brokerId)
    if (!adapter) { this.settlePass(pass, false); return }

    this.activeTickers.add(gapKey)
    this.activeTickers.add(ticker)
    const gen = this.genOf(ticker)

    Promise.resolve().then(async () => {
      try {
        // Use exact token passed from task context
        let resolvedToken = safeBrokerToken;
        if ((!resolvedToken || resolvedToken === ticker) && adapter.resolveSymbol) {
          const symRecord = (stmts.getSymbols.all() as any[]).find((s: any) => (s.amiBrokerTicker || s.amibroker_ticker) === ticker);
          resolvedToken = await adapter.resolveSymbol(ticker, symRecord?.exchange);
        }
        if (!resolvedToken) resolvedToken = ticker;
        if (this.genOf(ticker) !== gen) { this.settlePass(pass, false); return }   // cancelled meanwhile
        const gapFrom = new Date(fromMs)
        const targetTo   = new Date(toMs)
        const depthDays = Math.max(1, Math.ceil((toMs - fromMs) / (24 * 3600 * 1000)))

        // Skip same-day gaps ONLY if the gap is very recent (< 5 min ago).
        // Past intra-day gaps (e.g. app was closed during trading) must always be filled.
        // After market close, Fyers has full historical data for today — always allow the fill.
        // forceEvenDuringMarket=true bypasses all skip logic (used by manual "Refresh Today" button).
        const isSameDay = gapFrom.toISOString().split('T')[0] === targetTo.toISOString().split('T')[0]
        if (isSameDay && !forceEvenDuringMarket) {
          const nowMs = Date.now()
          // The symbol's own exchange session (MCX trades into the evening), holidays closed
          if (isMarketSession(nowMs, exchangeOf(ticker))) {
            // The minute being traded and the one that just ended are the live feed's (it closes
            // a minute a few seconds after it ends). Any older hole is one the live feed missed
            // (app closed, feed dropped) and can't fill any more: fetched now. The skipped minutes
            // stay unverified (the watermark stops short of them), so the next scan looks again.
            if (gapFrom.getTime() >= nowMs - LIVE_OWNS_MS) {
              this.activeTickers.delete(gapKey)
              this.activeTickers.delete(ticker)
              this.settlePass(pass, true)
              return
            }
            console.log(`[BackfillQueue] Intra-day gap fill (minutes the live feed missed): ${ticker} ${gapFrom.toISOString().slice(0, 16)} → ${targetTo.toISOString().slice(0, 16)}`)
          } else {
            // After market close: always allow
            console.log(`[BackfillQueue] Same-day gap fill allowed (market closed): ${ticker} ${gapFrom.toISOString().slice(0, 16)} → ${targetTo.toISOString().slice(0, 16)}`)
          }
        } else if (forceEvenDuringMarket) {
          console.log(`[BackfillQueue] FORCE today-backfill (manual): ${ticker} ${gapFrom.toISOString().slice(0, 16)} → ${targetTo.toISOString().slice(0, 16)}`)
        }

        this.queue.push({
          ticker,
          brokerId,
          brokerToken: resolvedToken,
          targetTo,
          currentFrom: gapFrom,
          retryCount: 0,
          depthDays,
          isGapFill: true,
          gapFrom,
          pass,
          floorMs,
          gen,
        })

        const existingStatus = backfillStatusMap.get(ticker)
        if (!existingStatus || existingStatus.status !== 'completed' || floorMs !== undefined) {
          backfillStatusMap.set(ticker, {
            ticker,
            brokerId,
            status: 'pending',
            progress: 0,
            candlesFetched: floorMs !== undefined ? 0 : existingStatus?.candlesFetched || 0,
            totalChunks: Math.max(1, Math.ceil(depthDays / this.chunkDaysFor(adapter))),
            completedChunks: 0,
            fromDate: gapFrom.toISOString().split('T')[0],
            toDate: targetTo.toISOString().split('T')[0],
            startedAt: Date.now(),
            retryCount: 0,
          })
        }

        console.log(`[BackfillQueue] Enqueued gap-fill for ${ticker}: ${gapFrom.toISOString().split('T')[0]} → ${targetTo.toISOString().split('T')[0]}`)
        this.emit('backfill_progress', { ticker, ...backfillStatusMap.get(ticker) })
        this.processNext()
      } catch (err) {
        console.error(`[BackfillQueue] Failed to enqueue gap-fill for ${ticker}:`, err)
        this.activeTickers.delete(gapKey)
        this.settlePass(pass, false)
      }
    })
  }

  /**
   * Make history reach back `depthDays`: when the depth setting grows (e.g. 1 → 5 years),
   * download only the older range that is missing, below the oldest stored bar.
   * Returns true if a download was queued.
   */
  public async extendHistory(ticker: string, brokerId: string, brokerToken: string | number, depthDays: number): Promise<boolean> {
    if (this.isSkipped(ticker)) return false
    const desiredFromMs = Date.now() - depthDays * DAY_MS
    const floor = getHistoryFloorMs(ticker)
    if (floor !== undefined && floor <= desiredFromMs + DAY_MS) return false   // already asked the broker
    if (!brokerManager.getAdapter(brokerId)) return false
    const oldestSec = await getOldestBarTimestampSec(ticker)
    if (!oldestSec) return false   // nothing stored yet — the normal full backfill covers the whole depth
    const oldestMs = oldestSec * 1000
    if (oldestMs - desiredFromMs < 3 * DAY_MS) {
      setHistoryFloorMs(ticker, desiredFromMs)
      return false
    }
    console.log(`[Backfill] ${ticker} : Extending history back to ${new Date(desiredFromMs).toISOString().slice(0, 10)} (${Math.round((oldestMs - desiredFromMs) / DAY_MS)} days)`)
    this.enqueueGapFill(ticker, brokerId, brokerToken, desiredFromMs, oldestMs, false, undefined, desiredFromMs)
    return true
  }

  /** extendHistory for every tracked symbol (after the depth setting grows, and at startup). */
  public async extendAllHistory(depthDays: number): Promise<number> {
    let queued = 0
    for (const sym of stmts.getSymbols.all() as any[]) {
      const brokerId = sym.brokerId || sym.broker_id
      const ticker = sym.amiBrokerTicker || sym.amibroker_ticker
      if (!brokerId || brokerId === 'orphaned' || !ticker) continue
      // Futures contracts only exist for ~3 months; their depth is capped elsewhere
      if (/\d{2}(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)FUT$/i.test(ticker)) continue
      const token = sym.rawSymbol || sym.raw_symbol || sym.instrumentId || sym.instrument_id || ticker
      if (await this.extendHistory(ticker, brokerId, token, depthDays)) queued++
    }
    if (queued) console.log(`[Backfill] Downloading older history for ${queued} symbol(s) (depth ${depthDays} days)`)
    return queued
  }

  /**
   * Enqueue every gap found by one detection scan of `ticker` that ended at `scanToMs`.
   * When all of them complete without errors (or there were none), the ticker's coverage
   * watermark advances to `scanToMs` so the next scan starts there.
   */
  public enqueueGapPass(ticker: string, brokerId: string, brokerToken: string | number, gaps: { fromMs: number, toMs: number }[], scanToMs: number) {
    // Cancelled by the user: leave the watermark alone, so "Download now" still finds these gaps
    if (gaps.length > 0 && this.isSkipped(ticker)) return
    // The last few minutes are never "verified": the live feed may still be writing them, a gap
    // there is skipped (enqueueGapFill), and the broker's own bars for them may not be final yet
    scanToMs = Math.min(scanToMs, Date.now() - UNVERIFIED_RECENT_MS)
    if (gaps.length === 0) {
      setVerifiedThroughMs(ticker, scanToMs)
      return
    }
    const pass: GapPass = { ticker, scanToMs, remaining: gaps.length, ok: true }
    for (const gap of gaps) {
      this.enqueueGapFill(ticker, brokerId, brokerToken, gap.fromMs, gap.toMs, false, pass)
    }
  }

  private settlePass(pass: GapPass | undefined, ok: boolean) {
    if (!pass) return
    if (!ok) pass.ok = false
    pass.remaining--
    if (pass.remaining === 0 && pass.ok) {
      setVerifiedThroughMs(pass.ticker, pass.scanToMs)
    }
  }

  public enqueueBatch(items: { ticker: string; brokerId: string; brokerToken?: string; depthDays?: number }[]) {
    for (const item of items) {
      this.enqueue(item.ticker, item.brokerId, item.brokerToken || '', item.depthDays ?? 365)
    }
  }

  /**
   * AmiBroker is loading this ticker (a chart, scan or exploration): move its downloads to the
   * front and keep them there until done. Cheap when the ticker has nothing queued.
   */
  public prioritize(ticker: string) {
    if (!this.queue.some(t => t.ticker === ticker)) return
    this.priorityTickers.add(ticker)
    const mine = this.queue.filter(t => t.ticker === ticker)
    this.queue = [...mine, ...this.queue.filter(t => t.ticker !== ticker)]
  }

  public cancel(ticker: string) {
    this.cancelGens.set(ticker, (this.cancelGens.get(ticker) ?? 0) + 1)
    this.priorityTickers.delete(ticker)
    for (const t of this.queue) if (t.ticker === ticker) this.settlePass(t.pass, false)
    this.queue = this.queue.filter(t => t.ticker !== ticker)
    // Its gap locks too: one left behind skipped every later fill of a gap starting there
    for (const key of [...this.activeTickers]) {
      if (key === ticker || key.startsWith(`${ticker}:gap:`)) this.activeTickers.delete(key)
    }
    backfillStatusMap.delete(ticker)
    console.log(`[BackfillQueue] Cancelled all pending backfill tasks for ${ticker}`)
  }

  /**
   * Drops the queued gap fills of `ticker` that start at `fromMs` or later and are not
   * downloading right now ("Refresh today" replaces them with a fresh one). Its other downloads
   * (older years) stay queued: a full cancel() here used to throw away a symbol's multi-year
   * download whenever today's bars were refreshed.
   */
  public dropGapFillsFrom(ticker: string, fromMs: number) {
    if (this.busyTickers.has(ticker)) return
    const drop = this.queue.filter(t => t.ticker === ticker && t.isGapFill && t.gapFrom && t.gapFrom.getTime() >= fromMs)
    if (drop.length === 0) return
    for (const t of drop) {
      this.settlePass(t.pass, false)
      this.activeTickers.delete(`${ticker}:gap:${t.gapFrom!.getTime()}`)
    }
    this.queue = this.queue.filter(t => !drop.includes(t))
    if (!this.queue.some(t => t.ticker === ticker)) this.activeTickers.delete(ticker)
  }

  /**
   * Drops every queued download (Cancel button, Clean Database, factory reset). Chunks already in
   * flight finish. `remember` (the Cancel button): those symbols get no automatic downloads again
   * — catch-up at start, AmiBroker opening them — until allowHistory() ("Download now").
   */
  public cancelAll(remember = false) {
    const dropped = this.queue.length
    if (remember) {
      const set = this.skippedSet()
      for (const t of this.queue) set.add(t.ticker)
      for (const s of backfillStatusMap.values()) if (s.status === 'pending' || s.status === 'running') set.add(s.ticker)
      this.saveSkipped()
    }
    this.allGen++   // chunks in flight drop their results (see isCancelled)
    this.queue = []
    this.activeTickers.clear()
    this.priorityTickers.clear()
    backfillStatusMap.clear()
    if (dropped > 0) console.log(`[BackfillQueue] Cancelled ${dropped} queued download(s)`)
    this.emit('backfill_control', { paused: this.isPaused(), queueLength: 0, cancelled: true })
  }

  // ===== Cancelled by the user (kept across restarts) =====
  private skipped: Set<string> | null = null

  private skippedSet(): Set<string> {
    if (!this.skipped) {
      // After a restart the settings cache holds the stored JSON text, not the array
      let saved = (getAllSettings() as any).historySkipped
      if (typeof saved === 'string') { try { saved = JSON.parse(saved) } catch { saved = [] } }
      this.skipped = new Set(Array.isArray(saved) ? saved.map(String) : [])
    }
    return this.skipped
  }

  private saveSkipped() {
    upsertSettings({ historySkipped: [...this.skippedSet()] })
  }

  /** True when the user cancelled this symbol's history and hasn't asked for it again */
  public isSkipped(ticker: string): boolean {
    return this.skippedSet().has(ticker)
  }

  /** Cancelled symbols still in the symbol list */
  public skippedTickers(): string[] {
    const set = this.skippedSet()
    if (set.size === 0) return []
    return (stmts.getSymbols.all() as any[]).map(s => s.amiBrokerTicker || s.amibroker_ticker).filter(t => t && set.has(t))
  }

  // Names the broker said it doesn't have: not asked for again in this run (re-adding the symbol
  // or "Download now" tries once more)
  private unknownTickers = new Set<string>()
  /** ticker → a full download found no bars at all: the next automatic one waits until then */
  private noDataUntil = new Map<string, number>()

  /** Names the broker refused that are still in the symbol list */
  public unknownSymbols(): string[] {
    if (!this.unknownTickers.size) return []
    const tracked = new Set((stmts.getSymbols.all() as any[]).map(s => s.amiBrokerTicker))
    for (const t of this.unknownTickers) if (!tracked.has(t)) this.unknownTickers.delete(t) // removed since
    return [...this.unknownTickers]
  }

  /** Lets automatic downloads run again for these symbols (all when omitted); returns the ones cleared */
  public allowHistory(tickers?: string[]): string[] {
    for (const t of tickers || [...this.unknownTickers]) this.unknownTickers.delete(t)
    if (tickers) for (const t of tickers) this.noDataUntil.delete(t)
    else this.noDataUntil.clear()
    const set = this.skippedSet()
    const cleared = tickers ? tickers.filter(t => set.has(t)) : [...set]
    if (cleared.length === 0) return []
    for (const t of cleared) set.delete(t)
    this.saveSkipped()
    console.log(`[BackfillQueue] History downloads allowed again for ${cleared.length} symbol(s)`)
    return cleared
  }

  /** Removed symbols: nothing about them is kept (cancelled, refused or no-data notes) */
  public forgetSymbols(tickers: string[]) {
    const set = this.skippedSet()
    let changed = false
    for (const t of tickers) {
      this.unknownTickers.delete(t)
      this.noDataUntil.delete(t)
      if (set.delete(t)) changed = true
    }
    if (changed) this.saveSkipped()
  }

  // ===== Pause (the user's choice, kept across restarts) =====
  private userPaused: boolean | null = null

  public isPaused(): boolean {
    if (this.userPaused === null) this.userPaused = String((getAllSettings() as any).backfillPaused) === 'true'
    return this.userPaused
  }

  /** Stops starting new chunks (the ones in flight finish); the queue is kept */
  public pause() {
    this.userPaused = true
    upsertSettings('backfillPaused', 'true')
    console.log(`[BackfillQueue] Paused by the user (${this.queue.length} queued)`)
    this.emit('backfill_control', { paused: true, queueLength: this.queue.length })
  }

  public resume() {
    this.userPaused = false
    upsertSettings('backfillPaused', 'false')
    console.log(`[BackfillQueue] Resumed by the user (${this.queue.length} queued)`)
    this.emit('backfill_control', { paused: false, queueLength: this.queue.length })
    this.processNext()
  }

  /** Queued work that will actually run (nothing while paused) */
  public hasActiveWork(): boolean {
    return this.queue.length > 0 && !this.isPaused()
  }

  public getQueueLength(): number {
    return this.queue.length
  }

  /** Tickers with downloads waiting (one per queued task, so a ticker can repeat) */
  public queuedTickers(): string[] {
    return this.queue.map(t => t.ticker)
  }

  /** A broker logged in again (all brokers when omitted): its downloads run again */
  public resumeAfterAuth(brokerId?: string) {
    if (brokerId) {
      this.authErrors.delete(brokerId)
      this.authPausedUntil.delete(brokerId)
      this.authStopped.delete(brokerId)
    } else {
      this.authErrors.clear()
      this.authPausedUntil.clear()
      this.authStopped.clear()
    }
    console.log(`[BackfillQueue] Auth resumed${brokerId ? ` for ${brokerId}` : ''}. Restarting queue...`)
    this.processNext()
  }

  /** True while this broker's downloads wait for its login (paused a minute, or until a new login) */
  private brokerPaused(brokerId: string, nowMs = Date.now()): boolean {
    return this.authStopped.has(brokerId) || nowMs < (this.authPausedUntil.get(brokerId) || 0)
  }

  /**
   * Update all queued tasks from an old brokerId to a new brokerId.
   * Called after OAuth re-authentication so tasks use the fresh token.
   */
  public updateBrokerInQueue(oldBrokerId: string, newBrokerId: string): number {
    let updated = 0
    for (const task of this.queue) {
      if (task.brokerId === oldBrokerId) {
        task.brokerId = newBrokerId
        updated++
      }
    }
    if (updated > 0) {
      console.log(`[BackfillQueue] Migrated ${updated} queue tasks: ${oldBrokerId} → ${newBrokerId}`)
    }
    return updated
  }

  /** Starts workers (a set of slots per connected broker) for queued tasks. Safe to call at any time. */
  private processNext() {
    if (this.queue.length === 0) return
    // Paused by the user: resume() starts the workers again
    if (this.isPaused()) return

    // Only brokers in login trouble wait (nextRunnable skips their tasks); the first one whose
    // pause ends starts the queue again
    const now = Date.now()
    const pauseEnds = [...this.authPausedUntil.values()].filter(t => t > now)
    if (pauseEnds.length && !this.nextRunnable()) this.kickLater(Math.min(...pauseEnds) - now + 500)

    while (this.workers < this.maxWorkers() && this.nextRunnable()) {
      this.workers++
      this.runWorker()
        .catch(err => { console.error(`[BackfillQueue] FATAL error in queue execution:`, err); return 'idle' as const })
        .then(result => {
          this.workers--
          if (this.queue.length === 0) return
          if (result === 'stalled') this.kickLater(5000) // broker not connected yet
          else this.kickLater(10)
        })
    }
  }

  private kickLater(ms: number) {
    if (this.kickTimer) return
    this.kickTimer = setTimeout(() => { this.kickTimer = null; this.processNext() }, ms)
  }

  /** First queued task whose ticker isn't already being fetched (one chunk per ticker at a time). */
  private nextRunnable(): BackfillTask | undefined {
    const now = Date.now()
    return this.queue.find(t => !this.busyTickers.has(t.ticker) && !this.brokerPaused(t.brokerId, now))
  }

  private removeTask(task: BackfillTask) {
    const i = this.queue.indexOf(task)
    if (i >= 0) this.queue.splice(i, 1)
  }

  /** Chunk size: the broker's own per-request cap when it declares one, else the setting. */
  private chunkDaysFor(adapter: any): number {
    const settings = getAllSettings() as any
    return Number(adapter?.maxIntradayHistoryDays) || Number(settings?.historyChunkDays) || 30
  }

  /** One set of download slots per connected broker */
  private maxWorkers(): number {
    return this.SLOTS_PER_BROKER * Math.max(1, brokerManager.getActiveIds().length)
  }

  /** Setting "Use every connected broker for history downloads" (on unless turned off) */
  private useAllBrokers(): boolean {
    return String((getAllSettings() as any).historyUseAllBrokers) !== 'false'
  }

  /** Days of history a broker can deliver per minute right now */
  private historySpeed(adapter: any): number {
    const perMinute = typeof adapter?.historyRequestsPerMinute === 'function' ? Number(adapter.historyRequestsPerMinute()) || 0 : 0
    return this.chunkDaysFor(adapter) * perMinute
  }

  /**
   * Picks the broker for the next chunk of `task`: of the connected brokers with a free slot,
   * the one that downloads the most days per minute. Another broker only helps when it can
   * find the symbol and hasn't come back empty for this period, so the symbol's own broker
   * always remains the fallback.
   */
  private async pickRoute(task: BackfillTask, owner: any, chunkEndMs: number): Promise<ChunkRoute> {
    const own: ChunkRoute = { id: task.brokerId, adapter: owner, token: task.brokerToken, helper: false }
    const helpers: ChunkRoute[] = []
    if (this.useAllBrokers() && typeof owner?.historyRequestsPerMinute === 'function') {
      const now = Date.now()
      for (const id of brokerManager.getActiveIds()) {
        if (id === task.brokerId) continue
        const adapter: any = brokerManager.getAdapter(id)
        if (typeof adapter?.resolveSymbol !== 'function' || typeof adapter?.historyRequestsPerMinute !== 'function') continue
        if ((this.helperCooldownUntil.get(id) || 0) > now) continue
        const key = `${id}:${task.ticker}`
        const emptyAt = this.helperEmptyAt.get(key)
        if (emptyAt !== undefined && chunkEndMs <= emptyAt) continue
        let token: string | null | undefined = this.helperTokens.get(key)
        if (token === undefined) {
          const sym = (stmts.getSymbols.all() as any[]).find(s => (s.amiBrokerTicker || s.amibroker_ticker) === task.ticker)
          try {
            token = (await adapter.resolveSymbol(sym?.rawSymbol || sym?.raw_symbol || task.ticker, sym?.exchange)) || null
          } catch {
            token = null
          }
          this.helperTokens.set(key, token ?? null)
        }
        if (token) helpers.push({ id, adapter, token, helper: true })
      }
    }

    // From here on nothing awaits: choosing a broker and taking its slot happen together, so
    // parallel workers never all pick the same "free" broker
    const busy = (id: string) => this.busyByBroker.get(id) || 0
    const options = [own, ...helpers]
      .filter(r => busy(r.id) < this.SLOTS_PER_BROKER)
      .map(r => ({ r, score: this.historySpeed(r.adapter) }))
    // Fastest first; equal speed keeps the symbol on its own broker. All full: the own broker (it queues).
    options.sort((a, b) => b.score - a.score || Number(a.r.helper) - Number(b.r.helper))
    const chosen = options[0]?.r ?? own
    this.busyByBroker.set(chosen.id, busy(chosen.id) + 1)
    let held = true
    const release = () => {
      if (!held) return
      held = false
      this.busyByBroker.set(chosen.id, Math.max(0, busy(chosen.id) - 1))
    }
    return { ...chosen, release }
  }

  /**
   * Fetches one chunk on `route`. For a helper broker, null means "it couldn't serve this" (an
   * error, or nothing at all): the chunk stays queued and goes to the symbol's own broker. Only
   * the own broker's answers count as the truth, so a helper can never mark a range as empty.
   */
  private async fetchChunk(task: BackfillTask, route: ChunkRoute, from: Date, to: Date): Promise<any[] | null> {
    // The slot was taken by pickRoute; it is given back here
    try {
      if (!route.helper) return (await route.adapter.getHistoricalBars(route.token, '1m', from, to)) || []
      const key = `${route.id}:${task.ticker}`
      try {
        const bars = (await route.adapter.getHistoricalBars(route.token, '1m', from, to)) || []
        if (bars.length === 0) {
          this.helperEmptyAt.set(key, to.getTime())
          console.log(`[BackfillQueue] ${route.id} has no ${task.ticker} bars for ${from.toISOString().slice(0, 10)} → ${to.toISOString().slice(0, 10)}; ${task.brokerId} fetches that period`)
          return null
        }
        return bars
      } catch (err: any) {
        const msg = err?.message || String(err)
        const auth = err?.code === -16 || /auth|token|401|403|session/i.test(msg)
        const limited = err?.code === 429 || /429|rate|request limit/i.test(msg)
        if (auth || limited) this.helperCooldownUntil.set(route.id, Date.now() + (auth ? HELPER_COOLDOWN_MS : 60_000))
        else this.helperTokens.set(key, null)   // this broker can't serve this symbol
        console.warn(`[BackfillQueue] ${route.id} could not help with ${task.ticker} (${msg}); ${task.brokerId} takes it`)
        return null
      }
    } finally {
      route.release?.()
    }
  }

  /** Estimated time to finish everything queued, from the last few minutes' real speed; null until known */
  public estimateRemainingMs(): number | null {
    const now = Date.now()
    this.chunkDoneAt = this.chunkDoneAt.filter(t => now - t < 5 * 60_000)
    if (this.queue.length === 0) return 0
    if (this.chunkDoneAt.length < 3) return null
    const windowMs = Math.max(60_000, now - this.chunkDoneAt[0])
    const perMs = this.chunkDoneAt.length / windowMs
    let chunks = 0
    for (const t of this.queue) {
      const adapter = brokerManager.getAdapter(t.brokerId)
      const days = this.chunkDaysFor(adapter)
      const left = ((t.cursorTo ?? t.targetTo).getTime() - t.currentFrom.getTime()) / DAY_MS
      chunks += Math.max(1, Math.ceil(left / days))
    }
    return Math.round(chunks / perMs)
  }

  private async runWorker(): Promise<'idle' | 'stalled'> {
    for (;;) {
      if (this.isPaused()) return 'idle'
      const task = this.nextRunnable()
      if (!task) return 'idle'
      this.busyTickers.add(task.ticker)
      try {
        if (!(await this.processChunk(task))) return 'stalled'
      } finally {
        this.busyTickers.delete(task.ticker)
      }
    }
  }

  /** Fetches and stores one chunk of `task`. Returns false if its broker isn't connected. */
  private async processChunk(task: BackfillTask): Promise<boolean> {
    {
      // The broker already said it has no such symbol: the rest of its downloads would get the same answer
      if (this.unknownTickers.has(task.ticker)) {
        this._dropTask(task, 'the broker has no such symbol')
        return true
      }

      let adapter = brokerManager.getAdapter(task.brokerId)

      if (!adapter) {
        // The symbol may have moved to another broker (broker removed and re-added): follow it.
        // Without this, tasks of a removed broker cycled forever and held the ticker's lock.
        const owner = (stmts.getSymbols.all() as any[]).find(s => s.amiBrokerTicker === task.ticker)?.brokerId
        if (!owner) {
          this._dropTask(task, 'symbol no longer tracked')
          return true
        }
        if (owner !== task.brokerId && owner !== 'orphaned') {
          console.log(`[BackfillQueue] ${task.ticker}: task moved ${task.brokerId} → ${owner}`)
          task.brokerId = owner
          adapter = brokerManager.getAdapter(owner)
        }
      }

      if (!adapter) {
        // Broker not connected yet — move the task to the back; it runs once the adapter connects
        this.removeTask(task)
        this.queue.push(task)
        return false
      }

      const settings = getAllSettings() as any
      const maxRetries = Number(settings?.maxBackfillRetries) || 3

      // Chunk window, newest first: charts get the recent months before the older years. Its
      // size is the per-request cap of whichever broker fetches it.
      const currentTo = task.cursorTo ?? task.targetTo
      const route = await this.pickRoute(task, adapter, currentTo.getTime())
      if (this.isCancelled(task)) { route.release?.(); return true }
      const chunkDays = this.chunkDaysFor(route.adapter)
      const chunkFrom = new Date(Math.max(task.currentFrom.getTime(), currentTo.getTime() - chunkDays * DAY_MS))

      try {
      const status = backfillStatusMap.get(task.ticker)
      if (status && status.status !== 'running') {
        backfillStatusMap.set(task.ticker, { ...status, status: 'running', startedAt: status.startedAt || Date.now() })
        this.emit('backfill_progress', { ticker: task.ticker, ...backfillStatusMap.get(task.ticker) })
      }

      const fromStr = chunkFrom.toISOString().split('T')[0]
      const toStr   = currentTo.toISOString().split('T')[0]
      console.log(`[BackfillQueue] Fetching ${task.ticker} (${route.token})${route.helper ? ` via ${route.id}` : ''} [${this.queue.length} in queue] from ${fromStr} to ${toStr}...`)

      const fetched = await this.fetchChunk(task, route, chunkFrom, currentTo)
      // Cancelled or deleted while this chunk was downloading: nothing is written, nothing re-queued
      if (this.isCancelled(task)) {
        console.log(`[BackfillQueue] ${task.ticker}: download cancelled; the chunk in flight is dropped`)
        return true
      }
      // A helper broker couldn't serve this chunk: it stays queued, unchanged, for the symbol's own broker
      if (fetched === null) return true
      // The own broker answered: its login works (sporadic refusals over a day no longer add up)
      if (!route.helper) this.authErrors.delete(task.brokerId)
      this.chunkDoneAt.push(Date.now())
      // Kept to the last 5 minutes (the estimate only reads those); it used to grow forever
      if (this.chunkDoneAt.length > 2000) this.chunkDoneAt = this.chunkDoneAt.filter(t => Date.now() - t < 5 * 60_000)
      const bars = fetched.map(repairBar)

      if (bars && bars.length > 0) {
        const safeTicker = task.ticker.replace(/[^a-zA-Z0-9_-]/g, '_')

        // Validate
        const good = bars.filter(b => validateBar(b.open, b.high, b.low, b.close, b.volume))
        const skipped = bars.length - good.length

        if (skipped > 0) {
          console.warn(`[BackfillQueue] Skipped ${skipped} invalid bars for ${task.ticker}`)
        }

        if (good.length > 0) {
          const changed = await upsertBarsToHistory(task.ticker, good)
          learnClosedDays(exchangeOf(task.ticker), task.ticker, chunkFrom.getTime(), currentTo.getTime(), good)

          // Tell AmiBroker after every chunk (not only when the whole task ends), with the
          // oldest bar stored, so an open chart shows each piece of history as it lands. Only
          // when something changed: each notice has AmiBroker re-read the symbol, and "Refresh
          // today" for 438 symbols sent 876 of them for mostly identical bars
          if (changed > 0) this.emit('bars_gap_filled', { ticker: task.ticker, fromSec: Math.floor(good[0].ts / 1000) })
        }

        console.log(`[BackfillQueue] Saved ${good.length} bars for ${task.ticker} (${fromStr} to ${toStr})`)

        // Update status
        const existing = backfillStatusMap.get(task.ticker)
        if (existing) {
          const completed = existing.completedChunks + 1
          const progress  = Math.min(99, Math.round((completed / Math.max(existing.totalChunks, 1)) * 100))
          backfillStatusMap.set(task.ticker, {
            ...existing,
            status: 'running',
            progress,
            candlesFetched: existing.candlesFetched + good.length,
            completedChunks: completed,
            retryCount: 0,
          })
          this.emit('backfill_progress', { ticker: task.ticker, ...backfillStatusMap.get(task.ticker) })
        }
      }

      // Next chunk is the one just older than this
      task.cursorTo = chunkFrom
      task.retryCount = 0

      if (chunkFrom > task.currentFrom) {
        // More to fetch: go to the back of the line (unless a chart is waiting for this ticker),
        // so every symbol gets its newest months before any symbol gets its oldest years
        if (!this.priorityTickers.has(task.ticker)) {
          this.removeTask(task)
          this.queue.push(task)
        }
      } else {
        // Task complete
        if (!this.queue.some(t => t !== task && t.ticker === task.ticker)) this.priorityTickers.delete(task.ticker)
        const safeTicker = task.ticker.replace(/[^a-zA-Z0-9_-]/g, '_')
        const depthLabel = task.isGapFill ? 'Gap-fill' : `${task.depthDays}-Day Backfill`
        
        const finalStatus = backfillStatusMap.get(task.ticker)
        const totalFetched = finalStatus ? finalStatus.candlesFetched : 0

        // A gap / older-history range with no bars just means the broker has nothing there
        if (totalFetched === 0 && !task.isGapFill) {
          console.error(`[BackfillQueue] ${depthLabel} for ${task.ticker} FAILED/SKIPPED: Invalid symbol or no data returned (0 bars).`)
          this.noDataUntil.set(task.ticker, Date.now() + NO_DATA_RETRY_MS)

          if (finalStatus) {
            backfillStatusMap.set(task.ticker, {
              ...finalStatus,
              status: 'failed',
              progress: 0,
              completedAt: Date.now(),
              lastError: 'No data returned (0 bars)'
            })
            this.emit('backfill_failed', { ticker: task.ticker, error: 'No data returned (0 bars)', ...backfillStatusMap.get(task.ticker) })
          }
        } else {
          console.log(`[BackfillQueue] ${depthLabel} for ${task.ticker} completed successfully!`)
          backfilledTickers.add(task.ticker)

          // Final compact pass
          deduplicateAndCompactDiskBars(task.ticker)

          // Detect and enqueue any remaining internal gaps (skip for gap-fills)
          if (!task.isGapFill) {
            const sym = stmts.getSymbols.all().find((s: any) =>
              (s.amiBrokerTicker || s.amibroker_ticker) === task.ticker
            ) as any
            const exchange = sym?.exchange || 'NSE'

          // BUG #11 FIX: Use the ORIGINAL target range for gap detection, not the shifted currentFrom
          // task.currentFrom is now = task.targetTo (backfill just completed)
          // We need to scan from (now - depthDays) to now, not from (currentFrom - depthDays)
          let originalFromMs = task.targetTo.getTime() - task.depthDays * 24 * 60 * 60 * 1000
          
          // For futures contracts, cap gap detection at listing date (contract didn't exist before)
          const futMatch = /^.*?(\d{2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)FUT$/i.exec(task.ticker)
          if (futMatch) {
            const yearShort = parseInt(futMatch[1], 10)
            const monthMap: Record<string, number> = { JAN:1,FEB:2,MAR:3,APR:4,MAY:5,JUN:6,JUL:7,AUG:8,SEP:9,OCT:10,NOV:11,DEC:12 }
            const month = monthMap[futMatch[2].toUpperCase()]
            const expiryDate = new Date(2000 + yearShort, month - 1, 28)
            const listingMs = expiryDate.getTime() - 95 * 24 * 60 * 60 * 1000
            originalFromMs = Math.max(originalFromMs, listingMs)
          } else {
            const oldestSec = await getOldestBarTimestampSec(task.ticker)
            if (oldestSec > 0) {
              originalFromMs = Math.max(originalFromMs, oldestSec * 1000)
            }
          }

          const gaps = await detectGaps(task.ticker, exchange, '1m', safeTicker, originalFromMs, Date.now())
            if (gaps.length > 0) {
              console.log(formatGapSummary(task.ticker, gaps))
            }
            this.enqueueGapPass(task.ticker, task.brokerId, task.brokerToken, gaps, Date.now())
          }

          // Mark complete
          if (finalStatus) {
            backfillStatusMap.set(task.ticker, {
              ...finalStatus,
              status: 'completed',
              progress: 100,
              completedAt: Date.now(),
            })
            this.emit('backfill_completed', { ticker: task.ticker, ...backfillStatusMap.get(task.ticker) })
          }
        }

        if (task.floorMs !== undefined && !task.skippedChunk) setHistoryFloorMs(task.ticker, task.floorMs)
        this.removeTask(task)
        // 0 bars for a gap means the broker has nothing there — still verified, unless a chunk was skipped
        this.settlePass(task.pass, !task.skippedChunk)
        if (task.isGapFill && task.gapFrom) {
          this.activeTickers.delete(`${task.ticker}:gap:${task.gapFrom.getTime()}`)
        }
        if (!this.queue.some(t => t.ticker === task.ticker)) {
          this.activeTickers.delete(task.ticker)
        }
      }

      // Pacing is done by the adapter's shared rate limiter

    } catch (err: any) {
      route.release?.()
      // Cancelled meanwhile: the error doesn't matter any more (and must not touch a newer task's state)
      if (this.isCancelled(task)) return true
      // ===== Auth Error (-16): Token invalid/expired =====
      const isAuthError = err?.code === -16 ||
        err?.message?.includes('Auth error') ||
        err?.message?.includes('authenticate')

      if (isAuthError) {
        const id = task.brokerId
        const errors = (this.authErrors.get(id) || 0) + 1
        this.authErrors.set(id, errors)

        // Too many auth failures in a row → this account's downloads wait for a new login
        if (errors >= this.MAX_ABSOLUTE_AUTH_ERRORS) {
          this.authStopped.add(id)
          console.error(`[BackfillQueue] ${id}: login refused ${errors} times in a row. Its downloads wait until you log in again (other brokers carry on).`)
          return true
        }

        if (errors >= this.MAX_CONSECUTIVE_AUTH_ERRORS) {
          this.authPausedUntil.set(id, Date.now() + this.TOKEN_PAUSE_MS)
          console.error(`[BackfillQueue] ${id}: login refused ${errors} times in a row. Its downloads pause for 60s (other brokers carry on).`)
          return true // its tasks are skipped meanwhile — don't burn retries on a dead token
        }

        // Brief pause before next attempt
        await new Promise(r => setTimeout(r, 2000))

      // ===== The broker has no such symbol (a stray word imported as a ticker, an expired contract) =====
      // Asking again never helps: stopped at once instead of retried chunk after chunk
      } else if (isInvalidSymbolError(err)) {
        this.authErrors.delete(task.brokerId)
        console.error(`[BackfillQueue] ${task.ticker}: the broker has no such symbol. History skipped; remove it in Symbol Setup if it was added by mistake.`)
        this.unknownTickers.add(task.ticker)
        // Its other queued parts (older history, gaps) are dropped when their turn comes
        this._failTask(task, `The broker has no symbol named ${task.ticker}`)

      // ===== Rate Limit (429) or Network Timeout =====
      } else if (err?.code === 429 ||
        err?.name === 'AbortError' ||
        err?.message?.includes('timeout') ||
        err?.message?.includes('429') ||
        err?.message?.includes('request limit')) {

        this.authErrors.delete(task.brokerId) // Real rate limit or timeout — the login works
        task.retryCount++
        // The shared limiter already holds every request until the broker's window clears
        const backoffMs = 1000
        console.warn(`[BackfillQueue] Rate limit / timeout for ${task.ticker}. Retrying (#${task.retryCount})`)

        const existing = backfillStatusMap.get(task.ticker)
        if (existing) {
          backfillStatusMap.set(task.ticker, { ...existing, retryCount: task.retryCount })
        }

        // Rate limits are temporary: wait them out instead of skipping data
        if (task.retryCount > Math.max(maxRetries, 8)) {
          console.error(`[BackfillQueue] Rate-limit retries exhausted for ${task.ticker} chunk. Skipping.`)
          task.cursorTo = chunkFrom
          task.retryCount = 0
          task.skippedChunk = true
          if (chunkFrom <= task.currentFrom) {
            this._failTask(task, 'Max retries exceeded (rate limit)')
          }
        }
        await new Promise(r => setTimeout(r, backoffMs))

      // ===== Other errors: retry chunk before skipping =====
      } else {
        console.error(`[BackfillQueue] Error backfilling ${task.ticker}:`, err?.message || err)

        const existing = backfillStatusMap.get(task.ticker)
        if (existing) {
          backfillStatusMap.set(task.ticker, {
            ...existing,
            retryCount: task.retryCount + 1,
            lastError: err?.message || String(err),
          })
        }

        task.retryCount++

        if (task.retryCount > maxRetries) {
          console.error(`[BackfillQueue] Max retries (${maxRetries}) exceeded for general error. Skipping chunk for ${task.ticker}.`)
          task.cursorTo = chunkFrom
          task.retryCount = 0
          task.skippedChunk = true

          if (chunkFrom <= task.currentFrom) {
            this._failTask(task, err?.message || 'Unknown error')
          }
        }

        await new Promise(r => setTimeout(r, 500))
      }
      }
    }
    return true
  }

  /** Removes a task that can never run (its symbol is gone) without reporting a failure. */
  private _dropTask(task: BackfillTask, reason: string) {
    this.removeTask(task)
    if (!this.queue.some(t => t.ticker === task.ticker)) this.priorityTickers.delete(task.ticker)
    this.settlePass(task.pass, false)
    if (task.isGapFill && task.gapFrom) this.activeTickers.delete(`${task.ticker}:gap:${task.gapFrom.getTime()}`)
    if (!this.queue.some(t => t.ticker === task.ticker)) {
      this.activeTickers.delete(task.ticker)
      backfillStatusMap.delete(task.ticker)
    }
    console.log(`[BackfillQueue] Dropped task for ${task.ticker}: ${reason}`)
  }

  private _failTask(task: BackfillTask, error: string) {
    const existing = backfillStatusMap.get(task.ticker)
    if (existing) {
      backfillStatusMap.set(task.ticker, {
        ...existing,
        status: 'failed',
        completedAt: Date.now(),
        lastError: error,
      })
      this.emit('backfill_failed', { ticker: task.ticker, error, ...backfillStatusMap.get(task.ticker) })
    }
    this.removeTask(task)
    if (!this.queue.some(t => t.ticker === task.ticker)) this.priorityTickers.delete(task.ticker)
    this.settlePass(task.pass, false)
    if (task.isGapFill && task.gapFrom) {
      this.activeTickers.delete(`${task.ticker}:gap:${task.gapFrom.getTime()}`)
    }
    if (!this.queue.some(t => t.ticker === task.ticker)) {
      this.activeTickers.delete(task.ticker)
    }
    console.error(`[Error] ${task.ticker} : Failed to fetch data. Reason: ${error}`)
  }
}

export const backfillQueue = new BackfillQueueService()
