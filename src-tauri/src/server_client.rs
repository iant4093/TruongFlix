//! A server gets its own origin and web storage. It cannot invoke desktop commands,
//! navigate to local content or open other windows. Closing it restores the library.
pub(crate) mod native;
use std::{path::PathBuf, time::Duration};
use tauri::{
    webview::{NewWindowResponse, PermissionResponse, WebviewWindowBuilder},
    AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WindowEvent,
};

#[cfg(feature = "source-browser-smoke")]
pub(crate) mod smoke;

pub(crate) const LABEL: &str = "server-client";
const RETURN_PATH: &str = "/_truongflix/return";
const SWITCH_PATH: &str = "/_truongflix/switch";
const ADDRESS_ERROR: &str = "Enter the server address, including its port if needed.";
const UNREACHABLE: &str =
    "Can’t reach the server. Check the address and whether TruongFlix is running.";

fn server_url(address: &str) -> Result<Url, &'static str> {
    let trimmed = address.trim();
    if trimmed.is_empty()
        || trimmed.len() > 1024
        || trimmed.contains(['\\', '#', '?', '@'])
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err(ADDRESS_ERROR);
    }
    let bare = !trimmed.contains("://");
    let raw = if bare {
        format!("http://{trimmed}")
    } else {
        trimmed.to_owned()
    };
    let authority = raw.split_once("://").unwrap().1.trim_end_matches('/');
    if authority.contains('/') || authority.ends_with(':') || authority.is_empty() {
        return Err(ADDRESS_ERROR);
    }
    let mut url = Url::parse(&raw).map_err(|_| ADDRESS_ERROR)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port() == Some(0)
        || url.path() != "/"
    {
        return Err(ADDRESS_ERROR);
    }
    if bare && !authority.rsplit(']').next().unwrap_or("").contains(':') {
        url.set_port(Some(8732)).map_err(|_| ADDRESS_ERROR)?;
    }
    Ok(url)
}

async fn check_host(url: Url) -> Result<(), &'static str> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| UNREACHABLE)?;
    let mut response = client.get(url).send().await.map_err(|_| UNREACHABLE)?;
    if response.status().as_u16() == 403 {
        return Err("Enable browser access in Settings → Devices on the server.");
    }
    if response.status().is_success() {
        let mut html = Vec::new();
        while html.len() < 65536 {
            let Some(bytes) = response.chunk().await.map_err(|_| UNREACHABLE)? else {
                break;
            };
            html.extend_from_slice(&bytes[..bytes.len().min(65536 - html.len())]);
            let text = String::from_utf8_lossy(&html);
            if text.contains("<title>TruongFlix</title>")
                && text.contains("tf-web")
                && text.contains("id=\"root\"")
            {
                return Ok(());
            }
        }
    }
    Err("That address didn’t return a TruongFlix server. Copy the address from Settings → Devices.")
}

/// The server window stays hidden behind native playback. It must not keep
/// the process alive when the player window is closed. Hiding to the tray
/// cancels the close, so no Destroyed event is sent in that case.
pub(crate) fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    if matches!(event, WindowEvent::Destroyed) && window.label() == "main" {
        if let Some(client) = window.app_handle().get_webview_window(LABEL) {
            let _ = client.destroy();
        }
    }
}

pub(crate) fn focus(app: &AppHandle) -> bool {
    if native::video_open() {
        return false;
    }
    let Some(client) = app.get_webview_window(LABEL) else {
        return false;
    };
    let _ = client.unminimize();
    let _ = client.show();
    let _ = client.set_focus();
    true
}

fn navigate(app: &AppHandle, home: &Url, url: &Url, viewer: &native::Viewer) -> bool {
    if url.origin() != home.origin() || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if matches!(
        url.path(),
        native::PLAY
            | native::STOP
            | native::MARKERS
            | native::CONTROL
            | native::PLAYERS
            | native::QUEUE
            | native::TOOL
    ) {
        native::navigate(app, home, url, viewer);
        return false;
    }
    if matches!(url.path(), RETURN_PATH | SWITCH_PATH) {
        let switch = url.path() == SWITCH_PATH;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(viewer) = handle.get_webview_window(LABEL) {
                if viewer.close().is_ok() && switch {
                    let _ = handle.emit_to("main", "choose-server", ());
                }
            }
        });
        return false;
    }
    matches!(url.path(), "/" | "/remote.html" | "/offline")
}

fn open(app: &AppHandle, home: Url, _storage: PathBuf) -> Result<(), String> {
    if focus(app) {
        return Err("A server is already open.".into());
    }
    let main = app
        .get_webview_window("main")
        .ok_or("Local library closed")?;
    if !main.is_visible().unwrap_or(false) || crate::updater::stopping() {
        return Err("Open TruongFlix to connect to this server.".into());
    }
    if crate::player::active() {
        return Err("Close the local video before opening a server.".into());
    }
    let scale = main.scale_factor().unwrap_or(1.);
    let size = main
        .inner_size()
        .map(|s| s.to_logical::<f64>(scale))
        .unwrap_or(tauri::LogicalSize::new(1280., 800.));
    let handle = app.clone();
    let viewer = native::Viewer::default();
    let navigation = viewer.clone();
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(home.clone()))
        .title(format!(
            "TruongFlix · {}",
            home.host_str().unwrap_or("Server")
        ))
        .inner_size(size.width, size.height)
        .min_inner_size(800., 500.)
        .visible(false)
        .background_color(tauri::window::Color(20, 20, 20, 255))
        .initialization_script(
            r#"
            // Never offer the previous session to a forgotten or replaced server.
            if (window === window.top && location.hash === '#tf-tv-sign-in') {
                localStorage.removeItem('tf-remote-token');
                localStorage.removeItem('tf-offline-profile');
                sessionStorage.removeItem('tf-remote-who');
                history.replaceState(history.state, '', location.pathname + location.search);
            }
            window.__TRUONGFLIX_CLIENT__ = true;
            window.__TRUONGFLIX_NATIVE__ = true;
            window.__TRUONGFLIX_TOOLS__ = true;
            addEventListener('contextmenu', e => e.preventDefault());
            addEventListener('keydown', e => {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') e.preventDefault();
            });
        "#,
        )
        .on_navigation(move |url| navigate(&handle, &home, url, &navigation))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .on_download(|_, _| false);
    #[cfg(target_os = "macos")]
    let builder = builder.profile_identifier(if cfg!(feature = "source-browser-smoke") {
        *b"TruongClientTest"
    } else {
        *b"TruongFlixRemote"
    });
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let builder = builder.data_directory(_storage);
    let client = builder
        .build()
        .map_err(|_| "Couldn’t open the server window.")?;
    let handle = app.clone();
    client.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            native::destroyed(&handle, &viewer);
            let _ = handle.emit_to("main", "server-client-active", false);
            crate::background::restore_library(&handle);
        }
    });
    #[cfg(target_os = "macos")]
    let _ = crate::window::configure_main(&client);
    if let Ok(position) = main.outer_position() {
        let _ = client.set_position(position);
    }
    if main.is_maximized().unwrap_or(false) {
        let _ = client.maximize();
    }
    if main.is_fullscreen().unwrap_or(false) {
        let _ = client.set_fullscreen(true);
    }
    if client.show().is_err() {
        let _ = client.destroy();
        return Err("Couldn’t show the server window.".into());
    }
    let _ = app.emit_to("main", "server-client-active", true);
    crate::background::hide_main(app);
    let _ = client.set_focus();
    Ok(())
}

async fn server_details(home: &Url) -> Option<crate::nearby::Description> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let mut response = client
        .get(home.join("/api/server/info").ok()?)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 1024 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    crate::nearby::Description::parse(&bytes)
}

/// Validate on the networking runtime, then build on the UI thread (WebView2 requires this).
#[tauri::command]
pub async fn connect_server(
    window: WebviewWindow,
    address: String,
    startup: Option<bool>,
    expected_id: Option<String>,
    fresh_sign_in: Option<bool>,
) -> Result<serde_json::Value, String> {
    if window.label() != "main" {
        return Err("Open a server from the local library.".into());
    }
    if startup == Some(true) && crate::updater::starts_hidden(window.app_handle()) {
        return Ok(serde_json::Value::Null);
    }
    let mut home = server_url(&address)?;
    let (check, info) = tokio::join!(check_host(home.clone()), server_details(&home));
    check?;
    if expected_id.is_some() && expected_id.as_ref() != info.as_ref().map(|i| &i.id) {
        return Err("The server at this address has changed. Verify the address and forget the old entry before connecting.".into());
    }
    let origin = home.origin().ascii_serialization();
    if fresh_sign_in == Some(true) {
        home.set_fragment(Some("tf-tv-sign-in"));
    }
    let app = window.app_handle().clone();
    let storage = crate::storage::paths(&app).data.join("server-client");
    let (done, ready) = tokio::sync::oneshot::channel();
    window
        .run_on_main_thread(move || {
            let _ = done.send(open(&app, home, storage));
        })
        .map_err(|e| e.to_string())?;
    ready
        .await
        .map_err(|_| "The window closed while connecting.")??;
    Ok(serde_json::json!({
        "address": origin,
        "name": info.as_ref().map(|i| &i.name),
        "id": info.as_ref().map(|i| &i.id)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_explicit_origins_and_local_server_shortcuts() {
        for (typed, resolved) in [
            ("media.local", "http://media.local:8732/"),
            ("192.168.1.7:8888", "http://192.168.1.7:8888/"),
            ("[::1]", "http://[::1]:8732/"),
            ("[::1]:8739", "http://[::1]:8739/"),
            ("server:80", "http://server/"),
            ("  https://Home.example/ ", "https://home.example/"),
        ] {
            assert_eq!(server_url(typed).unwrap().as_str(), resolved);
        }
        for bad in [
            "",
            "file:///a",
            "tauri://localhost",
            "http://user:pw@host",
            "https://example.org/path",
            "host#local",
            "http://example.org?code=123456",
            "host:0",
            "server\\path",
            "a b",
            "http:///wrong",
        ] {
            assert!(server_url(bad).is_err(), "{bad}");
        }
    }
}
