/**
 * Clicking a symbol in the app shows it in AmiBroker (POST /api/symbols/show). AmiBroker itself
 * is stood in for here: a test must never switch the charts of an AmiBroker open on this PC.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'

const h = vi.hoisted(() => ({ show: vi.fn() }))
vi.mock('../src/amibroker/showSymbol', () => ({ showInAmiBroker: h.show }))

const post = async (body: object) => {
  const { app } = await import('../src/app')
  return request(app).post('/api/symbols/show').set('Host', '127.0.0.1:7890').send(body)
}

describe('showing a symbol in AmiBroker', () => {
  beforeEach(() => h.show.mockReset())

  it("switches AmiBroker's chart", async () => {
    h.show.mockResolvedValue({ ok: true, how: 'switched' })
    const res = await post({ ticker: 'M&M' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, how: 'switched' })
    expect(h.show).toHaveBeenCalledWith('M&M')
  })

  it('409 when AmiBroker is not running, 502 when it refused', async () => {
    h.show.mockResolvedValueOnce({ ok: false, reason: 'not-running', message: 'AmiBroker is not running' })
    const off = await post({ ticker: 'TCS' })
    expect(off.status).toBe(409)
    expect(off.body.error).toBe('AmiBroker is not running')
    h.show.mockResolvedValueOnce({ ok: false, reason: 'error', message: 'busy' })
    expect((await post({ ticker: 'TCS' })).status).toBe(502)
  })

  it('refuses anything that is not a ticker', async () => {
    for (const ticker of ['', 'TCS\nINFY', 'a;b', 'x'.repeat(41)]) {
      expect((await post({ ticker })).status).toBe(400)
    }
    expect(h.show).not.toHaveBeenCalled()
  })
})
