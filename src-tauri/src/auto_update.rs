//! TruongTemplate's idle update schedule. The main window is queried on demand and a
//! failed version stays blocked across restarts until a new version or a manual install.
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::UpdaterExt;
use tokio::sync::Notify;

/// First feed check after launch, so start-up work goes first.
pub const FIRST_CHECK: Duration = Duration::from_secs(3 * 60);
/// How often the feed is checked while automatic updates are on.
pub const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// No keyboard or mouse input for this long before an update installs.
pub const QUIET_FOR: Duration = Duration::from_secs(10 * 60);
/// An error the installer returns when the app got busy after the download. The update waits
/// for the next quiet moment without counting as a failure.
pub const BUSY_ERROR_PREFIX: &str = "busy: ";
/// Event sent to the window when the status changes.
pub const STATUS_EVENT: &str = "auto-update-status";

const SETTINGS_FILE: &str = "auto_update.json";

/// The app's own check: `Some(reason)` while something is running that a restart would cut
/// short, for example "A recording is in progress". Keep it cheap: it runs every few minutes,
/// only while an update is waiting.
pub type BusyCheck =
    Box<dyn Fn(AppHandle) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;
/// Runs the app's normal install in its automatic mode. On success it does not return (the app
/// restarts); an `Err` starting with [`BUSY_ERROR_PREFIX`] means "try again later".
pub type Installer = Box<
    dyn Fn(AppHandle, String) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>>
        + Send
        + Sync,
>;

pub fn busy_check<F, Fut>(check: F) -> BusyCheck
where
    F: Fn(AppHandle) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Option<String>> + Send + 'static,
{
    Box::new(move |app| Box::pin(check(app)))
}

pub fn installer<F, Fut>(install: F) -> Installer
where
    F: Fn(AppHandle, String) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<(), String>> + Send + 'static,
{
    Box::new(move |app, version| Box::pin(install(app, version)))
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Settings {
    #[serde(default)]
    enabled: bool,
    /// The last failed install, kept so a restart does not retry it right away.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    failed: Option<SavedFailure>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SavedFailure {
    version: String,
    /// Seconds since 1970.
    at: u64,
    error: String,
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// What Settings shows under the toggle.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoUpdateStatus {
    pub enabled: bool,
    /// `off`, `checking`, `upToDate`, `waiting`, `installing` or `failed`.
    pub state: &'static str,
    /// The version waiting to install, if any.
    pub version: Option<String>,
    /// Why it is waiting, or why the last try failed, in plain words.
    pub detail: Option<String>,
}

pub struct AutoUpdater {
    settings_path: PathBuf,
    portable: bool,
    enabled: AtomicBool,
    status: Mutex<AutoUpdateStatus>,
    /// The version whose install last failed, when, and why.
    failed: Mutex<Option<SavedFailure>>,
    busy: OnceLock<BusyCheck>,
    wake: Notify,
}

impl AutoUpdater {
    /// Reads the saved setting. Off unless the user turned it on.
    pub fn load(data_dir: &Path) -> Arc<Self> {
        Self::load_for_launch(data_dir, crate::portable::active())
    }

    fn load_for_launch(data_dir: &Path, portable: bool) -> Arc<Self> {
        let settings_path = data_dir.join(SETTINGS_FILE);
        // A copied data folder may contain the installed app's opt-in and retry marker.
        // Portable copies leave both untouched, even after a manual upgrade.
        let settings: Settings = if portable {
            Settings::default()
        } else {
            std::fs::read(&settings_path)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default()
        };
        let failed = settings.failed;
        Arc::new(Self {
            settings_path,
            portable,
            enabled: AtomicBool::new(settings.enabled),
            status: Mutex::new(AutoUpdateStatus {
                enabled: settings.enabled,
                state: if settings.enabled { "checking" } else { "off" },
                ..Default::default()
            }),
            failed: Mutex::new(failed),
            busy: OnceLock::new(),
            wake: Notify::new(),
        })
    }

    pub fn enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    /// Why now is not a good time to restart for an update, or `None` when it is.
    pub async fn blocker(&self, app: &AppHandle) -> Option<String> {
        if let Some(busy) = self.busy.get() {
            if let Some(reason) = busy(app.clone()).await {
                return Some(reason);
            }
        }
        if system::fullscreen_app_running() {
            return Some("A full-screen game or video is running".into());
        }
        match system::idle_time() {
            Some(idle) if idle < QUIET_FOR => {
                Some("Waiting until the computer has been idle for 10 minutes".into())
            }
            Some(_) => None,
            // No idle time on this system: never restart a window someone is looking at.
            None => app
                .get_webview_window("main")
                .filter(|w| w.is_visible().unwrap_or(false))
                .map(|_| "Waiting until the window is closed".into()),
        }
    }

    /// The marker to leave for the next launch: an automatic update reopens the window only if it
    /// was open, and never takes focus from what the user is doing.
    pub fn relaunch_hidden(app: &AppHandle) -> bool {
        !app.get_webview_window("main")
            .is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
    }

    pub fn record_failure(&self, version: &str, error: &str) -> Result<(), String> {
        let mut failed = self.failed.lock().map_err(|e| e.to_string())?;
        *failed = Some(SavedFailure {
            version: version.to_owned(),
            at: unix_now(),
            error: error.chars().take(512).collect(),
        });
        self.write(self.enabled(), failed.as_ref())
    }

    /// A terminated installer leaves a retry guard for that release. Only the
    /// newly installed binary can confirm success. A rollback keeps the guard.
    pub fn confirm_install(&self, running_version: &str) -> Result<(), String> {
        let mut failed = self.failed.lock().map_err(|e| e.to_string())?;
        if failed
            .as_ref()
            .is_some_and(|f| f.version == running_version)
        {
            self.write(self.enabled(), None)?;
            *failed = None;
        }
        Ok(())
    }

    fn failure(&self, version: &str) -> Option<String> {
        self.failed
            .lock()
            .ok()?
            .as_ref()
            .filter(|f| f.version == version)
            .map(|f| f.error.clone())
    }

    fn save(&self, enabled: bool) -> Result<(), String> {
        let failed = self.failed.lock().map_err(|e| e.to_string())?;
        self.write(enabled, failed.as_ref())?;
        self.enabled.store(enabled, Ordering::SeqCst);
        Ok(())
    }

    fn write(&self, enabled: bool, failed: Option<&SavedFailure>) -> Result<(), String> {
        if self.portable {
            return Err("Portable copies must be updated manually.".into());
        }
        if let Some(dir) = self.settings_path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let failed = failed.cloned();
        let bytes = serde_json::to_vec(&Settings { enabled, failed }).map_err(|e| e.to_string())?;
        let tmp = self.settings_path.with_extension("json.tmp");
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &self.settings_path).map_err(|e| e.to_string())
    }

    fn snapshot(&self) -> AutoUpdateStatus {
        self.status.lock().map(|s| s.clone()).unwrap_or_default()
    }

    fn set_status(
        &self,
        app: &AppHandle,
        state: &'static str,
        version: Option<String>,
        detail: Option<String>,
    ) {
        let next = AutoUpdateStatus {
            enabled: self.enabled(),
            state,
            version,
            detail,
        };
        let changed = match self.status.lock() {
            Ok(mut current) => {
                let changed = current.state != next.state
                    || current.version != next.version
                    || current.detail != next.detail
                    || current.enabled != next.enabled;
                *current = next.clone();
                changed
            }
            Err(_) => false,
        };
        if changed {
            let _ = app.emit(STATUS_EVENT, next);
        }
    }

    async fn sleep_or_wake(&self, duration: Duration) {
        tokio::select! {
            _ = tokio::time::sleep(duration) => {}
            _ = self.wake.notified() => {}
        }
    }
}

pub fn start(app: &AppHandle, updater: Arc<AutoUpdater>, busy: BusyCheck, install: Installer) {
    let _ = updater.busy.set(busy);
    if updater.portable || cfg!(debug_assertions) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move { run(app, updater, install).await });
}

async fn run(app: AppHandle, au: Arc<AutoUpdater>, install: Installer) {
    au.sleep_or_wake(FIRST_CHECK).await;
    loop {
        if !au.enabled() {
            au.set_status(&app, "off", None, None);
            au.wake.notified().await;
            continue;
        }

        au.set_status(&app, "checking", None, None);
        let version = match check_feed(&app).await {
            Ok(Some(version)) => version,
            Ok(None) => {
                au.set_status(&app, "upToDate", None, None);
                au.sleep_or_wake(CHECK_EVERY).await;
                continue;
            }
            Err(err) => {
                au.set_status(&app, "upToDate", None, Some(err));
                au.sleep_or_wake(Duration::from_secs(60 * 60)).await;
                continue;
            }
        };

        if let Some(err) = au.failure(&version) {
            au.set_status(&app, "failed", Some(version), Some(err));
            au.sleep_or_wake(CHECK_EVERY).await;
            continue;
        }

        // Wait for a quiet moment, checking the feed again now and then for a newer release.
        let found_at = std::time::Instant::now();
        let quiet = loop {
            if !au.enabled() || found_at.elapsed() > CHECK_EVERY {
                break false;
            }
            match au.blocker(&app).await {
                None => break true,
                Some(reason) => {
                    let wait = recheck_after(&reason);
                    au.set_status(&app, "waiting", Some(version.clone()), Some(reason));
                    au.sleep_or_wake(wait).await;
                }
            }
        };
        if !quiet {
            continue;
        }

        au.set_status(&app, "installing", Some(version.clone()), None);
        match install(app.clone(), version.clone()).await {
            Ok(()) => {}
            Err(err) if err.starts_with(BUSY_ERROR_PREFIX) => {
                let reason = err[BUSY_ERROR_PREFIX.len()..].to_string();
                au.set_status(&app, "waiting", Some(version.clone()), Some(reason));
                au.sleep_or_wake(Duration::from_secs(10 * 60)).await;
            }
            Err(err) => {
                let _ = au.record_failure(&version, &err);
                au.set_status(&app, "failed", Some(version), Some(err));
            }
        }
    }
}

/// While someone is at the computer, look again about when they could have been away long
/// enough; otherwise every few minutes. Never busy-polls.
fn recheck_after(_reason: &str) -> Duration {
    let wait = match system::idle_time() {
        Some(idle) if idle < QUIET_FOR => QUIET_FOR - idle + Duration::from_secs(5),
        _ => Duration::from_secs(5 * 60),
    };
    wait.clamp(Duration::from_secs(60), Duration::from_secs(15 * 60))
}

async fn check_feed(app: &AppHandle) -> Result<Option<String>, String> {
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|e| format!("Updater unavailable: {e}"))?;
    match updater.check().await {
        Ok(update) => Ok(update.map(|u| u.version)),
        Err(err) => Err(format!("Could not reach the update feed: {err}")),
    }
}

/// Checks, before downloading, that an automatic install can finish on its own.
pub fn can_install_unattended(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let exe = tauri::process::current_binary(&app.env()).map_err(|e| e.to_string())?;
        let bundle = exe
            .ancestors()
            .find(|p| p.extension().is_some_and(|ext| ext == "app"))
            .ok_or("The app is not running from an app bundle")?;
        system::bundle_is_replaceable(bundle)
            .then_some(())
            .ok_or_else(|| {
                "Updating here needs an admin password, so install it from Settings".to_string()
            })
    }
    #[cfg(target_os = "linux")]
    {
        // Debian packages use dpkg/polkit, which needs user interaction.
        app.env()
            .appimage
            .as_deref()
            .is_some_and(|path| system::bundle_is_replaceable(path.as_ref()))
            .then_some(())
            .ok_or_else(|| {
                "Automatic installation needs a writable AppImage. Install this update in Settings."
                    .into()
            })
    }
    #[cfg(windows)]
    {
        let _ = app;
        Ok(())
    }
}

#[tauri::command]
pub fn get_auto_update(state: State<'_, Arc<AutoUpdater>>) -> AutoUpdateStatus {
    state.snapshot()
}

#[tauri::command]
pub fn set_auto_update(
    window: tauri::WebviewWindow,
    app: AppHandle,
    state: State<'_, Arc<AutoUpdater>>,
    enabled: bool,
) -> Result<AutoUpdateStatus, String> {
    if window.label() != "main" {
        return Err("Main window required".into());
    }
    state.save(enabled)?;
    if !enabled {
        state.set_status(&app, "off", None, None);
    } else if state.snapshot().state == "off" {
        state.set_status(&app, "checking", None, None);
    }
    // Turning it on checks now rather than at the next scheduled time.
    state.wake.notify_one();
    Ok(state.snapshot())
}

mod system {
    #[cfg(not(target_os = "linux"))]
    use std::time::Duration;

    /// Time since the last keyboard or mouse input anywhere on the computer.
    #[cfg(target_os = "macos")]
    pub fn idle_time() -> Option<Duration> {
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
        }
        // kCGEventSourceStateCombinedSessionState, kCGAnyInputEventType
        let secs = unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) };
        (secs.is_finite() && secs >= 0.0).then(|| Duration::from_secs_f64(secs))
    }

    #[cfg(target_os = "windows")]
    pub fn idle_time() -> Option<Duration> {
        #[repr(C)]
        struct LastInputInfo {
            cb_size: u32,
            dw_time: u32,
        }
        #[link(name = "user32")]
        extern "system" {
            fn GetLastInputInfo(plii: *mut LastInputInfo) -> i32;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetTickCount() -> u32;
        }
        let mut info = LastInputInfo {
            cb_size: std::mem::size_of::<LastInputInfo>() as u32,
            dw_time: 0,
        };
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return None;
        }
        let now = unsafe { GetTickCount() };
        Some(Duration::from_millis(u64::from(
            now.wrapping_sub(info.dw_time),
        )))
    }

    #[cfg(target_os = "linux")]
    pub use crate::power::linux::idle_time;

    /// A full-screen Direct3D game, a presentation or another busy full-screen app.
    #[cfg(target_os = "windows")]
    pub fn fullscreen_app_running() -> bool {
        #[link(name = "shell32")]
        extern "system" {
            fn SHQueryUserNotificationState(state: *mut i32) -> i32;
        }
        // QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN, QUNS_PRESENTATION_MODE
        let mut state = 0;
        let ok = unsafe { SHQueryUserNotificationState(&mut state) } == 0;
        ok && matches!(state, 2..=4)
    }

    #[cfg(not(target_os = "windows"))]
    pub fn fullscreen_app_running() -> bool {
        false
    }

    /// True when the current user can swap the bundle without an admin password: the folder it
    /// sits in is writable and the bundle belongs to this user.
    #[cfg(unix)]
    pub fn bundle_is_replaceable(bundle: &std::path::Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        let Some(parent) = bundle.parent() else {
            return false;
        };
        let Ok(probe) = tempfile_probe(parent) else {
            return false;
        };
        let me = std::fs::metadata(&probe).map(|m| m.uid());
        let _ = std::fs::remove_file(&probe);
        let Ok(me) = me else { return false };
        std::fs::symlink_metadata(bundle)
            .is_ok_and(|meta| meta.uid() == me && meta.mode() & 0o200 != 0)
    }

    #[cfg(unix)]
    fn tempfile_probe(dir: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
        let path = dir.join(format!(".update-probe-{}", std::process::id()));
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        Ok(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_launch_never_inherits_or_changes_auto_install_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let installed = AutoUpdater::load_for_launch(dir.path(), false);
        installed.save(true).unwrap();
        installed.record_failure("4.0.6", "interrupted").unwrap();
        let saved = std::fs::read(dir.path().join(SETTINGS_FILE)).unwrap();
        let portable = AutoUpdater::load_for_launch(dir.path(), true);
        assert!(!portable.enabled());
        assert_eq!(portable.snapshot().state, "off");
        assert!(portable.save(true).is_err());
        assert!(!portable.enabled());
        portable.confirm_install("4.0.6").unwrap();
        assert_eq!(
            std::fs::read(dir.path().join(SETTINGS_FILE)).unwrap(),
            saved
        );
    }

    #[test]
    fn setting_is_off_until_turned_on_and_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("auto-update-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!AutoUpdater::load(&dir).enabled());
        AutoUpdater::load(&dir).save(true).unwrap();
        assert!(AutoUpdater::load(&dir).enabled());
        let au = AutoUpdater::load(&dir);
        au.record_failure("9.9.9", "disk full").unwrap();
        let reloaded = AutoUpdater::load(&dir);
        assert!(reloaded.enabled());
        assert_eq!(reloaded.failure("9.9.9").as_deref(), Some("disk full"));
        assert_eq!(reloaded.failure("9.9.10"), None);
        reloaded.confirm_install("9.9.8").unwrap();
        let rollback = AutoUpdater::load(&dir);
        assert_eq!(rollback.failure("9.9.9").as_deref(), Some("disk full"));
        rollback.confirm_install("9.9.9").unwrap();
        assert_eq!(rollback.failure("9.9.9"), None);
        let upgraded = AutoUpdater::load(&dir);
        assert!(upgraded.enabled());
        assert_eq!(upgraded.failure("9.9.9"), None);
        std::fs::write(dir.join(SETTINGS_FILE), b"not json").unwrap();
        assert!(!AutoUpdater::load(&dir).enabled());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rechecks_are_spaced_out() {
        let wait = recheck_after("busy");
        assert!(wait >= Duration::from_secs(60) && wait <= Duration::from_secs(15 * 60));
    }
}
