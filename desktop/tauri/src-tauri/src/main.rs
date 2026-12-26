//! Limitless Resume desktop shell (Tauri 2).
//!
//! Contract with `limitless ui` (src/cli/ui.ts):
//!   --ctl-port <port>          loopback control plane port (daemon owned)
//!   --handoff-nonce <nonce>    one-time 60s nonce → /auth?t=… exchanges it for an
//!                              HttpOnly cookie inside the webview; the long-lived
//!                              control token NEVER reaches a command line or URL.
//!   --minimized                start minimized (visible only as a tray icon).
//!
//! Behavior: single instance (second launch focuses the existing window),
//! tray icon with Show/Quit, close hides to tray (supervision lives in the
//! daemon process, closing this shell never stops it).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{
    tray::{TrayIconBuilder, TrayIconEvent},
    Manager, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_single_instance::init as single_instance;

fn parse_arg(args: &[String], flag: &str) -> Option<String> {
    let i = args.iter().position(|a| a == flag)?;
    args.get(i + 1).map(|v| v.to_string()).filter(|v| !v.is_empty())
}

/// The authenticated dashboard URL from a command line, if the launcher
/// passed one (`limitless ui` does). `None` means the shell was started on its
/// own — for example from the Start Menu — and must show the fallback page.
fn dashboard_url(args: &[String]) -> Option<tauri::Url> {
    let port = parse_arg(args, "--ctl-port")?;
    let raw = match parse_arg(args, "--handoff-nonce") {
        Some(n) => format!("http://127.0.0.1:{port}/auth?t={n}"),
        None => format!("http://127.0.0.1:{port}/"),
    };
    raw.parse().ok()
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// The window may only ever stay on the daemon's loopback origin. Documentation
/// links found in the UI leave the shell and open in the user's browser instead,
/// so a link can never replace the dashboard or inherit its control cookie.
fn loopback_navigation(url: &tauri::Url) -> bool {
    if url.scheme() == "about" {
        return true; // initial about:blank when launched without a daemon
    }
    // Bundled fallback page ("shell.html") — local assets only.
    if url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost") {
        return true;
    }
    let loopback = matches!(url.host_str(), Some("127.0.0.1") | Some("localhost") | Some("::1"));
    if loopback && (url.scheme() == "http" || url.scheme() == "https") {
        return true;
    }
    if url.scheme() == "http" || url.scheme() == "https" {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
    false
}

fn main() {
    // Args BEFORE tauri::Builder consumes them (std::env::args includes program name;
    // tauri passes plugin-injected args through its invoke system — we only need ours).
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let minimized = raw.iter().any(|a| a == "--minimized");

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(single_instance(|app, args, _cwd| {
            // A second `limitless ui` carries a fresh nonce. Navigate the
            // existing window instead of only focusing a stale/blank one.
            if let Some(url) = dashboard_url(&args) {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.navigate(url);
                }
            }
            show_main(app);
        }))
        .setup(move |app| {
            let handle = app.handle();

            // The control-plane URL: /auth?t=<nonce> sets the HttpOnly cookie and
            // redirects to the real app ("/"). Without args we still open the app
            // root — it renders the unauthorized HTML state and never blocks login.
            let url = match dashboard_url(&raw) {
                Some(url) => WebviewUrl::External(url),
                // Launched on its own (Start Menu shortcut): show a real page,
                // not a black about:blank window.
                None => WebviewUrl::App("shell.html".into()),
            };

            let mut win = WebviewWindowBuilder::new(
                handle,
                "main",
                url,
            )
            .title("Limitless Resume")
            .inner_size(1080.0, 720.0)
            .min_inner_size(860.0, 520.0)
            .on_navigation(loopback_navigation);
            if minimized {
                win = win.visible(false);
            }
            win.build()?;

            // Tray: click shows the window; menu offers Show / Quit.
            let tray = TrayIconBuilder::with_id("limitless-tray")
                .icon(handle.default_window_icon().cloned().expect("embedded icon"))
                .tooltip("Limitless Resume — supervision running in the background")
                .show_menu_on_left_click(false)
                .menu(
                    &tauri::menu::MenuBuilder::new(handle)
                        .text("show", "Show dashboard")
                        .text("quit", "Quit shell (supervision keeps running)")
                        .build()?,
                )
                .on_menu_event(|app, ev| match ev.id().0.as_str() {
                    "show" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if matches!(ev, TrayIconEvent::Click { button: tauri::tray::MouseButton::Left, button_state: tauri::tray::MouseButtonState::Up, .. }) {
                        show_main(tray.app_handle());
                    }
                })
                .build(handle)?;
            let _ = tray.set_visible(true);

            // Close hides to tray (the daemon owns supervision; the shell is a viewer).
            let wh = handle.clone();
            let window = handle.get_webview_window("main").expect("main window");
            window.on_window_event(move |ev| match ev {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    if let Some(w) = wh.get_webview_window("main") {
                        let _ = w.hide();
                    }
                }
                _ => {}
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running desktop shell");
}
