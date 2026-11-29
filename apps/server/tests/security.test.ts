/**
 * Other web pages in the browser must not reach the engine (api/security.ts), and secrets never
 * leave through the console (system/ConsoleCapture.ts).
 */
import { describe, it, expect, afterAll } from 'vitest'
import http from 'http'
import request from 'supertest'
import WebSocket from 'ws'
import { app } from '../src/app'
import { attachRealtime } from '../src/api/realtime'
import { isAllowedOrigin, isLocalHost, originOf } from '../src/api/security'
import { redactSecrets, getConsoleLines } from '../src/system/ConsoleCapture'
import { stmts } from '../src/db'

describe('origins', () => {
  it('accepts only the app window, the UI dev server and the engine itself, exactly', () => {
    for (const ok of ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost', 'http://localhost:5173', 'http://127.0.0.1:5173']) {
      expect(isAllowedOrigin(ok)).toBe(true)
    }
    for (const bad of ['http://localhost.evil.com', 'https://attacker.ngrok-free.dev', 'http://tauri.localhost.evil.com', 'https://evil.com', 'null', 'http://localhost:3000']) {
      expect(isAllowedOrigin(bad)).toBe(false)
    }
    expect(isAllowedOrigin('http://127.0.0.1:7890', '127.0.0.1:7890')).toBe(true)
    expect(originOf('tauri://localhost/index.html')).toBe('tauri://localhost')
  })

  it('a Host naming another machine (DNS rebinding) is not local', () => {
    expect(isLocalHost('127.0.0.1:7890')).toBe(true)
    expect(isLocalHost('localhost:7890')).toBe(true)
    expect(isLocalHost('[::1]:7890')).toBe(true)
    expect(isLocalHost('evil.com:7890')).toBe(false)
    expect(isLocalHost('127.0.0.1.evil.com')).toBe(false)
  })
})

describe('HTTP API', () => {
  it('serves the app window and programs without an Origin (AmiBroker, Excel)', async () => {
    expect((await request(app).get('/api/settings').set('Origin', 'http://tauri.localhost')).status).toBe(200)
    expect((await request(app).get('/api/settings')).status).toBe(200)
  })

  it('refuses other web pages, look-alike names included', async () => {
    for (const origin of ['http://localhost.evil.com', 'https://x.ngrok-free.dev', 'https://evil.com']) {
      const res = await request(app).post('/api/system/clean-database').set('Origin', origin)
      expect(res.status).toBe(403)
    }
  })

  it('refuses a cross-site picture or link (no Origin) but lets the broker login redirect in', async () => {
    const img = await request(app).get('/api/system/pick-folder').set('Sec-Fetch-Site', 'cross-site').set('Sec-Fetch-Mode', 'no-cors')
    expect(img.status).toBe(403)
    const callback = await request(app).get('/api/brokers/callback/fyers').set('Sec-Fetch-Site', 'cross-site').set('Sec-Fetch-Mode', 'navigate')
    expect(callback.status).toBe(400) // reached the route: no login code given
    const ownPage = await request(app).get('/api/settings').set('Sec-Fetch-Site', 'cross-site').set('Referer', 'http://tauri.localhost/')
    expect(ownPage.status).toBe(200)
  })

  it('refuses requests addressed to another host name', async () => {
    const res = await request(app).get('/api/settings').set('Host', 'rebind.evil.com:7890')
    expect(res.status).toBe(403)
  })
})

describe('WebSocket', () => {
  const server = http.createServer(app)
  attachRealtime(server)
  const port = new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as any).port)))
  afterAll(() => server.close())

  const tryConnect = async (origin?: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${await port}/api/status/stream`, origin ? { headers: { Origin: origin } } : {})
    return new Promise<boolean>(resolve => {
      ws.on('open', () => { ws.close(); resolve(true) })
      ws.on('error', () => resolve(false))
    })
  }

  it('lets the app window connect and refuses other web pages', async () => {
    expect(await tryConnect('http://tauri.localhost')).toBe(true)
    expect(await tryConnect('https://evil.com')).toBe(false)
    expect(await tryConnect('http://localhost.evil.com')).toBe(false)
  })
})

describe('AI key', () => {
  it('is saved encrypted in the .env and kept plain only in memory', async () => {
    const fs = await import('fs')
    const path = await import('path')
    const { DATA_DIR } = await import('../src/db')
    const key = 'sk-ant-api03-' + 'x'.repeat(30)
    const res = await request(app).post('/api/ai/key').send({ apiKey: key })
    expect(res.status).toBe(200)
    const saved = fs.readFileSync(path.join(DATA_DIR, '.env'), 'utf8')
    expect(saved).not.toContain(key)
    expect(saved).toMatch(/^ANTHROPIC_API_KEY=enc1:/m)
    expect(process.env.ANTHROPIC_API_KEY).toBe(key)
    delete process.env.ANTHROPIC_API_KEY
  })
})

describe('OAuth callback', () => {
  it('a login code for an account that is not waiting for a login is refused (it used to replace its session)', async () => {
    stmts.insertBroker.run({ id: 'zerodha_kite-live1', broker_type: 'zerodha_kite', label: 'K', credential_ref: 'x', status: 'connected', health_score: 100, reconnect_count_1h: 0, account_id: null, created_at: Date.now(), last_connected_at: null })
    stmts.upsertCredentials.run('zerodha_kite-live1', { apiKey: 'k', apiSecret: 's', accessToken: 't' })
    const res = await request(app).get('/api/brokers/callback/zerodha_kite?request_token=forged&state=zerodha_kite-live1')
    expect(res.status).toBe(404)
    expect(stmts.getCredentials.get('zerodha_kite-live1')?.accessToken).toBe('t')
    stmts.deleteBroker.run('zerodha_kite-live1')
  })
})

describe('secrets in the console', () => {
  it('cuts keys and tokens out of every printed line', () => {
    const line = redactSecrets(`rows [{"id":"fyers-1","api_key":"ABC-100","api_secret":"S3CR3T","access_token":"tok.en.value"}] url ?access_token=xyz&x=1 { apiSecret: 'shh' } Authorization: Bearer abc.def eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlX2hlcmU sk-ant-api03-abcdefghijkl gsk_abcdefghijklmnop`)
    for (const secret of ['ABC-100', 'S3CR3T', 'tok.en.value', 'xyz', 'shh', 'abc.def', 'eyJhbGciOiJIUzI1NiJ9', 'abcdefghijkl', 'abcdefghijklmnop']) {
      expect(line).not.toContain(secret)
    }
    expect(line).toContain('"id":"fyers-1"')
  })

  it('an OAuth callback for an unknown account logs no credential', async () => {
    stmts.insertBroker.run({ id: 'zerodha_kite-sec1', broker_type: 'zerodha_kite', label: 'K', credential_ref: 'x', status: 'connected', health_score: 100, reconnect_count_1h: 0, account_id: null, created_at: Date.now(), last_connected_at: null })
    stmts.upsertCredentials.run('zerodha_kite-sec1', { apiKey: 'KEY-SHOULD-NOT-LEAK', apiSecret: 'SECRET-SHOULD-NOT-LEAK', accessToken: 'TOKEN-SHOULD-NOT-LEAK' })
    const res = await request(app).get('/api/brokers/callback/unknown_type?code=1&state=<script>')
    expect(res.status).toBe(404)
    expect(res.text).not.toContain('<script>')
    const text = getConsoleLines(200).map(l => l.text).join('\n')
    expect(text).not.toMatch(/SHOULD-NOT-LEAK/)
    stmts.deleteBroker.run('zerodha_kite-sec1')
  })
})

describe('settings', () => {
  it('numbers are kept in range, switches become true/false, nonsense is refused', async () => {
    const ok = await request(app).put('/api/settings').send({ logRetentionDays: 99999, autoStartAmiBroker: 'false', logLevel: 'info' })
    expect(ok.status).toBe(200)
    expect(ok.body.logRetentionDays).toBe(365)
    expect(ok.body.autoStartAmiBroker).toBe(false)
    expect((await request(app).put('/api/settings').send({ logLevel: 'everything' })).status).toBe(400)
    expect((await request(app).put('/api/settings').send({ historyChunkDays: 'abc' })).status).toBe(400)
    expect((await request(app).put('/api/settings').send({ amiBrokerPath: 'C:\AmiBroker"\r\ncalc' })).status).toBe(400)
  })
})
