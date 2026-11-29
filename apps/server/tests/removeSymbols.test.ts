/**
 * Deleting symbols from Symbol Setup removes them for good: every account's entry, their stored
 * 1-minute and daily bars, notes about their history, and their copy in AmiBroker (queued in a
 * file until AmiBroker is connected).
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import request from 'supertest'

const sym = (broker: string, ticker: string) => ({
  broker_id: broker, instrument_id: `NSE:${ticker}-EQ`, amibroker_ticker: ticker, exchange: 'NSE',
  instrument_type: 'EQ', raw_symbol: `NSE:${ticker}-EQ`, created_at: Date.now(),
})

describe('deleting symbols', () => {
  it('POST /api/symbols/delete removes selected tickers from every account with their history', async () => {
    const db = await import('../src/db')
    const { app } = await import('../src/app')
    const { backfillQueue } = await import('../src/market/BackfillQueue')
    db.stmts.insertSymbol.run(sym('acct-a', 'DELA'))
    db.stmts.insertSymbol.run(sym('acct-b', 'DELA'))
    db.stmts.insertSymbol.run(sym('acct-a', 'KEEPME'))
    const ts = Math.floor((Date.now() - 3 * 86_400_000) / 60_000) * 60_000
    await db.upsertBarsToHistory('DELA', [{ ts, open: 10, high: 11, low: 9, close: 10, volume: 5 }])
    await db.upsertBarsToHistory('KEEPME', [{ ts, open: 10, high: 11, low: 9, close: 10, volume: 5 }])
    backfillQueue.cancelAll(false)

    const res = await request(app).post('/api/symbols/delete').set('Host', '127.0.0.1:7890').send({ tickers: ['DELA', 'GONE'] })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ removed: ['DELA'], notFound: ['GONE'] })

    const left = (db.stmts.getSymbols.all() as any[]).map(s => s.amiBrokerTicker)
    expect(left).not.toContain('DELA')
    expect(left).toContain('KEEPME')
    expect(await db.getLastBarTimestampSec('DELA')).toBe(0)
    expect(await db.getLastBarTimestampSec('KEEPME')).toBe(ts / 1000)

    // AmiBroker isn't connected: kept for when it is
    const pending = JSON.parse(fs.readFileSync(path.join(db.DATA_DIR, 'amibroker', 'pending-removals.json'), 'utf8'))
    expect(pending).toContain('DELA')
  })

  it('{ all: true } removes every symbol; an empty body removes nothing', async () => {
    const db = await import('../src/db')
    const { app } = await import('../src/app')
    db.stmts.insertSymbol.run(sym('acct-a', 'ALLA'))
    db.stmts.insertSymbol.run(sym('acct-b', 'ALLB'))

    const bad = await request(app).post('/api/symbols/delete').set('Host', '127.0.0.1:7890').send({})
    expect(bad.status).toBe(400)
    expect((db.stmts.getSymbols.all() as any[]).length).toBeGreaterThanOrEqual(2)

    const res = await request(app).post('/api/symbols/delete').set('Host', '127.0.0.1:7890').send({ all: true })
    expect(res.status).toBe(200)
    expect(res.body.removed).toEqual(expect.arrayContaining(['ALLA', 'ALLB']))
    expect(db.stmts.getSymbols.all()).toHaveLength(0)
  })
})
