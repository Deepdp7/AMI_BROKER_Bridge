/**
 * Removing symbols for good: the Remove button, "Delete selected" and "Delete all" in Symbol
 * Setup. A removed ticker leaves every account that tracks it, its stored 1-minute and daily
 * bars are deleted (see stmts.deleteSymbol), its queued downloads and every note about its
 * history are dropped, the broker stops streaming it, and it is taken out of AmiBroker's
 * database too (now when AmiBroker runs with the plugin connected, otherwise the next time it
 * connects).
 */
import { stmts } from '../db'
import { liveFeed } from '../market/liveFeed'
import { brokerManager } from './BrokerManager'
import { backfillQueue } from '../market/BackfillQueue'
import { backfilledTickers } from '../market/state/backfillState'
import { clearVerifiedThrough } from '../market/state/coverageState'
import { forgetDailyFloor } from '../market/DailyHistory'
import { invalidateHealth } from '../market/DataHealth'
import { removeFromAmiBroker } from '../amibroker/symbolDetails'

export interface RemoveResult {
  /** Tickers that were in the list and are gone now */
  removed: string[]
  /** Tickers that weren't in the list (already removed) */
  notFound: string[]
}

/** Removes these tickers from every account; all of them when `tickers` is omitted */
export function removeSymbols(tickers?: string[]): RemoveResult {
  const rows = stmts.getSymbols.all() as any[]
  const tickerOf = (r: any): string => r.amiBrokerTicker || r.amibroker_ticker
  const wanted = new Set((tickers ?? rows.map(tickerOf)).map(t => String(t).trim()).filter(Boolean))
  // Old builds stored some equities as "NSE:TCS-EQ": those rows go with "TCS"
  const keyOf = (t: string) => t.match(/^NSE:(.+)-EQ$/)?.[1] ?? t
  const matched = rows.filter(r => wanted.has(tickerOf(r)) || wanted.has(keyOf(tickerOf(r))))

  const removed = new Set<string>()
  const unsubscribe = new Map<string, Set<string>>()
  // Cancelled first: a chunk downloading now drops its bars instead of writing them back
  for (const t of new Set(matched.flatMap(r => [tickerOf(r), keyOf(tickerOf(r))]))) backfillQueue.cancel(t)
  for (const r of matched) {
    const ticker = tickerOf(r)
    const brokerId = r.brokerId || r.broker_id
    const raw = r.rawSymbol || r.raw_symbol || r.instrumentId || r.instrument_id
    stmts.deleteSymbol.run(brokerId, ticker)
    liveFeed.removeSymbolByTicker(ticker, brokerId)
    if (raw && raw !== ticker) liveFeed.removeSymbolByTicker(ticker, brokerId, raw)
    if (!unsubscribe.has(brokerId)) unsubscribe.set(brokerId, new Set())
    for (const name of [ticker, raw]) if (name) unsubscribe.get(brokerId)!.add(name)
    removed.add(keyOf(ticker))
  }
  for (const ticker of removed) {
    backfilledTickers.delete(ticker)
    clearVerifiedThrough(ticker)
    forgetDailyFloor(ticker)
  }
  backfillQueue.forgetSymbols([...removed])
  for (const [brokerId, names] of unsubscribe) {
    brokerManager.unsubscribe(brokerId, [...names])
      .catch(err => console.warn(`[Broker] Unsubscribing ${names.size} symbol(s) failed: ${err?.message || err}`))
  }
  if (removed.size) {
    invalidateHealth()
    removeFromAmiBroker([...removed])
    console.log(`[Symbols] Removed ${removed.size} symbol(s) with their history${removed.size <= 10 ? `: ${[...removed].join(', ')}` : ''}`)
  }
  return { removed: [...removed], notFound: [...wanted].filter(t => !removed.has(keyOf(t))) }
}
