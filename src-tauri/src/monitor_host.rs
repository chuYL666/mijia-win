//! The wall keeps its own window so the household page stays usable beside it.
use crate::error::Result;
use tauri::{Emitter, Manager};
pub const LABEL: &str = "monitor";
const SIZE: (f64, f64) = (1280., 720.);
const MINIMUM: (f64, f64) = (720., 405.);
fn window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window(LABEL)
}
/// An already open wall is raised and asked to reload its camera roster.
pub fn focus(app: &tauri::AppHandle) -> bool {
    let Some(window) = window(app) else {
        return false;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    let _ = app.emit_to(LABEL, "monitor-window-refresh", ());
    true
}
pub async fn open(app: &tauri::AppHandle, owner: &tauri::WebviewWindow) -> Result<()> {
    if focus(app) {
        return Ok(());
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    // The wall shares the main window's WebView2 environment, so the second
    // page reuses the same process, proxy and cookie boundary.
    let requested = owner
        .with_webview(move |webview| {
            let built = tauri::WebviewWindowBuilder::new(
                &handle,
                LABEL,
                tauri::WebviewUrl::App("monitor.html".into()),
            )
            .with_environment(webview.environment())
            .title("米家监控")
            .inner_size(SIZE.0, SIZE.1)
            .min_inner_size(MINIMUM.0, MINIMUM.1)
            .resizable(true)
            .maximizable(true)
            // The wall draws its own titlebar (household switch, exit, window
            // controls), exactly like the main window. Keeping the native frame
            // would stack a second set of minimize/maximize/close buttons.
            .decorations(false)
            .center()
            // The wall paints black on purpose; the native background matches it
            // so the window never flashes white before the first frame.
            .background_color(tauri::webview::Color(0, 0, 0, 255))
            .visible(false)
            .build();
            let _ = send.send(built);
        })
        .map_err(crate::app_settings::storage);
    if let Err(error) = requested {
        return Err(error);
    }
    let window = receive
        .await
        .map_err(crate::app_settings::storage)?
        .map_err(crate::app_settings::storage)?;
    // Revealing the window here (rather than on a page-load callback) guarantees
    // the request always ends with a visible wall, even if the page fails.
    let _ = window.show();
    let _ = window.set_focus();
    app.state::<crate::app_runtime::Runtime>()
        .monitor
        .store(true, std::sync::atomic::Ordering::Release);
    // The wall is a 16:9 surface; the same policy keeps it fitted while docked
    // beside other windows and restores nothing on a fresh window.
    let _ = crate::monitor_window::set(&window, true).await;
    Ok(())
}
pub fn close(app: &tauri::AppHandle) {
    if let Some(window) = window(app) {
        let _ = window.close();
    }
}
pub fn closed(app: &tauri::AppHandle) {
    // Shutdown destroys windows after the runtime may already be gone.
    if let Some(runtime) = app.try_state::<crate::app_runtime::Runtime>() {
        runtime
            .monitor
            .store(false, std::sync::atomic::Ordering::Release);
    }
    let _ = app.emit_to("main", "monitor-window-state", false);
}
