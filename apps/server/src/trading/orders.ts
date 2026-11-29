/**
 * Orders from the Buy / Sell window, checked before anything reaches the broker:
 *  - only symbols tracked in Symbol Setup, as the broker lists them exactly (never a guessed contract)
 *  - whole lots for F&O, prices on the tick size, a trigger on the right side of the price
 *  - the same order twice within a moment (a double click) goes once
 * Every order sent and every answer is written to the log (Activity, backend.log).
 */
import { stmts } from '../db'
import { brokerManager } from '../brokers/BrokerManager'
import { BROKERS } from '../brokers/brokerAuth'
import { isMarketSession } from '../market/MarketCalendar'
import { journalPlaced, journalRefused, journalSending } from './journal'
import {
  TradingError,
  type OrderProduct, type OrderSide, type OrderType, type PlacedOrder, type TradableInstrument, type TradingApi,
} from './types'

const SIDES: OrderSide[] = ['BUY', 'SELL']
const TYPES: OrderType[] = ['MARKET', 'LIMIT', 'SL', 'SL-M']
const PRODUCTS: OrderProduct[] = ['INTRADAY', 'DELIVERY']
/** Largest quantity one order may carry (exchanges' freeze limits are far lower; this stops a stray keystroke) */
const MAX_QUANTITY = 1_000_000
/** A second identical order this soon after the first is taken as a double click */
const DUPLICATE_WINDOW_MS = 2_000

export function brokerName(brokerId: string): string {
  const type = (stmts.getBrokerById.get(brokerId) as any)?.broker_type as keyof typeof BROKERS | undefined
  return (type && BROKERS[type]?.name) || 'the broker'
}

/** The logged-in account's trading calls, or why there are none */
export function tradingFor(brokerId: string): TradingApi {
  if (!brokerId || !stmts.getBrokerById.get(brokerId)) throw new TradingError('Choose a broker account', 400)
  const adapter = brokerManager.getAdapter(brokerId)
  if (!adapter) throw new TradingError(`${brokerName(brokerId)} is not logged in. Log in from Broker Connection first.`, 409)
  if (!adapter.trading) throw new TradingError(`Placing orders from DataBridge isn't available for ${brokerName(brokerId)} yet.`, 400)
  return adapter.trading
}

/** A tracked symbol (this account's entry first) as the broker trades it */
export async function instrumentFor(brokerId: string, ticker: string): Promise<TradableInstrument> {
  const name = String(ticker ?? '').trim()
  if (!name) throw new TradingError('Choose a symbol', 400)
  const rows = (stmts.getSymbols.all() as any[]).filter(s => (s.amiBrokerTicker || s.amibroker_ticker) === name)
  const rec = rows.find(s => (s.brokerId || s.broker_id) === brokerId) ?? rows[0]
  if (!rec) throw new TradingError(`${name} isn't in your symbol list. Add it in Symbol Setup first.`, 400)
  return tradingFor(brokerId).tradableInstrument({
    ticker: name,
    exchange: rec.exchange,
    instrumentType: rec.instrumentType || rec.instrument_type,
    rawSymbol: rec.rawSymbol || rec.raw_symbol,
  })
}

/** True when `value` is a whole multiple of `step` (prices in rupees and paise) */
export function onStep(value: number, step: number): boolean {
  if (!(step > 0)) return true
  const n = Math.round(value / step)
  return Math.abs(n * step - value) < 1e-6
}

/** The exchange's session for a broker instrument (F&O follows NSE's hours, MCX its own) */
export function marketOpenFor(exchange: string, nowMs = Date.now()): boolean {
  const ex = exchange.toUpperCase()
  return isMarketSession(nowMs, ex === 'NFO' ? 'NSE' : ex === 'BFO' ? 'BSE' : ex)
}

export interface OrderInput {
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

/** The window's request, checked field by field; throws TradingError with what is wrong */
export function readOrderInput(body: any): OrderInput {
  const side = String(body?.side ?? '').toUpperCase() as OrderSide
  const orderType = String(body?.orderType ?? '').toUpperCase() as OrderType
  const product = String(body?.product ?? '').toUpperCase() as OrderProduct
  const quantity = Number(body?.quantity)
  const price = body?.price === undefined || body?.price === '' ? 0 : Number(body.price)
  const triggerPrice = body?.triggerPrice === undefined || body?.triggerPrice === '' ? 0 : Number(body.triggerPrice)
  if (!SIDES.includes(side)) throw new TradingError('Choose Buy or Sell')
  if (!TYPES.includes(orderType)) throw new TradingError('Choose an order type: Market, Limit, SL or SL-M')
  if (!PRODUCTS.includes(product)) throw new TradingError('Choose Intraday or Delivery')
  if (!Number.isInteger(quantity) || quantity < 1) throw new TradingError('Quantity must be a whole number of at least 1')
  if (quantity > MAX_QUANTITY) throw new TradingError(`Quantity can't be more than ${MAX_QUANTITY.toLocaleString('en-IN')}`)
  if (!Number.isFinite(price) || price < 0) throw new TradingError('Price must be a positive number')
  if (!Number.isFinite(triggerPrice) || triggerPrice < 0) throw new TradingError('Trigger price must be a positive number')
  if (body?.amo !== undefined && typeof body.amo !== 'boolean') throw new TradingError('amo must be true or false')
  return {
    brokerId: String(body?.brokerId ?? ''),
    ticker: String(body?.ticker ?? '').trim(),
    side, quantity, orderType, product, price, triggerPrice,
    amo: body?.amo === true,
  }
}

/** Lot, tick and trigger rules for this instrument; throws TradingError with what is wrong */
export function checkAgainstInstrument(o: OrderInput, inst: TradableInstrument) {
  const money = (v: number) => `₹${v.toLocaleString('en-IN', { maximumFractionDigits: 4 })}`
  if (o.quantity % inst.lotSize !== 0) {
    throw new TradingError(`Quantity must be a whole number of lots: ${inst.lotSize.toLocaleString('en-IN')} per lot (${o.quantity.toLocaleString('en-IN')} isn't)`)
  }
  const needsPrice = o.orderType === 'LIMIT' || o.orderType === 'SL'
  const needsTrigger = o.orderType === 'SL' || o.orderType === 'SL-M'
  if (needsPrice && !(o.price! > 0)) throw new TradingError(`A ${o.orderType} order needs a price`)
  if (needsTrigger && !(o.triggerPrice! > 0)) throw new TradingError(`A ${o.orderType} order needs a trigger price`)
  if (needsPrice && !onStep(o.price!, inst.tickSize)) throw new TradingError(`Price must be in steps of ${money(inst.tickSize)} (tick size)`)
  if (needsTrigger && !onStep(o.triggerPrice!, inst.tickSize)) throw new TradingError(`Trigger price must be in steps of ${money(inst.tickSize)} (tick size)`)
  if (o.orderType === 'SL') {
    // A stop-loss buy fires when the price rises to the trigger and buys up to the limit (and the
    // other way round for a sell): the exchange refuses the trigger on the wrong side
    if (o.side === 'BUY' && o.triggerPrice! > o.price!) throw new TradingError('For an SL buy the trigger price must not be above the price')
    if (o.side === 'SELL' && o.triggerPrice! < o.price!) throw new TradingError('For an SL sell the trigger price must not be below the price')
  }
}

const recent = new Map<string, number>()

/** Sends a checked order to the broker; the answer is the broker's order number */
export async function placeOrder(body: any, nowMs = Date.now()): Promise<PlacedOrder & { symbol: string; broker: string }> {
  const o = readOrderInput(body)
  const trading = tradingFor(o.brokerId)
  const inst = await instrumentFor(o.brokerId, o.ticker)
  checkAgainstInstrument(o, inst)
  if (o.amo && trading.allowsAmo === false) {
    throw new TradingError(`${brokerName(o.brokerId)} doesn't take after-market (AMO) orders through its API (SEBI's algo rules). Place it while the market is open (NSE 09:15–15:30), nothing was sent.`)
  }
  const price = o.orderType === 'LIMIT' || o.orderType === 'SL' ? o.price! : 0
  const triggerPrice = o.orderType === 'SL' || o.orderType === 'SL-M' ? o.triggerPrice! : 0

  for (const [k, at] of recent) if (nowMs - at > DUPLICATE_WINDOW_MS) recent.delete(k)
  const key = JSON.stringify([o.brokerId, inst.symbol, o.side, o.quantity, o.orderType, o.product, price, triggerPrice, o.amo])
  if (recent.has(key)) throw new TradingError('The same order was sent a moment ago. If you really want it twice, wait two seconds and place it again.', 409)
  recent.set(key, nowMs)

  const broker = brokerName(o.brokerId)
  const what = `${o.side} ${o.quantity} ${inst.symbol} ${o.orderType}${price ? ` @ ${price}` : ''}${triggerPrice ? ` trigger ${triggerPrice}` : ''} ${o.product}${o.amo ? ' AMO' : ''}`
  console.log(`[Trade] Sending to ${broker}: ${what}`)
  const journalId = journalSending({
    brokerId: o.brokerId, broker, ticker: o.ticker, symbol: inst.symbol, side: o.side, quantity: o.quantity,
    orderType: o.orderType, product: o.product, price, triggerPrice, amo: !!o.amo,
  }, nowMs)
  try {
    const placed = await trading.placeOrder({ instrument: inst, side: o.side, quantity: o.quantity, orderType: o.orderType, product: o.product, price, triggerPrice, amo: !!o.amo })
    console.log(`[Trade] ${broker} accepted ${what}: order ${placed.orderId}`)
    journalPlaced(journalId, placed.orderId, placed.message)
    return { ...placed, symbol: inst.symbol, broker }
  } catch (err: any) {
    const unknown = err instanceof TradingError && err.unknown
    // A refusal can be tried again at once; an unanswered order must not be
    if (!unknown) recent.delete(key)
    console.warn(`[Trade] ${broker} did not take ${what}: ${err?.message || err}`)
    journalRefused(journalId, String(err?.message || err), unknown)
    throw err
  }
}

export async function cancelOrder(brokerId: string, orderId: string): Promise<{ message: string }> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orderId)) throw new TradingError('Unknown order number')
  const trading = tradingFor(brokerId)
  console.log(`[Trade] Cancelling order ${orderId} at ${brokerName(brokerId)}`)
  const r = await trading.cancelOrder(orderId)
  console.log(`[Trade] Order ${orderId} cancel: ${r.message}`)
  return r
}
