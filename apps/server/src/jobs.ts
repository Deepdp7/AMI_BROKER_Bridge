/**
 * Background jobs: the 08:30 IST instrument-list refresh, log rotation, and the parent watchdog.
 * (Missing-bar checks run in BrokerLifecycle.startPeriodicCatchUp.)
 */
import { getAllSettings, rotateOldLogs, stmts } from './db'
import { brokerManager } from './brokers/BrokerManager'

export function startBackgroundJobs() {
  // Daily instrument-list refresh from 08:30 IST (exchanges publish new contracts every morning).
  // Once per IST day, at the first check from 08:30 on: matching the minute exactly missed the
  // day whenever the PC slept through 08:30 or the engine was busy at that minute. A broker whose
  // lists are already today's is left alone.
  const masterSyncDay = new Map<string, string>()   // broker id → IST day its lists were synced
  setInterval(() => {
    try {
      const ist = new Date(Date.now() + 5.5 * 3600 * 1000)
      const day = ist.toISOString().slice(0, 10)
      if (ist.getUTCHours() * 60 + ist.getUTCMinutes() < 8 * 60 + 30) return
      for (const b of stmts.getBrokers.all() as any[]) {
        const adapter = brokerManager.getAdapter(b.id) as any
        if (!adapter || typeof adapter.downloadMasterContracts !== 'function' || masterSyncDay.get(b.id) === day) continue
        masterSyncDay.set(b.id, day)
        if (typeof adapter.isMasterDownloadedToday === 'function' && adapter.isMasterDownloadedToday()) continue
        console.log(`[Cron] Daily symbol-list sync for ${b.id} (from 08:30 IST)...`)
        Promise.resolve(adapter.downloadMasterContracts(b.id))
          .catch((err: any) => console.error(`[Cron] Symbol-list sync for ${b.id} failed: ${err?.message || err}`))
      }
    } catch (err) {
      console.error('[Cron] Symbol-list sync check failed:', err)
    }
  }, 60 * 1000).unref() // Check every minute

  // The desktop app runs this engine as a hidden background process and passes its PID.
  // If the app is killed (Task Manager, crash) shut down too instead of lingering invisibly.
  const parentPid = Number(process.env.DATABRIDGE_PARENT_PID) || 0
  if (parentPid > 0) {
    setInterval(() => {
      try {
        process.kill(parentPid, 0)
      } catch (err: any) {
        if (err?.code === 'EPERM') return // process exists, just not signalable
        console.log('[Server] DataBridge Pro app is no longer running — stopping data engine.')
        process.exit(0)
      }
    }, 5000).unref()
  }

  // Log rotation: at start, then hourly
  const rotateLogs = () => {
    try {
      const settings = getAllSettings() as any
      const retentionDays = Number(settings?.logRetentionDays) || 14
      rotateOldLogs(retentionDays)
    } catch (err) {
      console.error('[Cron Error] Failed to rotate old logs:', err)
    }
  }
  rotateLogs()
  setInterval(rotateLogs, 60 * 60 * 1000).unref()
}
