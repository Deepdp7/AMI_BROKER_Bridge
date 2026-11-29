/**
 * The AmiBroker plugin channel (amibroker/ipcServer.ts), on a free port: answers come back in
 * the order they were asked, and a web page's HTTP request can't send commands through it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import net from 'net'
import { startAmiBrokerIpc } from '../src/amibroker/ipcServer'
import { stmts, upsertBarsToHistory } from '../src/db'

let server: net.Server
let port = 0

beforeAll(async () => {
  server = startAmiBrokerIpc(0)
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  port = (server.address() as net.AddressInfo).port
})
afterAll(() => { server.close() })

function connect(): Promise<net.Socket> {
  return new Promise(resolve => { const s = net.connect(port, '127.0.0.1', () => resolve(s)) })
}

describe('AmiBroker channel', () => {
  it('answers two GET_QUOTES in the order they were sent', async () => {
    const t0 = Math.floor((Date.now() - 3 * 86_400_000) / 60_000) * 60_000
    for (const [ticker, n] of [['IPCA', 3], ['IPCB', 1]] as const) {
      stmts.insertSymbol.run({ broker_id: 'orphaned', instrument_id: ticker, amibroker_ticker: ticker, exchange: 'NSE', instrument_type: 'EQ', raw_symbol: ticker, created_at: Date.now() })
      await upsertBarsToHistory(ticker, Array.from({ length: n }, (_, i) => ({ ts: t0 + i * 60_000, open: 1, high: 1, low: 1, close: 1, volume: 1 })))
    }
    const s = await connect()
    let text = ''
    s.on('data', d => { text += d.toString() })
    s.write('GET_QUOTES IPCA\nGET_QUOTES IPCB\n')
    await new Promise(r => setTimeout(r, 1500))
    s.destroy()
    // Pushed QUOTE/STATUS lines are left out; what remains is the two answers, each ending in END
    const answers = text.split('\n').filter(l => /^\d+,|^END$/.test(l)).join('\n').split('END').map(a => a.trim()).filter(Boolean)
    expect(answers.map(a => a.split('\n').length)).toEqual([3, 1])
  })

  it('closes a connection that sends an HTTP request (a web page posting to the port)', async () => {
    const s = await connect()
    s.resume() // read what is pushed (status, quotes): 'close' comes only after that
    const closed = new Promise<boolean>(resolve => { s.on('close', () => resolve(true)); setTimeout(() => resolve(false), 2000) })
    s.write('POST / HTTP/1.1\r\nHost: 127.0.0.1:7891\r\nContent-Type: text/plain\r\n\r\nCMD|TODAY_ALL\n')
    expect(await closed).toBe(true)
  })
})
