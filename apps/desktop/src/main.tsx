import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import './styles/index.css'
import App from './app/App.tsx'
import { TradeWindow } from './components/trade/TradeWindow'
import { installNativeFeel } from './lib/nativeFeel'
import { applyMotionPref, applyTheme } from './hooks/usePref'
import { restoreSnapshot } from './lib/startupSnapshot'

// The Buy / Sell window (src-tauri/src/trade_window.rs) shows the same page with this marker:
// it draws the order ticket alone, without the app around it
const tradeWindow = (window as any).__DATABRIDGE_WINDOW__ === 'trade'

installNativeFeel()
applyMotionPref()
applyTheme() // before the first paint, so the chosen colours never flash the default
if (!tradeWindow) restoreSnapshot() // last session's symbols and prices: the window opens filled in

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {tradeWindow ? <TradeWindow /> : (
      <HashRouter>
        <App />
      </HashRouter>
    )}
  </StrictMode>,
)
