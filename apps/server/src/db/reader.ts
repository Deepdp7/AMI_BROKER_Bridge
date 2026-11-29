/**
 * dbReader.ts — heavy SQLite reads on worker threads
 *
 * SQLite calls are synchronous, so a multi-year chart load (hundreds of thousands of bars)
 * or a year-long gap scan would stall live ticks if run on the engine thread. These run on
 * two read-only connections in worker threads instead (WAL lets them read while the engine
 * writes).
 *
 * The worker is plain JavaScript passed as a string (eval), so it also runs from the single
 * packaged .exe, where there is no separate script file to point a Worker at.
 */
import { Worker } from 'worker_threads'

const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('worker_threads')
const emitWarning = process.emitWarning
process.emitWarning = (w, ...rest) => { if (!/SQLite/.test(String((w && w.message) || w))) emitWarning.call(process, w, ...rest) }
const { DatabaseSync } = require('node:sqlite')
process.emitWarning = emitWarning

const db = new DatabaseSync(workerData.file, { readOnly: true })
db.exec('PRAGMA busy_timeout = 5000')
const S = 10000

const tidOf = db.prepare('SELECT id FROM tickers WHERE name = ?')
// History as CSV for the AmiBroker plugin: "ts,open,high,low,close,volume" lines, oldest first,
// F&O bars with open interest as a 7th value. Built here from the raw numbers: formatting each
// row in SQL (printf + group_concat) took ~80 ms for 100k bars, this ~65 ms, with the same text
// (prices are stored ×10000, so they have at most ~10 significant digits and print the same).
const rawBars = db.prepare('SELECT ts, open, high, low, close, volume, oi FROM bars WHERE tid = ? AND ts > ? ORDER BY ts DESC LIMIT ?')
if (typeof rawBars.setReturnArrays === 'function') rawBars.setReturnArrays(true)
function barsCsv(tid, since, limit) {
  const rows = rawBars.all(tid, since, limit)
  const lines = new Array(rows.length)
  for (let i = rows.length - 1, j = 0; i >= 0; i--, j++) {
    const r = rows[i]
    const a = Array.isArray(r) ? r : [r.ts, r.open, r.high, r.low, r.close, r.volume, r.oi]
    lines[j] = a[0] + ',' + a[1] / S + ',' + a[2] / S + ',' + a[3] / S + ',' + a[4] / S + ',' + (a[5] ?? 0) + (a[6] > 0 ? ',' + a[6] : '')
  }
  return lines.join('\n')
}
const gapPairs = db.prepare(
  'SELECT prev, ts FROM (SELECT ts, LAG(ts) OVER (ORDER BY ts) AS prev FROM bars WHERE tid = ? AND ts >= ? AND ts <= ?) ' +
  'WHERE prev IS NOT NULL AND ts - prev > ? ORDER BY ts')
const bounds = db.prepare('SELECT MIN(ts) AS first, MAX(ts) AS last FROM bars WHERE tid = ? AND ts >= ? AND ts <= ?')
const rangeRows = db.prepare('SELECT ts, open, high, low, close, volume FROM bars WHERE tid = ? AND ts >= ? ORDER BY ts')
const hiLo = db.prepare('SELECT MAX(high) AS hi, MIN(low) AS lo FROM bars WHERE tid = ? AND ts >= ?')
// Days (IST day number) with at least one bar, per ticker: data health in Symbol Setup
const dayRows = db.prepare(
  'SELECT t.name AS ticker, (b.ts + 19800) / 86400 AS d, COUNT(*) AS n FROM bars b JOIN tickers t ON t.id = b.tid ' +
  'WHERE b.ts >= ? GROUP BY b.tid, d')

const ops = {
  csv({ ticker, since, limit }) {
    const t = tidOf.get(ticker)
    return t ? barsCsv(t.id, since, limit) : ''
  },
  gaps({ ticker, fromSec, toSec, intervalSec }) {
    const t = tidOf.get(ticker)
    if (!t) return { pairs: [], firstSec: null, lastSec: null }
    const b = bounds.get(t.id, fromSec, toSec)
    return {
      pairs: gapPairs.all(t.id, fromSec, toSec, intervalSec).map(r => [r.prev, r.ts]),
      firstSec: b.first ?? null,
      lastSec: b.last ?? null,
    }
  },
  // OHLCV candles: buckets of bucketMs anchored at originMs, the newest 'count', ascending
  candles({ ticker, fromMs, bucketMs, originMs, count }) {
    const t = tidOf.get(ticker)
    if (!t) return []
    const out = []
    let cur = null
    for (const r of rangeRows.iterate(t.id, Math.floor(fromMs / 1000))) {
      const ms = r.ts * 1000
      const bucket = Math.floor((ms - originMs) / bucketMs) * bucketMs + originMs
      if (!cur || cur.t !== bucket) {
        cur = { t: bucket, open: r.open / S, high: r.high / S, low: r.low / S, close: r.close / S, volume: r.volume || 0 }
        out.push(cur)
        if (out.length > count) out.shift()
      } else {
        cur.high = Math.max(cur.high, r.high / S)
        cur.low = Math.min(cur.low, r.low / S)
        cur.close = r.close / S
        cur.volume += r.volume || 0
      }
    }
    return out
  },
  hiLo({ ticker, fromMs }) {
    const t = tidOf.get(ticker)
    if (!t) return { hi: null, lo: null }
    const r = hiLo.get(t.id, Math.floor(fromMs / 1000))
    return { hi: r.hi == null ? null : r.hi / S, lo: r.lo == null ? null : r.lo / S }
  },
  // A consistent, compacted copy of the whole database (Settings → Backup), made on this
  // read-only connection so the engine keeps writing meanwhile
  backupTo({ path }) {
    db.exec("VACUUM INTO '" + String(path).replace(/'/g, "''") + "'")
    return true
  },
  // Per ticker: the IST day numbers that have bars, and the bar count, since fromSec
  dayCounts({ fromSec }) {
    const out = {}
    for (const r of dayRows.iterate(fromSec)) {
      const e = out[r.ticker] || (out[r.ticker] = { days: [], bars: 0 })
      e.days.push(r.d)
      e.bars += r.n
    }
    return out
  },
}

parentPort.on('message', ({ id, op, args }) => {
  try {
    parentPort.postMessage({ id, result: ops[op](args) })
  } catch (err) {
    parentPort.postMessage({ id, error: String((err && err.message) || err) })
  }
})
`

export type Op = 'csv' | 'gaps' | 'candles' | 'hiLo' | 'dayCounts' | 'backupTo'
interface Reader { worker: Worker; pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }> }

const READERS = 2
const readers: (Reader | null)[] = new Array(READERS).fill(null)
let dbFile = ''
let nextId = 1

/** Called once by db.ts with the database path (after the schema exists). */
export function setReaderDbFile(file: string) {
  dbFile = file
}

function startReader(slot: number): Reader {
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { file: dbFile } })
  worker.unref()
  const reader: Reader = { worker, pending: new Map() }
  const fail = (err: Error) => {
    if (readers[slot] === reader) readers[slot] = null
    for (const p of reader.pending.values()) p.reject(err)
    reader.pending.clear()
  }
  worker.on('message', ({ id, result, error }) => {
    const p = reader.pending.get(id)
    if (!p) return
    reader.pending.delete(id)
    error ? p.reject(new Error(error)) : p.resolve(result)
  })
  worker.on('error', fail)
  worker.on('exit', code => fail(new Error(`database reader exited (${code})`)))
  readers[slot] = reader
  return reader
}

/**
 * A read that takes longer than this means a stuck reader: it is restarted (its other waiting
 * reads fail and are asked again by their callers). A backup copy may take as long as it needs.
 */
const READ_TIMEOUT_MS = 5 * 60_000

/**
 * Long scans (gap checks over a year, the day counts behind data health, a backup copy) run on
 * the last reader only; chart reads (AmiBroker's bars, the app's candles) go to whichever reader
 * has the fewest waiting, so the first one is always free for them. Dealt out by load alone,
 * a startup health scan and a catch-up gap scan could hold both readers and a chart waited up
 * to a second behind them.
 */
const SCANS = new Set<Op>(['gaps', 'dayCounts', 'backupTo'])

export function pickSlot(op: Op): number {
  if (SCANS.has(op)) return READERS - 1
  let best = 0
  for (let s = 1; s < READERS; s++) {
    if ((readers[s]?.pending.size ?? 0) < (readers[best]?.pending.size ?? 0)) best = s
  }
  return best
}

function call<T>(op: Op, args: object): Promise<T> {
  if (!dbFile) return Promise.reject(new Error('database reader not configured'))
  const slot = pickSlot(op)
  const reader = readers[slot] || startReader(slot)
  const id = nextId++
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | null = null
    const done = (fn: (v: any) => void) => (v: any) => { if (timer) clearTimeout(timer); fn(v) }
    reader.pending.set(id, { resolve: done(resolve), reject: done(reject) })
    if (op !== 'backupTo') {
      timer = setTimeout(() => {
        if (!reader.pending.has(id)) return
        console.error(`[DB] A database read (${op}) took over ${READ_TIMEOUT_MS / 60_000} min: restarting that reader`)
        reader.worker.terminate().catch(() => {}) // 'exit' fails its waiting reads; the next read starts a new one
      }, READ_TIMEOUT_MS)
      timer.unref?.()
    }
    reader.worker.postMessage({ id, op, args })
  })
}

/** "tsSec,open,high,low,close,volume" lines strictly newer than `sinceSec`: the newest `limit`, ascending. */
export function readBarsCsv(ticker: string, sinceSec: number, limit: number): Promise<string> {
  return call<string>('csv', { ticker, since: sinceSec, limit })
}

/** Adjacent stored bars more than `intervalSec` apart in [fromSec, toSec], plus the first/last bar there. */
export function readGapCandidates(ticker: string, fromSec: number, toSec: number, intervalSec: number) {
  return call<{ pairs: [number, number][]; firstSec: number | null; lastSec: number | null }>('gaps', { ticker, fromSec, toSec, intervalSec })
}

export function readCandles(ticker: string, fromMs: number, bucketMs: number, originMs: number, count: number) {
  return call<Array<{ t: number; open: number; high: number; low: number; close: number; volume: number }>>('candles', { ticker, fromMs, bucketMs, originMs, count })
}

export function readHighLow(ticker: string, fromMs: number) {
  return call<{ hi: number | null; lo: number | null }>('hiLo', { ticker, fromMs })
}

/** Writes a consistent copy of the database to `path` (which must not exist yet) */
export function backupDatabaseTo(path: string) {
  return call<boolean>('backupTo', { path })
}

/** Per ticker, the IST day numbers (days since 1970 in IST) that have bars since fromSec */
export function readDayCounts(fromSec: number) {
  return call<Record<string, { days: number[]; bars: number }>>('dayCounts', { fromSec })
}
