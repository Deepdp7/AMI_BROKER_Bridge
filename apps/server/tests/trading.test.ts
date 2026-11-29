/**
 * Buy / Sell from the app: Fyers' order calls (request and answer shapes), the checks every
 * order passes before it is sent, and the HTTP routes. No real order is ever placed here:
 * Fyers' API is stood in for by a fake `fetch`, and the routes talk to a fake account.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import {
  FyersTrading, fyersOrderBody, fyersOrder, fyersPosition, fyersFunds, fyersTimeMs, fyersRefusal,
} from '../src/brokers/adapters/fyers/fyersTrading'
import { TradingError, type PlaceOrderRequest, type TradableInstrument, type TradingApi } from '../src/trading/types'
import { checkAgainstInstrument, onStep, readOrderInput } from '../src/trading/orders'

const EQ: TradableInstrument = { symbol: 'NSE:TCS-EQ', exchange: 'NSE', derivative: false, lotSize: 1, tickSize: 0.1 }
const FUT: TradableInstrument = { symbol: 'NSE:RELIANCE26DECFUT', exchange: 'NSE', derivative: true, lotSize: 500, tickSize: 0.1 }
const order = (over: Partial<PlaceOrderRequest> = {}): PlaceOrderRequest =>
  ({ instrument: EQ, side: 'BUY', quantity: 10, orderType: 'MARKET', product: 'INTRADAY', price: 0, triggerPrice: 0, amo: false, ...over })

describe('Fyers order request', () => {
  it('market intraday buy of shares', () => {
    expect(fyersOrderBody(order())).toEqual({
      symbol: 'NSE:TCS-EQ', qty: 10, type: 2, side: 1, productType: 'INTRADAY',
      limitPrice: 0, stopPrice: 0, validity: 'DAY', disclosedQty: 0, offlineOrder: false, stopLoss: 0, takeProfit: 0,
    })
  })

  it('order types: limit 1, market 2, SL-M 3, SL 4; prices only where they belong', () => {
    const limit = fyersOrderBody(order({ orderType: 'LIMIT', price: 2500.5, triggerPrice: 9 }))
    expect([limit.type, limit.limitPrice, limit.stopPrice]).toEqual([1, 2500.5, 0])
    const slm = fyersOrderBody(order({ orderType: 'SL-M', price: 9, triggerPrice: 2490 }))
    expect([slm.type, slm.limitPrice, slm.stopPrice]).toEqual([3, 0, 2490])
    const sl = fyersOrderBody(order({ orderType: 'SL', price: 2495, triggerPrice: 2490, side: 'SELL' }))
    expect([sl.type, sl.limitPrice, sl.stopPrice, sl.side]).toEqual([4, 2495, 2490, -1])
  })

  it('delivery is CNC for shares and MARGIN (carry forward) for futures; AMO goes as offlineOrder', () => {
    expect(fyersOrderBody(order({ product: 'DELIVERY' })).productType).toBe('CNC')
    expect(fyersOrderBody(order({ product: 'DELIVERY', instrument: FUT, quantity: 500 })).productType).toBe('MARGIN')
    expect(fyersOrderBody(order({ product: 'INTRADAY', instrument: FUT, quantity: 500 })).productType).toBe('INTRADAY')
    expect(fyersOrderBody(order({ amo: true })).offlineOrder).toBe(true)
  })
})

describe('Fyers answers', () => {
  it('order book rows: status codes, side, type, product, India time', () => {
    const row = { id: '25112800001', symbol: 'NSE:TCS-EQ', qty: 10, filledQty: 0, type: 1, side: -1, productType: 'CNC', limitPrice: 2600, stopPrice: 0, tradedPrice: 0, status: 6, message: '', orderDateTime: '28-Nov-2026 10:24:12', offlineOrder: false }
    expect(fyersOrder(row)).toMatchObject({
      id: '25112800001', ticker: 'TCS', side: 'SELL', orderType: 'LIMIT', product: 'DELIVERY', price: 2600,
      status: 'OPEN', cancellable: true, timeMs: Date.UTC(2026, 10, 28, 4, 54, 12),
    })
    expect(fyersOrder({ ...row, status: 2, tradedPrice: 2599.5, filledQty: 10 })).toMatchObject({ status: 'COMPLETE', cancellable: false, averagePrice: 2599.5, filledQuantity: 10 })
    expect(fyersOrder({ ...row, status: 5, message: 'RMS:Margin Exceeds' })).toMatchObject({ status: 'REJECTED', message: 'RMS:Margin Exceeds', cancellable: false })
    expect(fyersOrder({ ...row, status: 1 }).status).toBe('CANCELLED')
    expect(fyersOrder({ ...row, status: 4 })).toMatchObject({ status: 'PENDING', cancellable: true })
    expect(fyersOrder({ ...row, type: 3, productType: 'MARGIN', offlineOrder: 'True' })).toMatchObject({ orderType: 'SL-M', product: 'DELIVERY', amo: true })
    expect(fyersTimeMs('not a time')).toBe(0)
  })

  it('positions and funds', () => {
    expect(fyersPosition({ symbol: 'NSE:RELIANCE26DECFUT', netQty: -500, netAvg: 1300.5, ltp: 1290, pl: 5250, realized_profit: 0, unrealized_profit: 5250, productType: 'MARGIN' }))
      .toEqual({ symbol: 'NSE:RELIANCE26DECFUT', ticker: 'RELIANCE26DECFUT', product: 'DELIVERY', netQuantity: -500, averagePrice: 1300.5, lastPrice: 1290, pnl: 5250, realizedPnl: 0, unrealizedPnl: 5250 })
    expect(fyersFunds({ fund_limit: [
      { id: 1, title: 'Total Balance', equityAmount: 100000, commodityAmount: 0 },
      { id: 2, title: 'Utilized Amount', equityAmount: 25000, commodityAmount: 0 },
      { id: 10, title: 'Available Balance', equityAmount: 75000, commodityAmount: 500 },
    ] })).toEqual({ available: 75500, used: 25000, total: 100000 })
  })

  it('refusals in plain words: an expired login says where to log in', () => {
    expect(fyersRefusal({ s: 'error', code: -16, message: 'Could not authenticate the user' }, 401)).toMatch(/log in again from Broker Connection/i)
    expect(fyersRefusal({ s: 'error', message: 'Invalid symbol' }, 400)).toBe('Invalid symbol')
    expect(fyersRefusal({}, 503)).toBe('Fyers refused (HTTP 503)')
  })
})

describe('FyersTrading against a stand-in Fyers', () => {
  const fetchMock = vi.fn()
  const details = vi.fn()
  let fyers: FyersTrading
  beforeEach(() => {
    fetchMock.mockReset(); details.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    fyers = new FyersTrading(() => ({ appId: 'APP-100', token: 'TOKEN' }), details)
  })
  afterEach(() => vi.unstubAllGlobals())
  const answer = (body: any, status = 200) => ({ ok: status < 400, status, json: async () => body })

  it('places with POST /api/v3/orders/sync and the appId:token header', async () => {
    fetchMock.mockResolvedValue(answer({ s: 'ok', code: 1101, message: 'Order Submitted Successfully. Your Order Ref. No.808058117761', id: '808058117761' }))
    const r = await fyers.placeOrder(order({ quantity: 3 }))
    expect(r).toEqual({ orderId: '808058117761', message: expect.stringMatching(/Submitted/) })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api-t1.fyers.in/api/v3/orders/sync')
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('APP-100:TOKEN')
    expect(JSON.parse(init.body)).toMatchObject({ symbol: 'NSE:TCS-EQ', qty: 3, side: 1, type: 2 })
  })

  it("a refusal carries Fyers' words; no answer at all says the order may exist", async () => {
    fetchMock.mockResolvedValueOnce(answer({ s: 'error', code: -50, message: 'Invalid quantity' }, 400))
    await expect(fyers.placeOrder(order())).rejects.toMatchObject({ message: 'Invalid quantity', unknown: false })
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))
    await expect(fyers.placeOrder(order())).rejects.toMatchObject({ unknown: true, message: expect.stringMatching(/may or may not have been placed/) })
  })

  it('cancel is DELETE /orders/sync with the id; book, positions and funds are GETs', async () => {
    fetchMock.mockResolvedValue(answer({ s: 'ok', message: 'Successfully cancelled order', orderBook: [], netPositions: [], fund_limit: [] }))
    await fyers.cancelOrder('808058117761')
    expect(fetchMock.mock.calls[0][0]).toBe('https://api-t1.fyers.in/api/v3/orders/sync')
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'DELETE', body: JSON.stringify({ id: '808058117761' }) })
    await fyers.getOrders(); await fyers.getPositions(); await fyers.getFunds()
    expect(fetchMock.mock.calls.slice(1).map(c => [c[0], c[1].method])).toEqual([
      ['https://api-t1.fyers.in/api/v3/orders', 'GET'],
      ['https://api-t1.fyers.in/api/v3/positions', 'GET'],
      ['https://api-t1.fyers.in/api/v3/funds', 'GET'],
    ])
  })

  it('trades only exact names from the list, never a guessed contract or an index', async () => {
    details.mockImplementation(async (names: string[]) => new Map(names.filter(n => n === 'NSE:RELIANCE26DECFUT')
      .map(n => [n, { name: 'RELIANCE 29 Dec 26 FUT', lotSize: 500, tickSize: 0.1, expiry: '2026-12-29' }])))
    // Imported from a CSV: the stored name has no exchange prefix
    expect(await fyers.tradableInstrument({ ticker: 'RELIANCE26DECFUT', exchange: 'NFO', instrumentType: 'FUT', rawSymbol: 'RELIANCE26DECFUT' }))
      .toMatchObject({ symbol: 'NSE:RELIANCE26DECFUT', derivative: true, lotSize: 500, tickSize: 0.1 })
    await expect(fyers.tradableInstrument({ ticker: 'RELIANCE26NOVFUT', exchange: 'NFO' })).rejects.toThrow(/isn't in Fyers' instrument list/)
    await expect(fyers.tradableInstrument({ ticker: 'NIFTY', exchange: 'NSE', instrumentType: 'INDEX', rawSymbol: 'NSE:NIFTY50-INDEX' })).rejects.toThrow(/index/)
    expect(details).toHaveBeenCalledWith(['NSE:RELIANCE26NOVFUT'])
  })

  it('a logged-out account sends nothing', async () => {
    const out = new FyersTrading(() => ({ appId: 'APP-100', token: '' }), details)
    await expect(out.getOrders()).rejects.toThrow(/not logged in/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('checks before an order is sent', () => {
  const input = (over: any = {}) => readOrderInput({ brokerId: 'b', ticker: 'TCS', side: 'BUY', quantity: 1, orderType: 'MARKET', product: 'INTRADAY', ...over })

  it('reads the fields strictly', () => {
    expect(() => input({ side: 'HOLD' })).toThrow(/Buy or Sell/)
    expect(() => input({ quantity: 1.5 })).toThrow(/whole number/)
    expect(() => input({ quantity: 0 })).toThrow(/at least 1/)
    expect(() => input({ quantity: 5_000_000 })).toThrow(/more than/)
    expect(() => input({ orderType: 'ICEBERG' })).toThrow(/order type/)
    expect(() => input({ product: 'MTF' })).toThrow(/Intraday or Delivery/)
    expect(() => input({ price: -1 })).toThrow(/positive/)
    expect(() => input({ amo: 'yes' })).toThrow(/amo/)
    expect(input({ side: 'sell', amo: true })).toMatchObject({ side: 'SELL', amo: true })
  })

  it('lots, tick size and the trigger side', () => {
    const fut = (over: any) => () => checkAgainstInstrument(input({ quantity: 500, ...over }), FUT)
    expect(fut({ quantity: 250 })).toThrow(/whole number of lots: 500 per lot/)
    expect(fut({})).not.toThrow()
    expect(fut({ orderType: 'LIMIT' })).toThrow(/needs a price/)
    expect(fut({ orderType: 'LIMIT', price: 1300.05 })).toThrow(/steps of ₹0.1/)
    expect(fut({ orderType: 'LIMIT', price: 1300.1 })).not.toThrow()
    expect(fut({ orderType: 'SL-M' })).toThrow(/trigger price/)
    expect(fut({ orderType: 'SL', price: 1300, triggerPrice: 1301 })).toThrow(/SL buy/)
    expect(fut({ orderType: 'SL', side: 'SELL', price: 1300, triggerPrice: 1299 })).toThrow(/SL sell/)
    expect(fut({ orderType: 'SL', side: 'SELL', price: 1300, triggerPrice: 1300.5 })).not.toThrow()
    expect(onStep(2572.55, 0.05)).toBe(true)
    expect(onStep(2572.53, 0.05)).toBe(false)
  })
})

describe('/api/trade', () => {
  const placed: any[] = []
  const fake: TradingApi = {
    tradableInstrument: async (rec) => {
      if (rec.ticker === 'RELIANCE26DECFUT') return FUT
      if (rec.ticker === 'TCS') return EQ
      throw new TradingError(`${rec.ticker} isn't in the list`)
    },
    placeOrder: async (o) => { placed.push(o); return { orderId: `ORD${placed.length}`, message: 'Order Submitted' } },
    getOrders: async () => [],
    cancelOrder: async (id) => ({ message: `cancelled ${id}` }),
    getPositions: async () => [],
    getFunds: async () => ({ available: 1000, used: 0, total: 1000 }),
  }
  const app = async () => (await import('../src/app')).app
  const post = async (path: string, body: object) => request(await app()).post(path).set('Host', '127.0.0.1:7890').send(body)

  beforeEach(async () => {
    placed.length = 0
    const db = await import('../src/db')
    const { brokerManager } = await import('../src/brokers/BrokerManager')
    db.stmts.insertBroker.run({ id: 'fyers-trade', broker_type: 'fyers', label: 'Main', status: 'connected', created_at: Date.now() })
    db.stmts.insertBroker.run({ id: 'fyers-out', broker_type: 'fyers', label: 'Other', status: 'disconnected', created_at: Date.now() })
    for (const [ticker, exchange, type] of [['TCS', 'NSE', 'EQ'], ['RELIANCE26DECFUT', 'NFO', 'FUT']]) {
      db.stmts.insertSymbol.run({ broker_id: 'fyers-trade', instrument_id: ticker, amibroker_ticker: ticker, exchange, instrument_type: type, raw_symbol: ticker, created_at: Date.now() })
    }
    ;(brokerManager as any).activeAdapters.set('fyers-trade', { trading: fake })
  })

  const buy = (over: any = {}) => ({ brokerId: 'fyers-trade', ticker: 'TCS', side: 'BUY', quantity: 5, orderType: 'MARKET', product: 'INTRADAY', ...over })

  it('places a checked order and answers with the order number', async () => {
    const res = await post('/api/trade/orders', buy())
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ orderId: 'ORD1', symbol: 'NSE:TCS-EQ', broker: 'Fyers' })
    expect(placed[0]).toMatchObject({ instrument: EQ, side: 'BUY', quantity: 5, orderType: 'MARKET', price: 0, triggerPrice: 0, amo: false })
  })

  it('a double click sends it once', async () => {
    expect((await post('/api/trade/orders', buy({ quantity: 7 }))).status).toBe(200)
    const again = await post('/api/trade/orders', buy({ quantity: 7 }))
    expect(again.status).toBe(409)
    expect(again.body.error).toMatch(/a moment ago/)
    expect(placed).toHaveLength(1)
  })

  it('refuses before sending: not tracked, wrong lot, not logged in, unknown account', async () => {
    expect((await post('/api/trade/orders', buy({ ticker: 'INFY' }))).body.error).toMatch(/isn't in your symbol list/)
    const lot = await post('/api/trade/orders', buy({ ticker: 'RELIANCE26DECFUT', quantity: 100 }))
    expect([lot.status, lot.body.error]).toEqual([400, expect.stringMatching(/500 per lot/)])
    const out = await post('/api/trade/orders', buy({ brokerId: 'fyers-out' }))
    expect([out.status, out.body.error]).toEqual([409, expect.stringMatching(/not logged in/)])
    expect((await post('/api/trade/orders', buy({ brokerId: 'nope' }))).status).toBe(400)
    expect(placed).toHaveLength(0)
  })

  it('accounts say which can trade now', async () => {
    const res = await request(await app()).get('/api/trade/accounts').set('Host', '127.0.0.1:7890')
    const byId = Object.fromEntries(res.body.accounts.map((a: any) => [a.id, a]))
    expect(byId['fyers-trade']).toMatchObject({ name: 'Fyers', loggedIn: true, canTrade: true })
    expect(byId['fyers-out']).toMatchObject({ loggedIn: false, canTrade: true, amo: false })
    expect(byId['fyers-trade'].amo).toBe(true)
  })

  it('no AMO to a broker whose API refuses it (Fyers, SEBI algo rules): nothing is sent', async () => {
    const { brokerManager } = await import('../src/brokers/BrokerManager')
    ;(brokerManager as any).activeAdapters.set('fyers-trade', { trading: { ...fake, allowsAmo: false } })
    const res = await post('/api/trade/orders', buy({ amo: true }))
    expect([res.status, res.body.error]).toEqual([400, expect.stringMatching(/after-market \(AMO\).*nothing was sent/)])
    expect(placed).toHaveLength(0)
    const accounts = await request(await app()).get('/api/trade/accounts').set('Host', '127.0.0.1:7890')
    expect(accounts.body.accounts.find((x: any) => x.id === 'fyers-trade').amo).toBe(false)
    expect(new FyersTrading(() => ({ appId: 'A', token: 'T' }), async () => new Map()).allowsAmo).toBe(false)
  })

  it('the algo-app refusal says how to get order placement switched on', () => {
    const msg = fyersRefusal({ s: 'error', message: 'Request rejected: Order placement restricted. Algo orders are not allowed from this app X-100' }, 400)
    expect(msg).toMatch(/static IP/)
    expect(msg).toMatch(/new App ID and Secret/)
  })

  it('cancel, funds and the instrument go to the account', async () => {
    expect((await post('/api/trade/orders/ORD9/cancel', { brokerId: 'fyers-trade' })).body).toEqual({ message: 'cancelled ORD9' })
    expect((await post('/api/trade/orders/bad%20id/cancel', { brokerId: 'fyers-trade' })).status).toBe(400)
    const funds = await request(await app()).get('/api/trade/funds?brokerId=fyers-trade').set('Host', '127.0.0.1:7890')
    expect(funds.body).toEqual({ available: 1000, used: 0, total: 1000 })
    const inst = await request(await app()).get('/api/trade/instrument?brokerId=fyers-trade&ticker=RELIANCE26DECFUT').set('Host', '127.0.0.1:7890')
    expect(inst.body).toMatchObject({ lotSize: 500, derivative: true })
  })

  it('no other website can place an order', async () => {
    const res = await request(await app()).post('/api/trade/orders').set('Host', '127.0.0.1:7890').set('Origin', 'https://evil.example').send(buy({ quantity: 9 }))
    expect(res.status).toBe(403)
    const noOrigin = await request(await app()).post('/api/trade/orders').set('Host', '127.0.0.1:7890').set('Sec-Fetch-Site', 'cross-site').send(buy({ quantity: 9 }))
    expect(noOrigin.status).toBe(403)
    expect(placed).toHaveLength(0)
  })
})

describe('order history (the journal)', () => {
  let book: any[] = []
  let refuse: TradingError | null = null
  const fake: TradingApi = {
    tradableInstrument: async () => EQ,
    placeOrder: async () => { if (refuse) throw refuse; return { orderId: 'J1', message: 'Order Submitted' } },
    getOrders: async () => book,
    cancelOrder: async () => ({ message: '' }),
    getPositions: async () => [],
    getFunds: async () => ({ available: 0, used: 0, total: 0 }),
  }
  const app = async () => (await import('../src/app')).app
  const send = async (body: object) => request(await app()).post('/api/trade/orders').set('Host', '127.0.0.1:7890').send(body)
  const history = async () => (await request(await app()).get('/api/trade/history').set('Host', '127.0.0.1:7890')).body.entries as any[]

  beforeEach(async () => {
    const db = await import('../src/db')
    const { brokerManager } = await import('../src/brokers/BrokerManager')
    db.stmts.insertBroker.run({ id: 'fyers-journal', broker_type: 'fyers', label: 'J', status: 'connected', created_at: Date.now() })
    db.stmts.insertSymbol.run({ broker_id: 'fyers-journal', instrument_id: 'TCS', amibroker_ticker: 'TCS', exchange: 'NSE', instrument_type: 'EQ', raw_symbol: 'TCS', created_at: Date.now() })
    ;(brokerManager as any).activeAdapters.set('fyers-journal', { trading: fake })
    book = []; refuse = null
  })

  it('keeps every order sent: taken, then its state from the order book', async () => {
    expect((await send({ brokerId: 'fyers-journal', ticker: 'TCS', side: 'BUY', quantity: 11, orderType: 'LIMIT', price: 2500, product: 'DELIVERY', amo: true })).status).toBe(200)
    const placed = (await history()).find(e => e.orderId === 'J1')
    expect(placed).toMatchObject({ ticker: 'TCS', symbol: 'NSE:TCS-EQ', side: 'BUY', quantity: 11, orderType: 'LIMIT', price: 2500, product: 'DELIVERY', amo: true, status: 'PLACED', broker: 'Fyers' })
    book = [fyersOrder({ id: 'J1', symbol: 'NSE:TCS-EQ', qty: 11, filledQty: 11, type: 1, side: 1, productType: 'CNC', limitPrice: 2500, tradedPrice: 2499.5, status: 2, message: '' })]
    expect((await history()).find(e => e.orderId === 'J1')).toMatchObject({ status: 'COMPLETE', filledQuantity: 11, averagePrice: 2499.5 })
  })

  it("a refusal is kept with the broker's reason; no answer is kept as unknown", async () => {
    refuse = new TradingError('Request rejected: Order placement restricted. Algo orders are not allowed from this app', 422)
    expect((await send({ brokerId: 'fyers-journal', ticker: 'TCS', side: 'SELL', quantity: 12, orderType: 'MARKET', product: 'INTRADAY' })).status).toBe(422)
    expect((await history())[0]).toMatchObject({ side: 'SELL', quantity: 12, status: 'REFUSED', message: expect.stringMatching(/Algo orders are not allowed/), orderId: '' })
    refuse = new TradingError('No answer from Fyers', 504, true)
    await send({ brokerId: 'fyers-journal', ticker: 'TCS', side: 'SELL', quantity: 13, orderType: 'MARKET', product: 'INTRADAY' })
    expect((await history())[0]).toMatchObject({ quantity: 13, status: 'UNKNOWN' })
  })
})
