/**
 * Buy / Sell: the engine's trading calls (apps/server/src/api/routes/trade.ts) and opening the
 * order window. In the desktop app the window is a small window of its own that stays above
 * AmiBroker (src-tauri/src/trade_window.rs); in a plain browser it opens as a dialog.
 */
import { BASE_URL } from '../api/apiClient'
import { isTauri } from './nativeWindow'

export type OrderSide = 'BUY' | 'SELL'
export type OrderType = 'MARKET' | 'LIMIT' | 'SL' | 'SL-M'
export type OrderProduct = 'INTRADAY' | 'DELIVERY'
export type OrderStatus = 'OPEN' | 'PENDING' | 'COMPLETE' | 'CANCELLED' | 'REJECTED' | 'EXPIRED'

export interface TradeAccount {
  id: string
  brokerType: string
  name: string
  label: string
  loggedIn: boolean
  canTrade: boolean
  /** The broker takes after-market orders through its API (false for Fyers); missing: yes */
  amo?: boolean
}

export interface TradableInstrument {
  symbol: string
  exchange: string
  derivative: boolean
  lotSize: number
  tickSize: number
  name?: string
  expiry?: string
}

export interface TradeQuote {
  ticker: string
  exchange: string
  lastPrice: number
  prevClose: number
  change: number
  changePercent: number
  open: number
  high: number
  low: number
  bid: number
  ask: number
  bidQty: number
  askQty: number
  volume: number
  lastTickMs: number
  marketOpen: boolean
}

export interface BrokerOrder {
  id: string
  symbol: string
  ticker: string
  side: OrderSide
  quantity: number
  filledQuantity: number
  orderType: OrderType
  product: string
  price: number
  triggerPrice: number
  averagePrice: number
  status: OrderStatus
  message: string
  timeMs: number
  amo: boolean
  cancellable: boolean
}

export interface BrokerPosition {
  symbol: string
  ticker: string
  product: string
  netQuantity: number
  averagePrice: number
  lastPrice: number
  pnl: number
  realizedPnl: number
  unrealizedPnl: number
}

export interface BrokerFunds { available: number; used: number; total: number }

/** One order DataBridge sent, as kept in its history (all days) */
export interface JournalEntry {
  id: number
  timeMs: number
  brokerId: string
  broker: string
  ticker: string
  symbol: string
  side: OrderSide
  quantity: number
  orderType: OrderType
  product: OrderProduct
  price: number
  triggerPrice: number
  amo: boolean
  orderId: string
  /** SENDING, PLACED (taken, state not read since), REFUSED (turned down at once), UNKNOWN (no answer), or the broker's state */
  status: 'SENDING' | 'PLACED' | 'REFUSED' | 'UNKNOWN' | OrderStatus
  message: string
  filledQuantity: number
  averagePrice: number
  updatedMs: number
}

export interface OrderRequest {
  brokerId: string
  ticker: string
  side: OrderSide
  quantity: number
  orderType: OrderType
  product: OrderProduct
  price?: number
  triggerPrice?: number
  amo?: boolean
}

export interface PlacedOrder { orderId: string; message: string; symbol: string; broker: string }

/** A refused call, in the engine's words; `unknown`: the broker never answered an order */
export class TradeError extends Error {
  status: number
  unknown: boolean
  constructor(message: string, status: number, unknown = false) {
    super(message)
    this.status = status
    this.unknown = unknown
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${BASE_URL}/trade${path}`, { headers: { 'Content-Type': 'application/json' }, ...init })
  } catch (err: any) {
    throw new TradeError(`DataBridge isn't answering (${err?.message || err})`, 0, init?.method === 'POST')
  }
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new TradeError(body?.error || `Request failed (${res.status})`, res.status, !!body?.unknown)
  return body as T
}

const enc = encodeURIComponent

export const tradeApi = {
  accounts: () => call<{ accounts: TradeAccount[] }>('/accounts').then(r => r.accounts),
  instrument: (brokerId: string, ticker: string) => call<TradableInstrument>(`/instrument?brokerId=${enc(brokerId)}&ticker=${enc(ticker)}`),
  quote: (ticker: string) => call<TradeQuote>(`/quote?ticker=${enc(ticker)}`),
  place: (order: OrderRequest) => call<PlacedOrder>('/orders', { method: 'POST', body: JSON.stringify(order) }),
  orders: (brokerId: string) => call<{ orders: BrokerOrder[] }>(`/orders?brokerId=${enc(brokerId)}`).then(r => r.orders),
  cancel: (brokerId: string, orderId: string) => call<{ message: string }>(`/orders/${enc(orderId)}/cancel`, { method: 'POST', body: JSON.stringify({ brokerId }) }),
  positions: (brokerId: string) => call<{ positions: BrokerPosition[] }>(`/positions?brokerId=${enc(brokerId)}`).then(r => r.positions),
  funds: (brokerId: string) => call<BrokerFunds>(`/funds?brokerId=${enc(brokerId)}`),
  history: (limit = 300) => call<{ entries: JournalEntry[] }>(`/history?limit=${limit}`).then(r => r.entries),
}

export interface TradePrefill { side?: OrderSide; ticker?: string | null }

/** The event the order ticket listens for (the window's own, or the in-app dialog's) */
export const TRADE_EVENT = 'databridge:trade'

/** Opens the Buy / Sell window on this side (and symbol), or brings it forward */
export async function openTradeWindow(side: OrderSide, ticker?: string) {
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('open_trade_window', { side, ticker: ticker ?? null })
      return
    } catch {
      // An older shell without the window: the dialog below
    }
  }
  window.dispatchEvent(new CustomEvent<TradePrefill>(TRADE_EVENT, { detail: { side, ticker } }))
}

/** Prices are whole multiples of the tick size: the nearest one (2 decimals for paise) */
export function toTick(value: number, tick: number): number {
  if (!(tick > 0) || !Number.isFinite(value)) return value
  return Math.round(Math.round(value / tick) * tick * 100) / 100
}

export function onTick(value: number, tick: number): boolean {
  if (!(tick > 0)) return true
  return Math.abs(Math.round(value / tick) * tick - value) < 1e-6
}

export const rupees = (v: number, digits = 2) =>
  `₹${v.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
