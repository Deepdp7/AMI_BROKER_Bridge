/**
 * The order ticket: buy and sell the symbols in Symbol Setup on the logged-in broker account,
 * with real money. Three tabs:
 *  - Order: side, symbol, product, order type, quantity (whole lots for F&O), price and trigger
 *    on the tick size, AMO while the market is closed, and a confirmation before it goes
 *  - Orders: today's orders from the broker, with their status and Cancel for open ones
 *  - Positions: net positions and P&L, with Exit (fills the ticket the other way; it still asks)
 * The engine checks everything again before sending (apps/server/src/trading/orders.ts).
 * Keys: F1 Buy, F2 Sell, Enter places, Esc backs out of the confirmation.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowDownRight, ArrowUpRight, Check, ChevronDown, Loader, RefreshCw, Search, ShieldAlert, X } from 'lucide-react'
import { BASE_URL } from '../../api/apiClient'
import { usePref } from '../../hooks/usePref'
import SymbolLogo from '../ui/SymbolLogo'
import BrokerLogo from '../ui/BrokerLogo'
import {
  tradeApi, TradeError, TRADE_EVENT, onTick, toTick, rupees,
  type BrokerFunds, type BrokerOrder, type BrokerPosition, type OrderProduct, type OrderSide, type OrderType,
  type TradableInstrument, type TradeAccount, type TradePrefill, type TradeQuote, type JournalEntry,
} from '../../lib/trade'
import { HistoryList } from './HistoryList'
import './trade.css'

interface TrackedSymbol { ticker: string; exchange: string; instrumentType: string; brokerId: string }

type Result =
  | { kind: 'placed'; orderId: string; summary: string; order?: BrokerOrder; watching: boolean }
  | { kind: 'error'; message: string }
  | { kind: 'unknown'; message: string }

const FINAL: BrokerOrder['status'][] = ['COMPLETE', 'REJECTED', 'CANCELLED', 'EXPIRED']
const TYPES: { value: OrderType; label: string; title: string }[] = [
  { value: 'MARKET', label: 'Market', title: 'At the best price available now' },
  { value: 'LIMIT', label: 'Limit', title: 'Only at your price or better' },
  { value: 'SL', label: 'SL', title: 'Stop-loss limit: when the price reaches the trigger, a limit order at your price' },
  { value: 'SL-M', label: 'SL-M', title: 'Stop-loss market: when the price reaches the trigger, a market order' },
]

/** Runs `fn` now and every `ms` while `enabled` (paused while the window is hidden) */
function usePoll(fn: () => void, ms: number, enabled: boolean, deps: unknown[]) {
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    if (!enabled) return
    ref.current()
    const t = setInterval(() => { if (!document.hidden) ref.current() }, ms)
    return () => clearInterval(t)
  }, [enabled, ms, ...deps]) // eslint-disable-line react-hooks/exhaustive-deps
}

const fmtPrice = (v: number) => (v > 0 ? v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—')
const timeOf = (ms: number) => (ms > 0 ? new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }) : '')

function Seg<T extends string>({ value, options, onChange, label, tone }: {
  value: T; onChange: (v: T) => void; label: string; tone?: 'buy' | 'sell'
  options: { value: T; label: ReactNode; title?: string }[]
}) {
  return (
    <div className="tk-seg" role="radiogroup" aria-label={label} data-tone={tone}>
      {options.map(o => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} data-on={o.value === value} title={o.title} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

function StatusChip({ status }: { status: BrokerOrder['status'] }) {
  const text: Record<BrokerOrder['status'], string> = { OPEN: 'Open', PENDING: 'Pending', COMPLETE: 'Filled', CANCELLED: 'Cancelled', REJECTED: 'Rejected', EXPIRED: 'Expired' }
  return <span className="tk-chip" data-status={status}>{text[status]}</span>
}

/** Type to find one of your symbols */
function SymbolPicker({ symbols, value, onChange }: { symbols: TrackedSymbol[]; value: string; onChange: (t: string) => void }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [active, setActive] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const typed = q.trim().toUpperCase()
  const list = useMemo(() => {
    const hits = typed ? symbols.filter(s => s.ticker.toUpperCase().includes(typed)) : symbols
    return [...hits].sort((a, b) => Number(!b.ticker.toUpperCase().startsWith(typed)) - Number(!a.ticker.toUpperCase().startsWith(typed)) || a.ticker.localeCompare(b.ticker)).slice(0, 60)
  }, [symbols, typed])
  useEffect(() => { setActive(0) }, [typed])
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [open])
  const pick = (t?: string) => { if (!t) return; onChange(t); setOpen(false); setQ('') }
  const current = symbols.find(s => s.ticker === value)
  return (
    <div className="tk-picker" ref={box}>
      {open ? (
        <div className="tk-picker-field" data-open>
          <Search size={14} />
          <input
            autoFocus
            value={q}
            onChange={e => setQ(e.target.value)}
            placeholder="Find a symbol…"
            aria-label="Find a symbol"
            spellCheck={false}
            onKeyDown={e => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setActive(a => Math.min(a + 1, list.length - 1)) }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)) }
              else if (e.key === 'Enter') { e.preventDefault(); pick(list[active]?.ticker) }
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); setQ('') }
            }}
          />
        </div>
      ) : (
        <button type="button" className="tk-picker-field" onClick={() => setOpen(true)} aria-label={`Symbol: ${value || 'none'} (change)`}>
          {value ? <SymbolLogo ticker={value} exchange={current?.exchange} size={22} /> : <Search size={14} />}
          <span className="tk-picker-ticker">{value || 'Choose a symbol'}</span>
          {current && <span className="tk-tag">{current.exchange}{current.instrumentType && current.instrumentType !== 'EQ' ? ` · ${current.instrumentType}` : ''}</span>}
          <ChevronDown size={14} style={{ marginLeft: 'auto', opacity: 0.6 }} />
        </button>
      )}
      {open && (
        <div className="tk-picker-list" role="listbox" aria-label="Your symbols">
          {list.length === 0 && <div className="tk-empty-line">{symbols.length ? 'No symbol matches' : 'Add symbols in Symbol Setup first'}</div>}
          {list.map((s, i) => (
            <div
              key={s.ticker}
              role="option"
              aria-selected={i === active}
              data-active={i === active}
              className="tk-picker-item"
              onMouseEnter={() => setActive(i)}
              onMouseDown={e => { e.preventDefault(); pick(s.ticker) }}
            >
              <SymbolLogo ticker={s.ticker} exchange={s.exchange} size={22} />
              <span className="tk-picker-ticker">{s.ticker}</span>
              <span className="tk-tag">{s.exchange}{s.instrumentType && s.instrumentType !== 'EQ' ? ` · ${s.instrumentType}` : ''}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function TradePanel({ initial, mini = false, onExpand, chrome, onDragStart }: {
  initial?: TradePrefill
  /** The one-line bar (the Buy / Sell window's small size) */
  mini?: boolean
  /** Asks the window for the full ticket (mini bar's ▾, an order the bar can't take) */
  onExpand?: () => void
  /** The window's own buttons (pin, minimize, close), drawn in the mini bar */
  chrome?: ReactNode
  /** Drags the window by the mini bar */
  onDragStart?: (e: React.MouseEvent) => void
}) {
  const [accounts, setAccounts] = useState<TradeAccount[] | null>(null)
  const [accountId, setAccountId] = usePref<string>('trade.account', '')
  const [symbols, setSymbols] = useState<TrackedSymbol[]>([])
  const [ticker, setTicker] = usePref<string>('trade.ticker', '')
  const [side, setSide] = useState<OrderSide>(initial?.side === 'SELL' ? 'SELL' : 'BUY')
  const [product, setProduct] = usePref<OrderProduct>('trade.product', 'INTRADAY')
  const [orderType, setOrderType] = usePref<OrderType>('trade.orderType', 'MARKET')
  const [qtyText, setQtyText] = useState('1')
  const [priceText, setPriceText] = useState('')
  const [triggerText, setTriggerText] = useState('')
  /** null: follows the market (AMO while it is closed) */
  const [amoChoice, setAmoChoice] = useState<boolean | null>(null)
  const [confirmEach, setConfirmEach] = usePref<boolean>('trade.confirm', true)
  const [tab, setTab] = useState<'order' | 'orders' | 'positions' | 'history'>('order')
  const [history, setHistory] = useState<JournalEntry[] | null>(null)
  const [historyError, setHistoryError] = useState('')
  const [historySide, setHistorySide] = useState<'ALL' | OrderSide>('ALL')
  /** The symbol as the broker trades it, with the account and symbol it was looked up for */
  const [loaded, setLoaded] = useState<{ accountId: string; ticker: string; inst: TradableInstrument } | null>(null)
  const [instError, setInstError] = useState('')
  const [quote, setQuote] = useState<TradeQuote | null>(null)
  const [funds, setFunds] = useState<BrokerFunds | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [placing, setPlacing] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [orders, setOrders] = useState<BrokerOrder[] | null>(null)
  const [ordersError, setOrdersError] = useState('')
  const [positions, setPositions] = useState<BrokerPosition[] | null>(null)
  const [positionsError, setPositionsError] = useState('')
  const [cancelArmed, setCancelArmed] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState<string | null>(null)
  /** Exit: the position's size, waiting for its symbol's lot size */
  const [pendingUnits, setPendingUnits] = useState<{ ticker: string; units: number } | null>(null)

  // What the window was opened for (also when it was already open)
  useEffect(() => {
    if (initial?.ticker) setTicker(initial.ticker)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onPrefill = (e: Event) => {
      const d = (e as CustomEvent<TradePrefill>).detail || {}
      if (d.side === 'BUY' || d.side === 'SELL') setSide(d.side)
      if (d.ticker) setTicker(d.ticker)
      setTab('order')
      setConfirming(false)
    }
    window.addEventListener(TRADE_EVENT, onPrefill)
    return () => window.removeEventListener(TRADE_EVENT, onPrefill)
  }, [setTicker])

  // Accounts and symbols
  usePoll(() => { tradeApi.accounts().then(setAccounts).catch(() => setAccounts(prev => prev ?? [])) }, 20_000, true, [])
  usePoll(() => {
    fetch(`${BASE_URL}/symbols`).then(r => r.json()).then((rows: any[]) => {
      const seen = new Set<string>()
      setSymbols(rows.map(r => ({ ticker: r.amiBrokerTicker || r.amibroker_ticker, exchange: r.exchange || 'NSE', instrumentType: r.instrumentType || r.instrument_type || 'EQ', brokerId: r.brokerId || r.broker_id }))
        .filter(s => s.ticker && !seen.has(s.ticker) && seen.add(s.ticker)))
    }).catch(() => {})
  }, 30_000, true, [])

  const usable = (accounts || []).filter(a => a.canTrade)
  const account = usable.find(a => a.id === accountId && a.loggedIn) ?? usable.find(a => a.loggedIn) ?? usable.find(a => a.id === accountId) ?? usable[0]
  const live = !!account?.loggedIn
  // Lot and tick of what is on screen only (never the previous symbol's while the new one loads)
  const instrument = loaded && loaded.ticker === ticker && loaded.accountId === account?.id ? loaded.inst : null
  useEffect(() => { if (account && account.id !== accountId) setAccountId(account.id) }, [account?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // A symbol that is no longer listed: the first one instead
  useEffect(() => {
    if (!symbols.length) return
    if (!ticker || !symbols.some(s => s.ticker === ticker)) setTicker(symbols[0].ticker)
  }, [symbols]) // eslint-disable-line react-hooks/exhaustive-deps

  // The symbol as the broker trades it (lot, tick)
  useEffect(() => {
    setLoaded(null); setInstError('')
    if (!account?.loggedIn || !ticker) return
    let stale = false
    tradeApi.instrument(account.id, ticker)
      .then(inst => { if (!stale) setLoaded({ accountId: account.id, ticker, inst }) })
      .catch((e: any) => { if (!stale) setInstError(e?.message || String(e)) })
    return () => { stale = true }
  }, [account?.id, account?.loggedIn, ticker])

  // A new symbol starts from 1 (lot), its own prices and its own market's hours
  useEffect(() => { setQtyText('1'); setPriceText(''); setTriggerText(''); setQuote(null); setAmoChoice(null) }, [ticker])
  useEffect(() => {
    // Only with this symbol's own lot size: an earlier symbol's would make 1,500 shares 1,500 lots
    if (!pendingUnits || !instrument || pendingUnits.ticker !== ticker) return
    const perLot = instrument.derivative && instrument.lotSize > 1 ? instrument.lotSize : 1
    setQtyText(String(Math.max(1, Math.round(pendingUnits.units / perLot))))
    setPendingUnits(null)
  }, [instrument, pendingUnits])

  usePoll(() => {
    if (!ticker) return
    tradeApi.quote(ticker).then(q => setQuote(q.ticker === ticker ? q : null)).catch(() => {})
  }, 1000, !!ticker, [ticker])

  const refreshFunds = useCallback(() => {
    if (!account?.loggedIn) return
    tradeApi.funds(account.id).then(setFunds).catch(() => setFunds(null))
  }, [account?.id, account?.loggedIn])
  usePoll(refreshFunds, 30_000, live, [account?.id])

  const refreshOrders = useCallback(() => {
    if (!account?.loggedIn) return
    tradeApi.orders(account.id).then(o => { setOrders(o); setOrdersError('') }).catch((e: any) => setOrdersError(e?.message || String(e)))
  }, [account?.id, account?.loggedIn])
  const watching = result?.kind === 'placed' && result.watching
  usePoll(refreshOrders, watching ? 1500 : 3000, live && (tab === 'orders' || watching), [account?.id, tab])

  const refreshPositions = useCallback(() => {
    if (!account?.loggedIn) return
    tradeApi.positions(account.id).then(p => { setPositions(p); setPositionsError('') }).catch((e: any) => setPositionsError(e?.message || String(e)))
  }, [account?.id, account?.loggedIn])
  usePoll(refreshPositions, 3000, live && tab === 'positions', [account?.id, tab])

  const refreshHistory = useCallback(() => {
    tradeApi.history().then(h => { setHistory(h); setHistoryError('') }).catch((e: any) => setHistoryError(e?.message || String(e)))
  }, [])
  usePoll(refreshHistory, 5000, tab === 'history', [tab])

  // The order just placed: its status from the order book (filled, rejected and why) for a while
  useEffect(() => {
    if (result?.kind !== 'placed' || !result.watching || !orders) return
    const found = orders.find(o => o.id === result.orderId)
    if (found && found !== result.order) setResult({ ...result, order: found, watching: !FINAL.includes(found.status) })
  }, [orders]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (result?.kind !== 'placed' || !result.watching) return
    const t = setTimeout(() => setResult(r => (r?.kind === 'placed' ? { ...r, watching: false } : r)), 20_000)
    return () => clearTimeout(t)
  }, [result?.kind === 'placed' ? result.orderId : null]) // eslint-disable-line react-hooks/exhaustive-deps

  // ---- The order as typed ----
  const lot = instrument?.lotSize ?? 1
  const tick = instrument?.tickSize ?? 0.05
  const lotsMode = !!instrument?.derivative && lot > 1
  const qtyNum = Number(qtyText)
  const units = lotsMode ? qtyNum * lot : qtyNum
  const needsPrice = orderType === 'LIMIT' || orderType === 'SL'
  const needsTrigger = orderType === 'SL' || orderType === 'SL-M'
  const price = Number(priceText)
  const trigger = Number(triggerText)
  const marketClosed = quote ? !quote.marketOpen : false
  // Fyers takes no AMO through its API (SEBI's algo rules): while the market is closed it can't take an order at all
  const noAmo = account?.amo === false
  const closedNoAmo = noAmo && marketClosed
  const closedWords = `Market closed: ${account?.name ?? 'the broker'} takes no AMO through the API, place it 09:15–15:30`
  const amo = noAmo ? false : amoChoice ?? marketClosed
  const ltp = quote?.lastPrice || 0

  const qtyError = !qtyText.trim() ? 'Enter a quantity' : !Number.isInteger(qtyNum) || qtyNum < 1 ? 'A whole number, at least 1' : ''
  const priceError = !needsPrice ? '' : !(price > 0) ? 'Enter a price' : !onTick(price, tick) ? `In steps of ${rupees(tick)}` : ''
  let triggerError = !needsTrigger ? '' : !(trigger > 0) ? 'Enter a trigger price' : !onTick(trigger, tick) ? `In steps of ${rupees(tick)}` : ''
  if (!triggerError && orderType === 'SL' && price > 0) {
    if (side === 'BUY' && trigger > price) triggerError = 'For a buy, not above the price'
    if (side === 'SELL' && trigger < price) triggerError = 'For a sell, not below the price'
  }
  const basis = needsPrice ? price : orderType === 'SL-M' ? trigger : (side === 'BUY' ? quote?.ask : quote?.bid) || ltp
  const value = units > 0 && basis > 0 ? units * basis : 0
  const ready = live && !!instrument && !closedNoAmo && !qtyError && !priceError && !triggerError && !placing
  const sideWord = side === 'BUY' ? 'Buy' : 'Sell'
  const qtyWords = lotsMode ? `${qtyNum || 0} lot${qtyNum === 1 ? '' : 's'}` : `${(qtyNum || 0).toLocaleString('en-IN')}`
  const orderWords = `${sideWord} ${qtyWords} ${ticker}${lotsMode && units > 0 ? ` (${units.toLocaleString('en-IN')} qty)` : ''}`

  const setType = (t: OrderType) => {
    setOrderType(t)
    // A trigger price needs the full ticket
    if (mini && (t === 'SL' || t === 'SL-M')) onExpand?.()
    const ref = toTick(ltp, tick)
    if ((t === 'LIMIT' || t === 'SL') && !priceText && ref > 0) setPriceText(String(ref))
    if ((t === 'SL' || t === 'SL-M') && !triggerText && ref > 0) setTriggerText(String(ref))
  }

  const place = async (s: OrderSide = side) => {
    if (!account || !ready) return
    setPlacing(true)
    const words = `${s === 'BUY' ? 'Buy' : 'Sell'} ${qtyWords} ${ticker}${lotsMode && units > 0 ? ` (${units.toLocaleString('en-IN')} qty)` : ''}`
    try {
      const r = await tradeApi.place({
        brokerId: account.id, ticker, side: s, quantity: units, orderType, product,
        price: needsPrice ? price : undefined,
        triggerPrice: needsTrigger ? trigger : undefined,
        amo,
      })
      setResult({ kind: 'placed', orderId: r.orderId, summary: `${words} · ${orderType}${needsPrice ? ` @ ${fmtPrice(price)}` : ''}${amo ? ' · AMO' : ''}`, watching: true })
      setTimeout(refreshFunds, 1500)
    } catch (e: any) {
      setResult(e instanceof TradeError && e.unknown ? { kind: 'unknown', message: e.message } : { kind: 'error', message: e?.message || String(e) })
    } finally {
      setPlacing(false)
      setConfirming(false)
    }
  }

  const submit = (s: OrderSide = side) => {
    if (!ready) return
    setSide(s)
    setResult(null)
    if (confirmEach) setConfirming(true)
    else void place(s)
  }
  const submitRef = useRef(submit)
  submitRef.current = submit

  // F1 Buy, F2 Sell; Esc backs out of the confirmation
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // In the bar F1 / F2 are its Buy / Sell buttons; in the ticket they pick the side
      if (e.key === 'F1') { e.preventDefault(); if (mini) submitRef.current('BUY'); else { setSide('BUY'); setTab('order') } }
      else if (e.key === 'F2') { e.preventDefault(); if (mini) submitRef.current('SELL'); else { setSide('SELL'); setTab('order') } }
      else if (e.key === 'Escape' && confirming) { e.preventDefault(); setConfirming(false) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirming, mini])

  const exitPosition = (p: BrokerPosition) => {
    const t = symbols.find(s => s.ticker === p.ticker)?.ticker
    if (!t) { setResult({ kind: 'error', message: `${p.ticker} isn't in your symbol list: add it in Symbol Setup to exit it here.` }); setTab('order'); return }
    setTicker(t)
    setSide(p.netQuantity > 0 ? 'SELL' : 'BUY')
    setProduct(p.product === 'DELIVERY' ? 'DELIVERY' : 'INTRADAY')
    setOrderType('MARKET')
    setResult(null)
    setTab('order')
    // The whole position; turned into lots once the symbol's lot size is known
    setPendingUnits({ ticker: t, units: Math.abs(p.netQuantity) })
  }

  const cancel = async (o: BrokerOrder) => {
    if (!account) return
    if (cancelArmed !== o.id) { setCancelArmed(o.id); setTimeout(() => setCancelArmed(a => (a === o.id ? null : a)), 3000); return }
    setCancelArmed(null)
    setCancelling(o.id)
    try { await tradeApi.cancel(account.id, o.id); refreshOrders() }
    catch (e: any) { setOrdersError(e?.message || String(e)) }
    finally { setCancelling(null) }
  }

  // ---- Drawing ----
  const openOrders = (orders || []).filter(o => o.cancellable).length
  const totalPnl = (positions || []).reduce((n, p) => n + p.pnl, 0)

  if (mini) {
    return (
      <MiniBar
        symbols={symbols} ticker={ticker} onTicker={setTicker} quote={quote} ltp={ltp} amo={amo}
        live={live} accountName={account?.name} lotsMode={lotsMode} lot={lot} units={units}
        qtyText={qtyText} setQtyText={setQtyText} qtyError={qtyError}
        orderType={orderType} setType={setType} priceText={priceText} setPriceText={setPriceText} priceError={priceError} tick={tick}
        product={product} setProduct={setProduct} derivative={!!instrument?.derivative}
        ready={ready} placing={placing} confirming={confirming} side={side} value={value}
        qtyWords={qtyWords} onSubmit={submit} onConfirm={() => void place()} onBack={() => setConfirming(false)}
        result={result} problem={!accounts ? '' : !usable.length ? 'No account that can trade' : !live ? `${account?.name ?? 'Broker'} not logged in` : instError || (closedNoAmo && !result ? closedWords : '')}
        onExpand={onExpand} chrome={chrome} onDragStart={onDragStart}
      />
    )
  }

  if (accounts && !usable.length) {
    return (
      <div className="tk tk-empty">
        <ShieldAlert size={28} />
        <div className="tk-empty-title">No broker account that can place orders</div>
        <div>Placing orders from DataBridge works with Fyers for now. Add your Fyers account in Broker Connection.</div>
      </div>
    )
  }

  return (
    <div className="tk" data-side={side}>
      {/* Account */}
      <div className="tk-account">
        {account ? <BrokerLogo brokerType={account.brokerType} size={20} /> : <Loader size={14} className="animate-spin" />}
        <div className="tk-account-name">
          {usable.length > 1 ? (
            <select aria-label="Broker account" value={account?.id} onChange={e => setAccountId(e.target.value)}>
              {usable.map(a => <option key={a.id} value={a.id}>{a.name}{a.label && a.label !== a.name ? ` · ${a.label}` : ''}</option>)}
            </select>
          ) : <span>{account ? `${account.name}${account.label && account.label !== account.name ? ` · ${account.label}` : ''}` : 'Loading…'}</span>}
        </div>
        <span className="tk-live" data-on={live}>{live ? 'Live' : 'Not logged in'}</span>
        {live && funds && <span className="tk-funds" title={`Used ${rupees(funds.used)} · Total ${rupees(funds.total)}`}>Avail. <b>{rupees(funds.available, 0)}</b></span>}
      </div>

      <div className="tk-tabs" role="tablist" aria-label="Trading">
        {([['order', 'Order'], ['orders', `Orders${openOrders ? ` (${openOrders})` : ''}`], ['positions', 'Positions'], ['history', 'History']] as const).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} data-on={tab === id} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>

      {!live && account && (
        <div className="tk-note tk-note--warn">{account.name} is not logged in. Log in from Broker Connection to place orders.</div>
      )}

      {tab === 'order' && (
        <form className="tk-body" onSubmit={e => { e.preventDefault(); submit(side) }}>
          <Seg label="Buy or sell" value={side} onChange={setSide} tone={side === 'BUY' ? 'buy' : 'sell'} options={[
            { value: 'BUY', label: <><ArrowUpRight size={15} /> Buy</>, title: 'Buy (F1)' },
            { value: 'SELL', label: <><ArrowDownRight size={15} /> Sell</>, title: 'Sell (F2)' },
          ]} />

          <SymbolPicker symbols={symbols} value={ticker} onChange={setTicker} />

          <div className="tk-quote" aria-live="polite">
            <div className="tk-ltp">
              <span className="tk-ltp-price">{ltp > 0 ? fmtPrice(ltp) : '—'}</span>
              {quote && ltp > 0 && quote.changePercent !== 0 && (
                <span className="tk-ltp-change" data-up={quote.change >= 0}>{quote.change >= 0 ? '+' : ''}{quote.change.toFixed(2)} ({quote.changePercent >= 0 ? '+' : ''}{quote.changePercent.toFixed(2)}%)</span>
              )}
              {quote && <span className="tk-market" data-open={quote.marketOpen}>{quote.marketOpen ? 'Market open' : 'Market closed'}</span>}
            </div>
            {quote && (quote.bid > 0 || quote.ask > 0) && (
              <div className="tk-depth">
                <span>Bid <b className="tk-bid">{fmtPrice(quote.bid)}</b>{quote.bidQty ? <i> × {quote.bidQty.toLocaleString('en-IN')}</i> : null}</span>
                <span>Ask <b className="tk-ask">{fmtPrice(quote.ask)}</b>{quote.askQty ? <i> × {quote.askQty.toLocaleString('en-IN')}</i> : null}</span>
                {quote.high > 0 && <span>H/L <b>{fmtPrice(quote.high)}</b> / <b>{fmtPrice(quote.low)}</b></span>}
              </div>
            )}
            {instrument && (
              <div className="tk-inst">
                {instrument.symbol}{instrument.lotSize > 1 ? ` · lot ${instrument.lotSize.toLocaleString('en-IN')}` : ''} · tick {rupees(instrument.tickSize)}{instrument.expiry ? ` · expiry ${instrument.expiry}` : ''}
              </div>
            )}
            {instError && <div className="tk-field-error">{instError}</div>}
          </div>

          <div className="tk-row">
            <label className="tk-label">Product</label>
            <Seg label="Product" value={product} onChange={setProduct} options={[
              { value: 'INTRADAY', label: 'Intraday', title: 'Squared off the same day (MIS)' },
              { value: 'DELIVERY', label: instrument?.derivative ? 'Carry (NRML)' : 'Delivery (CNC)', title: instrument?.derivative ? 'Kept overnight until expiry or until you exit' : 'Taken into your demat account' },
            ]} />
          </div>

          <div className="tk-row">
            <label className="tk-label">Type</label>
            <Seg label="Order type" value={orderType} onChange={setType} options={TYPES} />
          </div>

          <div className="tk-grid">
            <div className="tk-field">
              <label htmlFor="tk-qty">{lotsMode ? 'Lots' : 'Quantity'}</label>
              <div className="tk-stepper">
                <button type="button" aria-label="Less" onClick={() => setQtyText(String(Math.max(1, (Number.isInteger(qtyNum) ? qtyNum : 1) - 1)))}>−</button>
                <input id="tk-qty" inputMode="numeric" value={qtyText} onChange={e => setQtyText(e.target.value.replace(/[^\d]/g, ''))} aria-invalid={!!qtyError} />
                <button type="button" aria-label="More" onClick={() => setQtyText(String((Number.isInteger(qtyNum) && qtyNum > 0 ? qtyNum : 0) + 1))}>+</button>
              </div>
              <div className={qtyError ? 'tk-field-error' : 'tk-field-hint'}>{qtyError || (lotsMode ? `= ${units > 0 ? units.toLocaleString('en-IN') : 0} qty (${lot.toLocaleString('en-IN')} a lot)` : ' ')}</div>
            </div>
            {needsPrice && (
              <div className="tk-field">
                <label htmlFor="tk-price">Price</label>
                <div className="tk-input-with">
                  <input id="tk-price" inputMode="decimal" value={priceText} onChange={e => setPriceText(e.target.value.replace(/[^\d.]/g, ''))} onBlur={() => price > 0 && setPriceText(String(toTick(price, tick)))} aria-invalid={!!priceError} />
                  {ltp > 0 && <button type="button" title="Last price" onClick={() => setPriceText(String(toTick(ltp, tick)))}>LTP</button>}
                </div>
                <div className={priceError ? 'tk-field-error' : 'tk-field-hint'}>{priceError || ' '}</div>
              </div>
            )}
            {needsTrigger && (
              <div className="tk-field">
                <label htmlFor="tk-trigger">Trigger</label>
                <div className="tk-input-with">
                  <input id="tk-trigger" inputMode="decimal" value={triggerText} onChange={e => setTriggerText(e.target.value.replace(/[^\d.]/g, ''))} onBlur={() => trigger > 0 && setTriggerText(String(toTick(trigger, tick)))} aria-invalid={!!triggerError} />
                </div>
                <div className={triggerError ? 'tk-field-error' : 'tk-field-hint'}>{triggerError || ' '}</div>
              </div>
            )}
          </div>

          {closedNoAmo && <div className="tk-note tk-note--bad">{closedWords}.</div>}

          {!noAmo && (marketClosed || amoChoice) && (
            <label className="tk-amo">
              <input type="checkbox" checked={amo} onChange={e => setAmoChoice(e.target.checked)} />
              <span>
                <b>After-market order (AMO)</b>
                <span>{marketClosed ? (amo ? 'The market is closed: the order goes to the exchange when it opens.' : 'The market is closed: without AMO the broker will refuse it.') : 'Only while the market is closed.'}</span>
              </span>
            </label>
          )}

          <div className="tk-summary">
            <span>Approx. value <b>{value > 0 ? rupees(value) : '—'}</b></span>
            {funds && <span>Available <b>{rupees(funds.available)}</b></span>}
          </div>

          {result && <ResultCard result={result} onShowOrders={() => setTab('orders')} onClose={() => setResult(null)} />}

          <button type="submit" className="tk-action" data-side={side} disabled={!ready}>
            {placing ? <Loader size={16} className="animate-spin" /> : side === 'BUY' ? <ArrowUpRight size={17} /> : <ArrowDownRight size={17} />}
            {placing ? 'Placing…' : `${orderWords}${amo ? ' · AMO' : ''}`}
          </button>

          <div className="tk-footer">
            <label><input type="checkbox" checked={confirmEach} onChange={e => setConfirmEach(e.target.checked)} /> Confirm before placing</label>
            <span><span className="kbd">F1</span> Buy <span className="kbd">F2</span> Sell</span>
          </div>
        </form>
      )}

      {tab === 'orders' && (
        <div className="tk-body tk-list">
          <div className="tk-list-head">
            <span>Today's orders</span>
            <button type="button" className="tk-icon" onClick={refreshOrders} aria-label="Refresh orders"><RefreshCw size={13} /></button>
          </div>
          {ordersError && <div className="tk-note tk-note--bad">{ordersError}</div>}
          {orders === null && !ordersError && <div className="tk-empty-line"><Loader size={13} className="animate-spin" /> Loading…</div>}
          {orders?.length === 0 && <div className="tk-empty-line">No orders today</div>}
          {orders?.map(o => (
            <div key={o.id} className="tk-order" data-status={o.status}>
              <div className="tk-order-top">
                <span className="tk-side" data-side={o.side}>{o.side}</span>
                <b>{o.ticker}</b>
                <span className="tk-muted">{o.orderType}{o.amo ? ' · AMO' : ''} · {o.product === 'DELIVERY' ? 'CNC/NRML' : o.product}</span>
                <StatusChip status={o.status} />
              </div>
              <div className="tk-order-mid">
                <span>{o.filledQuantity.toLocaleString('en-IN')}/{o.quantity.toLocaleString('en-IN')}</span>
                <span>{o.averagePrice > 0 ? `avg ${fmtPrice(o.averagePrice)}` : o.price > 0 ? `@ ${fmtPrice(o.price)}` : 'market'}{o.triggerPrice > 0 ? ` · trg ${fmtPrice(o.triggerPrice)}` : ''}</span>
                <span className="tk-muted">{timeOf(o.timeMs)}</span>
                {o.cancellable && (
                  <button type="button" className="tk-cancel" data-armed={cancelArmed === o.id} disabled={cancelling === o.id} onClick={() => cancel(o)}>
                    {cancelling === o.id ? <Loader size={12} className="animate-spin" /> : cancelArmed === o.id ? 'Sure? Cancel' : 'Cancel'}
                  </button>
                )}
              </div>
              {o.message && (o.status === 'REJECTED' || o.status === 'CANCELLED') && <div className="tk-order-msg">{o.message}</div>}
              <div className="tk-order-id">#{o.id}</div>
            </div>
          ))}
        </div>
      )}

      {tab === 'positions' && (
        <div className="tk-body tk-list">
          <div className="tk-list-head">
            <span>Positions {positions && positions.length > 0 && <b className="tk-pnl" data-up={totalPnl >= 0}>{totalPnl >= 0 ? '+' : ''}{rupees(totalPnl)}</b>}</span>
            <button type="button" className="tk-icon" onClick={refreshPositions} aria-label="Refresh positions"><RefreshCw size={13} /></button>
          </div>
          {positionsError && <div className="tk-note tk-note--bad">{positionsError}</div>}
          {positions === null && !positionsError && <div className="tk-empty-line"><Loader size={13} className="animate-spin" /> Loading…</div>}
          {positions?.length === 0 && <div className="tk-empty-line">No positions</div>}
          {positions?.map(p => (
            <div key={`${p.symbol}:${p.product}`} className="tk-order" data-closed={p.netQuantity === 0}>
              <div className="tk-order-top">
                <b>{p.ticker}</b>
                <span className="tk-muted">{p.product === 'DELIVERY' ? 'CNC/NRML' : p.product}</span>
                <span className="tk-pnl" data-up={p.pnl >= 0}>{p.pnl >= 0 ? '+' : ''}{rupees(p.pnl)}</span>
              </div>
              <div className="tk-order-mid">
                <span className="tk-qty" data-short={p.netQuantity < 0}>{p.netQuantity > 0 ? '+' : ''}{p.netQuantity.toLocaleString('en-IN')}</span>
                <span>avg {fmtPrice(p.averagePrice)}</span>
                <span>LTP {fmtPrice(p.lastPrice)}</span>
                {p.netQuantity !== 0 && <button type="button" className="tk-cancel" onClick={() => exitPosition(p)} title="Fill the ticket to close this position (you still confirm it)">Exit</button>}
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === 'history' && (
        <HistoryList entries={history} error={historyError} side={historySide} onSide={setHistorySide} onRefresh={refreshHistory} />
      )}

      {confirming && (
        <div className="tk-confirm" role="dialog" aria-label="Confirm order">
          <div className="tk-confirm-card" data-side={side}>
            <div className="tk-confirm-title">{sideWord} {ticker}</div>
            <dl>
              <dt>Quantity</dt><dd>{lotsMode ? `${qtyNum} lot${qtyNum === 1 ? '' : 's'} · ${units.toLocaleString('en-IN')} qty` : units.toLocaleString('en-IN')}</dd>
              <dt>Order</dt><dd>{TYPES.find(t => t.value === orderType)?.label}{needsPrice ? ` @ ${fmtPrice(price)}` : ''}{needsTrigger ? ` · trigger ${fmtPrice(trigger)}` : ''}</dd>
              <dt>Product</dt><dd>{product === 'INTRADAY' ? 'Intraday' : instrument?.derivative ? 'Carry forward (NRML)' : 'Delivery (CNC)'}</dd>
              {amo && <><dt>When</dt><dd>After-market order: at the next open</dd></>}
              <dt>Instrument</dt><dd>{instrument?.symbol}</dd>
              <dt>Account</dt><dd>{account?.name}{account?.label && account.label !== account.name ? ` · ${account.label}` : ''}</dd>
              <dt>Approx. value</dt><dd>{value > 0 ? rupees(value) : '—'}</dd>
            </dl>
            <div className="tk-confirm-warn"><ShieldAlert size={14} /> A real order on your {account?.name} account.</div>
            <div className="tk-confirm-actions">
              <button type="button" className="tk-back" onClick={() => setConfirming(false)}>Back</button>
              <button type="button" className="tk-action" data-side={side} onClick={() => void place()} disabled={placing} autoFocus>
                {placing ? <Loader size={15} className="animate-spin" /> : <Check size={15} />} {placing ? 'Placing…' : `Confirm ${sideWord.toLowerCase()}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function ResultCard({ result, onShowOrders, onClose }: { result: Result; onShowOrders: () => void; onClose: () => void }) {
  if (result.kind === 'error') {
    return (
      <div className="tk-result" data-tone="bad" role="alert">
        <X size={15} />
        <div><b>Not placed</b><span>{result.message}</span></div>
        <button type="button" className="tk-icon" onClick={onClose} aria-label="Dismiss"><X size={12} /></button>
      </div>
    )
  }
  if (result.kind === 'unknown') {
    return (
      <div className="tk-result" data-tone="warn" role="alert">
        <ShieldAlert size={15} />
        <div><b>Not sure it was placed</b><span>{result.message}</span><button type="button" className="tk-link" onClick={onShowOrders}>Check Orders</button></div>
      </div>
    )
  }
  const o = result.order
  const tone = !o ? 'info' : o.status === 'REJECTED' ? 'bad' : o.status === 'COMPLETE' ? 'good' : o.status === 'CANCELLED' || o.status === 'EXPIRED' ? 'muted' : 'info'
  const line = !o ? 'Sent to the broker: waiting for its status…'
    : o.status === 'COMPLETE' ? `Filled ${o.filledQuantity.toLocaleString('en-IN')} @ ${fmtPrice(o.averagePrice)}`
    : o.status === 'REJECTED' ? `Rejected: ${o.message || 'no reason given'}`
    : o.status === 'OPEN' ? (o.amo ? 'AMO accepted: it goes to the exchange at the next open' : `Open at the exchange${o.filledQuantity ? ` (${o.filledQuantity} filled)` : ''}`)
    : o.status === 'PENDING' ? 'With the broker, on its way to the exchange…'
    : o.status === 'CANCELLED' ? 'Cancelled' : 'Expired'
  return (
    <div className="tk-result" data-tone={tone} role="status">
      {o?.status === 'COMPLETE' ? <Check size={15} /> : o?.status === 'REJECTED' ? <X size={15} /> : result.watching ? <Loader size={15} className="animate-spin" /> : <Check size={15} />}
      <div>
        <b>{result.summary}</b>
        <span>{line}</span>
        <span className="tk-muted">Order #{result.orderId}</span>
      </div>
      <button type="button" className="tk-icon" onClick={onClose} aria-label="Dismiss"><X size={12} /></button>
    </div>
  )
}

/** One line about an order's outcome, for the mini bar */
function resultLine(result: Result): { tone: string; text: string } {
  if (result.kind === 'error') return { tone: 'bad', text: `Not placed: ${result.message}` }
  if (result.kind === 'unknown') return { tone: 'warn', text: 'Not sure it was placed: check Orders (▾)' }
  const o = result.order
  if (!o) return { tone: 'info', text: `#${result.orderId} sent…` }
  if (o.status === 'COMPLETE') return { tone: 'good', text: `Filled ${o.filledQuantity.toLocaleString('en-IN')} @ ${fmtPrice(o.averagePrice)}` }
  if (o.status === 'REJECTED') return { tone: 'bad', text: `Rejected: ${o.message || 'no reason given'}` }
  if (o.status === 'OPEN') return { tone: 'info', text: o.amo ? `AMO #${o.id} accepted` : `Open #${o.id}` }
  if (o.status === 'PENDING') return { tone: 'info', text: `#${o.id} on its way…` }
  return { tone: 'muted', text: o.status === 'CANCELLED' ? 'Cancelled' : 'Expired' }
}

/**
 * The Buy / Sell window at its small size: symbol and price on top, quantity, order type,
 * product and the two buttons below. The confirmation takes the second line's place.
 * Stop-loss orders need the full ticket (▾).
 */
function MiniBar(p: {
  symbols: TrackedSymbol[]; ticker: string; onTicker: (t: string) => void
  quote: TradeQuote | null; ltp: number; amo: boolean; live: boolean; accountName?: string
  lotsMode: boolean; lot: number; units: number
  qtyText: string; setQtyText: (v: string) => void; qtyError: string
  orderType: OrderType; setType: (t: OrderType) => void
  priceText: string; setPriceText: (v: string) => void; priceError: string; tick: number
  product: OrderProduct; setProduct: (p: OrderProduct) => void; derivative: boolean
  ready: boolean; placing: boolean; confirming: boolean; side: OrderSide; value: number; qtyWords: string
  onSubmit: (s: OrderSide) => void; onConfirm: () => void; onBack: () => void
  result: Result | null; problem: string
  onExpand?: () => void; chrome?: ReactNode; onDragStart?: (e: React.MouseEvent) => void
}) {
  const [symText, setSymText] = useState(p.ticker)
  useEffect(() => { setSymText(p.ticker) }, [p.ticker])
  const known = (t: string) => p.symbols.find(s => s.ticker.toUpperCase() === t.trim().toUpperCase())?.ticker
  const status = p.problem ? { tone: 'bad', text: p.problem } : p.result ? resultLine(p.result) : null
  const q = p.quote
  const sideWord = p.side === 'BUY' ? 'BUY' : 'SELL'
  return (
    <div className="tk tkm" data-side={p.side}>
      <div className="tkm-row" onMouseDown={p.onDragStart}>
        <span data-no-drag className="tkm-sym">
          <input
            list="tkm-symbols"
            value={symText}
            aria-label="Symbol"
            spellCheck={false}
            onChange={e => { const v = e.target.value.toUpperCase(); setSymText(v); const t = known(v); if (t) p.onTicker(t) }}
            onFocus={e => e.currentTarget.select()}
            onBlur={() => setSymText(known(symText) ?? p.ticker)}
          />
          <datalist id="tkm-symbols">{p.symbols.map(s => <option key={s.ticker} value={s.ticker} />)}</datalist>
        </span>
        <span className="tkm-ltp">{p.ltp > 0 ? fmtPrice(p.ltp) : '—'}</span>
        {q && p.ltp > 0 && q.changePercent !== 0 && (
          <span className="tk-ltp-change" data-up={q.change >= 0}>{q.changePercent >= 0 ? '+' : ''}{q.changePercent.toFixed(2)}%</span>
        )}
        {p.amo && <span className="tkm-badge" title="The market is closed: orders go as after-market orders">AMO</span>}
        {status
          ? <button type="button" data-no-drag className="tkm-status" data-tone={status.tone} title={`${status.text} (open the full ticket)`} onClick={p.onExpand}>{status.text}</button>
          : <span style={{ flex: 1 }} />}
        <span data-no-drag className="tkm-chrome">
          <button type="button" className="tw-btn" onClick={p.onExpand} title="Full ticket: stop-loss orders, Orders, Positions" aria-label="Full ticket"><ChevronDown size={14} /></button>
          {p.chrome}
        </span>
      </div>

      {p.confirming ? (
        <div className="tkm-row tkm-confirm" data-no-drag role="dialog" aria-label="Confirm order">
          <span className="tkm-confirm-text" data-side={p.side} title={`A real order on your ${p.accountName ?? 'broker'} account`}>
            {sideWord} {p.qtyWords} {p.ticker} · {p.orderType === 'MARKET' ? 'MKT' : `LMT ${p.priceText}`} · {p.product === 'INTRADAY' ? 'MIS' : p.derivative ? 'NRML' : 'CNC'}{p.amo ? ' · AMO' : ''}{p.value > 0 ? ` ≈ ${rupees(p.value, 0)}` : ''}
          </span>
          <button type="button" className="tkm-go" data-side={p.side} onClick={p.onConfirm} disabled={p.placing} autoFocus>
            {p.placing ? <Loader size={13} className="animate-spin" /> : <Check size={13} />} {p.placing ? '' : 'Confirm'}
          </button>
          <button type="button" className="tw-btn" onClick={p.onBack} aria-label="Back"><X size={14} /></button>
        </div>
      ) : (
        <div className="tkm-row" data-no-drag>
          <input
            className="tkm-qty" inputMode="numeric" aria-label={p.lotsMode ? 'Lots' : 'Quantity'}
            title={p.qtyError || (p.lotsMode ? `${p.units.toLocaleString('en-IN')} qty (${p.lot} a lot)` : 'Quantity')}
            value={p.qtyText} onChange={e => p.setQtyText(e.target.value.replace(/[^\d]/g, ''))} aria-invalid={!!p.qtyError}
          />
          {p.lotsMode && <span className="tkm-unit">lot</span>}
          <select aria-label="Order type" value={p.orderType} onChange={e => p.setType(e.target.value as OrderType)}>
            <option value="MARKET">MKT</option>
            <option value="LIMIT">LMT</option>
            <option value="SL">SL ▾</option>
            <option value="SL-M">SL-M ▾</option>
          </select>
          {p.orderType === 'LIMIT' && (
            <input
              className="tkm-price" inputMode="decimal" aria-label="Price" title={p.priceError || 'Limit price'}
              value={p.priceText} onChange={e => p.setPriceText(e.target.value.replace(/[^\d.]/g, ''))}
              onBlur={() => Number(p.priceText) > 0 && p.setPriceText(String(toTick(Number(p.priceText), p.tick)))}
              aria-invalid={!!p.priceError}
            />
          )}
          <select aria-label="Product" value={p.product} onChange={e => p.setProduct(e.target.value as OrderProduct)}>
            <option value="INTRADAY">MIS</option>
            <option value="DELIVERY">{p.derivative ? 'NRML' : 'CNC'}</option>
          </select>
          <button type="button" className="tkm-go" data-side="BUY" disabled={!p.ready} onClick={() => p.onSubmit('BUY')} title="Buy (F1)">BUY</button>
          <button type="button" className="tkm-go" data-side="SELL" disabled={!p.ready} onClick={() => p.onSubmit('SELL')} title="Sell (F2)">SELL</button>
        </div>
      )}
    </div>
  )
}
