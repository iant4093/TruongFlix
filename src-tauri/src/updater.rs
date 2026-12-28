//! Signed desktop updates. No webview can choose a URL, a command, or an installer.
use crate::auto_update::{self, AutoUpdater, BUSY_ERROR_PREFIX};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Listener, Manager, WebviewWindow};
use tauri_plugin_updater::UpdaterExt;

static INSTALLING: AtomicBool = AtomicBool::new(false);
static QUIESCING: AtomicBool = AtomicBool::new(false);
static NEXT: AtomicU64 = AtomicU64::new(1);

struct Guard(&'static AtomicBool);
impl Guard {
    fn take(flag: &'static AtomicBool) -> Result<Self, String> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map(|_| Self(flag))
            .map_err(|_| format!("{BUSY_ERROR_PREFIX}An update is already in progress."))
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub fn stopping() -> bool {
    QUIESCING.load(Ordering::SeqCst)
}

fn main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Main window required".into())
    }
}

// The signed installer in latest.json is for an installed copy. Portable users
// get the archive for their running binary's architecture, even under emulation.
fn portable_asset(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("windows", "x86_64") => Some("TruongFlix-Windows-Portable-x64.zip"),
        ("linux", "x86_64") => Some("TruongFlix-Linux-x64.AppImage"),
        ("linux", "aarch64") => Some("TruongFlix-Linux-arm64.AppImage"),
        _ => None,
    }
}

#[tauri::command]
pub async fn check_update_feed(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Option<serde_json::Value>, String> {
    main_window(&window)?;
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    let portable = if crate::portable::active() {
        Some(
            portable_asset(std::env::consts::OS, std::env::consts::ARCH)
                .ok_or("No portable update is available for this platform.")?,
        )
    } else {
        None
    };
    Ok(update.map(|u| {
        serde_json::json!({
            "version":u.version,"currentVersion":u.current_version,"notes":u.body,
            "portableAsset":portable,
            "date":u.date.map(|date|date.to_string())
        })
    }))
}

#[tauri::command]
pub async fn install_native_update(
    window: WebviewWindow,
    app: AppHandle,
    version: String,
) -> Result<(), String> {
    main_window(&window)?;
    install(app, version, false).await
}

// A fresh reply is required each time. A frozen, loading or closed window never counts as idle.
async fn window_busy(app: &AppHandle, automatic: bool) -> Option<String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let listener = app.once(format!("update-idle-{id}"), move |event| {
        if let Ok(message) = serde_json::from_str::<String>(event.payload()) {
            let _ = tx.send(message);
        }
    });
    let _ = app.emit_to(
        "main",
        "update-idle-request",
        serde_json::json!({"id":id,"automatic":automatic}),
    );
    let response = tokio::time::timeout(Duration::from_secs(8), rx).await;
    app.unlisten(listener);
    match response {
        Ok(Ok(reason)) if reason.is_empty() => None,
        Ok(Ok(reason)) => Some(reason),
        _ => Some("Waiting for the library window".into()),
    }
}

async fn activity(app: &AppHandle, automatic: bool) -> Option<String> {
    if let Some(reason) = window_busy(app, automatic).await {
        return Some(reason);
    }
    if app
        .get_webview_window(crate::server_client::LABEL)
        .is_some()
    {
        return Some("A server window is open".into());
    }
    if crate::stream::update_busy() {
        return Some("A stream or conversion is active".into());
    }
    if app.state::<crate::backup::BackupState>().busy() {
        return Some("A backup or restore is running".into());
    }
    let a = crate::background::activity().await;
    if a.downloading + a.music_downloads > 0 || (automatic && a.seeding > 0) {
        return Some("A transfer is running".into());
    }
    if automatic && crate::player::active() {
        return Some("The player is open".into());
    }
    None
}

struct Startup(Option<Relaunch>);

pub fn starts_hidden(app: &AppHandle) -> bool {
    match app.state::<Startup>().0 {
        Some(mode) => mode == Relaunch::Hidden,
        None => std::env::args_os().any(|arg| arg == "--background"),
    }
}

pub fn init(app: &AppHandle, root: &std::path::Path) {
    let mode = take_post_update_marker(root);
    app.manage(Startup(mode));
    if let Some(window) = app.get_webview_window("main") {
        match mode {
            Some(Relaunch::Open) => crate::background::show_main(app),
            Some(Relaunch::Background) => {
                let _ = window.show();
            }
            Some(Relaunch::Hidden) => {
                let _ = window.hide();
            }
            None => {}
        }
    }
    let au = AutoUpdater::load(root);
    let _ = au.confirm_install(&app.package_info().version.to_string());
    app.manage(au.clone());
    auto_update::start(
        app,
        au,
        auto_update::busy_check(|app| async move { activity(&app, true).await }),
        auto_update::installer(|app, version| install(app, version, true)),
    );
}

async fn install(app: AppHandle, expected: String, auto: bool) -> Result<(), String> {
    // This also covers direct IPC and any queued automatic callback.
    if crate::portable::active() {
        return Err(
            "Download the portable update in Settings and replace the app after quitting.".into(),
        );
    }
    let _lock = Guard::take(&INSTALLING)?;
    let au = app.state::<Arc<AutoUpdater>>();
    if auto {
        if !au.enabled() {
            return Err(format!("{BUSY_ERROR_PREFIX}Automatic updates disabled"));
        }
        auto_update::can_install_unattended(&app)?;
    }
    let exit = app.clone();
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(300))
        .on_before_exit(move || {
            crate::stop_external_services(&exit);
            exit.cleanup_before_exit();
        })
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|e| e.to_string())?
        .filter(|u| u.version == expected)
        .ok_or_else(|| {
            if auto {
                format!("{BUSY_ERROR_PREFIX}Release changed. Check again.")
            } else {
                "release_changed".to_string()
            }
        })?;
    // Tauri verifies the bytes against the built-in key before download returns.
    let downloaded = Arc::new(AtomicU64::new(0));
    let last_emitted = Arc::new(AtomicU64::new(0));
    let progress_app = app.clone();
    let finish_app = app.clone();
    let dl_counter = Arc::clone(&downloaded);
    let emit_counter = Arc::clone(&last_emitted);

    let bytes = update
        .download(
            move |chunk_len, content_length| {
                let total_dl =
                    dl_counter.fetch_add(chunk_len as u64, Ordering::Relaxed) + chunk_len as u64;
                let prev = emit_counter.load(Ordering::Relaxed);
                let should_emit = total_dl.saturating_sub(prev) >= 256 * 1024
                    || content_length.is_some_and(|total| total_dl >= total);
                if should_emit {
                    emit_counter.store(total_dl, Ordering::Relaxed);
                    let _ = progress_app.emit(
                        "desktop-update-progress",
                        serde_json::json!({
                            "downloaded": total_dl,
                            "total": content_length,
                            "finished": false,
                        }),
                    );
                }
            },
            move || {
                let _ = finish_app.emit(
                    "desktop-update-progress",
                    serde_json::json!({
                        "downloaded": downloaded.load(Ordering::Relaxed),
                        "total": serde_json::Value::Null,
                        "finished": true,
                    }),
                );
            },
        )
        .await
        .map_err(|e| format!("Failed to download update: {e}"))?;

    let _barrier = Guard::take(&QUIESCING)?;
    let blocker = if auto {
        au.blocker(&app).await
    } else {
        activity(&app, false).await
    };
    if let Some(reason) = blocker {
        return Err(format!("{BUSY_ERROR_PREFIX}{reason}"));
    }
    if auto && !au.enabled() {
        return Err(format!("{BUSY_ERROR_PREFIX}Automatic updates disabled"));
    }
    if auto {
        // Windows exits during install. If the installer rolls back we must not retry forever.
        au.record_failure(
            &expected,
            "Installation did not finish. Retry from Settings.",
        )?;
    }
    let hidden = auto && AutoUpdater::relaunch_hidden(&app);
    let mode: &[u8] = if hidden {
        b"hidden"
    } else if auto {
        b"background"
    } else {
        b"1"
    };
    let marker = app
        .state::<crate::data_home::Home>()
        .root
        .join(POST_UPDATE_MARKER);
    crate::save_window(&app);
    if crate::player::active() {
        crate::player::player_close(app.clone()).await?;
    }
    std::fs::write(&marker, mode).map_err(|e| e.to_string())?;
    if let Err(e) = update.install(bytes) {
        let _ = std::fs::remove_file(marker);
        return Err(format!("Could not install update: {e}"));
    }
    crate::stop_external_services(&app);
    relaunch_after_update(&app, auto)
}

const POST_UPDATE_MARKER: &str = "post_update_relaunch";

/// How the copy that starts after an update opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Relaunch {
    /// The user installed the update: show and focus the main window, even with `--autostart`.
    Open,
    /// Installed automatically while the window was open: show it without taking focus.
    Background,
    /// Installed automatically while the app sat in the tray: stay there.
    Hidden,
}

/// Call once at startup with the same data dir the installer used. `Some` when this launch is the
/// relaunch after an in-app update (Windows passes the old launch arguments to the new copy, and
/// macOS can open it behind other apps). The marker is removed, and a marker older than 30 minutes
/// is ignored, so later login starts stay hidden.
pub fn take_post_update_marker(data_dir: &std::path::Path) -> Option<Relaunch> {
    let path = data_dir.join(POST_UPDATE_MARKER);
    let fresh = std::fs::metadata(&path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age < std::time::Duration::from_secs(30 * 60));
    let contents = std::fs::read(&path).unwrap_or_default();
    if std::fs::remove_file(&path).is_err() || !fresh {
        return None;
    }
    Some(match contents.as_slice() {
        b"background" => Relaunch::Background,
        b"hidden" => Relaunch::Hidden,
        _ => Relaunch::Open,
    })
}

/// Restarts the app after installing an update without spawning a duplicate macOS Dock icon.
///
/// Tauri's built-in `app.restart()` runs `/usr/bin/open -n <bundle>` *before* the old process
/// exits, forcing macOS LaunchServices to bind the updated app to a second Dock tile while the
/// pinned tile is still held by the exiting PID. On macOS we spawn a detached waiter
/// (`process_group(0)`) that polls until our PID exits, refreshes LaunchServices registration,
/// and opens the `.app` bundle with plain `/usr/bin/open` (no `-n`) so macOS reuses the pinned
/// Dock tile cleanly. Non-macOS targets (and dev builds outside a `.app`) fall back to `app.restart()`.
/// `background` (an automatic update) uses `open -g`, so the new copy does not take focus.
pub fn relaunch_after_update(app: &AppHandle, background: bool) -> ! {
    #[cfg(not(target_os = "macos"))]
    let _ = background;
    #[cfg(target_os = "macos")]
    {
        if let Ok(exe) = tauri::process::current_binary(&app.env()) {
            if let Some(bundle_root) = macos_app_bundle_root(&exe) {
                use std::os::unix::process::CommandExt;
                use std::process::{Command, Stdio};

                let pid = std::process::id().to_string();
                let script = "pid=\"$1\"; app=\"$2\"; i=0; \
                              while [ \"$i\" -lt 200 ] && kill -0 \"$pid\" 2>/dev/null; do \
                                sleep 0.05; i=$((i + 1)); \
                              done; \
                              /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f \"$app\" >/dev/null 2>&1 || true; \
                              if [ \"$3\" = 1 ]; then /usr/bin/open -g \"$app\"; else /usr/bin/open \"$app\"; fi";
                let spawned = Command::new("/bin/sh")
                    .arg("-c")
                    .arg(script)
                    .arg("--")
                    .arg(&pid)
                    .arg(&bundle_root)
                    .arg(if background { "1" } else { "0" })
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0)
                    .spawn();
                if spawned.is_ok() {
                    app.cleanup_before_exit();
                    std::process::exit(0);
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    if let Ok(exe) = tauri::process::current_binary(&app.env()) {
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        // Give the old D-Bus single-instance name time to disappear. Never
        // restart the binary in the transient mount of an old AppImage.
        let mut child = Command::new("/bin/sh");
        child.arg("-c")
            .arg(r#"i=0; while [ "$i" -lt 200 ] && kill -0 "$1" 2>/dev/null; do sleep 0.05; i=$((i+1)); done; exec "$2""#)
            .arg("--").arg(std::process::id().to_string()).arg(exe)
            .process_group(0).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        if child.spawn().is_ok() {
            app.cleanup_before_exit();
            std::process::exit(0);
        }
    }
    app.restart();
}

#[cfg(target_os = "macos")]
fn macos_app_bundle_root(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    use std::ffi::OsStr;
    use std::path::Component;

    let macos_dir = exe.parent()?;
    if macos_dir.components().next_back() != Some(Component::Normal(OsStr::new("MacOS"))) {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.components().next_back() != Some(Component::Normal(OsStr::new("Contents"))) {
        return None;
    }
    let bundle_root = contents_dir.parent()?;
    if bundle_root.extension() != Some(OsStr::new("app")) {
        return None;
    }
    Some(bundle_root.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_downloads_never_use_installer_packages() {
        assert_eq!(
            portable_asset("windows", "x86_64"),
            Some("TruongFlix-Windows-Portable-x64.zip")
        );
        assert_eq!(
            portable_asset("linux", "x86_64"),
            Some("TruongFlix-Linux-x64.AppImage")
        );
        assert_eq!(
            portable_asset("linux", "aarch64"),
            Some("TruongFlix-Linux-arm64.AppImage")
        );
        assert_eq!(portable_asset("linux", "x86"), None);
        assert_eq!(portable_asset("macos", "aarch64"), None);
    }

    #[test]
    fn markers_are_consumed_only_once() {
        let dir = tempfile::tempdir().unwrap();
        for (marker, expected) in [
            ("1", Relaunch::Open),
            ("hidden", Relaunch::Hidden),
            ("background", Relaunch::Background),
        ] {
            std::fs::write(dir.path().join(POST_UPDATE_MARKER), marker).unwrap();
            assert_eq!(take_post_update_marker(dir.path()), Some(expected));
            assert_eq!(take_post_update_marker(dir.path()), None);
        }
    }
    #[test]
    fn failed_or_deferred_installs_unlock() {
        static TEST: AtomicBool = AtomicBool::new(false);
        let lock = Guard::take(&TEST).unwrap();
        assert!(Guard::take(&TEST).is_err());
        drop(lock);
        assert!(Guard::take(&TEST).is_ok());
    }
}
