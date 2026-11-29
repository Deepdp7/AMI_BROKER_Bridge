/**
 * Live minutes built from only part of their minute (liveFeed 'partial_minute'): the first bar
 * after the engine starts, after a symbol is added, and after the live feed drops and comes back.
 * Its open is the first update's price and its volume misses the trades before it (or, after a
 * drop, holds everything traded while the feed was away). Once the minute has settled at the
 * broker, its own bar replaces the one built here, and AmiBroker re-reads it.
 *
 * Before this, such a minute kept the live feed's version until the after-close refresh (the
 * auto-refresh leaves symbols that stream to that pass on a plan with a daily allowance).
 */
import { stmts, upsertBarsToHistory, repairBar, validateBar } from '../db'
import { brokerManager } from '../brokers/BrokerManager'

/** The broker's bar for a minute is stored only 90 s after the minute started (db HISTORY_SETTLE_MS) */
const SETTLED_AFTER_MS = 100_000
/** Wait after the first partial minute closes, so the burst after a (re)start goes as one batch */
const BATCH_WAIT_MS = 45_000
/** A broker with a daily request allowance keeps at least this many for everything else */
const ALLOWANCE_KEPT = 300
const CONCURRENCY = 3

interface Pending { brokerId: string; fromMs: number }
const pending = new Map<string, Pending>()
let timer: NodeJS.Timeout | null = null
let notify: (ticker: string, fromSec: number) => void = () => {}

/** Where repaired symbols are announced (AmiBroker re-reads from that time) */
export function setMinuteRepairNotify(fn: (ticker: string, fromSec: number) => void) {
  notify = fn
}

/** A partial live minute closed: its broker bar is fetched once it has settled */
export function notePartialMinute(e: { ticker: string; brokerId: string; bucketMs: number }) {
  const p = pending.get(e.ticker)
  if (!p || e.bucketMs < p.fromMs) pending.set(e.ticker, { brokerId: e.brokerId, fromMs: e.bucketMs })
  if (!timer) {
    timer = setTimeout(() => { timer = null; repairPending().catch(err => console.error('[MinuteRepair] Failed:', err)) }, BATCH_WAIT_MS)
    timer.unref?.()
  }
}

/** Fetches the broker's bars for every settled partial minute (later ones wait for the next round) */
export async function repairPending(nowMs = Date.now()): Promise<number> {
  const due = [...pending].filter(([, p]) => nowMs - p.fromMs >= SETTLED_AFTER_MS)
  for (const [ticker] of due) pending.delete(ticker)
  if (pending.size && !timer) {
    timer = setTimeout(() => { timer = null; repairPending().catch(err => console.error('[MinuteRepair] Failed:', err)) }, BATCH_WAIT_MS)
    timer.unref?.()
  }
  if (!due.length) return 0

  const symbols = stmts.getSymbols.all() as any[]
  let repaired = 0, next = 0
  const one = async ([ticker, p]: [string, Pending]) => {
    const adapter: any = brokerManager.getAdapter(p.brokerId)
    if (!adapter?.getHistoricalBars) return
    const left = adapter.historyRequestsLeftToday?.()
    if (typeof left === 'number' && left < ALLOWANCE_KEPT) return
    const sym = symbols.find(s => (s.amiBrokerTicker || s.amibroker_ticker) === ticker)
    if (!sym) return   // deleted meanwhile
    try {
      const raw = sym.rawSymbol || sym.raw_symbol || sym.instrumentId || sym.instrument_id || ticker
      const token = adapter.resolveSymbol ? await adapter.resolveSymbol(raw, sym.exchange) : raw
      const bars: any[] = (await adapter.getHistoricalBars(token, '1m', new Date(p.fromMs), new Date(nowMs))) || []
      const good = bars.map(repairBar).filter(b => b.ts >= p.fromMs && validateBar(b.open, b.high, b.low, b.close, b.volume))
      if (!good.length) return
      const changed = await upsertBarsToHistory(ticker, good)
      if (changed > 0) { repaired++; notify(ticker, Math.floor(p.fromMs / 1000)) }
    } catch (err: any) {
      console.warn(`[MinuteRepair] ${ticker}: ${err?.message || err}`)
    }
  }
  const worker = async () => { while (next < due.length) await one(due[next++]) }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, due.length) }, worker))
  console.log(`[MinuteRepair] ${due.length} symbol(s): the minute the live feed caught only part of replaced by the broker's bar (${repaired} changed)`)
  return repaired
}

/** Forget everything (tests) */
export function resetMinuteRepair() {
  pending.clear()
  if (timer) clearTimeout(timer)
  timer = null
}
