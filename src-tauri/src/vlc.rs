use serde::Serialize;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const PREFERRED_PORT: u16 = 54321;
const POLL_INTERVAL: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct VlcState {
    /// Serializes process replacement and records cancellation even before the launch arrives.
    intent: Mutex<u64>,
    current: Mutex<Option<Arc<Mutex<Child>>>>,
    /// Port and Basic-auth token of the running VLC's HTTP interface.
    http: Mutex<Option<(u16, String)>>,
}

#[derive(Clone, Serialize)]
struct ProgressPayload {
    launch_id: u64,
    media_type: String,
    media_id: i64,
    time: f64,
    length: f64,
    paused: bool,
}

#[derive(Clone, Serialize)]
struct ExitedPayload {
    launch_id: u64,
    media_type: String,
    media_id: i64,
    final_time: f64,
    length: f64,
}

// ---------------------------------------------------------------------------
// Detection & installation
// ---------------------------------------------------------------------------

fn candidate_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    #[cfg(target_os = "macos")]
    {
        paths.push(PathBuf::from("/Applications/VLC.app/Contents/MacOS/VLC"));
        if let Some(home) = std::env::var_os("HOME") {
            paths.push(Path::new(&home).join("Applications/VLC.app/Contents/MacOS/VLC"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        paths.push(PathBuf::from(r"C:\Program Files\VideoLAN\VLC\vlc.exe"));
        paths.push(PathBuf::from(
            r"C:\Program Files (x86)\VideoLAN\VLC\vlc.exe",
        ));
        for var in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Some(base) = std::env::var_os(var) {
                paths.push(Path::new(&base).join(r"VideoLAN\VLC\vlc.exe"));
                paths.push(Path::new(&base).join(r"Programs\VideoLAN\VLC\vlc.exe"));
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        paths.push(PathBuf::from("/usr/bin/vlc"));
        paths.push(PathBuf::from("/usr/local/bin/vlc"));
        paths.push(PathBuf::from("/snap/bin/vlc"));
    }
    paths
}

#[tauri::command]
pub fn detect_vlc() -> Option<String> {
    candidate_paths()
        .into_iter()
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

/// Installs VLC through the OS package manager (winget / Homebrew / PackageKit), then re-detects it.
#[tauri::command]
pub async fn install_vlc() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut cmd = install_command()?;
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (child, _guard) = crate::process::spawn(&mut cmd)
            .map_err(|e| format!("Failed to start installer: {e}"))?;
        let output = child
            .wait_with_output()
            .map_err(|e| format!("Installer failed: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let msg = if stderr.trim().is_empty() {
                stdout
            } else {
                stderr
            };
            return Err(format!("Installer failed: {}", msg.trim()));
        }
        Ok(detect_vlc())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
fn install_command() -> Result<Command, String> {
    // GUI apps do not inherit the shell PATH, so look for Homebrew explicitly.
    let brew = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
        .into_iter()
        .find(|p| Path::new(p).is_file())
        .ok_or("Homebrew was not found. Install VLC from https://www.videolan.org/vlc/ instead.")?;
    let mut cmd = Command::new(brew);
    cmd.args(["install", "--cask", "vlc"]);
    Ok(cmd)
}

#[cfg(target_os = "windows")]
fn install_command() -> Result<Command, String> {
    let mut cmd = Command::new("winget");
    cmd.args([
        "install",
        "-e",
        "--id",
        "VideoLAN.VLC",
        "--silent",
        "--accept-package-agreements",
        "--accept-source-agreements",
    ]);
    Ok(cmd)
}

#[cfg(target_os = "linux")]
fn install_command() -> Result<Command, String> {
    let pkcon = Path::new("/usr/bin/pkcon");
    if !pkcon.is_file() {
        return Err("PackageKit is unavailable. Install VLC with your distribution’s package manager and choose Locate manually.".into());
    }
    let mut cmd = Command::new(pkcon);
    cmd.args(["--noninteractive", "install", "vlc"]);
    Ok(cmd)
}

// ---------------------------------------------------------------------------
// Launch & progress polling
// ---------------------------------------------------------------------------

fn pick_port() -> u16 {
    if TcpListener::bind(("127.0.0.1", PREFERRED_PORT)).is_ok() {
        return PREFERRED_PORT;
    }
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(PREFERRED_PORT)
}

fn random_password() -> String {
    let mut out = String::new();
    for i in 0..2u64 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(i);
        h.write_u128(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default(),
        );
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out
}

fn base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// Minimal HTTP/1.0 client for VLC's Lua status endpoint (avoids pulling in an HTTP crate).
async fn fetch_status(port: u16, auth: &str) -> Option<(f64, f64, bool)> {
    status_request(port, auth, "").await
}

/// `query` is e.g. "?command=pl_forcepause".
async fn status_request(port: u16, auth: &str, query: &str) -> Option<(f64, f64, bool)> {
    let request = async {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        let req = format!(
            "GET /requests/status.json{query} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Basic {auth}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.ok()?;
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.ok()?;
        Some(buf)
    };
    let buf = tokio::time::timeout(Duration::from_secs(2), request)
        .await
        .ok()??;
    let text = String::from_utf8_lossy(&buf);
    let (head, body) = text.split_once("\r\n\r\n")?;
    if !head.lines().next().unwrap_or_default().contains(" 200") {
        return None;
    }
    // Tolerate chunked framing by isolating the JSON object.
    let json = &body[body.find('{')?..=body.rfind('}')?];
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    let time = value.get("time").and_then(|v| v.as_f64())?;
    let length = value.get("length").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let paused = value.get("state").and_then(|v| v.as_str()) == Some("paused");
    Some((time, length, paused))
}

/// Quitting TruongFlix closes the VLC it started (it used to keep playing with nothing saving
/// where it got to).
pub fn close_on_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<VlcState>() {
        let Ok(mut intent) = state.intent.lock() else {
            return;
        };
        *intent = u64::MAX;
        if let Some(child) = state.current.lock().ok().and_then(|mut c| c.take()) {
            if let Ok(mut child) = child.lock() {
                let _ = child.kill();
            }
        }
    }
}

fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// A custom VLC location from Settings must still be VLC itself (`vlc.exe`, `vlc`, or the
/// executable inside `VLC.app`), so this command can't be used to start other programs.
fn looks_like_vlc(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if cfg!(windows) {
        return name == "vlc.exe";
    }
    if cfg!(target_os = "macos") {
        let parts: Vec<String> = path
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
            .collect();
        return name == "vlc"
            && parts.len() >= 4
            && parts[parts.len() - 2] == "macos"
            && parts[parts.len() - 3] == "contents"
            && parts[parts.len() - 4] == "vlc.app";
    }
    name == "vlc"
}

fn allowed_vlc(path: &Path) -> bool {
    candidate_paths().iter().any(|d| d == path) || looks_like_vlc(path)
}

fn playback_command(vlc: &str, file: &str, start: u64, port: u16, password: &str) -> Command {
    let mut command = Command::new(vlc);
    command.arg(file);
    // Windows can otherwise forward playback to the previous process before we retire it.
    #[cfg(windows)]
    command.arg("--no-one-instance");
    command
        .arg("--fullscreen")
        .arg("--play-and-exit")
        .arg(format!("--start-time={start}"))
        .arg("--extraintf=http")
        .arg("--http-host=127.0.0.1")
        .arg(format!("--http-port={port}"))
        .arg(format!("--http-password={password}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

#[derive(serde::Deserialize)]
pub struct ServerTracks {
    aid: Option<u32>,
    sid: u32,
    embedded: u32,
    delay: f64,
}

impl ServerTracks {
    fn apply(&self, command: &mut Command, tracks: &[String]) {
        if let Some(audio) = self.aid.and_then(|id| id.checked_sub(1)) {
            command.arg(format!("--audio-track={audio}"));
        }
        if self.sid == 0 {
            command.arg("--no-spu");
            return;
        }
        let prefix = format!("sub-{}.", self.sid);
        // VLC's --sub-file is a filesystem path. Supply the selected HTTP
        // track as an extra input, after the container's subtitle streams.
        if let Some(url) = tracks.iter().find(|url| {
            url.rsplit('/')
                .next()
                .is_some_and(|name| name.starts_with(&prefix))
        }) {
            command.arg(format!("--input-slave={url}"));
            command.arg(format!("--sub-track={}", self.embedded));
        } else if self.sid <= self.embedded {
            command.arg(format!("--sub-track={}", self.sid - 1));
        } else {
            command.arg("--no-spu");
            return;
        }
        let tenths = (self.delay.clamp(-10.0, 10.0) * 10.0).round() as i32;
        command.arg(format!("--sub-delay={tenths}"));
    }
}

/// A connected library can hand off only the active, loopback playback
/// capability. No media location, filename or subtitle path crosses this IPC.
#[tauri::command]
pub async fn launch_server_vlc(
    window: tauri::WebviewWindow,
    state: State<'_, VlcState>,
    request: String,
    launch_id: u64,
    start_time: u64,
    vlc_path: Option<String>,
    tracks: ServerTracks,
) -> Result<(), String> {
    if window.label() != "main" || start_time > 604800 || !crate::player::active() {
        return Err("Open a video in the desktop player first.".into());
    }
    let path = crate::server_client::native::playback_path(&request)
        .ok_or("The server playback session has ended.")?;
    start_vlc(
        window.app_handle().clone(),
        state,
        launch_id,
        path,
        start_time,
        "movie".into(),
        -2,
        vlc_path,
        None,
        false,
        Some(tracks),
    )
    .await
}

fn restrict_stream(command: &mut Command, direct: bool) {
    command.args([
        "--no-sub-autodetect-file",
        "--no-metadata-network-access",
        "--no-auto-preparse",
        "--no-media-library",
    ]);
    if direct {
        // The AVFormat demuxer receives the byte stream from VLC. Disallow
        // opening linked network or filesystem resources from that input.
        command.args([
            "--demux=avformat",
            "--avformat-options={protocol_whitelist=pipe}",
        ]);
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn launch_vlc(
    app: AppHandle,
    state: State<'_, VlcState>,
    launch_id: u64,
    file_path: String,
    start_time: u64,
    media_type: String,
    media_id: i64,
    vlc_path: Option<String>,
    subtitle_path: Option<String>,
    subtitles_off: Option<bool>,
) -> Result<(), String> {
    start_vlc(
        app,
        state,
        launch_id,
        file_path,
        start_time,
        media_type,
        media_id,
        vlc_path,
        subtitle_path,
        subtitles_off.unwrap_or(false),
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn start_vlc(
    app: AppHandle,
    state: State<'_, VlcState>,
    launch_id: u64,
    file_path: String,
    start_time: u64,
    media_type: String,
    media_id: i64,
    vlc_path: Option<String>,
    subtitle_path: Option<String>,
    subtitles_off: bool,
    server_tracks: Option<ServerTracks>,
) -> Result<(), String> {
    // A saved path that no longer exists falls back to the detected install.
    let vlc = match vlc_path.filter(|p| Path::new(p).is_file()) {
        Some(p) if allowed_vlc(Path::new(&p)) => p,
        Some(_) => return Err("The VLC path in Settings doesn't point to VLC.".into()),
        None => {
            detect_vlc().ok_or("VLC was not found. Install VLC or set its path in Settings.")?
        }
    };
    let is_local_stream = file_path.starts_with("http://127.0.0.1:");
    // Absolute paths only, so a file name can never be read as a VLC option.
    let path = Path::new(&file_path);
    if !(is_local_stream || path.is_absolute() && path.is_file()) {
        return Err(format!("File not found: {file_path}"));
    }

    let mut latest = state.intent.lock().map_err(|e| e.to_string())?;
    if launch_id <= *latest {
        return Err("The VLC request was superseded".into());
    }
    let port = pick_port();
    let password = random_password();
    let mut cmd = playback_command(&vlc, &file_path, start_time, port, &password);
    let connected = media_id == -2 && is_local_stream;
    if connected {
        let direct = file_path.ends_with("/file");
        restrict_stream(&mut cmd, direct);
        if let Some(tracks) = server_tracks.filter(|_| direct) {
            tracks.apply(&mut cmd, &crate::server_client::native::tracks(&file_path));
        }
    }
    // Selected external subtitle (downloaded or sidecar); silently skipped if it was deleted.
    if subtitles_off {
        cmd.arg("--no-spu");
    } else if let Some(sub) = subtitle_path.filter(|p| Path::new(p).is_file()) {
        cmd.arg(format!("--sub-file={sub}"));
    }
    let (child, guard) =
        crate::process::spawn(&mut cmd).map_err(|e| format!("Failed to launch VLC: {e}"))?;

    let child = Arc::new(Mutex::new(child));
    let prev = state
        .current
        .lock()
        .map_err(|e| e.to_string())?
        .replace(child.clone());

    let auth = base64(format!(":{password}").as_bytes());
    *state.http.lock().map_err(|e| e.to_string())? = Some((port, auth.clone()));
    *latest = launch_id;
    if let Some(prev) = prev {
        if let Ok(mut child) = prev.lock() {
            let _ = child.kill();
        }
    }
    drop(latest);
    tauri::async_runtime::spawn(async move {
        let mut last_time = start_time as f64;
        let mut last_length = 0.0_f64;
        tokio::time::sleep(Duration::from_millis(1500)).await;
        loop {
            let alive = child
                .lock()
                .map(|mut c| matches!(c.try_wait(), Ok(None)))
                .unwrap_or(false);
            if !alive {
                break;
            }
            if let Some((time, length, paused)) = fetch_status(port, &auth).await {
                if length > 0.0 {
                    last_time = time;
                    last_length = length;
                    let _ = app.emit(
                        "vlc-progress",
                        ProgressPayload {
                            launch_id,
                            media_type: media_type.clone(),
                            media_id,
                            time,
                            length,
                            paused,
                        },
                    );
                }
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }

        drop(guard);
        // Ended because another title replaced it: the new VLC is playing (its progress was saved
        // as it went), so nothing is reported and TruongFlix doesn't jump in front of it.
        let replaced = app
            .state::<VlcState>()
            .current
            .lock()
            .map(|mut cur| {
                if (connected && cur.is_none())
                    || cur.as_ref().is_some_and(|c| !Arc::ptr_eq(c, &child))
                {
                    return true;
                }
                *cur = None;
                false
            })
            .unwrap_or(false);
        if replaced {
            return;
        }
        let _ = app.emit(
            "vlc-exited",
            ExitedPayload {
                launch_id,
                media_type,
                media_id,
                final_time: last_time,
                length: last_length,
            },
        );
        let state = app.state::<VlcState>();
        if state
            .intent
            .lock()
            .is_ok_and(|current| *current == launch_id)
        {
            restore_main_window(&app);
        }
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vlc_only_gets_the_single_instance_override_on_windows() {
        let command = playback_command("vlc", "fixture.mp4", 0, 1234, "test");
        assert_eq!(
            command.get_args().any(|arg| arg == "--no-one-instance"),
            cfg!(windows)
        );
    }

    #[test]
    fn connected_vlc_uses_only_the_active_loopback_file_or_validated_vod() {
        for direct in [true, false] {
            let asset = if direct { "file" } else { "index.m3u8" };
            let path = format!("http://127.0.0.1:31000/_play/{}/{asset}", "a".repeat(32));
            let mut command = playback_command("vlc", &path, 32, 1234, "test");
            restrict_stream(&mut command, direct);
            let args: Vec<_> = command.get_args().map(|a| a.to_string_lossy()).collect();
            assert_eq!(args[0], path);
            assert_eq!(args.iter().filter(|a| !a.starts_with("--")).count(), 1);
            for flag in [
                "--start-time=32",
                "--http-host=127.0.0.1",
                "--no-sub-autodetect-file",
                "--no-metadata-network-access",
                "--no-auto-preparse",
                "--no-media-library",
            ] {
                assert!(args.iter().any(|a| a == flag));
            }
            assert_eq!(args.iter().any(|a| a == "--demux=avformat"), direct);
            assert_eq!(
                args.iter()
                    .any(|a| a == "--avformat-options={protocol_whitelist=pipe}"),
                direct
            );
        }
    }

    #[test]
    fn connected_vlc_uses_granted_subtitles_and_keeps_audio_and_timing() {
        let mut choice = ServerTracks {
            aid: Some(2),
            sid: 4,
            embedded: 2,
            delay: 0.74,
        };
        let urls = [
            "http://127.0.0.1:39212/_play/active/sub-40.srt".to_owned(),
            "http://127.0.0.1:39212/_play/active/sub-4.vtt".to_owned(),
        ];
        let args = |selection: &ServerTracks| {
            let mut command = Command::new("vlc");
            selection.apply(&mut command, &urls);
            command
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            args(&choice),
            [
                "--audio-track=1",
                "--input-slave=http://127.0.0.1:39212/_play/active/sub-4.vtt",
                "--sub-track=2",
                "--sub-delay=7"
            ]
        );
        choice.sid = 2;
        assert_eq!(
            args(&choice),
            ["--audio-track=1", "--sub-track=1", "--sub-delay=7"]
        );
        for id in [0, 3] {
            choice.sid = id;
            assert_eq!(args(&choice), ["--audio-track=1", "--no-spu"]);
        }
    }

    #[test]
    fn only_vlc_can_be_launched() {
        #[cfg(windows)]
        {
            assert!(looks_like_vlc(Path::new(r"D:\Apps\VideoLAN\VLC.EXE")));
            assert!(!looks_like_vlc(Path::new(r"C:\Windows\System32\cmd.exe")));
            assert!(!looks_like_vlc(Path::new(r"vlc.exe")));
        }
        #[cfg(target_os = "macos")]
        {
            assert!(looks_like_vlc(Path::new(
                "/Users/me/Apps/VLC.app/Contents/MacOS/VLC"
            )));
            assert!(!looks_like_vlc(Path::new("/tmp/VLC")));
        }
        assert!(!looks_like_vlc(Path::new("/bin/sh")));
    }

    #[test]
    fn base64_matches_rfc4648() {
        assert_eq!(base64(b":"), "Og==");
        assert_eq!(base64(b":pw"), "OnB3");
        assert_eq!(base64(b":testpw"), "OnRlc3Rwdw==");
    }

    /// Requires a local VLC install: `TRUONGFLIX_TEST_VIDEO=/path/to/video cargo test -- --ignored`
    #[test]
    #[ignore]
    fn polls_real_vlc_status() {
        let video = std::env::var("TRUONGFLIX_TEST_VIDEO").expect("set TRUONGFLIX_TEST_VIDEO");
        let vlc = detect_vlc().expect("VLC not installed");
        let port = pick_port();
        let password = random_password();
        let mut child = playback_command(&vlc, &video, 1, port, &password)
            .args(["-I", "dummy", "--vout=dummy", "--no-audio"])
            .spawn()
            .unwrap();
        let auth = base64(format!(":{password}").as_bytes());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let mut seen = None;
        for _ in 0..10 {
            std::thread::sleep(Duration::from_millis(700));
            if let Some((t, l, _)) = rt.block_on(fetch_status(port, &auth)) {
                if l > 0.0 {
                    seen = Some((t, l));
                    break;
                }
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        let (time, length) = seen.expect("never received a status with a length");
        println!("VLC status: time={time} length={length}");
        assert!(length > 0.0 && time >= 0.0);
    }
}

/// Pauses VLC (used when the screen locks). No-op when VLC isn't running.
#[tauri::command]
pub async fn pause_vlc(state: State<'_, VlcState>) -> Result<(), String> {
    let http = state.http.lock().map_err(|e| e.to_string())?.clone();
    if let Some((port, auth)) = http {
        let _ = status_request(port, &auth, "?command=pl_forcepause").await;
    }
    Ok(())
}

#[tauri::command]
pub async fn control_vlc(
    state: State<'_, VlcState>,
    launch_id: u64,
    action: String,
    seconds: Option<u64>,
) -> Result<(f64, bool), String> {
    let target = {
        let latest = state.intent.lock().map_err(|e| e.to_string())?;
        if *latest != launch_id {
            return Err("VLC has switched to another title.".into());
        }
        state.http.lock().map_err(|e| e.to_string())?.clone()
    };
    let (port, auth) = target.ok_or("VLC is not running.")?;
    let query = match action.as_str() {
        "position" => String::new(),
        "play" => "?command=pl_forceresume".to_string(),
        "pause" => "?command=pl_forcepause".to_string(),
        "seek" => format!(
            "?command=seek&val={}",
            seconds.ok_or("Missing seek position.")?
        ),
        _ => return Err("This control is unavailable in VLC.".into()),
    };
    let (time, _, paused) = status_request(port, &auth, &query)
        .await
        .ok_or("Could not control VLC.")?;
    Ok((time, paused))
}

#[tauri::command]
pub fn stop_vlc(state: State<'_, VlcState>, through: u64) -> Result<(), String> {
    let mut latest = state.intent.lock().map_err(|e| e.to_string())?;
    if through < *latest {
        return Ok(());
    }
    *latest = through;
    state.http.lock().map_err(|e| e.to_string())?.take();
    if let Some(child) = state.current.lock().map_err(|e| e.to_string())?.take() {
        if let Ok(mut c) = child.lock() {
            let _ = c.kill();
        }
    }
    Ok(())
}
