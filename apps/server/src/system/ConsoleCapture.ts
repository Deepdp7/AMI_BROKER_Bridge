/**
 * ConsoleCapture.ts
 *
 * Mirrors everything written via console.* into an in-memory ring buffer so the
 * desktop app's Live Console page can show the engine's output (and the AI
 * assistant can report recent errors). Output still goes to stdout,
 * which the desktop app redirects to %APPDATA%\DataBridgePro\logs\backend.log.
 *
 * Must be imported before anything else in server.ts so startup lines are captured.
 */
import util from 'util'
import { EventEmitter } from 'events'

export type ConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug'

export interface ConsoleLine {
  seq: number
  ts: number
  level: ConsoleLevel
  text: string
}

const MAX_LINES = 5000
const buffer: ConsoleLine[] = []
let seq = 0

export const consoleEvents = new EventEmitter()

// The desktop app reads this output through a pipe (it writes backend.log). If the app is killed
// the pipe closes: a write then fails with EPIPE, which must not turn into a crash (the parent
// watchdog in jobs.ts stops the engine a few seconds later anyway)
for (const stream of [process.stdout, process.stderr]) stream.on?.('error', () => {})

// ===== Secrets never leave through the console =====
// Everything printed goes to backend.log, the app's Live Console and (errors) the AI assistant:
// broker keys, tokens and passwords are cut out of every line, whatever printed them.
const SECRET_NAMES = 'api_?key|api_?secret|app_?secret|access_?token|refresh_?token|feed_?token|request_?token|auth_?token|auth_?code|jwt|password|passwd|secret|totp|mpin|pin'
const REDACTIONS: Array<[RegExp, string]> = [
  // JSON: "access_token":"…"
  [new RegExp(`("(?:${SECRET_NAMES})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi'), '$1"<redacted>"'],
  // util.inspect: access_token: '…'
  [new RegExp(`\\b((?:${SECRET_NAMES})\\s*:\\s*)'(?:[^'\\\\]|\\\\.)*'`, 'gi'), "$1'<redacted>'"],
  // URLs and key=value: access_token=…, token=…, apiKey="…"
  [new RegExp(`\\b((?:${SECRET_NAMES}|token)\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s&"',;]+)`, 'gi'), '$1<redacted>'],
  // Authorization headers ("Bearer x", Fyers' "appId:token")
  [/(authorization['"]?\s*[:=]\s*['"]?)(?:bearer\s+)?[^\s'",}]+/gi, '$1<redacted>'],
  // Bare JWTs (Fyers, Angel, Upstox tokens) and AI keys
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '<redacted-token>'],
  [/\b(sk-ant-)[\w-]{8,}/g, '$1<redacted>'],
  [/\bgsk_\w{8,}/g, 'gsk_<redacted>'],
]

/** The line with every secret it contains replaced by <redacted> */
export function redactSecrets(text: string): string {
  let out = text
  for (const [re, by] of REDACTIONS) out = out.replace(re, by)
  return out
}

for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  const original = console[level].bind(console)
  console[level] = (...args: unknown[]) => {
    const text = redactSecrets(util.format(...args))
    original(text)
    const line: ConsoleLine = { seq: ++seq, ts: Date.now(), level, text }
    buffer.push(line)
    if (buffer.length > MAX_LINES) buffer.shift()
    consoleEvents.emit('line', line)
  }
}

/** Most recent `limit` lines, optionally only those after `afterSeq`. */
export function getConsoleLines(limit = 1000, afterSeq = 0): ConsoleLine[] {
  const lines = afterSeq > 0 ? buffer.filter(l => l.seq > afterSeq) : buffer
  return lines.slice(-Math.max(1, Math.min(limit, MAX_LINES)))
}
