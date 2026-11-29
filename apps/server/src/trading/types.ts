/**
 * Placing orders with the broker from the app's Buy / Sell window: the words every broker's
 * trading code speaks. A broker adapter that can trade has a `trading` object (TradingApi);
 * apps/server/src/trading/orders.ts checks each order before it goes out.
 */

export type OrderSide = 'BUY' | 'SELL'
export type OrderType = 'MARKET' | 'LIMIT' | 'SL' | 'SL-M'
/** INTRADAY squares off the same day; DELIVERY keeps it (CNC for shares, carry forward / NRML for F&O and MCX) */
export type OrderProduct = 'INTRADAY' | 'DELIVERY'
export type OrderStatus = 'OPEN' | 'PENDING' | 'COMPLETE' | 'CANCELLED' | 'REJECTED' | 'EXPIRED'

/** A tracked symbol as the broker trades it */
export interface TradableInstrument {
  /** The broker's own name for it (Fyers: "NSE:TCS-EQ", "NSE:RELIANCE26DECFUT") */
  symbol: string
  /** NSE, BSE or MCX */
  exchange: string
  /** A futures or options contract: DELIVERY means carry forward, quantities go in whole lots */
  derivative: boolean
  /** Units in one lot (1 for cash shares); quantities are whole multiples of it */
  lotSize: number
  /** Smallest price step: prices are whole multiples of it */
  tickSize: number
  name?: string
  /** YYYY-MM-DD for contracts */
  expiry?: string
}

/** What the app asks the broker for (already checked by orders.ts) */
export interface PlaceOrderRequest {
  instrument: TradableInstrument
  side: OrderSide
  /** Units (shares, or lots × lot size) */
  quantity: number
  orderType: OrderType
  product: OrderProduct
  /** LIMIT and SL; 0 otherwise */
  price: number
  /** SL and SL-M; 0 otherwise */
  triggerPrice: number
  /** After-market order: placed now, sent to the exchange when it opens */
  amo: boolean
}

export interface PlacedOrder {
  orderId: string
  /** The broker's words ("Order Submitted Successfully…") */
  message: string
}

/** One row of the day's order book */
export interface BrokerOrder {
  id: string
  /** The broker's name for the instrument */
  symbol: string
  /** The plain name (TCS, RELIANCE26DECFUT) */
  ticker: string
  side: OrderSide
  quantity: number
  filledQuantity: number
  orderType: OrderType
  /** INTRADAY, DELIVERY, or the broker's own word for other kinds (CO, BO, MTF) */
  product: string
  price: number
  triggerPrice: number
  averagePrice: number
  status: OrderStatus
  /** The broker's note: the reason a rejected order was refused */
  message: string
  /** When it was placed (UTC ms) */
  timeMs: number
  amo: boolean
  /** Still waiting at the exchange or the broker: can be cancelled */
  cancellable: boolean
}

export interface BrokerPosition {
  symbol: string
  ticker: string
  product: string
  /** Bought minus sold today and carried in (negative: short) */
  netQuantity: number
  averagePrice: number
  lastPrice: number
  /** Total profit or loss in rupees, realized and not */
  pnl: number
  realizedPnl: number
  unrealizedPnl: number
}

export interface BrokerFunds {
  /** Money free for new orders */
  available: number
  /** Used by open positions and orders */
  used: number
  total: number
}

/** A broker's trading calls; one per logged-in account (its session's token) */
export interface TradingApi {
  /** false: the broker refuses after-market orders sent through its API (Fyers, under SEBI's algo rules from 1 Apr 2026) */
  readonly allowsAmo?: boolean
  /** The tracked symbol as this broker trades it; throws TradingError when the broker doesn't list it */
  tradableInstrument(symbol: { ticker: string; exchange?: string; instrumentType?: string; rawSymbol?: string }): Promise<TradableInstrument>
  placeOrder(order: PlaceOrderRequest): Promise<PlacedOrder>
  /** Today's orders, newest first */
  getOrders(): Promise<BrokerOrder[]>
  cancelOrder(orderId: string): Promise<{ message: string }>
  getPositions(): Promise<BrokerPosition[]>
  getFunds(): Promise<BrokerFunds>
}

/**
 * An order (or a look at the account) that didn't go through, in words the window shows as is.
 * `unknown`: the broker never answered a placement, so the order may or may not exist.
 */
export class TradingError extends Error {
  constructor(message: string, public status = 400, public unknown = false) {
    super(message)
    this.name = 'TradingError'
  }
}

/** "NSE:TCS-EQ" → "TCS", "NSE:RELIANCE26DECFUT" → "RELIANCE26DECFUT" */
export function plainTicker(brokerSymbol: string): string {
  return brokerSymbol.replace(/^[A-Z]+:/, '').replace(/-(EQ|BE|BZ|SM|ST)$/, '')
}
