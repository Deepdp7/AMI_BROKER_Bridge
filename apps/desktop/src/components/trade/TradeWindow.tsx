/**
 * The Buy / Sell window (opened by src-tauri/src/trade_window.rs). Two sizes:
 *  - mini (default): a two-line bar above AmiBroker (symbol, price, quantity, Buy, Sell)
 *  - full: the whole ticket with stop-loss orders, Orders and Positions, under its own title bar
 * The size is remembered. main.tsx draws this instead of the app when the window marker is set.
 */
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { ChevronUp, Minus, Pin, PinOff, X } from 'lucide-react'
import appIcon from '../../assets/brand/app-icon.png'
import { TradePanel } from './TradePanel'
import { usePref } from '../../hooks/usePref'
import type { TradePrefill } from '../../lib/trade'
import './trade.css'

/** Logical pixels of each size, and the smallest each may be dragged to */
export const TRADE_SIZES = {
  mini: { width: 440, height: 88, minWidth: 400, minHeight: 88 },
  full: { width: 400, height: 680, minWidth: 360, minHeight: 560 },
} as const

type AppWindow = Awaited<ReturnType<typeof getWindow>>
async function getWindow() {
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  return getCurrentWindow()
}

async function applySize(win: AppWindow, mode: keyof typeof TRADE_SIZES) {
  const { LogicalSize } = await import('@tauri-apps/api/dpi')
  const s = TRADE_SIZES[mode]
  // Smaller first: the minimum of the size being left would stop the window shrinking
  await win.setMinSize(new LogicalSize(Math.min(s.minWidth, TRADE_SIZES.mini.minWidth), Math.min(s.minHeight, TRADE_SIZES.mini.minHeight)))
  await win.setSize(new LogicalSize(s.width, s.height))
  await win.setMinSize(new LogicalSize(s.minWidth, s.minHeight))
}

export function TradeWindow() {
  const initial = (window as any).__DATABRIDGE_TRADE__ as TradePrefill | undefined
  const [win, setWin] = useState<AppWindow | null>(null)
  const [pinned, setPinned] = useState(true)
  const [mode, setMode] = usePref<'mini' | 'full'>('trade.windowSize', 'mini')

  useEffect(() => {
    document.title = 'Buy / Sell · DataBridge Pro'
    getWindow().then(setWin).catch(() => {})
  }, [])
  useEffect(() => {
    if (win) applySize(win, mode).catch(() => {})
  }, [win, mode])

  const onBarMouseDown = (e: ReactMouseEvent) => {
    if (e.button !== 0 || !win) return
    if ((e.target as HTMLElement).closest('[data-no-drag], input, select, button')) return
    win.startDragging().catch(() => {})
  }
  const togglePin = () => {
    const next = !pinned
    setPinned(next)
    win?.setAlwaysOnTop(next).catch(() => setPinned(!next))
  }

  const chrome = (
    <>
      <button className="tw-btn" data-on={pinned} onClick={togglePin} title={pinned ? 'Stays above other windows (click to stop)' : 'Keep above other windows'} aria-label={pinned ? 'Stop keeping on top' : 'Keep on top'}>
        {pinned ? <Pin size={13} /> : <PinOff size={13} />}
      </button>
      <button className="tw-btn" onClick={() => win?.minimize().catch(() => {})} aria-label="Minimize"><Minus size={13} /></button>
      <button className="tw-btn tw-btn--close" onClick={() => win?.close().catch(() => {})} aria-label="Close"><X size={13} /></button>
    </>
  )

  // One tree for both sizes: the ticket keeps its state (an order's outcome) when the size changes
  return (
    <div className="tw" data-mode={mode}>
      {mode === 'full' && (
        <header className="tw-bar" onMouseDown={onBarMouseDown}>
          <img src={appIcon} alt="" draggable={false} />
          <div className="tw-title">Buy / Sell <span>· DataBridge Pro</span></div>
          <div data-no-drag style={{ display: 'flex' }}>
            <button className="tw-btn" onClick={() => setMode('mini')} title="Back to the small bar" aria-label="Small bar"><ChevronUp size={14} /></button>
            {chrome}
          </div>
        </header>
      )}
      <div style={{ flex: 1, minHeight: 0 }}>
        <TradePanel
          initial={initial}
          mini={mode === 'mini'}
          onExpand={() => setMode('full')}
          chrome={mode === 'mini' ? chrome : undefined}
          onDragStart={onBarMouseDown}
        />
      </div>
    </div>
  )
}
