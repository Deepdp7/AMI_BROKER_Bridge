/**
 * The app's own record of every order it sent (the Buy / Sell window's History tab). Brokers
 * only show today's orders; this keeps all of them, also the ones the broker refused outright
 * (with its reason) and the ones it never answered. Each order's later state (filled at what
 * price, rejected, cancelled) is copied in whenever the broker's order book is read.
 */
import { sqlite } from '../db'
import type { BrokerOrder, OrderProduct, OrderSide, OrderType } from './types'

/** SENDING: on its way; PLACED: the broker took it (state not read since); REFUSED: the broker
 *  turned it down at once; UNKNOWN: no answer; then the broker's own states */
export type JournalStatus = 'SENDING' | 'PLACED' | 'REFUSED' | 'UNKNOWN' | BrokerOrder['status']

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
  status: JournalStatus
  message: string
  filledQuantity: number
  averagePrice: number
  updatedMs: number
}

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS trade_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    broker_id TEXT NOT NULL,
    broker TEXT,
    ticker TEXT,
    symbol TEXT,
    side TEXT,
    quantity INTEGER,
    order_type TEXT,
    product TEXT,
    price REAL DEFAULT 0,
    trigger_price REAL DEFAULT 0,
    amo INTEGER DEFAULT 0,
    order_id TEXT DEFAULT '',
    status TEXT,
    message TEXT DEFAULT '',
    filled_quantity INTEGER DEFAULT 0,
    average_price REAL DEFAULT 0,
    updated_ts INTEGER
  );
  CREATE INDEX IF NOT EXISTS trade_journal_ts ON trade_journal (ts);
  CREATE INDEX IF NOT EXISTS trade_journal_order ON trade_journal (broker_id, order_id);
`)

const q = {
  insert: sqlite.prepare(`INSERT INTO trade_journal (ts, broker_id, broker, ticker, symbol, side, quantity, order_type, product, price, trigger_price, amo, status, updated_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SENDING', ?)`),
  placed: sqlite.prepare(`UPDATE trade_journal SET order_id = ?, status = 'PLACED', message = ?, updated_ts = ? WHERE id = ?`),
  refused: sqlite.prepare(`UPDATE trade_journal SET status = ?, message = ?, updated_ts = ? WHERE id = ?`),
  fromBook: sqlite.prepare(`UPDATE trade_journal SET status = ?, message = ?, filled_quantity = ?, average_price = ?, updated_ts = ?
    WHERE broker_id = ? AND order_id = ? AND (status != ? OR filled_quantity != ? OR average_price != ? OR message != ?)`),
  list: sqlite.prepare(`SELECT * FROM trade_journal WHERE ts < ? ORDER BY ts DESC, id DESC LIMIT ?`),
}

export interface NewJournalEntry {
  brokerId: string; broker: string; ticker: string; symbol: string; side: OrderSide; quantity: number
  orderType: OrderType; product: OrderProduct; price: number; triggerPrice: number; amo: boolean
}

/** Written before the order goes out, so even a crash in between leaves a trace */
export function journalSending(e: NewJournalEntry, nowMs = Date.now()): number {
  const r = q.insert.run(nowMs, e.brokerId, e.broker, e.ticker, e.symbol, e.side, e.quantity, e.orderType, e.product, e.price, e.triggerPrice, e.amo ? 1 : 0, nowMs)
  return Number(r.lastInsertRowid)
}

export function journalPlaced(id: number, orderId: string, message: string, nowMs = Date.now()) {
  q.placed.run(orderId, message, nowMs, id)
}

export function journalRefused(id: number, message: string, unknown: boolean, nowMs = Date.now()) {
  q.refused.run(unknown ? 'UNKNOWN' : 'REFUSED', message, nowMs, id)
}

/** The broker's order book: each of our orders takes its current state */
export function journalSyncFromBook(brokerId: string, orders: BrokerOrder[], nowMs = Date.now()) {
  for (const o of orders) {
    if (!o.id) continue
    q.fromBook.run(o.status, o.message, o.filledQuantity, o.averagePrice, nowMs, brokerId, o.id, o.status, o.filledQuantity, o.averagePrice, o.message)
  }
}

/** Newest first; `beforeMs` pages further back */
export function journalList(limit = 200, beforeMs = Number.MAX_SAFE_INTEGER): JournalEntry[] {
  const rows = q.list.all(beforeMs, Math.max(1, Math.min(limit, 1000))) as any[]
  return rows.map(r => ({
    id: Number(r.id),
    timeMs: Number(r.ts),
    brokerId: r.broker_id,
    broker: r.broker || '',
    ticker: r.ticker || '',
    symbol: r.symbol || '',
    side: r.side,
    quantity: Number(r.quantity) || 0,
    orderType: r.order_type,
    product: r.product,
    price: Number(r.price) || 0,
    triggerPrice: Number(r.trigger_price) || 0,
    amo: !!r.amo,
    orderId: r.order_id || '',
    status: r.status,
    message: r.message || '',
    filledQuantity: Number(r.filled_quantity) || 0,
    averagePrice: Number(r.average_price) || 0,
    updatedMs: Number(r.updated_ts) || 0,
  }))
}
