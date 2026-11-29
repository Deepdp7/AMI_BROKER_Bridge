/**
 * The ticket's History tab: every order DataBridge sent, by day (the broker itself only shows
 * today's): what was asked, and what became of it, refusals with the broker's reason.
 */
import { Loader, RefreshCw } from 'lucide-react'
import { rupees, type BrokerOrder, type JournalEntry, type OrderSide } from '../../lib/trade'

const STATUS: Record<JournalEntry['status'], { text: string; chip: BrokerOrder['status'] | 'NONE' }> = {
  SENDING: { text: 'Sending', chip: 'PENDING' },
  PLACED: { text: 'Placed', chip: 'OPEN' },
  REFUSED: { text: 'Refused', chip: 'REJECTED' },
  UNKNOWN: { text: 'No answer', chip: 'NONE' },
  OPEN: { text: 'Open', chip: 'OPEN' },
  PENDING: { text: 'Pending', chip: 'PENDING' },
  COMPLETE: { text: 'Filled', chip: 'COMPLETE' },
  CANCELLED: { text: 'Cancelled', chip: 'CANCELLED' },
  REJECTED: { text: 'Rejected', chip: 'REJECTED' },
  EXPIRED: { text: 'Expired', chip: 'EXPIRED' },
}

const price = (v: number) => v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const IST = 'Asia/Kolkata'
const dayOf = (ms: number) => new Date(ms).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: IST })
const timeOf = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: IST })

export function HistoryList({ entries, error, side, onSide, onRefresh }: {
  entries: JournalEntry[] | null
  error: string
  side: 'ALL' | OrderSide
  onSide: (s: 'ALL' | OrderSide) => void
  onRefresh: () => void
}) {
  const shown = (entries || []).filter(e => side === 'ALL' || e.side === side)
  const days: { day: string; list: JournalEntry[] }[] = []
  for (const e of shown) {
    const day = dayOf(e.timeMs)
    if (days[days.length - 1]?.day !== day) days.push({ day, list: [] })
    days[days.length - 1].list.push(e)
  }
  const filled = shown.filter(e => e.filledQuantity > 0 && e.averagePrice > 0)
  const total = (s: OrderSide) => filled.filter(e => e.side === s).reduce((n, e) => n + e.filledQuantity * e.averagePrice, 0)

  return (
    <div className="tk-body tk-list">
      <div className="tk-list-head">
        <span>Order history</span>
        <button type="button" className="tk-icon" onClick={onRefresh} aria-label="Refresh history"><RefreshCw size={13} /></button>
      </div>
      <div className="tk-seg" role="radiogroup" aria-label="Show">
        {(['ALL', 'BUY', 'SELL'] as const).map(v => (
          <button key={v} type="button" role="radio" aria-checked={side === v} data-on={side === v} onClick={() => onSide(v)}>
            {v === 'ALL' ? 'All' : v === 'BUY' ? 'Buys' : 'Sells'}
          </button>
        ))}
      </div>
      {filled.length > 0 && (
        <div className="tk-summary">
          <span>Bought <b>{rupees(total('BUY'), 0)}</b></span>
          <span>Sold <b>{rupees(total('SELL'), 0)}</b></span>
        </div>
      )}
      {error && <div className="tk-note tk-note--bad">{error}</div>}
      {entries === null && !error && <div className="tk-empty-line"><Loader size={13} className="animate-spin" /> Loading…</div>}
      {entries !== null && shown.length === 0 && (
        <div className="tk-empty-line">No orders yet{side !== 'ALL' ? ` (${side === 'BUY' ? 'buys' : 'sells'})` : ''}</div>
      )}
      {days.map(d => (
        <div key={d.day} className="tk-day">
          <div className="tk-day-head">{d.day}</div>
          {d.list.map(e => {
            const st = STATUS[e.status] ?? { text: e.status, chip: 'NONE' as const }
            const why = (e.status === 'REFUSED' || e.status === 'REJECTED' || e.status === 'UNKNOWN') && e.message
            return (
              <div key={e.id} className="tk-order" data-status={e.status}>
                <div className="tk-order-top">
                  <span className="tk-side" data-side={e.side}>{e.side}</span>
                  <b>{e.ticker}</b>
                  <span className="tk-muted">{e.orderType}{e.amo ? ' · AMO' : ''} · {e.product === 'DELIVERY' ? 'CNC/NRML' : 'MIS'}</span>
                  <span className="tk-chip" data-status={st.chip}>{st.text}</span>
                </div>
                <div className="tk-order-mid">
                  <span>{e.filledQuantity > 0 ? `${e.filledQuantity.toLocaleString('en-IN')}/` : ''}{e.quantity.toLocaleString('en-IN')}</span>
                  <span>{e.averagePrice > 0 ? `avg ${price(e.averagePrice)}` : e.price > 0 ? `@ ${price(e.price)}` : 'market'}{e.triggerPrice > 0 ? ` · trg ${price(e.triggerPrice)}` : ''}</span>
                  {e.filledQuantity > 0 && e.averagePrice > 0 && <span>= {rupees(e.filledQuantity * e.averagePrice)}</span>}
                  <span className="tk-muted" style={{ marginLeft: 'auto' }}>{timeOf(e.timeMs)}</span>
                </div>
                {why && <div className="tk-order-msg">{e.message}</div>}
                <div className="tk-order-id">{e.broker}{e.orderId ? ` · #${e.orderId}` : ''}</div>
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}
