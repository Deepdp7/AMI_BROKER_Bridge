/**
 * Room left by deleted data (2026-11-30: 438 symbols deleted, a 929 MB file 96% empty): given
 * back once at startup, and a little at a time after later deletes.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')

function filled(file: string) {
  const d = new DatabaseSync(file)
  d.exec('PRAGMA journal_mode = WAL; CREATE TABLE bars (tid INTEGER, ts INTEGER, v BLOB, PRIMARY KEY (tid, ts)) WITHOUT ROWID')
  const ins = d.prepare('INSERT INTO bars VALUES (?, ?, ?)')
  d.exec('BEGIN')
  for (let t = 0; t < 20; t++) for (let i = 0; i < 400; i++) ins.run(t, i, Buffer.alloc(500, t))
  d.exec('COMMIT')
  return d
}
const pages = (d: any) => Number(d.prepare('PRAGMA page_count').get().page_count)
const freePages = (d: any) => Number(d.prepare('PRAGMA freelist_count').get().freelist_count)

describe('database free space', () => {
  it('a mostly empty file is compacted at startup and switched to giving back room as it goes', async () => {
    const { reclaimFreeSpace, trimFreePages } = await import('../src/db')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbp-compact-'))
    const d = filled(path.join(dir, 'a.db'))
    d.exec('DELETE FROM bars WHERE tid < 18')                    // 18 of 20 symbols deleted
    const before = pages(d)
    expect(freePages(d)).toBeGreaterThan(before * 0.8)
    const opts = { minFreeBytes: 1024 * 1024, minFreeShare: 0.25, switchMaxBytes: 0 }
    expect(reclaimFreeSpace(d, opts)).toBe('compacted')
    expect(pages(d)).toBeLessThan(before * 0.2)
    expect(freePages(d)).toBe(0)
    expect(Number(d.prepare('SELECT COUNT(*) n FROM bars').get().n)).toBe(800)
    // Nothing to give back: left alone
    expect(reclaimFreeSpace(d, opts)).toBe('none')

    // Later deletes: given back a little at a time
    d.exec('DELETE FROM bars WHERE tid = 18')
    const freed = freePages(d)
    expect(freed).toBeGreaterThan(10)
    expect(trimFreePages(d, 5)).toBe(5)
    expect(trimFreePages(d, 100_000)).toBe(freed - 5)
    expect(freePages(d)).toBe(0)
    d.close()
  })

  it('a file with little empty room is left as it is (unless small enough to switch quickly)', async () => {
    const { reclaimFreeSpace } = await import('../src/db')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbp-compact-'))
    const d = filled(path.join(dir, 'b.db'))
    d.exec('DELETE FROM bars WHERE tid = 0')                     // 1 of 20
    expect(reclaimFreeSpace(d, { minFreeBytes: 1024, minFreeShare: 0.25, switchMaxBytes: 0 })).toBe('none')
    expect(reclaimFreeSpace(d, { minFreeBytes: 1024, minFreeShare: 0.25, switchMaxBytes: 1e9 })).toBe('compacted')
    expect(Number(d.prepare('PRAGMA auto_vacuum').get().auto_vacuum)).toBe(2)
    d.close()
  })
})

describe('database readers', () => {
  it("long scans stay on one reader, so a chart's bars never wait behind two of them", async () => {
    const { pickSlot } = await import('../src/db/reader')
    expect(pickSlot('gaps')).toBe(1)
    expect(pickSlot('dayCounts')).toBe(1)
    expect(pickSlot('backupTo')).toBe(1)
    expect(pickSlot('csv')).toBe(0)
    expect(pickSlot('candles')).toBe(0)
  })
})
