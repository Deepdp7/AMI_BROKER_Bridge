/**
 * History for the AmiBroker plugin (GET /api/feed/bars): full loads and catch-ups (`since`).
 */
import { describe, it, expect } from 'vitest'
import request from 'supertest'
import { app } from '../src/app'
import { stmts, upsertBarsToHistory } from '../src/db'

describe('GET /api/feed/bars', () => {
  it('full load: every stored bar, oldest first, then END; since: only the newer ones', async () => {
    stmts.insertSymbol.run({ broker_id: 'orphaned', instrument_id: 'FEEDT', amibroker_ticker: 'FEEDT', exchange: 'NSE', instrument_type: 'EQ', raw_symbol: 'FEEDT', created_at: Date.now() })
    const t0 = Math.floor((Date.now() - 2 * 86_400_000) / 60_000) * 60_000
    await upsertBarsToHistory('FEEDT', [0, 1, 2].map(i => ({ ts: t0 + i * 60_000, open: 10 + i, high: 11 + i, low: 9 + i, close: 10 + i, volume: 100 })))

    const full = await request(app).get('/api/feed/bars?ticker=FEEDT&limit=1000')
    const lines = full.text.trim().split('\n')
    expect(lines.at(-1)).toBe('END')
    expect(lines.slice(0, -1).map(l => Number(l.split(',')[0]))).toEqual([0, 1, 2].map(i => (t0 + i * 60_000) / 1000))

    const since = await request(app).get(`/api/feed/bars?ticker=FEEDT&since=${t0 / 1000}`)
    const newer = since.text.trim().split('\n').slice(0, -1)
    expect(newer.map(l => Number(l.split(',')[0]))).toEqual([1, 2].map(i => (t0 + i * 60_000) / 1000))
  })
})
