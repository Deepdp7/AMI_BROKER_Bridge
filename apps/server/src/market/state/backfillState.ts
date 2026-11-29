/**
 * Shared in-memory state for backfilled tickers.
 * Exported so both server.ts (feed/bars endpoint) and brokers.ts (delete route)
 * can read and mutate the same Set — preventing stale entries after symbol deletion.
 *
 * Saved to backfill_state.json: only when the set really changed, at most once a second
 * (a catch-up pass marks hundreds of symbols, and each add used to rewrite the whole file), and
 * atomically (a cut-off write used to leave a broken file and every symbol downloaded again).
 */
import fs from 'fs'
import path from 'path'
import os from 'os'
import { writeFileAtomicSync } from '../../lib/atomicFile'

const DATA_DIR = path.join(os.homedir(), 'AppData', 'Roaming', 'DataBridgePro')
const STATE_FILE = path.join(DATA_DIR, 'backfill_state.json')

class PersistedSet extends Set<string> {
  private saveTimer: NodeJS.Timeout | null = null
  private loading = true

  constructor() {
    super()
    this.load()
    this.loading = false
    process.on('exit', () => { if (this.saveTimer) this.saveNow() })
  }

  add(value: string) {
    if (this.loading || this.has(value)) return super.add(value)
    super.add(value)
    this.scheduleSave()
    return this
  }

  delete(value: string) {
    const res = super.delete(value)
    if (res) this.scheduleSave()
    return res
  }

  clear() {
    super.clear()
    this.saveNow()
  }

  private load() {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const data = fs.readFileSync(STATE_FILE, 'utf8')
        const arr = JSON.parse(data)
        if (Array.isArray(arr)) {
          for (const item of arr) super.add(item)
        }
      }
    } catch (err) {
      console.error('[BackfillState] Failed to load state:', err)
    }
  }

  private scheduleSave() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => this.saveNow(), 1000)
    this.saveTimer.unref?.()
  }

  private saveNow() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null }
    try {
      writeFileAtomicSync(STATE_FILE, JSON.stringify(Array.from(this)))
    } catch (err) {
      console.error('[BackfillState] Failed to save state:', err)
    }
  }
}

export const backfilledTickers = new PersistedSet()
