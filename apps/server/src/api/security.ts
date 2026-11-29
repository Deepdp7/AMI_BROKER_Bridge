/**
 * Who may talk to the engine's HTTP API and WebSocket.
 *
 * The engine listens on 127.0.0.1 only, but every web page open in the user's browser runs on
 * this PC too and can send requests to 127.0.0.1:7890. Three checks keep those pages out:
 *
 *  - Host: the request must be addressed to 127.0.0.1 / localhost. A page that rebinds its own
 *    domain name to 127.0.0.1 (DNS rebinding) sends its own name here and is refused.
 *  - Origin: a browser names the page a request comes from. Only the app's own window (Tauri),
 *    the UI dev server and this engine's own pages are accepted, compared exactly (an earlier
 *    `startsWith('http://localhost')` also let http://localhost.evil.com in).
 *  - No Origin: programs (the AmiBroker plugin, Excel, MetaTrader, curl) send none and are
 *    accepted. A browser sends none for an <img> or a link either, but then says
 *    `Sec-Fetch-Site: cross-site`: refused, except the broker's login redirect (a page
 *    navigation to the OAuth callback) and requests from the app's own pages (Referer).
 *
 * More origins (e.g. a tunnel used while developing): DATABRIDGE_ALLOWED_ORIGINS, comma-separated.
 */
import type { Request, Response, NextFunction } from 'express'

const BUILT_IN_ORIGINS = [
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** "scheme://host[:port]" of a URL (lower case), or null when it isn't one */
export function originOf(value: string | undefined | null): string | null {
  if (!value) return null
  try {
    const u = new URL(value)
    // new URL('tauri://localhost').origin is "null" (not a web scheme): build it from the parts
    return `${u.protocol}//${u.host}`.toLowerCase()
  } catch {
    return null
  }
}

function allowedOrigins(): Set<string> {
  const extra = (process.env.DATABRIDGE_ALLOWED_ORIGINS || '').split(',').map(s => originOf(s.trim())).filter(Boolean) as string[]
  return new Set([...BUILT_IN_ORIGINS, ...extra])
}

/** True when the Host header names this PC (any port) */
export function isLocalHost(host: string | undefined): boolean {
  if (!host) return true // HTTP/1.0 clients may leave it out; the socket is loopback-only anyway
  const h = host.trim().toLowerCase()
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0]
  return LOCAL_HOSTNAMES.has(name)
}

/**
 * True for the app's window, the UI dev server, and this engine's own pages (same origin as the
 * request's Host).
 */
export function isAllowedOrigin(origin: string | undefined | null, host?: string): boolean {
  const o = originOf(origin)
  if (!o) return false
  if (allowedOrigins().has(o)) return true
  if (host && isLocalHost(host) && o === `http://${host.trim().toLowerCase()}`) return true
  return false
}

/** OAuth redirects from the broker's login page land here as a page navigation */
const CALLBACK_RE = /^\/api\/(brokers\/)?callback\//
/** The app shows company logos with <img>: a read-only picture */
const LOGO_RE = /^\/api\/symbols\/logo\//

/** Express middleware: refuses requests from other web pages (see the top of this file) */
export function requestGuard(req: Request, res: Response, next: NextFunction) {
  const host = req.headers.host
  if (!isLocalHost(host)) {
    console.warn(`[Security] Refused ${req.method} ${req.path}: addressed to "${host}", not to this PC`)
    return res.status(403).json({ error: 'Forbidden host' })
  }

  const origin = req.headers.origin
  if (origin !== undefined) {
    if (isAllowedOrigin(origin, host)) return next()
    console.warn(`[Security] Refused ${req.method} ${req.path} from the web page ${String(origin).slice(0, 100)}`)
    return res.status(403).json({ error: 'Origin not allowed' })
  }

  // No Origin: a program, or a browser loading a picture / following a link
  const site = String(req.headers['sec-fetch-site'] || '')
  if (!site || site === 'same-origin' || site === 'none') return next()
  if (isAllowedOrigin(req.headers.referer, host)) return next()
  if (req.method === 'GET' && LOGO_RE.test(req.path)) return next()
  if (req.method === 'GET' && CALLBACK_RE.test(req.path) && req.headers['sec-fetch-mode'] === 'navigate') return next()

  console.warn(`[Security] Refused ${req.method} ${req.path}: sent by another web site (${site})`)
  return res.status(403).json({ error: 'Cross-site request refused' })
}

/** WebSocket handshake check (ws `verifyClient`) */
export function allowWebSocket(req: { headers: Record<string, string | string[] | undefined> }): boolean {
  const host = req.headers.host as string | undefined
  if (!isLocalHost(host)) return false
  const origin = req.headers.origin as string | undefined
  // Browsers always send Origin on a WebSocket handshake: a page must be one of ours
  return origin === undefined || isAllowedOrigin(origin, host)
}
