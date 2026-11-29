//! The Buy / Sell window: a small window of its own that stays above AmiBroker, so orders can be
//! placed while looking at a chart. It shows the same page as the main window; the
//! `__DATABRIDGE_WINDOW__` marker makes that page draw the order ticket instead of the app (see
//! apps/desktop/src/main.tsx). Opening it again brings it forward with the side (and symbol)
//! asked for. Its permissions are in capabilities/trade.json.

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub const LABEL: &str = "trade";

/// What the window opens on: Buy or Sell, and a symbol when one was clicked
fn prefill_json(side: &str, ticker: Option<&str>) -> String {
    serde_json::json!({ "side": side, "ticker": ticker }).to_string()
}

/// Plain tickers only (TCS, M&M, RELIANCE26DECFUT): anything else is dropped, not passed to the page
fn clean_ticker(ticker: Option<String>) -> Option<String> {
    ticker.filter(|t| {
        !t.is_empty() && t.len() <= 40 && t.chars().all(|c| c.is_ascii_alphanumeric() || "&-_.".contains(c))
    })
}

/// Async on purpose: on Windows, building a webview window inside a synchronous command
/// deadlocks (the window frame appears, its page never loads: a black window)
#[tauri::command]
pub async fn open_trade_window(app: AppHandle, side: Option<String>, ticker: Option<String>) -> Result<(), String> {
    let side = if side.as_deref() == Some("SELL") { "SELL" } else { "BUY" };
    let ticker = clean_ticker(ticker);
    let prefill = prefill_json(side, ticker.as_deref());

    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.eval(&format!(
            "window.dispatchEvent(new CustomEvent('databridge:trade', {{ detail: {prefill} }}))"
        ));
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    let window = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("index.html".into()))
        .title("Buy / Sell · DataBridge Pro")
        .initialization_script(format!(
            "window.__DATABRIDGE_WINDOW__ = 'trade'; window.__DATABRIDGE_TRADE__ = {prefill};"
        ))
        // The small bar first (the page grows it to the full ticket when that was used last;
        // sizes in apps/desktop/src/components/trade/TradeWindow.tsx)
        .inner_size(440.0, 88.0)
        .center()
        .min_inner_size(400.0, 88.0)
        .resizable(true)
        .decorations(false)
        .shadow(true)
        .always_on_top(true)
        .background_color(tauri::window::Color(14, 14, 14, 255))
        .focused(true)
        .build()
        .map_err(|e| e.to_string())?;

    #[cfg(windows)]
    crate::window_chrome::make_webview_native(&window);
    #[cfg(not(windows))]
    let _ = window;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_tickers_reach_the_page() {
        assert_eq!(clean_ticker(Some("M&M".into())), Some("M&M".into()));
        assert_eq!(clean_ticker(Some("RELIANCE26DECFUT".into())), Some("RELIANCE26DECFUT".into()));
        assert_eq!(clean_ticker(Some("x'});alert(1);//".into())), None);
        assert_eq!(clean_ticker(Some(String::new())), None);
        assert_eq!(clean_ticker(None), None);
    }

    #[test]
    fn prefill_is_json() {
        assert_eq!(prefill_json("SELL", Some("TCS")), r#"{"side":"SELL","ticker":"TCS"}"#);
        assert_eq!(prefill_json("BUY", None), r#"{"side":"BUY","ticker":null}"#);
    }
}
