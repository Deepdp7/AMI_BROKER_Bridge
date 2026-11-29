/**
 * The order ticket: what it sends for each choice, the checks before sending, the confirmation,
 * and what it shows afterwards. The engine's trading calls are stand-ins: nothing reaches a broker.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'

const h = vi.hoisted(() => ({
  accounts: vi.fn(),
  instrument: vi.fn(),
  quote: vi.fn(),
  place: vi.fn(),
  orders: vi.fn(),
  cancel: vi.fn(),
  positions: vi.fn(),
  funds: vi.fn(),
  history: vi.fn(),
}))
vi.mock('../../lib/trade', async (orig) => {
  const real: any = await orig()
  return { ...real, tradeApi: h }
})
vi.mock('../ui/SymbolLogo', () => ({ default: () => null }))
vi.mock('../ui/BrokerLogo', () => ({ default: () => null }))

import { TradePanel } from './TradePanel'
import { TradeError } from '../../lib/trade'

const EQ = { symbol: 'NSE:TCS-EQ', exchange: 'NSE', derivative: false, lotSize: 1, tickSize: 0.1 }
const FUT = { symbol: 'NSE:RELIANCE26DECFUT', exchange: 'NSE', derivative: true, lotSize: 500, tickSize: 0.1, expiry: '2026-12-29' }
const quote = (over: any = {}) => ({ ticker: 'TCS', exchange: 'NSE', lastPrice: 2572.5, prevClose: 2640.3, change: -67.8, changePercent: -2.57, open: 0, high: 0, low: 0, bid: 2572.4, ask: 2572.6, bidQty: 10, askQty: 20, volume: 0, lastTickMs: 0, marketOpen: true, ...over })

beforeEach(() => {
  localStorage.clear()
  Object.values(h).forEach(f => f.mockReset())
  h.accounts.mockResolvedValue([{ id: 'f1', brokerType: 'fyers', name: 'Fyers', label: 'Fyers', loggedIn: true, canTrade: true }])
  h.instrument.mockImplementation(async (_id: string, t: string) => (t === 'RELIANCE26DECFUT' ? FUT : EQ))
  h.quote.mockImplementation(async (t: string) => quote({ ticker: t }))
  h.place.mockResolvedValue({ orderId: 'ORD1', message: 'Order Submitted', symbol: 'NSE:TCS-EQ', broker: 'Fyers' })
  h.orders.mockResolvedValue([])
  h.positions.mockResolvedValue([])
  h.funds.mockResolvedValue({ available: 50000, used: 0, total: 50000 })
  h.history.mockResolvedValue([])
  vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => [
    { amiBrokerTicker: 'TCS', exchange: 'NSE', instrumentType: 'EQ', brokerId: 'f1' },
    { amiBrokerTicker: 'RELIANCE26DECFUT', exchange: 'NFO', instrumentType: 'FUT', brokerId: 'f1' },
  ] })))
})

const action = () => screen.getByRole('button', { name: /^(Buy|Sell) \d/ })
const ready = async (name: RegExp) => waitFor(() => expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false))

describe('order ticket', () => {
  it('a market buy: confirmation first, then the order number and its status', async () => {
    h.orders.mockResolvedValue([{ id: 'ORD1', symbol: 'NSE:TCS-EQ', ticker: 'TCS', side: 'BUY', quantity: 1, filledQuantity: 1, orderType: 'MARKET', product: 'INTRADAY', price: 0, triggerPrice: 0, averagePrice: 2572.6, status: 'COMPLETE', message: '', timeMs: 0, amo: false, cancellable: false }])
    render(<TradePanel initial={{ side: 'BUY', ticker: 'TCS' }} />)
    await ready(/^Buy 1 TCS$/)
    expect(await screen.findByText('₹50,000')).toBeTruthy()
    fireEvent.click(action())
    const dialog = screen.getByRole('dialog', { name: 'Confirm order' })
    expect(within(dialog).getByText(/A real order on your Fyers account/)).toBeTruthy()
    expect(h.place).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: /confirm buy/i }))
    await waitFor(() => expect(h.place).toHaveBeenCalledWith({ brokerId: 'f1', ticker: 'TCS', side: 'BUY', quantity: 1, orderType: 'MARKET', product: 'INTRADAY', price: undefined, triggerPrice: undefined, amo: false }))
    expect(await screen.findByText('Order #ORD1')).toBeTruthy()
    expect(await screen.findByText('Filled 1 @ 2,572.60')).toBeTruthy()
  })

  it('futures go in whole lots: 2 lots of 500 is 1,000', async () => {
    localStorage.setItem('dbp.pref.trade.confirm', 'false')
    render(<TradePanel initial={{ side: 'SELL', ticker: 'RELIANCE26DECFUT' }} />)
    await ready(/^Sell 1 lot RELIANCE26DECFUT/)
    fireEvent.change(screen.getByLabelText('Lots'), { target: { value: '2' } })
    expect(screen.getByText(/= 1,000 qty/)).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: /Carry \(NRML\)/ }))
    fireEvent.click(action())
    await waitFor(() => expect(h.place).toHaveBeenCalledWith(expect.objectContaining({ ticker: 'RELIANCE26DECFUT', side: 'SELL', quantity: 1000, product: 'DELIVERY' })))
  })

  it('a limit price off the tick size is not sent', async () => {
    render(<TradePanel initial={{ ticker: 'TCS' }} />)
    await ready(/^Buy 1 TCS$/)
    fireEvent.click(screen.getByRole('radio', { name: 'Limit' }))
    expect((screen.getByLabelText('Price') as HTMLInputElement).value).toBe('2572.5')
    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '2572.53' } })
    expect(screen.getByText('In steps of ₹0.10')).toBeTruthy()
    expect((action() as HTMLButtonElement).disabled).toBe(true)
  })

  it('an SL buy with the trigger above the price is not sent', async () => {
    render(<TradePanel initial={{ ticker: 'TCS' }} />)
    await ready(/^Buy 1 TCS$/)
    fireEvent.click(screen.getByRole('radio', { name: 'SL' }))
    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '2500' } })
    fireEvent.change(screen.getByLabelText('Trigger'), { target: { value: '2510' } })
    expect(screen.getByText('For a buy, not above the price')).toBeTruthy()
    expect((action() as HTMLButtonElement).disabled).toBe(true)
  })

  it('market closed: an after-market order, said on the button', async () => {
    localStorage.setItem('dbp.pref.trade.confirm', 'false')
    h.quote.mockImplementation(async (t: string) => quote({ ticker: t, marketOpen: false }))
    render(<TradePanel initial={{ ticker: 'TCS' }} />)
    await ready(/^Buy 1 TCS · AMO$/)
    expect((screen.getByRole('checkbox', { name: /After-market order/ }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(action())
    await waitFor(() => expect(h.place).toHaveBeenCalledWith(expect.objectContaining({ amo: true })))
  })

  it('market closed on a broker that takes no AMO through its API (Fyers): says so, sends nothing', async () => {
    h.accounts.mockResolvedValue([{ id: 'f1', brokerType: 'fyers', name: 'Fyers', label: 'Fyers', loggedIn: true, canTrade: true, amo: false }])
    h.quote.mockImplementation(async (t: string) => quote({ ticker: t, marketOpen: false }))
    const { unmount } = render(<TradePanel initial={{ ticker: 'TCS' }} />)
    expect(await screen.findByText(/Market closed: Fyers takes no AMO through the API, place it 09:15–15:30/)).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: /After-market order/ })).toBeNull()
    expect((action() as HTMLButtonElement).disabled).toBe(true)
    unmount()
    render(<TradePanel mini initial={{ ticker: 'TCS' }} />)
    expect(await screen.findByText(/Market closed: Fyers takes no AMO/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'BUY' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByText('AMO')).toBeNull()
    expect(h.place).not.toHaveBeenCalled()
  })

  it('no answer from the broker: says it may exist, and where to look', async () => {
    localStorage.setItem('dbp.pref.trade.confirm', 'false')
    h.place.mockRejectedValue(new TradeError('No answer from Fyers (timed out). The order may or may not have been placed: check Orders before trying again.', 504, true))
    render(<TradePanel initial={{ ticker: 'TCS' }} />)
    await ready(/^Buy 1 TCS$/)
    fireEvent.click(action())
    expect(await screen.findByText('Not sure it was placed')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Check Orders' })).toBeTruthy()
  })

  it('a refusal says why', async () => {
    localStorage.setItem('dbp.pref.trade.confirm', 'false')
    h.place.mockRejectedValue(new TradeError('Quantity must be a whole number of lots', 400))
    render(<TradePanel initial={{ ticker: 'TCS' }} />)
    await ready(/^Buy 1 TCS$/)
    fireEvent.click(action())
    expect(await screen.findByText('Not placed')).toBeTruthy()
    expect(screen.getByText('Quantity must be a whole number of lots')).toBeTruthy()
  })

  it('F2 sells, F1 buys', async () => {
    render(<TradePanel initial={{ ticker: 'TCS' }} />)
    await ready(/^Buy 1 TCS$/)
    fireEvent.keyDown(window, { key: 'F2' })
    expect(action().textContent).toMatch(/^Sell 1 TCS/)
    fireEvent.keyDown(window, { key: 'F1' })
    expect(action().textContent).toMatch(/^Buy 1 TCS/)
  })

  it('open orders can be cancelled (asked twice)', async () => {
    h.orders.mockResolvedValue([{ id: 'ORD7', symbol: 'NSE:TCS-EQ', ticker: 'TCS', side: 'BUY', quantity: 5, filledQuantity: 0, orderType: 'LIMIT', product: 'INTRADAY', price: 2500, triggerPrice: 0, averagePrice: 0, status: 'OPEN', message: '', timeMs: 0, amo: false, cancellable: true }])
    h.cancel.mockResolvedValue({ message: 'cancelled' })
    render(<TradePanel initial={{ ticker: 'TCS' }} />)
    await ready(/^Buy 1 TCS$/)
    fireEvent.click(screen.getByRole('tab', { name: /Orders/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(h.cancel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Sure? Cancel' }))
    await waitFor(() => expect(h.cancel).toHaveBeenCalledWith('f1', 'ORD7'))
  })

  it('Exit fills the ticket the other way with the whole position (in lots for futures)', async () => {
    h.positions.mockResolvedValue([{ symbol: 'NSE:RELIANCE26DECFUT', ticker: 'RELIANCE26DECFUT', product: 'DELIVERY', netQuantity: 1500, averagePrice: 1300, lastPrice: 1310, pnl: 15000, realizedPnl: 0, unrealizedPnl: 15000 }])
    render(<TradePanel initial={{ ticker: 'TCS' }} />)
    await ready(/^Buy 1 TCS$/)
    fireEvent.click(screen.getByRole('tab', { name: 'Positions' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Exit' }))
    await ready(/^Sell 3 lots RELIANCE26DECFUT/)
    expect(h.place).not.toHaveBeenCalled()
  })

  it('without an account that can trade it says so', async () => {
    h.accounts.mockResolvedValue([{ id: 'k1', brokerType: 'zerodha_kite', name: 'Kite', label: '', loggedIn: true, canTrade: false }])
    render(<TradePanel />)
    expect(await screen.findByText('No broker account that can place orders')).toBeTruthy()
  })
})

describe('opening the ticket', () => {
  it('outside the desktop app Buy / Sell opens it in a dialog, on that side and symbol', async () => {
    const { TradeDialogHost } = await import('./TradeDialogHost')
    const { openTradeWindow } = await import('../../lib/trade')
    render(<TradeDialogHost />)
    expect(screen.queryByRole('dialog', { name: 'Buy / Sell' })).toBeNull()
    await openTradeWindow('SELL', 'TCS')
    expect(await screen.findByRole('dialog', { name: 'Buy / Sell' })).toBeTruthy()
    await ready(/^Sell 1 TCS$/)
  })
})

describe('mini bar', () => {
  it('SELL asks on the same line, then sends a sell', async () => {
    render(<TradePanel mini initial={{ ticker: 'TCS' }} />)
    await waitFor(() => expect((screen.getByRole('button', { name: 'SELL' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'SELL' }))
    const line = screen.getByRole('dialog', { name: 'Confirm order' })
    expect(line.textContent).toMatch(/SELL 1 TCS · MKT · MIS/)
    expect(h.place).not.toHaveBeenCalled()
    fireEvent.click(within(line).getByRole('button', { name: /Confirm/ }))
    await waitFor(() => expect(h.place).toHaveBeenCalledWith(expect.objectContaining({ ticker: 'TCS', side: 'SELL', quantity: 1, orderType: 'MARKET' })))
    expect(await screen.findByText('#ORD1 sent…')).toBeTruthy()
  })

  it('futures in lots; a stop-loss order opens the full ticket', async () => {
    localStorage.setItem('dbp.pref.trade.confirm', 'false')
    const onExpand = vi.fn()
    render(<TradePanel mini onExpand={onExpand} initial={{ ticker: 'RELIANCE26DECFUT' }} />)
    await waitFor(() => expect(screen.getByText('lot')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Lots'), { target: { value: '2' } })
    await waitFor(() => expect((screen.getByRole('button', { name: 'BUY' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'BUY' }))
    await waitFor(() => expect(h.place).toHaveBeenCalledWith(expect.objectContaining({ side: 'BUY', quantity: 1000 })))
    fireEvent.change(screen.getByLabelText('Order type'), { target: { value: 'SL' } })
    expect(onExpand).toHaveBeenCalled()
  })
})

describe('history tab', () => {
  it('lists every order sent by day, refusals with the reason, and filters buys', async () => {
    const base = { brokerId: 'f1', broker: 'Fyers', symbol: 'NSE:TCS-EQ', orderType: 'MARKET', product: 'INTRADAY', price: 0, triggerPrice: 0, amo: true, updatedMs: 0 }
    h.history.mockResolvedValue([
      { ...base, id: 2, timeMs: Date.UTC(2026, 10, 29, 20, 29), ticker: 'TCS', side: 'BUY', quantity: 1, orderId: '', status: 'REFUSED', message: 'Request rejected: Order placement restricted', filledQuantity: 0, averagePrice: 0 },
      { ...base, id: 1, timeMs: Date.UTC(2026, 10, 28, 5, 0), ticker: 'INFY', side: 'SELL', quantity: 4, orderId: 'X9', status: 'COMPLETE', message: '', filledQuantity: 4, averagePrice: 1500 },
    ])
    render(<TradePanel initial={{ ticker: 'TCS' }} />)
    fireEvent.click(screen.getByRole('tab', { name: 'History' }))
    expect(await screen.findByText('Request rejected: Order placement restricted')).toBeTruthy()
    expect(screen.getByText('Refused')).toBeTruthy()
    expect(screen.getByText('Filled')).toBeTruthy()
    expect(screen.getByText('= ₹6,000.00')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: 'Buys' }))
    expect(screen.queryByText('INFY')).toBeNull()
    expect(screen.getAllByText('TCS').length).toBeGreaterThan(0)
  })
})
