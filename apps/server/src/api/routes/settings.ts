import { Router } from 'express'
import { getAllSettings, upsertSettings } from '../../db'
import { refreshDailyReloginScheduler } from '../../brokers/DailyReloginService'
import { backfillQueue, MAX_HISTORY_DAYS } from '../../market/BackfillQueue'
import type { AppSettings } from '../../types'

const router = Router()

/** Number settings: allowed range (values outside are clamped) */
const NUMBER_RANGES: Record<string, [number, number]> = {
  logRetentionDays: [1, 365],
  historyChunkDays: [1, 100],
  maxBackfillRetries: [0, 20],
  maxBackfillRpsDelayMs: [0, 10_000],
  clockSkewThresholdSeconds: [0, 3600],
  lateToleranaceSeconds: [0, 60],
  dailyHistoryYears: [0, 40],
}
const BOOLEAN_KEYS = ['autoStartWithWindows', 'autoStartAmiBroker', 'autoUpdate', 'historyUseAllBrokers', 'dailyReloginEnabled']
const CHOICES: Record<string, string[]> = { logLevel: ['error', 'warn', 'info', 'debug'], updateChannel: ['stable', 'beta'] }
/** Largest stored value of any one setting (a symbol list of a few thousand names fits) */
const MAX_VALUE_CHARS = 256 * 1024

/**
 * Checks and tidies a settings update: numbers in range, switches true/false, known choices,
 * a sane AmiBroker path. Anything else is kept as long as it is plain data of reasonable size
 * (the app saves its own preferences here too). Returns the errors, empty when it is fine.
 */
export function cleanSettings(updates: Record<string, any>): string[] {
  const errors: string[] = []
  for (const [key, value] of Object.entries(updates)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') { delete updates[key]; continue }
    if (NUMBER_RANGES[key]) {
      if (value === '' || value === null) { delete updates[key]; continue }
      const n = Number(value)
      if (!Number.isFinite(n)) { errors.push(`${key} must be a number`); continue }
      const [lo, hi] = NUMBER_RANGES[key]
      updates[key] = Math.max(lo, Math.min(hi, n))
    } else if (BOOLEAN_KEYS.includes(key)) {
      if (value === true || value === 'true') updates[key] = true
      else if (value === false || value === 'false') updates[key] = false
      else errors.push(`${key} must be true or false`)
    } else if (CHOICES[key]) {
      if (!CHOICES[key].includes(String(value))) errors.push(`${key} must be one of ${CHOICES[key].join(', ')}`)
    } else if (key === 'dailyReloginTime') {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value))) errors.push('dailyReloginTime must be HH:MM')
    } else if (key === 'amiBrokerPath') {
      if (typeof value !== 'string' || value.length > 500 || /[\r\n\0"<>|]/.test(value)) errors.push('amiBrokerPath is not a folder path')
    } else if (typeof value === 'function' || JSON.stringify(value ?? null).length > MAX_VALUE_CHARS) {
      errors.push(`${key} is too large`)
    }
  }
  return errors
}

// GET /api/settings
router.get('/', (_req, res) => {
  try {
    const settings = getAllSettings()
    res.json(settings)
  } catch (e) {
    res.status(500).json({ error: String(e) })
  }
})

// PUT /api/settings
router.put('/', (req, res) => {
  try {
    const updates = req.body as Partial<AppSettings> | null
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      return res.status(400).json({ error: 'Invalid settings payload: must be a JSON object' })
    }
    const errors = cleanSettings(updates as Record<string, any>)
    if (errors.length) return res.status(400).json({ error: `Invalid settings: ${errors.join('; ')}` })
    const prevDepth = Number((getAllSettings() as any).backfillDepthDays) || 365
    if (updates.backfillDepthDays !== undefined) {
      updates.backfillDepthDays = Math.max(1, Math.min(Math.round(Number(updates.backfillDepthDays) || 365), MAX_HISTORY_DAYS))
    }
    upsertSettings(updates)
    // Deeper history requested: fetch just the older years that are missing, in the background
    if (updates.backfillDepthDays && updates.backfillDepthDays > prevDepth) {
      backfillQueue.extendAllHistory(updates.backfillDepthDays).catch(err => console.error('[Settings] History extension failed:', err))
    }
    // Notify the daily relogin scheduler of any time/enabled changes
    refreshDailyReloginScheduler()
    const updated = getAllSettings()
    res.json(updated)
  } catch (e) {
    res.status(500).json({ error: String(e) })
  }
})

export default router
