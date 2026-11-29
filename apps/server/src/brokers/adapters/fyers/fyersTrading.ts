/**
 * Orders, positions and funds on a Fyers account (API v3, https://api-t1.fyers.in/api/v3):
 *   POST   /orders/sync   place          GET /orders     today's order book
 *   DELETE /orders/sync   cancel ({id})  GET /positions  net positions
 *                                        GET /funds      fund limits
 * Same "appId:accessToken" authorization as the data API. The request and answer shapes are
 * turned into the app's own (trading/types.ts) by the pure functions below, which the tests
 * check field by field.
 */
import type { InstrumentDetails } from '../IBrokerAdapter'
import {
  TradingError, plainTicker,
  type BrokerFunds, type BrokerOrder, type BrokerPosition, type OrderStatus, type OrderType,
  type PlaceOrderRequest, type PlacedOrder, type TradableInstrument, type TradingApi,
} from '../../../trading/types'

const API = 'https://api-t1.fyers.in/api/v3'
const TIMEOUT_MS = 15_000

/** Fyers order types: 1 limit, 2 market, 3 stop (SL-M), 4 stop-limit (SL) */
const TYPE_CODE: Record<OrderType, number> = { LIMIT: 1, MARKET: 2, 'SL-M': 3, SL: 4 }
const TYPE_OF_CODE: Record<number, OrderType> = { 1: 'LIMIT', 2: 'MARKET', 3: 'SL-M', 4: 'SL' }
/** Fyers order status: 1 cancelled, 2 traded, 4 transit, 5 rejected, 6 pending, 7 expired */
const STATUS_OF_CODE: Record<number, OrderStatus> = { 1: 'CANCELLED', 2: 'COMPLETE', 4: 'PENDING', 5: 'REJECTED', 6: 'OPEN', 7: 'EXPIRED' }

/** The body of POST /orders/sync */
export function fyersOrderBody(o: PlaceOrderRequest) {
  const limit = o.orderType === 'LIMIT' || o.orderType === 'SL'
  const stop = o.orderType === 'SL' || o.orderType === 'SL-M'
  return {
    symbol: o.instrument.symbol,
    qty: o.quantity,
    type: TYPE_CODE[o.orderType],
    side: o.side === 'BUY' ? 1 : -1,
    // Delivery is CNC for shares; F&O and MCX contracts carry forward as MARGIN (NRML)
    productType: o.product === 'INTRADAY' ? 'INTRADAY' : o.instrument.derivative ? 'MARGIN' : 'CNC',
    limitPrice: limit ? o.price : 0,
    stopPrice: stop ? o.triggerPrice : 0,
    validity: 'DAY',
    disclosedQty: 0,
    offlineOrder: o.amo,
    stopLoss: 0,
    takeProfit: 0,
  }
}

const MONTHS: Record<string, number> = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 }

/** "28-Nov-2026 10:24:12" (India time) → UTC ms; 0 when it can't be read */
export function fyersTimeMs(text: unknown): number {
  const m = String(text ?? '').match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})/)
  if (!m) return 0
  const month = MONTHS[m[2].toUpperCase()]
  if (month === undefined) return 0
  return Date.UTC(+m[3], month, +m[1], +m[4], +m[5], +m[6]) - 19_800_000
}

const num = (v: unknown) => (typeof v === 'number' ? v : parseFloat(String(v ?? ''))) || 0
const yes = (v: unknown) => v === true || String(v).toLowerCase() === 'true'

function productOf(p: unknown): string {
  const s = String(p ?? '').toUpperCase()
  if (s === 'INTRADAY') return 'INTRADAY'
  if (s === 'CNC' || s === 'MARGIN') return 'DELIVERY'
  return s || 'INTRADAY'
}

/** One orderBook row → the app's order */
export function fyersOrder(row: any): BrokerOrder {
  const status = STATUS_OF_CODE[num(row?.status)] ?? 'PENDING'
  const symbol = String(row?.symbol ?? '')
  return {
    id: String(row?.id ?? ''),
    symbol,
    ticker: plainTicker(symbol),
    side: num(row?.side) === -1 ? 'SELL' : 'BUY',
    quantity: num(row?.qty),
    filledQuantity: num(row?.filledQty),
    orderType: TYPE_OF_CODE[num(row?.type)] ?? 'MARKET',
    product: productOf(row?.productType),
    price: num(row?.limitPrice),
    triggerPrice: num(row?.stopPrice),
    averagePrice: num(row?.tradedPrice),
    status,
    message: String(row?.message ?? ''),
    timeMs: fyersTimeMs(row?.orderDateTime),
    amo: yes(row?.offlineOrder),
    cancellable: status === 'OPEN' || status === 'PENDING',
  }
}

export function fyersPosition(row: any): BrokerPosition {
  const symbol = String(row?.symbol ?? '')
  return {
    symbol,
    ticker: plainTicker(symbol),
    product: productOf(row?.productType),
    netQuantity: num(row?.netQty),
    averagePrice: num(row?.netAvg) || num(row?.avgPrice),
    lastPrice: num(row?.ltp),
    pnl: num(row?.pl),
    realizedPnl: num(row?.realized_profit),
    unrealizedPnl: num(row?.unrealized_profit),
  }
}

/** fund_limit rows → available / used / total (equity segment, plus commodity when there is one) */
export function fyersFunds(data: any): BrokerFunds {
  const rows: any[] = Array.isArray(data?.fund_limit) ? data.fund_limit : []
  const amount = (id: number, title: RegExp) => {
    const r = rows.find(x => num(x?.id) === id) ?? rows.find(x => title.test(String(x?.title ?? '')))
    return r ? num(r.equityAmount) + num(r.commodityAmount) : 0
  }
  return {
    available: amount(10, /available balance/i),
    used: amount(2, /utili[sz]ed/i),
    total: amount(1, /total balance/i),
  }
}

/** The words of a Fyers refusal, with what to do about the common ones */
export function fyersRefusal(data: any, httpStatus: number): string {
  const msg = String(data?.message ?? '').trim()
  if (httpStatus === 401 || /token|authenticat|logged out|session/i.test(msg)) {
    return `Fyers login has expired${msg ? ` (${msg})` : ''}. Log in again from Broker Connection.`
  }
  if (/algo orders are not allowed|order placement restricted/i.test(msg)) {
    return `${msg}. Since 1 Apr 2026 (SEBI's algo rules) Fyers takes API orders only from an activated trading app tied to a static IP: get a static IP from your internet provider, enter it in the Fyers API dashboard (fyers.in/web/api-dashboard) and activate the trading app there, then put that app's new App ID and Secret into Broker Connection and log in again. Orders must come from that IP.`
  }
  if (/\bip\b|static ip|whitelist/i.test(msg)) {
    return `${msg} (Fyers checks the IP address API orders come from: see your API app's settings at myapi.fyers.in)`
  }
  return msg || `Fyers refused (HTTP ${httpStatus})`
}

export class FyersTrading implements TradingApi {
  /** SEBI's retail algo rules (1 Apr 2026): Fyers takes no AMO through the API */
  readonly allowsAmo = false

  /** Fyers symbol → its list entry, for the day (the lists change every morning) */
  private instruments = new Map<string, { day: string; inst: TradableInstrument }>()

  constructor(
    private auth: () => { appId: string; token: string },
    private details: (names: string[]) => Promise<Map<string, InstrumentDetails>>,
  ) {}

  private async call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: object, placing = false): Promise<any> {
    const { appId, token } = this.auth()
    if (!token) throw new TradingError('Fyers is not logged in. Log in again from Broker Connection.', 409)
    let res: Response
    try {
      res = await fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `${appId}:${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (err: any) {
      // A placement that got no answer may still have reached Fyers: never retried by itself
      if (placing) throw new TradingError(`No answer from Fyers (${err?.name === 'TimeoutError' ? 'timed out' : err?.message || err}). The order may or may not have been placed: check Orders before trying again.`, 504, true)
      throw new TradingError(`Couldn't reach Fyers: ${err?.message || err}`, 502)
    }
    const data: any = await res.json().catch(() => ({}))
    if (!res.ok || data?.s !== 'ok') throw new TradingError(fyersRefusal(data, res.status), res.status === 401 ? 409 : 422)
    return data
  }

  async tradableInstrument(rec: { ticker: string; exchange?: string; instrumentType?: string; rawSymbol?: string }): Promise<TradableInstrument> {
    const ticker = rec.ticker.trim().toUpperCase()
    const exchange = (rec.exchange || 'NSE').toUpperCase()
    const raw = (rec.rawSymbol || '').trim().toUpperCase()
    if ((rec.instrumentType || '').toUpperCase() === 'INDEX' || raw.endsWith('-INDEX')) {
      throw new TradingError(`${ticker} is an index: an index itself can't be bought or sold. Trade its future instead.`)
    }
    // Exact names only: an order never goes to a guessed contract (the streaming lookup picks the
    // nearest expiry for a bare "-FUT" name, which is right for prices and wrong for orders)
    const candidates: string[] = []
    if (/^(NSE|BSE|MCX):/.test(raw) && !raw.endsWith('-FUT')) candidates.push(raw)
    if (exchange === 'MCX') candidates.push(`MCX:${ticker}`)
    else if (exchange === 'NFO' || exchange === 'BFO' || /FUT$|\d(CE|PE)$/.test(ticker)) candidates.push(`${exchange === 'BFO' ? 'BSE' : 'NSE'}:${ticker}`)
    else if (exchange === 'BSE') candidates.push(`BSE:${ticker}-EQ`)
    else candidates.push(`NSE:${ticker}-EQ`)
    const names = [...new Set(candidates)]

    const day = new Date(Date.now() + 19_800_000).toISOString().slice(0, 10)
    const known = names.map(n => this.instruments.get(n)).find(c => c?.day === day)
    if (known) return known.inst
    const found = await this.details(names)
    for (const name of names) {
      const d = found.get(name)
      const inst: TradableInstrument | null = d ? {
        symbol: name,
        exchange: name.split(':')[0],
        derivative: !!d.expiry || name.startsWith('MCX:'),
        lotSize: Math.max(1, d.lotSize || 1),
        tickSize: d.tickSize > 0 ? d.tickSize : 0.05,
        name: d.name,
        expiry: d.expiry || undefined,
      } : null
      // Only finds are kept: a list downloaded later today may still have it
      if (inst) { this.instruments.set(name, { day, inst }); return inst }
    }
    throw new TradingError(`${ticker} isn't in Fyers' instrument list (looked for ${names.join(', ')}), so nothing was sent. A futures contract may have expired; add the current one.`)
  }

  async placeOrder(o: PlaceOrderRequest): Promise<PlacedOrder> {
    const data = await this.call('POST', '/orders/sync', fyersOrderBody(o), true)
    const orderId = String(data?.id ?? '')
    if (!orderId) throw new TradingError(`Fyers answered without an order number (${data?.message || 'no message'}). Check Orders before trying again.`, 502, true)
    return { orderId, message: String(data?.message ?? 'Order placed') }
  }

  async getOrders(): Promise<BrokerOrder[]> {
    const data = await this.call('GET', '/orders')
    const rows: any[] = Array.isArray(data?.orderBook) ? data.orderBook : []
    return rows.map(fyersOrder).sort((a, b) => b.timeMs - a.timeMs)
  }

  async cancelOrder(orderId: string): Promise<{ message: string }> {
    const data = await this.call('DELETE', '/orders/sync', { id: orderId })
    return { message: String(data?.message ?? 'Cancelled') }
  }

  async getPositions(): Promise<BrokerPosition[]> {
    const data = await this.call('GET', '/positions')
    const rows: any[] = Array.isArray(data?.netPositions) ? data.netPositions : []
    return rows.map(fyersPosition)
  }

  async getFunds(): Promise<BrokerFunds> {
    return fyersFunds(await this.call('GET', '/funds'))
  }
}
