/**
 * The Buy / Sell window's calls (real orders with real money on the user's broker account):
 *   GET  /api/trade/accounts                       broker accounts and whether each can trade now
 *   GET  /api/trade/instrument?brokerId&ticker     the symbol as the broker trades it (lot, tick)
 *   GET  /api/trade/quote?ticker                   last price, change, bid/ask, day range, market open
 *   POST /api/trade/orders                         place { brokerId, ticker, side, quantity, orderType, product, price?, triggerPrice?, amo? }
 *   GET  /api/trade/orders?brokerId                today's orders
 *   GET  /api/trade/history?limit&before           every order DataBridge sent (all days)
 *   POST /api/trade/orders/:id/cancel { brokerId }
 *   GET  /api/trade/positions?brokerId
 *   GET  /api/trade/funds?brokerId
 * Only the app's own pages get here (api/security.ts: no other website, no other host name).
 * Nothing else in the engine places orders: not the AI assistant, not AmiBroker's channel.
 */
import { Router, type Response } from 'express'
import { stmts } from '../../db'
import { brokerManager } from '../../brokers/BrokerManager'
import { BROKERS } from '../../brokers/brokerAuth'
import { quoteOf } from '../../platforms/quotes'
import { TradingError } from '../../trading/types'
import { cancelOrder, instrumentFor, marketOpenFor, placeOrder, tradingFor } from '../../trading/orders'
import { journalList, journalSyncFromBook } from '../../trading/journal'

const router = Router()

/** Broker types whose adapter can trade (known before the account is logged in) */
const TRADING_BROKERS = new Set(['fyers'])
const NO_AMO_BROKERS = new Set(['fyers'])

function fail(res: Response, err: any) {
  if (err instanceof TradingError) return res.status(err.status).json({ error: err.message, unknown: err.unknown || undefined })
  console.error('[Trade] Unexpected error:', err)
  res.status(500).json({ error: err?.message || String(err) })
}

const q = (v: unknown) => (typeof v === 'string' ? v : '')

router.get('/accounts', (_req, res) => {
  try {
    const accounts = (stmts.getBrokers.all() as any[]).map(b => {
      const type = b.broker_type ?? b.brokerType
      const adapter = brokerManager.getAdapter(b.id)
      return {
        id: b.id,
        brokerType: type,
        name: BROKERS[type as keyof typeof BROKERS]?.name || type,
        label: b.label || '',
        loggedIn: !!adapter,
        canTrade: adapter ? !!adapter.trading : TRADING_BROKERS.has(type),
        /** After-market orders through the API (Fyers: no, under SEBI's algo rules) */
        amo: adapter?.trading ? adapter.trading.allowsAmo !== false : !NO_AMO_BROKERS.has(type),
      }
    })
    res.json({ accounts })
  } catch (err) { fail(res, err) }
})

router.get('/instrument', async (req, res) => {
  try {
    res.json(await instrumentFor(q(req.query.brokerId), q(req.query.ticker)))
  } catch (err) { fail(res, err) }
})

router.get('/quote', (req, res) => {
  try {
    const ticker = q(req.query.ticker).trim()
    const rec = (stmts.getSymbols.all() as any[]).find(s => (s.amiBrokerTicker || s.amibroker_ticker) === ticker)
    if (!rec) return res.status(404).json({ error: `${ticker || 'That symbol'} isn't in your symbol list` })
    const quote = quoteOf(ticker)
    const s: any = quote?.status
    res.json({
      ticker,
      exchange: rec.exchange || 'NSE',
      lastPrice: s?.lastPrice || 0,
      prevClose: s?.prevClose || 0,
      change: s?.change || 0,
      changePercent: s?.changePercent || 0,
      open: quote?.open || 0,
      high: quote?.high || 0,
      low: quote?.low || 0,
      bid: s?.bid || 0,
      ask: s?.ask || 0,
      bidQty: s?.bidQty || 0,
      askQty: s?.askQty || 0,
      volume: s?.volume || 0,
      lastTickMs: s?.lastTickUtcMs || 0,
      marketOpen: marketOpenFor(rec.exchange || 'NSE'),
    })
  } catch (err) { fail(res, err) }
})

router.post('/orders', async (req, res) => {
  try {
    res.json(await placeOrder(req.body))
  } catch (err) { fail(res, err) }
})

router.get('/orders', async (req, res) => {
  try {
    const brokerId = q(req.query.brokerId)
    const orders = await tradingFor(brokerId).getOrders()
    journalSyncFromBook(brokerId, orders)
    res.json({ orders })
  } catch (err) { fail(res, err) }
})

/**
 * GET /api/trade/history?limit&before — every order DataBridge sent, newest first, with each
 * one's last known state (today's are read from the logged-in accounts first)
 */
router.get('/history', async (req, res) => {
  try {
    for (const id of brokerManager.getActiveIds()) {
      const trading = brokerManager.getAdapter(id)?.trading
      if (trading) await trading.getOrders().then(o => journalSyncFromBook(id, o)).catch(() => {})
    }
    const limit = Number(req.query.limit) || 200
    const before = Number(req.query.before) || undefined
    res.json({ entries: journalList(limit, before) })
  } catch (err) { fail(res, err) }
})

router.post('/orders/:id/cancel', async (req, res) => {
  try {
    res.json(await cancelOrder(String(req.body?.brokerId ?? ''), req.params.id))
  } catch (err) { fail(res, err) }
})

router.get('/positions', async (req, res) => {
  try {
    res.json({ positions: await tradingFor(q(req.query.brokerId)).getPositions() })
  } catch (err) { fail(res, err) }
})

router.get('/funds', async (req, res) => {
  try {
    res.json(await tradingFor(q(req.query.brokerId)).getFunds())
  } catch (err) { fail(res, err) }
})

export default router
