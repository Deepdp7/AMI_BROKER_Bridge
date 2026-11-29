/**
 * Showing a symbol in AmiBroker: clicking a symbol in DataBridge Pro switches AmiBroker's active
 * chart to it (a new chart window when none is open), through AmiBroker's OLE interface
 * (ActiveDocument.Name / Documents.Open). Symbols AmiBroker doesn't have yet are added first.
 *
 * One PowerShell process stays open for this and takes a ticker per line, so a click doesn't
 * wait for PowerShell to start each time; it closes after a few idle minutes. Like
 * symbolDetails, AmiBroker's objects are called by name through IDispatch (PowerShell sees no
 * members on them), and only while Broker.exe runs: creating the object otherwise starts a
 * hidden AmiBroker.
 */
import fs from 'fs'
import path from 'path'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { DATA_DIR } from '../db'

const PS_SCRIPT = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$BF = [Reflection.BindingFlags]
function Get-Prop($o, $n, $a = $null) { , [System.__ComObject].InvokeMember($n, $BF::GetProperty, $null, $o, $a) }
function Set-Prop($o, $n, $v) { [void][System.__ComObject].InvokeMember($n, $BF::SetProperty, $null, $o, @($v)) }
function Invoke-Com($o, $n, $a) { , [System.__ComObject].InvokeMember($n, $BF::InvokeMethod, $null, $o, $a) }
function Say($text) { [Console]::Out.WriteLine($text); [Console]::Out.Flush() }
$ab = $null
Say 'READY'
while ($true) {
  $t = [Console]::In.ReadLine()
  if ($null -eq $t) { break }
  $t = $t.Trim()
  if ($t -eq '') { continue }
  if (-not (Get-Process -Name Broker -ErrorAction SilentlyContinue)) { $ab = $null; Say 'NOT_RUNNING'; continue }
  try {
    if ($null -eq $ab) { $ab = New-Object -ComObject Broker.Application }
    $stocks = Get-Prop $ab 'Stocks'
    if ($null -eq (Get-Prop $stocks 'Item' @($t))) { [void](Invoke-Com $stocks 'Add' @($t)) }
    $doc = $null
    try { $doc = Get-Prop $ab 'ActiveDocument' } catch { $doc = $null }
    if ($null -ne $doc) { Set-Prop $doc 'Name' $t; Say 'OK switched' }
    else { [void](Invoke-Com (Get-Prop $ab 'Documents') 'Open' @($t)); Say 'OK opened' }
  } catch {
    $ab = $null
    $m = $_.Exception.Message
    if ($_.Exception.InnerException) { $m = $_.Exception.InnerException.Message }
    Say ('ERROR ' + ($m -replace '\\s+', ' '))
  }
}
`

const IDLE_CLOSE_MS = 5 * 60_000
const ANSWER_TIMEOUT_MS = 20_000

interface Waiter { resolve: (line: string) => void; timer: NodeJS.Timeout }

let worker: ChildProcessWithoutNullStreams | null = null
let ready: Promise<void> | null = null
let waiters: Waiter[] = []
let idleTimer: NodeJS.Timeout | null = null
/** One click at a time: each line's answer belongs to the oldest waiter */
let chain: Promise<unknown> = Promise.resolve()

function stopWorker() {
  const w = worker
  worker = null
  ready = null
  for (const x of waiters) { clearTimeout(x.timer); x.resolve('ERROR AmiBroker did not answer') }
  waiters = []
  if (w) { try { w.stdin.end(); w.kill() } catch { /* gone */ } }
}

async function startWorker(): Promise<void> {
  const dir = path.join(DATA_DIR, 'amibroker')
  await fs.promises.mkdir(dir, { recursive: true })
  const script = path.join(dir, 'show-symbol.ps1')
  await fs.promises.writeFile(script, PS_SCRIPT)
  const w = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true })
  worker = w
  let buffer = ''
  let onReady: (() => void) | null = null
  const readyNow = new Promise<void>((resolve, reject) => {
    onReady = resolve
    w.once('error', reject)
    setTimeout(() => reject(new Error('PowerShell did not start')), ANSWER_TIMEOUT_MS).unref()
  })
  w.stdout.setEncoding('utf8')
  w.stdout.on('data', (chunk: string) => {
    buffer += chunk
    let nl: number
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      if (line === 'READY') { onReady?.(); onReady = null; continue }
      const waiter = waiters.shift()
      if (waiter) { clearTimeout(waiter.timer); waiter.resolve(line) }
    }
  })
  w.stderr.on('data', () => { /* PowerShell's own noise; answers come on stdout */ })
  w.on('exit', () => { if (worker === w) stopWorker() })
  return readyNow
}

async function ask(ticker: string): Promise<string> {
  try {
    if (!worker || !ready) ready = startWorker()
    await ready
  } catch (err: any) {
    stopWorker()
    return `ERROR ${err?.message || err}`
  }
  const w = worker
  if (!w) return 'ERROR PowerShell closed'
  return new Promise<string>(resolve => {
    const timer = setTimeout(() => {
      // Stuck (AmiBroker busy with a modal dialog?): started fresh next time
      stopWorker()
      resolve('ERROR AmiBroker did not answer in time (is a dialog open in AmiBroker?)')
    }, ANSWER_TIMEOUT_MS)
    waiters.push({ resolve, timer })
    w.stdin.write(ticker.replace(/[\r\n]/g, '') + '\n')
  })
}

export type ShowResult =
  | { ok: true; how: 'switched' | 'opened' }
  | { ok: false; reason: 'not-running' | 'error'; message: string }

/** Switches AmiBroker's active chart to `ticker` (opens a chart when none is open) */
export function showInAmiBroker(ticker: string): Promise<ShowResult> {
  const run = chain.then(async (): Promise<ShowResult> => {
    if (idleTimer) clearTimeout(idleTimer)
    const answer = await ask(ticker)
    idleTimer = setTimeout(stopWorker, IDLE_CLOSE_MS)
    idleTimer.unref()
    if (answer.startsWith('OK')) return { ok: true, how: answer.includes('opened') ? 'opened' : 'switched' }
    if (answer === 'NOT_RUNNING') return { ok: false, reason: 'not-running', message: 'AmiBroker is not running' }
    return { ok: false, reason: 'error', message: answer.replace(/^ERROR\s*/, '') || 'AmiBroker refused' }
  })
  chain = run.catch(() => undefined)
  return run
}

process.on('exit', () => stopWorker())
