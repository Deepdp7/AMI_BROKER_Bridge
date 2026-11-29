/**
 * Buy / Sell in a plain browser (no desktop window to open): the same ticket in a dialog.
 * Listens for openTradeWindow's event.
 */
import { useEffect, useState } from 'react'
import { ArrowLeftRight } from 'lucide-react'
import { Dialog, DialogHeader } from '../ui/Dialog'
import { TradePanel } from './TradePanel'
import { TRADE_EVENT, type TradePrefill } from '../../lib/trade'

export function TradeDialogHost() {
  const [open, setOpen] = useState<TradePrefill | null>(null)
  useEffect(() => {
    const onOpen = (e: Event) => setOpen(prev => prev ?? ((e as CustomEvent<TradePrefill>).detail || {}))
    window.addEventListener(TRADE_EVENT, onOpen)
    return () => window.removeEventListener(TRADE_EVENT, onOpen)
  }, [])
  return (
    <Dialog open={!!open} onClose={() => setOpen(null)} width={420} label="Buy / Sell">
      <DialogHeader title="Buy / Sell" icon={<ArrowLeftRight size={18} color="var(--accent)" />} onClose={() => setOpen(null)} />
      <div style={{ height: 'min(680px, 80vh)', marginTop: '0.5rem' }}>
        {open && <TradePanel initial={open} />}
      </div>
    </Dialog>
  )
}
