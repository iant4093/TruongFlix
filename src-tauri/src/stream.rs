//! Local media server for casting (Chromecast / DLNA) and the browser app on the home network.
//!
//! - `/stream/<token>/file`: the original file, with byte ranges (seeking).
//! - `/stream/<token>/index.m3u8` + `/stream/<token>/seg<N>.ts`: full-length VOD HLS (H.264/AAC in
//!   MPEG-TS, tone-mapped from HDR and with burned-in subtitles when requested), encoded on demand
//!   by a headless mpv core. Seeking jumps to the target segment and reuses already-encoded ones.
//! - `/stream/<token>/<job>/live.ts`: a single MPEG-TS stream for TVs that reject the original.
//! - `/` and `/assets/…`: the shared browser app. Signed-in requests use
//!   the same API, permissions and playback sessions as the other hosts.
//!
//! Stream URLs carry random 128-bit tokens; the browser app needs the access code shown in Settings.
//! Only home-network and Tailscale addresses may connect (see `remote_guard`).

pub(crate) mod desktop;
mod pairing;
mod remux;
use crate::media::Core;
use crate::player::mpv;
use crate::remote_guard::{self, LoginCheck, LoginGuard};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use truongflix_server::discovery::BrowserAdvertisement;

const IDLE_STREAM: Duration = Duration::from_secs(15 * 60);
/// A growing stream that hasn't grown for this long is ended (its conversion stalled or died).
const STALLED_STREAM: Duration = Duration::from_secs(120);
/// A TV paused on the converted (no seeking) stream stops reading until play is pressed: it must
/// get its pause back, so only a client gone this long counts as gone (a closed connection fails
/// at once anyway). 60 seconds ended every paused cast on these TVs.
const PAUSED_CLIENT: Duration = Duration::from_secs(20 * 60);

/// Marks a conversion finished when its thread ends, however it ends (a panic too): waiters on a
/// conversion that never set `done` used to wait forever.
struct DoneOnDrop(Arc<AtomicBool>);
impl Drop for DoneOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}
/// Whole request (headers and body) must arrive within this time.
const REQUEST_DEADLINE: Duration = Duration::from_secs(30);
const MAX_CONNECTIONS: usize = 96;
/// Browser sign-ins end after this long unused, and after `SESSION_MAX` regardless.
const SESSION_IDLE: Duration = Duration::from_secs(14 * 24 * 3600);
const SESSION_MAX: Duration = Duration::from_secs(60 * 24 * 3600);
const MAX_SESSIONS: usize = 32;
const PROBE_TTL: Duration = Duration::from_secs(120);
const PROBE_CACHE_MAX: usize = 256;
/// A request this many segments past the encoder still waits for it (about 20 s) instead of restarting it.
const LOOKAHEAD_SEGS: u32 = 10;
const BUFFER_AHEAD_SEGS: u32 = 6;
const BUFFER_BEHIND_SEGS: u32 = 20;
/// Longest a music conversion (audio only, much faster than real time) may take.
const AUDIO_ENCODE_WAIT: Duration = Duration::from_secs(90);

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
pub struct StreamOptions {
    // Never serialize grants into cache keys, diagnostic output or encoder options.
    #[serde(default, skip_serializing)]
    pub playback: Option<truongflix_server::playback::VideoBinding>,
    #[serde(default, skip_serializing)]
    pub paired_token: Option<String>,
    /// "direct" | "hls" | "ts" | "mp4" (a single progressive MP4 for saving offline) | "aac" (audio-only, for music)
    /// | "alac" (lossless audio-only, for Safari: it seeks inside FLAC files only roughly)
    pub format: String,
    /// Output size for conversions (even numbers; 0 = keep).
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    /// Source is HDR (PQ/HLG): tone-map to SDR while converting.
    #[serde(default)]
    pub tone_map: bool,
    /// Profile 5 has no HDR10 base layer and requires Dolby Vision reshaping.
    #[serde(default)]
    pub reshape_dv: bool,
    /// mpv audio track id to use (None = default).
    #[serde(default)]
    pub aid: Option<i64>,
    /// mpv subtitle track id to burn into the video (None = off).
    #[serde(default)]
    pub sid: Option<i64>,
    /// Selected subtitle saved outside the video's directory.
    #[serde(default)]
    pub subtitle_file: Option<PathBuf>,
    /// Only text tracks selected by the host for a desktop viewer.
    #[serde(default)]
    pub native_subs: HashMap<String, PathBuf>,
    /// mpv subtitle appearance options `[name, value]` applied when `sid` is set.
    #[serde(default)]
    pub sub_style: Vec<(String, String)>,
    /// Target video bitrate in kbit/s for conversions (0 = the encoder's default quality).
    #[serde(default)]
    pub bitrate: u32,
    /// Peak video bitrate in kbit/s (0 = 1.5 × `bitrate`).
    #[serde(default)]
    pub maxrate: u32,
    /// Vega WebView decoders can stall indefinitely when frames are reordered.
    #[serde(default)]
    pub no_b_frames: bool,
    /// Preserve the H.264 stream with original AAC ("copy") or AAC conversion ("audio").
    #[serde(default)]
    pub remux: Option<String>,
    /// Source seconds. Positive values move the track later.
    #[serde(default)]
    pub audio_delay: f64,
    #[serde(default)]
    pub sub_delay: f64,
    /// Native TV players that can only seek to HLS boundaries need the first
    /// segment to start at the exact resume point. Browsers use the full VOD.
    #[serde(default)]
    pub hls_origin: f64,
    /// Only native TV clients without speed controls request a retimed VOD.
    #[serde(default)]
    pub hls_speed: f64,
    /// Converts only this many seconds (0 = the whole file). Tests only; never sent by the app.
    #[serde(skip)]
    pub length: f64,
}

impl StreamOptions {
    fn apply_colour(&mut self, colour: Option<crate::media::FrameColour>) {
        use crate::media::FrameColour;
        self.reshape_dv |= colour == Some(FrameColour::DolbyVision);
        self.tone_map |= self.reshape_dv || colour == Some(FrameColour::Hdr);
    }
}

const FORMATS: [&str; 6] = ["direct", "hls", "ts", "mp4", "aac", "alac"];
const MAX_BITRATE_KBPS: u32 = 80_000;
const MAX_WIDTH: u32 = 7680;
const MAX_HEIGHT: u32 = 4320;

fn valid_sidecar(name: &str, path: &Path) -> bool {
    if !path.is_absolute() || !crate::server_client::native::valid_track(name) {
        return false;
    }
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
        return false;
    };
    if !name.ends_with(&format!(".{}", ext.to_lowercase())) {
        return false;
    }
    std::fs::symlink_metadata(path)
        .is_ok_and(|m| m.is_file() && (1..=8 * 1024 * 1024).contains(&m.len()))
}

/// Keeps options from callers within what the encoder accepts.
fn sanitize_options(mut o: StreamOptions) -> Result<StreamOptions, String> {
    if !FORMATS.contains(&o.format.as_str()) {
        return Err(format!("Unknown stream format: {}", o.format));
    }
    if let Some(subtitle) = &o.subtitle_file {
        let allowed = subtitle
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|ext| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "srt" | "ass" | "ssa" | "vtt" | "sub" | "idx"
                )
            });
        if !subtitle.is_absolute() || !allowed || !subtitle.is_file() {
            return Err("The registered subtitle file is unavailable".into());
        }
    }
    o.native_subs
        .retain(|name, path| o.format == "direct" && valid_sidecar(name, path));
    o.sub_style = sanitize_sub_style(std::mem::take(&mut o.sub_style));
    for delay in [&mut o.audio_delay, &mut o.sub_delay] {
        *delay = if delay.is_finite() {
            delay.clamp(-10., 10.)
        } else {
            0.
        };
    }
    o.width = o.width.min(MAX_WIDTH);
    o.height = o.height.min(MAX_HEIGHT);
    o.bitrate = o.bitrate.min(MAX_BITRATE_KBPS);
    o.maxrate = o.maxrate.min(MAX_BITRATE_KBPS * 2);
    if o.format != "hls" || ![0.5, 0.75, 1.25, 1.5, 1.75, 2.0].contains(&o.hls_speed) {
        o.hls_speed = 1.0;
    }
    o.length = 0.0;
    Ok(o)
}

fn is_number(v: &str, max: f64) -> bool {
    v.len() <= 24
        && v.parse::<f64>()
            .is_ok_and(|n| n.is_finite() && (0.0..=max).contains(&n))
}

fn is_color(v: &str) -> bool {
    v.strip_prefix('#')
        .is_some_and(|h| matches!(h.len(), 6 | 8) && h.chars().all(|c| c.is_ascii_hexdigit()))
}

/// Subtitle appearance options are passed straight to mpv, so only known keys with plain values
/// get through (no paths, filters or extra options).
pub(crate) fn sub_style_allowed(key: &str, value: &str) -> bool {
    match key {
        "sub-font-size" => is_number(value, 200.0),
        "sub-outline-size" | "sub-border-size" | "sub-shadow-offset" => is_number(value, 50.0),
        "sub-margin-y" | "sub-margin-x" => is_number(value, 500.0),
        "sub-scale" => is_number(value, 10.0),
        "sub-color" | "sub-outline-color" | "sub-border-color" | "sub-back-color"
        | "sub-shadow-color" => is_color(value),
        "sub-border-style" => matches!(
            value,
            "outline-and-shadow" | "opaque-box" | "background-box"
        ),
        "sub-bold" | "sub-italic" => matches!(value, "yes" | "no"),
        "sub-font" => {
            !value.is_empty()
                && value.len() <= 64
                && value
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.'))
        }
        _ => false,
    }
}

fn sanitize_sub_style(style: Vec<(String, String)>) -> Vec<(String, String)> {
    style
        .into_iter()
        .filter(|(k, v)| sub_style_allowed(k, v))
        .take(16)
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct StreamAudioTrack {
    pub id: i64,
    pub lang: Option<String>,
    pub title: Option<String>,
    pub codec: Option<String>,
    pub channels: Option<i64>,
    pub default: bool,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StreamSubTrack {
    pub id: i64,
    pub lang: Option<String>,
    pub title: Option<String>,
    pub codec: Option<String>,
    pub forced: bool,
    pub default: bool,
    pub selected: bool,
    pub external: bool,
    pub external_filename: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StreamChapter {
    pub title: String,
    pub time: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct StreamProbe {
    pub width: u64,
    pub height: u64,
    pub duration: f64,
    pub fps: f64,
    colour: Option<crate::media::FrameColour>,
    pub audio: Vec<StreamAudioTrack>,
    pub subs: Vec<StreamSubTrack>,
    pub chapters: Vec<StreamChapter>,
}

#[derive(Debug, Clone)]
struct HlsPlan {
    origin: f64,
    /// Source seconds per encoded second. The playlist is always in player time.
    speed: f64,
    live: Option<crate::live::Transport>,
    gop: u32,
    seg_len: f64,
    seg_count: u32,
    last_len: f64,
    writer: Arc<Mutex<()>>,
}

impl HlsPlan {
    fn from_probe(duration: f64, fps: f64) -> Self {
        Self::starting_at(duration, fps, 0.0)
    }

    fn starting_at(duration: f64, fps: f64, start: f64) -> Self {
        Self::at_speed(duration, fps, start, 1.0)
    }

    fn at_speed(duration: f64, fps: f64, start: f64, speed: f64) -> Self {
        let origin = start.max(0.0).min((duration - 0.5).max(0.0));
        let fps = if (1.0..240.0).contains(&fps) {
            fps
        } else {
            24.0
        };
        let fps = fps * speed;
        // 2-second segments: playback starts (and resumes after a seek) as soon as 2 s are converted.
        // Safari plays HLS itself and waits for whole segments, so shorter ones start much sooner there.
        let gop = ((2.0 * fps).round() as u32).clamp(12, 240);
        let seg_len = gop as f64 / fps;
        let dur = if origin > 0.0 {
            (duration - origin) / speed
        } else {
            (duration / speed).max(seg_len)
        };
        let raw = (dur / seg_len).ceil() as u32;
        // Fold a sub-0.35s remainder into the preceding segment so we never advertise a near-empty tail.
        let (seg_count, last_len) = if raw > 1 {
            let rem = dur - (raw - 1) as f64 * seg_len;
            if rem < 0.35 {
                (raw - 1, seg_len + rem.max(0.0))
            } else {
                (raw, rem)
            }
        } else {
            (1, dur)
        };
        HlsPlan {
            origin,
            speed,
            live: None,
            gop,
            seg_len,
            seg_count,
            last_len,
            writer: Arc::new(Mutex::new(())),
        }
    }

    fn segment_at(&self, time: f64) -> u32 {
        (((time - self.origin).max(0.0) / (self.seg_len * self.speed)).floor() as u32)
            .min(self.seg_count - 1)
    }

    fn broadcast(source: crate::live::Transport) -> Self {
        // The broadcast fps is unknown. A short GOP lets the muxer cut close to
        // one second without probing the feed or opening a second connection.
        Self {
            live: Some(source),
            gop: 24,
            seg_len: 1.0,
            ..Self::from_probe(0.0, 24.0)
        }
    }

    fn playlist(&self) -> String {
        truongflix_server::playback::vod_playlist(self.seg_count, self.seg_len, self.last_len, true)
    }
}

#[derive(Clone)]
struct Job {
    id: String,
    dir: PathBuf,
    start: f64,
    start_seg: u32,
    frontier: Arc<AtomicU32>,
    requested: Option<Arc<AtomicU32>>,
    cancel: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    eof: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
}

impl Job {
    fn can_encode_segment(&self, segment: u32) -> bool {
        let Some(requested) = &self.requested else {
            return false;
        };
        let oldest = requested
            .load(Ordering::Acquire)
            .saturating_sub(BUFFER_BEHIND_SEGS);
        !self.cancel.load(Ordering::Acquire)
            && !self.done.load(Ordering::Acquire)
            && self.error.lock().unwrap().is_none()
            && segment >= self.start_seg.max(oldest)
            && segment
                <= self
                    .frontier
                    .load(Ordering::Acquire)
                    .saturating_add(LOOKAHEAD_SEGS)
    }

    fn request_segment(&self, segment: u32) {
        if let Some(requested) = &self.requested {
            requested.fetch_max(segment, Ordering::AcqRel);
        }
    }

    fn stop(&self) {
        self.cancel.store(true, Ordering::Release);
    }

    /// Finished on its own, without an error (a download MP4 is complete).
    fn finished_ok(&self) -> bool {
        self.done.load(Ordering::Acquire)
            && self.eof.load(Ordering::Acquire)
            && !self.cancel.load(Ordering::Acquire)
            && self.error.lock().unwrap().is_none()
    }
}

/// What a conversion job writes.
#[derive(Clone)]
enum Output {
    /// VOD HLS segments from a start segment; the frontier is the last finished segment.
    Hls(HlsPlan, u32, Arc<AtomicU32>, Arc<AtomicU32>),
    /// One progressive MP4 for saving offline; the counter is progress in thousandths.
    Mp4(Arc<AtomicU32>),
}

/// Download MP4 while it is being written, and once it is complete.
const MP4_PART: &str = "download.part.mp4";
const MP4_READY: &str = "download.mp4";
const MP4_DISK_FLOOR: u64 = 1024 * 1024 * 1024;
const MP4_DISK_ERROR: &str = "The PC doesn’t have enough free disk space to convert this download. Try a lower quality or free up space.";
const STREAM_DISK_FLOOR: u64 = 256 * 1024 * 1024;
const CAST_DISK_ERROR: &str =
    "Casting stopped because the PC is low on disk space. Free up space and try again.";
const STREAM_DISK_ERROR: &str =
    "Streaming stopped because the PC is low on disk space. Free up space and try again.";

// Streaming jobs share the cache volume. A bounded window still adds up to
// hundreds of MB per viewer, especially when multiple people watch in 4K.
fn stream_space_error(casting: bool, free: u64) -> Option<&'static str> {
    (free < STREAM_DISK_FLOOR).then_some(if casting {
        CAST_DISK_ERROR
    } else {
        STREAM_DISK_ERROR
    })
}

static MP4_RESERVATIONS: Mutex<Option<HashMap<PathBuf, u64>>> = Mutex::new(None);

struct Mp4Reservation {
    partial: PathBuf,
    limit: u64,
}

impl Mp4Reservation {
    fn claim(dir: &Path, limit: u64) -> Result<Self, &'static str> {
        let partial = dir.join(MP4_PART);
        let mut guard = MP4_RESERVATIONS.lock().unwrap();
        let jobs = guard.get_or_insert_with(HashMap::new);
        let reserved = jobs.iter().fold(0u64, |total, (path, limit)| {
            let written = std::fs::metadata(path).map(|file| file.len()).unwrap_or(0);
            total.saturating_add(limit.saturating_sub(written))
        });
        let free = crate::disk::available(dir).unwrap_or(0);
        if jobs.contains_key(&partial)
            || free
                < MP4_DISK_FLOOR
                    .saturating_add(reserved)
                    .saturating_add(limit)
        {
            return Err(MP4_DISK_ERROR);
        }
        jobs.insert(partial.clone(), limit);
        Ok(Self { partial, limit })
    }

    fn has_space(&self) -> bool {
        std::fs::metadata(&self.partial).map_or(true, |file| file.len() < self.limit)
            && crate::disk::available(&self.partial).is_ok_and(|free| free > MP4_DISK_FLOOR)
    }
}

impl Drop for Mp4Reservation {
    fn drop(&mut self) {
        if let Some(jobs) = MP4_RESERVATIONS.lock().unwrap().as_mut() {
            jobs.remove(&self.partial);
        }
    }
}

fn mp4_size_budget(opts: &StreamOptions, duration: f64) -> u64 {
    let peak = if opts.bitrate == 0 {
        10_000
    } else if opts.maxrate == 0 {
        opts.bitrate.saturating_mul(3) / 2
    } else {
        opts.maxrate.max(opts.bitrate)
    };
    let bytes = (duration.ceil() * (peak as f64 + 192.0) * 125.0) as u64;
    bytes.saturating_add(64 * 1024 * 1024)
}

struct Stream {
    path: PathBuf,
    opts: StreamOptions,
    dir: PathBuf,
    hls: Option<HlsPlan>,
    job: Option<Job>,
    touched: Instant,
    owner: Option<String>,
    open: tokio::sync::watch::Sender<()>,
}

/// A browser signed in with the access code.
struct WebSession {
    /// Public id (shown in Settings, used to sign the device out); the token itself stays secret.
    id: String,
    device: String,
    installation: Option<String>,
    ip: IpAddr,
    created: SystemTime,
    last_used: SystemTime,
}

impl WebSession {
    fn expired(&self, now: SystemTime) -> bool {
        now.duration_since(self.last_used).unwrap_or_default() > SESSION_IDLE
            || now.duration_since(self.created).unwrap_or_default() > SESSION_MAX
    }
}

#[derive(Default)]
struct Inner {
    advertisement: Option<BrowserAdvertisement>,
    nearby: Option<tokio::task::JoinHandle<()>>,
    description: Option<crate::nearby::Description>,
    port: u16,
    listener: Option<tauri::async_runtime::JoinHandle<()>>,
    streams: HashMap<String, Stream>,
    web_enabled: bool,
    access_code: String,
    /// Signed-in browsers by secret token.
    web_sessions: HashMap<String, WebSession>,
    login: LoginGuard,
    pairing: pairing::Pairing,
    pending: HashMap<u64, PendingReply>,
    next_request: u64,
    cover_grants: HashMap<String, CoverGrant>,
    trailer_grants: HashMap<String, TrailerGrant>,
}

struct TrailerGrant {
    session: String,
    profile: i64,
    media: String,
    expires: std::time::Instant,
}

#[derive(Clone)]
struct CoverGrant {
    session: String,
    profile: i64,
    key: Option<String>,
}

struct PendingReply {
    session: String,
    reply: std::sync::mpsc::SyncSender<(u16, Value)>,
}

const SIGN_IN_REQUIRED: &str = r#"{"error":"Sign in with the access code"}"#;

impl Inner {
    fn check_pair(
        &self,
        options: &mut StreamOptions,
        owner: Option<&str>,
        path: &Path,
        now: Instant,
    ) -> Result<(), String> {
        let Some(parent) = options.paired_token.take() else {
            return if options.playback.as_ref().is_some_and(|v| v.casting) {
                Err("Playback changed.".into())
            } else {
                Ok(())
            };
        };
        let permitted = self.streams.get(&parent).is_some_and(|stream| {
            let (Some(current), Some(next), Some(session), Some(target)) = (
                &stream.opts.playback,
                &options.playback,
                &stream.owner,
                owner,
            ) else {
                return false;
            };
            now.duration_since(stream.touched) < IDLE_STREAM
                && current.permits((session, &stream.path), next, (target, path))
        });
        if permitted {
            Ok(())
        } else {
            Err("Playback changed.".into())
        }
    }

    fn can_reply(&self, session: &str) -> bool {
        self.web_enabled
            && self
                .web_sessions
                .values()
                .any(|entry| entry.id == session && !entry.expired(SystemTime::now()))
    }

    /// The session for `token` (refreshing its last use), or None if unknown or expired.
    fn session_for(
        &mut self,
        token: &str,
        ip: IpAddr,
        ended: &mut Vec<String>,
    ) -> Option<(String, String)> {
        if token.is_empty() {
            return None;
        }
        let now = SystemTime::now();
        let session = self.web_sessions.get_mut(token)?;
        if session.expired(now) {
            ended.push(session.id.clone());
            self.web_sessions.remove(token);
            return None;
        }
        session.last_used = now;
        session.ip = ip;
        Some((session.id.clone(), session.device.clone()))
    }

    fn end_sessions(&mut self, keep: impl Fn(&WebSession) -> bool) -> Vec<String> {
        let mut ended = Vec::new();
        self.web_sessions.retain(|_, s| {
            let k = keep(s);
            if !k {
                ended.push(s.id.clone());
            }
            k
        });
        ended
    }
}

/// Tells the desktop app to stop browser playback that belonged to ended sign-ins.
fn announce_ended(app: &AppHandle, ended: Vec<String>) {
    if ended.is_empty() {
        return;
    }
    if let Ok(server) = shared() {
        let removed = {
            let mut inner = server.inner.lock().unwrap();
            inner.pairing.invalidate(&ended);
            inner
                .pending
                .retain(|_, pending| !ended.contains(&pending.session));
            inner
                .trailer_grants
                .retain(|_, grant| !ended.contains(&grant.session));
            inner
                .cover_grants
                .retain(|_, grant| !ended.contains(&grant.session));
            let tokens: Vec<_> = inner
                .streams
                .iter()
                .filter(|(_, stream)| stream.owner.as_ref().is_some_and(|id| ended.contains(id)))
                .map(|(token, _)| token.clone())
                .collect();
            tokens
                .into_iter()
                .filter_map(|token| inner.streams.remove(&token))
                .collect::<Vec<_>>()
        };
        for stream in removed {
            cleanup_stream_dir(stream.job, stream.dir);
        }
    }
    for id in ended {
        desktop::revoke(Some(&id), None);
        let _ = app.emit("remote-session-ended", id);
    }
}

struct Shared {
    app: AppHandle,
    inner: Mutex<Inner>,
}

static SHARED: OnceLock<Shared> = OnceLock::new();
// Discovery runs real trial encodes. Keep concurrent starts from competing for
// the GPU while leaving server-info reads of ENCODER nonblocking.
static ENCODER_DISCOVERY: Mutex<()> = Mutex::new(());
static ENCODER: Mutex<Option<&'static str>> = Mutex::new(None);
/// The chosen encoder accepted `speed_opts` in its test encode.
static ENCODER_FAST: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, PartialEq, Debug)]
enum Convert {
    /// FFmpeg libplacebo applies the Dolby Vision RPU before converting to BT.709.
    DolbyVision,
    /// Use FFmpeg to scale and tone-map HDR10 or HLG in one graph.
    Filters,
    /// SDR inputs only.
    Plain,
}

/// The video filter for a conversion. HDR (PQ/HLG) has to be tone-mapped to SDR BT.709, or a
/// browser shows it grey and washed out.
///
/// Speed: the picture is shrunk first, so a 4K HDR file sent at 1080p is tone-mapped at a quarter
/// of the pixels (the 32-bit float steps are the slow part), and plain resizes use bilinear
/// scaling, which is several times quicker than the default and looks the same at streaming sizes.
fn video_filter(mode: Convert, w: u32, h: u32) -> String {
    match mode {
        Convert::DolbyVision => format!(
            "lavfi=[libplacebo={}apply_dolbyvision=1:tonemapping=auto:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p]",
            if w > 0 { format!("w={w}:h={h}:") } else { String::new() }
        ),
        Convert::Filters => crate::media::hdr_filter(w, i64::from(h)),
        Convert::Plain if w > 0 => format!("scale={w}:{h}:flags=bilinear,format=yuv420p"),
        Convert::Plain => "format=yuv420p".into(),
    }
}
static PROBE_CACHE: OnceLock<Mutex<HashMap<PathBuf, (Instant, StreamProbe)>>> = OnceLock::new();

/// Whether browser access (the media server for phones, tablets and other computers) is on.
pub(crate) fn update_busy() -> bool {
    let rendering = MP4_RESERVATIONS
        .try_lock()
        .map_or(true, |j| j.as_ref().is_some_and(|jobs| !jobs.is_empty()));
    rendering
        || SHARED.get().is_some_and(|s| {
            s.inner.try_lock().map_or(true, |inner| {
                !inner.streams.is_empty() || !inner.pending.is_empty()
            })
        })
}

pub fn browser_access_on() -> bool {
    SHARED
        .get()
        .is_some_and(|s| s.inner.lock().unwrap().web_enabled)
}

fn shared() -> Result<&'static Shared, String> {
    SHARED
        .get()
        .ok_or_else(|| "The media server isn't initialised".into())
}

fn cleanup_stream_dir(job: Option<Job>, dir: PathBuf) {
    std::thread::spawn(move || {
        if let Some(j) = job {
            j.stop();
            let t = Instant::now();
            while !j.done.load(Ordering::Acquire) && t.elapsed() < Duration::from_secs(10) {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    });
}

fn clear_old_stream_dirs(cache: &Path) {
    if let Ok(dirs) = std::fs::read_dir(cache) {
        for entry in dirs.flatten() {
            let name = entry.file_name();
            let retired = name
                .to_str()
                .and_then(|name| name.strip_prefix("streams-old-"))
                .is_some_and(|id| id.len() == 8 && id.bytes().all(|byte| byte.is_ascii_hexdigit()));
            if retired && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
}

pub fn init(app: &AppHandle) {
    let _ = SHARED.set(Shared {
        app: app.clone(),
        inner: Mutex::new(Inner::default()),
    });
    if let Ok(cache) = crate::storage::cache(app) {
        // Move stale output out of the way before serving new streams. Retry removals from prior
        // runs too, since another process can temporarily hold the converted files open.
        let old = cache.join(format!("streams-old-{}", &random_token()[..8]));
        let _ = std::fs::rename(cache.join("streams"), old);
        std::thread::spawn(move || clear_old_stream_dirs(&cache));
    }
    // Housekeeping: stop conversions nobody has asked for in a while.
    tauri::async_runtime::spawn(async {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            desktop::sweep();
            if let Ok(s) = shared() {
                let mut expired = Vec::new();
                {
                    let mut inner = s.inner.lock().unwrap();
                    let dead: Vec<String> = inner
                        .streams
                        .iter()
                        .filter(|(_, st)| st.touched.elapsed() >= IDLE_STREAM)
                        .map(|(k, _)| k.clone())
                        .collect();
                    for k in dead {
                        if let Some(st) = inner.streams.remove(&k) {
                            expired.push((st.job, st.dir));
                        }
                    }
                }
                for (job, dir) in expired {
                    cleanup_stream_dir(job, dir);
                }
            }
        }
    });
}

pub(crate) fn random_token() -> String {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).expect("OS random generator");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn stream_cache_dir(token: &str) -> PathBuf {
    let base = shared()
        .ok()
        .and_then(|s| crate::storage::cache(&s.app).ok())
        .unwrap_or_else(std::env::temp_dir);
    base.join("streams").join(token)
}

/// Local address this machine uses to reach `host` (the IP a TV should connect back to).
pub fn local_ip_for(host: &str) -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    let target = if host.contains(':') {
        host.to_string()
    } else {
        format!("{host}:9")
    };
    socket.connect(target).ok()?;
    Some(socket.local_addr().ok()?.ip())
}

/// Private IPv4 addresses of this machine (for the "open this address" hint).
fn lan_addresses() -> Vec<String> {
    let mut out = Vec::new();
    if let Some(ip) = local_ip_for("192.168.0.1").or_else(|| local_ip_for("10.0.0.1")) {
        if !ip.is_loopback() {
            out.push(ip.to_string());
        }
    }
    out
}

/// Starts the server if it isn't running (`port` 0 = any free port). Returns the port.
/// One server start at a time: two first-time starts at once used to bind two ports, and the second
/// closed the first, breaking the links already handed out for it.
static SERVER_START: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) async fn ensure_server(port: u16) -> Result<u16, String> {
    let _starting = SERVER_START.lock().await;
    let s = shared()?;
    {
        let inner = s.inner.lock().unwrap();
        if inner.port != 0 && (port == 0 || inner.port == port) {
            return Ok(inner.port);
        }
    }
    let listener = match TcpListener::bind(("0.0.0.0", port)).await {
        Ok(l) => l,
        Err(e) if port != 0 => {
            return Err(format!("Port {port} is in use ({e}). Choose another port."))
        }
        Err(e) => return Err(e.to_string()),
    };
    let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
    let slots = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    let task = tauri::async_runtime::spawn(async move {
        loop {
            let (conn, peer) = match listener.accept().await {
                Ok(c) => c,
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            };
            // Home network and Tailscale only, even if a router forwards the port.
            if !remote_guard::peer_allowed(peer.ip()) {
                continue;
            }
            let Ok(slot) = slots.clone().try_acquire_owned() else {
                continue;
            };
            tauri::async_runtime::spawn(async move {
                let _ = handle(conn, peer).await;
                drop(slot);
            });
        }
    });
    let old = {
        let mut inner = s.inner.lock().unwrap();
        inner.port = bound;
        inner.listener.replace(task)
    };
    // A changed port closes the old one (connections already open finish normally).
    if let Some(old) = old {
        old.abort();
    }
    crate::tailscale::refresh_dns_name();
    Ok(bound)
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

struct Request {
    method: String,
    path: String,
    query: HashMap<String, String>,
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    raw_query: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn hex_value(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Decodes `%XX` escapes (and `+` as a space in query strings) on bytes, so malformed input can't
/// split a multi-byte character.
fn percent_decode_with(s: &str, plus_is_space: bool) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                out.push(h << 4 | l);
                i += 3;
                continue;
            }
        }
        out.push(if plus_is_space && bytes[i] == b'+' {
            b' '
        } else {
            bytes[i]
        });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn percent_decode(s: &str) -> String {
    percent_decode_with(s, true)
}

async fn read_request(conn: &mut TcpStream) -> Option<Request> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        let n = tokio::time::timeout(Duration::from_secs(15), conn.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 32 * 1024 {
            return None;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split_whitespace();
    let method = first.next()?.to_uppercase();
    let target = first.next()?.to_string();
    let headers: HashMap<String, String> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_string()))
        .collect();
    let (path, qs) = target.split_once('?').unwrap_or((&target, ""));
    let query = qs
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (percent_decode(k), percent_decode(v))
        })
        .collect();
    let mut body = buf[header_end + 4..].to_vec();
    let len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
        .min(4 * 1024 * 1024);
    while body.len() < len {
        let n = tokio::time::timeout(Duration::from_secs(15), conn.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    Some(Request {
        method,
        path: percent_decode_with(path, false),
        query,
        raw_query: qs.to_string(),
        headers,
        body,
    })
}

/// Media only: TVs and Chromecast receivers fetch streams from another origin.
const CORS: &str = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, ETag\r\n";
const SECURITY_HEADERS: &str =
    "X-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\n";
const APP_CSP: &str = "Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://image.tmdb.org https://a.espncdn.com https://*.mzstatic.com; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; font-src 'self' data:; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\n";

tokio::task_local! {
    /// Set while answering a `/stream/…` request, whose responses carry CORS headers.
    static MEDIA_RESPONSE: bool;
}

fn cors() -> &'static str {
    if MEDIA_RESPONSE.try_with(|m| *m).unwrap_or(false) {
        CORS
    } else {
        ""
    }
}

// A disconnected or suspended device can stop reading without closing its
// socket. Release the connection permit and response buffers after an idle
// interval, while allowing arbitrarily long downloads that keep making progress.
async fn write_response<W: tokio::io::AsyncWrite + Unpin>(
    conn: &mut W,
    mut bytes: &[u8],
    idle: Duration,
) -> std::io::Result<()> {
    while !bytes.is_empty() {
        let written = tokio::time::timeout(idle, conn.write(bytes))
            .await
            .map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::TimedOut, "Client stopped reading")
            })??;
        if written == 0 {
            return Err(std::io::ErrorKind::WriteZero.into());
        }
        crate::server_tools::count_bytes(written);
        bytes = &bytes[written..];
    }
    Ok(())
}

async fn respond(
    conn: &mut TcpStream,
    status: u16,
    content_type: &str,
    extra: &str,
    body: &[u8],
    head_only: bool,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        416 => "Range Not Satisfiable",
        421 => "Misdirected Request",
        429 => "Too Many Requests",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n{}{SECURITY_HEADERS}{extra}Connection: close\r\n\r\n",
        body.len(),
        cors(),
    );
    write_response(conn, header.as_bytes(), STALLED_STREAM).await?;
    if !head_only {
        write_response(conn, body, STALLED_STREAM).await?;
    }
    conn.flush().await
}

async fn respond_json(conn: &mut TcpStream, status: u16, body: &str) -> std::io::Result<()> {
    respond(
        conn,
        status,
        "application/json; charset=utf-8",
        "Cache-Control: no-store\r\n",
        body.as_bytes(),
        false,
    )
    .await
}

#[derive(Clone, Serialize)]
struct SecurityEvent {
    kind: &'static str,
    device: String,
    ip: String,
}

fn security_event(app: &AppHandle, kind: &'static str, device: &str, ip: IpAddr) {
    let _ = app.emit(
        "remote-security",
        SecurityEvent {
            kind,
            device: device.to_string(),
            ip: ip.to_string(),
        },
    );
}

fn minutes(d: Duration) -> u64 {
    d.as_secs().div_ceil(60).max(1)
}

async fn login(conn: &mut TcpStream, req: &Request, ip: IpAddr, key: &str) -> std::io::Result<()> {
    let s = shared().map_err(std::io::Error::other)?;
    let code = serde_json::from_slice::<Value>(&req.body)
        .ok()
        .and_then(|v| v["code"].as_str().map(str::to_owned))
        .unwrap_or_default();
    let device = remote_guard::describe_device(
        req.headers
            .get("user-agent")
            .map(String::as_str)
            .unwrap_or_default(),
    );
    let now = Instant::now();
    enum Outcome {
        Token(String),
        Wrong(usize, bool),
        Locked(Duration),
        Paused,
    }
    let (outcome, evicted) = {
        let mut inner = s.inner.lock().unwrap();
        match inner.login.check(key, now) {
            LoginCheck::Paused => (Outcome::Paused, Vec::new()),
            LoginCheck::Locked(d) => (Outcome::Locked(d), Vec::new()),
            LoginCheck::Allowed => {
                if !code.trim().is_empty()
                    && remote_guard::constant_time_eq(code.trim(), &inner.access_code)
                {
                    inner.login.succeeded(key);
                    let (token, evicted) =
                        inner.issue(device.clone(), ip, &pairing::field(req, "installation"));
                    (Outcome::Token(token), evicted)
                } else {
                    let left = inner.login.failed(key, now);
                    (Outcome::Wrong(left, inner.login.paused()), Vec::new())
                }
            }
        }
    };
    announce_ended(&s.app, evicted);
    match outcome {
        Outcome::Token(token) => {
            security_event(&s.app, "signin", &device, ip);
            respond_json(conn, 200, &serde_json::json!({ "token": token }).to_string()).await
        }
        Outcome::Wrong(left, paused) => {
            tokio::time::sleep(Duration::from_millis(800)).await;
            if paused {
                security_event(&s.app, "paused", &device, ip);
            } else if left == 0 {
                security_event(&s.app, "locked", &device, ip);
            }
            let message = if paused {
                "Sign-in is paused after too many wrong codes. Make a new code in TruongFlix › Settings › Devices.".to_string()
            } else if left == 0 {
                format!("Too many wrong codes. Try again in {} minutes.", minutes(remote_guard::DEVICE_LOCKOUT))
            } else {
                format!("Wrong code. {left} {} left.", if left == 1 { "try" } else { "tries" })
            };
            respond_json(conn, 401, &serde_json::json!({ "error": message }).to_string()).await
        }
        Outcome::Locked(d) => {
            respond_json(conn, 429, &serde_json::json!({ "error": format!("Too many wrong codes. Try again in {} minutes.", minutes(d)) }).to_string()).await
        }
        Outcome::Paused => respond_json(
            conn,
            403,
            r#"{"error":"Sign-in is paused after too many wrong codes. Make a new code in TruongFlix › Settings › Devices."}"#,
        )
        .await,
    }
}

async fn handle(mut conn: TcpStream, peer: SocketAddr) -> std::io::Result<()> {
    let Ok(Some(req)) = tokio::time::timeout(REQUEST_DEADLINE, read_request(&mut conn)).await
    else {
        return Ok(());
    };
    let host = req.headers.get("host").map(String::as_str);
    if !remote_guard::host_allowed(host) {
        return respond(&mut conn, 421, "text/plain", "", b"Not found", false).await;
    }
    // Tailscale Serve and Funnel both arrive from this computer itself. Funnel is the public
    // internet: refused, so the server stays "home network and Tailscale only" even if Funnel
    // gets turned on (Tailscale marks those requests, and the real client must be on the tailnet).
    if peer.ip().is_loopback() {
        let funnel = req.headers.contains_key("tailscale-funnel-request");
        let outside = remote_guard::forwarded_ip(
            peer.ip(),
            req.headers.get("x-forwarded-for").map(String::as_str),
        )
        .is_some_and(|ip| !remote_guard::peer_allowed(ip));
        if funnel || outside {
            return respond(
                &mut conn,
                403,
                "text/plain",
                "",
                b"Not available from the internet",
                false,
            )
            .await;
        }
    }
    if let Some(rest) = req.path.strip_prefix("/_play/") {
        if !peer.ip().is_loopback()
            || req.headers.contains_key("origin")
            || req.headers.contains_key("x-forwarded-for")
            || !matches!(req.method.as_str(), "GET" | "HEAD")
        {
            return respond(&mut conn, 404, "text/plain", "", b"Not available", false).await;
        }
        return crate::server_client::native::serve(
            &mut conn,
            rest,
            req.method == "HEAD",
            req.headers.get("range").map(String::as_str),
        )
        .await;
    }
    if let Some(rest) = req.path.strip_prefix("/stream/") {
        if req.method == "OPTIONS" {
            return MEDIA_RESPONSE
                .scope(
                    true,
                    respond(
                        &mut conn,
                        204,
                        "text/plain",
                        "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n",
                        b"",
                        false,
                    ),
                )
                .await;
        }
        return MEDIA_RESPONSE
            .scope(true, serve_stream(&mut conn, &req, rest))
            .await;
    }
    if let Some(name) = req.path.strip_prefix("/music-art/") {
        return serve_music_art(&mut conn, name, peer.ip(), &req).await;
    }
    if !matches!(req.method.as_str(), "GET" | "HEAD" | "POST") {
        return respond(&mut conn, 405, "text/plain", "", b"Not allowed", false).await;
    }
    let s = match shared() {
        Ok(s) => s,
        Err(_) => return respond(&mut conn, 503, "text/plain", "", b"Starting", false).await,
    };
    if !s.inner.lock().unwrap().web_enabled {
        if req.path.starts_with("/api/") {
            let status = if req.path == "/api/login" { 403 } else { 401 };
            return respond_json(
                &mut conn,
                status,
                r#"{"error":"Browser access is turned off."}"#,
            )
            .await;
        }
        return respond(
            &mut conn,
            403,
            "text/html; charset=utf-8",
            "",
            OFF_PAGE.as_bytes(),
            false,
        )
        .await;
    }
    if let Some(route) = req.path.strip_prefix("/trailer/") {
        let ip = remote_guard::forwarded_ip(
            peer.ip(),
            req.headers.get("x-forwarded-for").map(String::as_str),
        )
        .unwrap_or(peer.ip());
        let media = route.split_once('/').and_then(|(token, track)| {
            let inner = s.inner.lock().unwrap();
            let grant = inner.trailer_grants.get(token)?;
            (matches!(track, "audio" | "video")
                && matches!(req.method.as_str(), "GET" | "HEAD")
                && grant.expires > std::time::Instant::now()
                && inner.can_reply(&grant.session)
                && inner
                    .web_sessions
                    .values()
                    .any(|session| session.id == grant.session && session.ip == ip))
            .then(|| format!("{}/{track}", grant.media))
        });
        let Some(media) = media else {
            return respond(&mut conn, 404, "text/plain", "", b"Not found", false).await;
        };
        return crate::trailer::serve_web(
            &mut conn,
            &media,
            req.headers.get("range").map(String::as_str),
            req.method == "HEAD",
        )
        .await;
    }
    if !req.path.starts_with("/api/") {
        return serve_app_asset(&mut conn, &req).await;
    }
    let origin = req.headers.get("origin").map(String::as_str);
    let forwarded = req.headers.get("x-forwarded-host").map(String::as_str);
    let tailnet_name = crate::tailscale::own_dns_name();
    if !remote_guard::origin_allowed(
        origin,
        host,
        forwarded,
        peer.ip().is_loopback(),
        tailnet_name.as_deref(),
    ) {
        return respond_json(
            &mut conn,
            403,
            r#"{"error":"Open TruongFlix from its own address"}"#,
        )
        .await;
    }
    let forwarded_for = req.headers.get("x-forwarded-for").map(String::as_str);
    let client_ip = remote_guard::forwarded_ip(peer.ip(), forwarded_for).unwrap_or(peer.ip());
    if req.path == "/api/server/info" && req.method == "GET" {
        return match public_info(false) {
            Some(body) => respond_json(&mut conn, 200, &body).await,
            None => respond_json(&mut conn, 403, r#"{"error":"Browser access is off"}"#).await,
        };
    }
    if matches!(
        req.path.as_str(),
        "/api/pair/start" | "/api/pair/status" | "/api/pair/cancel"
    ) {
        let key = remote_guard::client_key(
            peer.ip(),
            req.headers.get("tailscale-user-login").map(String::as_str),
            forwarded_for,
        );
        return pairing::public(&mut conn, &req, client_ip, &key).await;
    }
    if req.path == "/api/login" {
        if req.method != "POST" {
            return respond_json(&mut conn, 405, r#"{"error":"Not allowed"}"#).await;
        }
        let key = remote_guard::client_key(
            peer.ip(),
            req.headers.get("tailscale-user-login").map(String::as_str),
            forwarded_for,
        );
        return login(&mut conn, &req, client_ip, &key).await;
    }
    let token = req.headers.get("x-tf-token").cloned().unwrap_or_default();
    let mut ended = Vec::new();
    let session = s
        .inner
        .lock()
        .unwrap()
        .session_for(&token, client_ip, &mut ended);
    announce_ended(&s.app, ended);
    let Some((session_id, device)) = session else {
        return respond_json(&mut conn, 401, SIGN_IN_REQUIRED).await;
    };
    if req.path == "/api/logout" && req.method == "POST" {
        let ended = s.inner.lock().unwrap().end_sessions(|w| w.id != session_id);
        announce_ended(&s.app, ended);
        return respond_json(&mut conn, 200, r#"{"ok":true}"#).await;
    }
    let (status, body) = desktop::handle(&req, &session_id, &device).await;
    if !s.inner.lock().unwrap().can_reply(&session_id) {
        return respond_json(&mut conn, 401, SIGN_IN_REQUIRED).await;
    }
    // The host UI checks the caller's current profile grant before we access the one-time code.
    if status == 200
        && req.method == "POST"
        && matches!(req.path.as_str(), "/api/pair/approve" | "/api/pair/inspect")
    {
        let (status, body) = pairing::authorize(&req, &session_id, &body);
        return respond_json(&mut conn, status, &body).await;
    }
    respond_json(&mut conn, status, &body).await
}

const OFF_PAGE: &str = "<!doctype html><meta name=viewport content='width=device-width'><body style='background:#141414;color:#eee;font-family:system-ui;display:grid;place-items:center;height:90vh;text-align:center'><div><h1 style='color:#e50914'>TruongFlix</h1><p>Browser access is turned off.<br>Turn it on in TruongFlix › Settings › Devices.</p></div>";

/// This computer's name, shown in the browser app's "Playing on …" remote.
pub(crate) fn pc_name() -> &'static str {
    static NAME: OnceLock<String> = OnceLock::new();
    NAME.get_or_init(|| {
        let clean = |n: String| Some(n.trim().to_string()).filter(|n| !n.is_empty());
        #[cfg(target_os = "macos")]
        if let Some(n) = std::process::Command::new("scutil")
            .args(["--get", "ComputerName"])
            .output()
            .ok()
            .and_then(|o| clean(String::from_utf8_lossy(&o.stdout).into_owned()))
        {
            return n;
        }
        std::env::var("COMPUTERNAME")
            .ok()
            .and_then(clean)
            .or_else(|| std::env::var("HOSTNAME").ok().and_then(clean))
            .or_else(|| {
                std::fs::read_to_string("/etc/hostname")
                    .ok()
                    .and_then(clean)
            })
            .unwrap_or_else(|| "your computer".into())
    })
}

/// Files the browser app may load: its page, the bundled `assets/`, and icons at the root.
fn app_asset_path(request_path: &str) -> Option<String> {
    let path = request_path.trim_start_matches('/');
    if path.is_empty() || !path.contains('.') {
        return Some("remote.html".into());
    }
    if path
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
        || path.contains('\\')
    {
        return None;
    }
    let root_icon = !path.contains('/')
        && [".png", ".svg", ".ico", ".webmanifest"]
            .iter()
            .any(|ext| path.to_ascii_lowercase().ends_with(ext));
    (path == "remote.html"
        || path == "offline-worker.js"
        || path.starts_with("assets/")
        || root_icon)
        .then(|| path.to_string())
}

async fn serve_app_asset(conn: &mut TcpStream, req: &Request) -> std::io::Result<()> {
    if req.method == "POST" {
        return respond(conn, 405, "text/plain", "", b"Not allowed", false).await;
    }
    let head_only = req.method == "HEAD";
    // Development: the frontend (and Vite's module graph) is served by the dev server.
    #[cfg(debug_assertions)]
    {
        if req.path.starts_with("/@fs") || req.path.contains("..") {
            return respond(conn, 404, "text/plain", "", b"Not found", false).await;
        }
        let path = if req.path == "/" {
            "/remote.html"
        } else {
            req.path.as_str()
        };
        let query = if req.raw_query.is_empty() {
            String::new()
        } else {
            format!("?{}", req.raw_query)
        };
        if let Ok(res) = reqwest::get(format!("http://localhost:1420{path}{query}")).await {
            if res.status().is_success() {
                let mime = res
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("application/octet-stream")
                    .to_string();
                let bytes = res.bytes().await.unwrap_or_default();
                return respond(
                    conn,
                    200,
                    &mime,
                    "Cache-Control: no-cache\r\n",
                    &bytes,
                    head_only,
                )
                .await;
            }
        }
    }
    let s = shared().map_err(std::io::Error::other)?;
    let Some(path) = app_asset_path(&req.path) else {
        return respond(conn, 404, "text/plain", "", b"Not found", false).await;
    };
    if let Some(asset) = s.app.asset_resolver().get(path.clone()) {
        let extra = if path.starts_with("assets/") {
            "Cache-Control: public, max-age=31536000, immutable\r\n".to_string()
        } else if path == "remote.html" {
            format!("Cache-Control: no-cache\r\n{APP_CSP}")
        } else {
            "Cache-Control: no-cache\r\n".to_string()
        };
        let mime = if path == "manifest.webmanifest" {
            "application/manifest+json"
        } else {
            &asset.mime_type
        };
        return respond(conn, 200, mime, &extra, &asset.bytes, head_only).await;
    }
    respond(conn, 404, "text/plain", "", b"Not found", false).await
}

/// Cached album art for the music library. Names are unguessable keyed hashes (see `music`), like
/// stream tokens, so `<img>` tags can load them without the sign-in header.
async fn serve_music_art(
    conn: &mut TcpStream,
    route: &str,
    ip: IpAddr,
    request: &Request,
) -> std::io::Result<()> {
    let head_only = request.method == "HEAD";
    if !head_only && request.method != "GET" {
        return respond(conn, 405, "text/plain", "", b"Not allowed", false).await;
    }
    let private = route
        .strip_prefix("private/")
        .and_then(|path| path.split_once('/'));
    let effective_ip = if ip.is_loopback() {
        remote_guard::forwarded_ip(
            ip,
            request.headers.get("x-forwarded-for").map(String::as_str),
        )
        .unwrap_or(ip)
    } else {
        ip
    };
    let name = private.map_or(route, |(_, name)| name);
    let Some(dir) = crate::music::served_art_dir().filter(|_| crate::music::valid_art_name(name))
    else {
        return respond(conn, 404, "text/plain", "", b"Not found", false).await;
    };
    let mime = match name.rsplit('.').next() {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        _ => "image/jpeg",
    };
    let extra = if let Some((token, _)) = private {
        let Ok(server) = shared() else {
            return respond(conn, 404, "text/plain", "", b"Not found", false).await;
        };
        let grant = {
            let inner = server.inner.lock().unwrap();
            inner
                .cover_grants
                .get(token)
                .filter(|grant| {
                    inner.can_reply(&grant.session)
                        && inner.web_sessions.values().any(|session| {
                            session.id == grant.session && session.ip == effective_ip
                        })
                })
                .cloned()
        };
        let Some(grant) = grant else {
            return respond(conn, 404, "text/plain", "", b"Not found", false).await;
        };
        let mut query = HashMap::from([
            ("profile".into(), grant.profile.to_string()),
            ("name".into(), name.into()),
        ]);
        if let Some(key) = grant.key {
            query.insert("key".into(), key);
        }
        let permission = Request {
            method: "GET".into(),
            path: "/api/music/private-cover-check".into(),
            query,
            raw_query: String::new(),
            headers: HashMap::new(),
            body: Vec::new(),
        };
        let (status, _) = desktop::handle(&permission, &grant.session, "").await;
        if status != 200 || !server.inner.lock().unwrap().can_reply(&grant.session) {
            return respond(conn, 404, "text/plain", "", b"Not found", false).await;
        }
        "Cache-Control: private, no-store\r\n"
    } else {
        if !effective_ip.is_loopback()
            && !shared().is_ok_and(|server| server.inner.lock().unwrap().web_enabled)
        {
            return respond(conn, 404, "text/plain", "", b"Not found", false).await;
        }
        match tokio::fs::symlink_metadata(crate::music::private_cover_marker(dir, name)).await {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return respond(conn, 404, "text/plain", "", b"Not found", false).await,
        }
        "Cache-Control: private, max-age=31536000, immutable\r\n"
    };
    match tokio::fs::read(dir.join(name)).await {
        Ok(_)
            if private.is_some_and(|(token, _)| {
                !shared().is_ok_and(|server| {
                    let inner = server.inner.lock().unwrap();
                    inner
                        .cover_grants
                        .get(token)
                        .is_some_and(|grant| inner.can_reply(&grant.session))
                })
            }) =>
        {
            respond(conn, 404, "text/plain", "", b"Not found", false).await
        }
        Ok(bytes) => respond(conn, 200, mime, extra, &bytes, head_only).await,
        Err(_) => respond(conn, 404, "text/plain", "", b"Not found", false).await,
    }
}

#[tauri::command]
pub fn music_revoke_private_cover_grants(profile: i64) {
    if let Ok(server) = shared() {
        let mut inner = server.inner.lock().unwrap();
        inner
            .cover_grants
            .retain(|_, grant| grant.profile != profile);
        inner
            .trailer_grants
            .retain(|_, grant| grant.profile != profile);
    }
}

// Video elements cannot attach the browser API header. Bind a short-lived,
// opaque media URL to the approved session, without exposing its credentials.
#[tauri::command]
pub fn web_trailer_grant(session: String, profile: i64, media: String) -> Result<String, String> {
    let server = shared()?;
    let mut inner = server.inner.lock().unwrap();
    if !inner.can_reply(&session)
        || media.len() != 48
        || !media.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("Invalid trailer".into());
    }
    let now = std::time::Instant::now();
    inner.trailer_grants.retain(|_, g| g.expires > now);
    if inner.trailer_grants.len() >= 128 {
        if let Some(id) = inner
            .trailer_grants
            .iter()
            .min_by_key(|(_, g)| g.expires)
            .map(|(id, _)| id.clone())
        {
            inner.trailer_grants.remove(&id);
        }
    }
    let token = random_token();
    inner.trailer_grants.insert(
        token.clone(),
        TrailerGrant {
            session,
            profile,
            media,
            expires: now + Duration::from_secs(1800),
        },
    );
    Ok(token)
}

#[tauri::command]
pub fn music_private_cover_grant(
    session: String,
    profile: i64,
    key: Option<String>,
) -> Result<String, String> {
    let server = shared()?;
    let mut inner = server.inner.lock().unwrap();
    if !inner.can_reply(&session) {
        return Err("Browser sign-in ended.".into());
    }
    if let Some((token, _)) = inner
        .cover_grants
        .iter()
        .find(|(_, grant)| grant.session == session && grant.profile == profile && grant.key == key)
    {
        return Ok(token.clone());
    }
    inner
        .cover_grants
        .retain(|_, grant| grant.session != session || grant.profile != profile);
    let token = random_token();
    inner.cover_grants.insert(
        token.clone(),
        CoverGrant {
            session,
            profile,
            key,
        },
    );
    Ok(token)
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .as_deref()
    {
        Some("mp4" | "m4v") => "video/mp4",
        Some("mkv") => "video/x-matroska",
        Some("webm") => "video/webm",
        Some("avi") => "video/x-msvideo",
        Some("mov") => "video/quicktime",
        Some("ts" | "m2ts") => "video/mp2t",
        Some("wmv") => "video/x-ms-wmv",
        Some("mp3") => "audio/mpeg",
        Some("flac") => "audio/flac",
        Some("m4a") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("ogg" | "oga" | "opus") => "audio/ogg",
        Some("wav") => "audio/wav",
        _ => "application/octet-stream",
    }
}

const DLNA_HEADERS: &str =
    "transferMode.dlna.org: Streaming\r\ncontentFeatures.dlna.org: DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000\r\n";

async fn serve_stream(conn: &mut TcpStream, req: &Request, rest: &str) -> std::io::Result<()> {
    let mut parts = rest.splitn(3, '/');
    let token = parts.next().unwrap_or_default().to_string();
    let second = parts.next().unwrap_or_default().to_string();
    let third = parts.next().unwrap_or_default().to_string();
    let head_only = req.method == "HEAD";

    let info = shared().ok().and_then(|s| {
        let mut inner = s.inner.lock().unwrap();
        let st = inner.streams.get_mut(&token)?;
        st.touched = Instant::now();
        let live_job = st
            .job
            .as_ref()
            .filter(|j| j.id == second && matches!(third.as_str(), "live.ts" | "audio.m4a"))
            .cloned();
        let download = (st.opts.format == "mp4").then(|| {
            (
                st.dir.join(MP4_READY),
                st.job.as_ref().is_some_and(Job::finished_ok),
            )
        });
        let broadcast = st.job.clone().filter(|_| st.opts.format == "broadcast");
        let mux = st
            .job
            .clone()
            .filter(|j| st.opts.remux.is_some() && j.id == second);
        let sidecar = st
            .opts
            .native_subs
            .get(&second)
            .filter(|_| third.is_empty())
            .cloned();
        let original = st.opts.format == "direct" && third.is_empty();
        Some((
            st.path.clone(),
            st.hls.clone(),
            live_job,
            download,
            st.open.subscribe(),
            broadcast,
            sidecar,
            mux,
            original,
        ))
    });
    let Some((path, hls, live_job, download, mut open, broadcast, sidecar, mux, original)) = info
    else {
        return respond(conn, 404, "text/plain", "", b"Unknown stream", false).await;
    };

    let response = async {
        if let Some(job) = mux {
            return remux::serve(conn, &job, &third, head_only).await;
        }
        if let Some(job) = broadcast {
            if third.is_empty() && second == "index.m3u8" {
                let started = Instant::now();
                loop {
                    if let Ok(body) = tokio::fs::read(job.dir.join("seg.m3u8")).await {
                        return respond(
                            conn,
                            200,
                            "application/vnd.apple.mpegurl",
                            "Cache-Control: no-store\r\n",
                            &body,
                            head_only,
                        )
                        .await;
                    }
                    if job.done.load(Ordering::Acquire)
                        || started.elapsed() > Duration::from_secs(20)
                    {
                        return respond(
                            conn,
                            503,
                            "text/plain",
                            "",
                            b"Channel unavailable",
                            head_only,
                        )
                        .await;
                    }
                    tokio::time::sleep(Duration::from_millis(90)).await;
                }
            }
            if let Some(idx) = broadcast_segment(&second).filter(|_| third.is_empty()) {
                return send_segment(conn, &job.dir.join(format!("seg{idx}.ts")), head_only).await;
            }
            return respond(conn, 404, "text/plain", "", b"Not found", head_only).await;
        }
        if let Some(sidecar) = sidecar {
            let name = second.clone();
            let Some(file) = tokio::task::spawn_blocking(move || {
                valid_sidecar(&name, &sidecar).then_some(sidecar)
            })
            .await
            .ok()
            .flatten() else {
                return respond(
                    conn,
                    404,
                    "text/plain",
                    "",
                    b"Subtitle unavailable",
                    head_only,
                )
                .await;
            };
            return serve_file_range(
                conn,
                &file,
                req.headers.get("range").map(String::as_str),
                head_only,
            )
            .await;
        }
        if original && second == "file" {
            return serve_file_range(
                conn,
                &path,
                req.headers.get("range").map(String::as_str),
                head_only,
            )
            .await;
        }
        if second == MP4_READY {
            return match download {
                Some((file, true)) => {
                    serve_file_range(
                        conn,
                        &file,
                        req.headers.get("range").map(String::as_str),
                        head_only,
                    )
                    .await
                }
                Some(_) => respond(conn, 409, "text/plain", "", b"Still converting", false).await,
                None => respond(conn, 404, "text/plain", "", b"Not a download", false).await,
            };
        }
        if second == "index.m3u8" {
            let Some(plan) = hls else {
                return respond(conn, 404, "text/plain", "", b"Not an HLS stream", false).await;
            };
            let body = plan.playlist();
            return respond(
                conn,
                200,
                "application/vnd.apple.mpegurl",
                "Cache-Control: no-cache\r\n",
                body.as_bytes(),
                head_only,
            )
            .await;
        }
        if let Some(idx) = second
            .strip_prefix("seg")
            .and_then(|s| s.strip_suffix(".ts"))
            .and_then(|s| s.parse::<u32>().ok())
        {
            return serve_segment(conn, &token, idx, head_only).await;
        }
        if third == "live.ts" {
            let Some(job) = live_job.filter(|j| j.requested.is_some()) else {
                return respond(
                    conn,
                    404,
                    "text/plain",
                    "",
                    b"This conversion has ended",
                    false,
                )
                .await;
            };
            return serve_cast_segments(conn, &job, head_only).await;
        }
        if third == "audio.m4a" {
            let Some(job) = live_job else {
                return respond(
                    conn,
                    404,
                    "text/plain",
                    "",
                    b"This conversion has ended",
                    false,
                )
                .await;
            };
            // Audio converts far faster than real time; the finished file supports seeking.
            let started = Instant::now();
            while !job.done.load(Ordering::Acquire) {
                if started.elapsed() > AUDIO_ENCODE_WAIT {
                    return respond(conn, 503, "text/plain", "", b"Still converting", false).await;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            return serve_file_range(
                conn,
                &job.dir.join("audio.m4a"),
                req.headers.get("range").map(String::as_str),
                head_only,
            )
            .await;
        }
        respond(conn, 404, "text/plain", "", b"Not found", false).await
    };
    tokio::select! {
        biased;
        _ = open.changed() => Ok(()),
        result = response => result,
    }
}

/// Serves one HLS segment, waiting for the active encoder or restarting it at `idx` on a seek.
async fn serve_segment(
    conn: &mut TcpStream,
    token: &str,
    idx: u32,
    head_only: bool,
) -> std::io::Result<()> {
    let s = shared().map_err(std::io::Error::other)?;
    let resolved: Result<(PathBuf, u32), &'static [u8]> = {
        let mut inner = s.inner.lock().unwrap();
        match inner.streams.get_mut(token) {
            None => Err(b"Unknown stream"),
            Some(st) => {
                st.touched = Instant::now();
                match &st.hls {
                    None => Err(b"Not an HLS stream"),
                    Some(plan) if idx >= plan.seg_count => Err(b"No such segment"),
                    Some(plan) => {
                        if let Some(job) = &st.job {
                            let frontier = job.frontier.load(Ordering::Acquire);
                            if idx >= job.start_seg
                                && idx <= frontier.saturating_add(LOOKAHEAD_SEGS)
                            {
                                job.request_segment(idx);
                            }
                        }
                        Ok((st.dir.join(format!("seg{idx}.ts")), plan.seg_count))
                    }
                }
            }
        }
    };
    let (seg_file, seg_count) = match resolved {
        Ok(v) => v,
        Err(msg) => return respond(conn, 404, "text/plain", "", msg, false).await,
    };

    let started = Instant::now();
    let mut our_job: Option<String> = None;
    loop {
        if tokio::fs::try_exists(&seg_file).await.unwrap_or(false) {
            return send_segment(conn, &seg_file, head_only).await;
        }

        enum Step {
            Wait,
            EmptyEof,
            Failed(String),
            Gone,
        }

        let step = {
            let mut inner = s.inner.lock().unwrap();
            if let Some(st) = inner.streams.get_mut(token) {
                st.touched = Instant::now();
                {
                    let plan = st.hls.clone().unwrap();
                    if let Some(job) = st.job.as_ref().filter(|job| job.can_encode_segment(idx)) {
                        job.request_segment(idx);
                        our_job.get_or_insert_with(|| job.id.clone());
                        Step::Wait
                    } else if let Some(ref wanted_id) = our_job {
                        // We already bound to or spawned a job for this segment; inspect what happened to it.
                        match st.job.as_ref().filter(|j| &j.id == wanted_id) {
                            Some(j) => {
                                let err = j.error.lock().unwrap().clone();
                                if let Some(e) = err {
                                    Step::Failed(e)
                                } else if j.done.load(Ordering::Acquire)
                                    && j.eof.load(Ordering::Acquire)
                                    && idx + 1 >= seg_count
                                {
                                    Step::EmptyEof
                                } else if j.done.load(Ordering::Acquire)
                                    || j.cancel.load(Ordering::Acquire)
                                {
                                    if j.start_seg != idx && !j.cancel.load(Ordering::Acquire) {
                                        let prev = st.job.take().map(|old| {
                                            old.stop();
                                            old.done
                                        });
                                        match spawn_hls_job(
                                            &st.path, &st.opts, &plan, idx, &st.dir, prev,
                                        ) {
                                            Ok(nj) => {
                                                our_job = Some(nj.id.clone());
                                                st.job = Some(nj);
                                                Step::Wait
                                            }
                                            Err(e) => Step::Failed(e),
                                        }
                                    } else {
                                        Step::Gone
                                    }
                                } else {
                                    Step::Wait
                                }
                            }
                            None => Step::Gone, // superseded by a newer seek
                        }
                    } else {
                        let at_eof = st.job.as_ref().is_some_and(|j| {
                            j.done.load(Ordering::Acquire)
                                && j.eof.load(Ordering::Acquire)
                                && j.error.lock().unwrap().is_none()
                                && idx >= j.start_seg
                                && idx + 1 >= seg_count
                        });
                        if at_eof {
                            Step::EmptyEof
                        } else {
                            let prev = st.job.take().map(|old| {
                                old.stop();
                                old.done
                            });
                            match spawn_hls_job(&st.path, &st.opts, &plan, idx, &st.dir, prev) {
                                Ok(nj) => {
                                    our_job = Some(nj.id.clone());
                                    st.job = Some(nj);
                                    Step::Wait
                                }
                                Err(e) => Step::Failed(e),
                            }
                        }
                    }
                }
            } else {
                Step::Gone
            }
        };

        match step {
            Step::EmptyEof => {
                return respond(
                    conn,
                    200,
                    "video/mp2t",
                    "Cache-Control: no-store\r\n",
                    b"",
                    head_only,
                )
                .await
            }
            Step::Failed(e) => {
                return respond(conn, 503, "text/plain", "", e.as_bytes(), false).await
            }
            Step::Gone => {
                return respond(conn, 404, "text/plain", "", b"Segment superseded", false).await
            }
            Step::Wait => {
                if started.elapsed() > Duration::from_secs(45) {
                    return respond(
                        conn,
                        503,
                        "text/plain",
                        "",
                        b"Conversion is taking too long",
                        false,
                    )
                    .await;
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
        }
    }
}

/// A finished HLS segment, copied to the socket in chunks rather than read into memory.
async fn send_segment(conn: &mut TcpStream, path: &Path, head_only: bool) -> std::io::Result<()> {
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return respond(conn, 404, "text/plain", "", b"Segment not found", false).await,
    };
    let len = file.metadata().await?.len();
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: {len}\r\n{}{SECURITY_HEADERS}Cache-Control: public, max-age=3600\r\nConnection: close\r\n\r\n",
        cors(),
    );
    write_response(conn, header.as_bytes(), STALLED_STREAM).await?;
    if !head_only {
        send_file_bytes(conn, &mut file, len, STALLED_STREAM).await?;
    }
    conn.flush().await
}

/// Original file with single-range support (seeking in browsers, TVs and Chromecast).
async fn serve_file_range(
    conn: &mut TcpStream,
    path: &Path,
    range: Option<&str>,
    head_only: bool,
) -> std::io::Result<()> {
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return respond(conn, 404, "text/plain", "", b"File not found", false).await,
    };
    let metadata = file.metadata().await?;
    let size = metadata.len();
    let etag = file_version(&metadata);
    let mime = mime_for(path);
    let (start, end) = match range
        .and_then(|r| r.strip_prefix("bytes="))
        .and_then(|r| r.split(',').next())
        .and_then(|r| r.split_once('-'))
    {
        Some((a, b)) => {
            let (a, b) = (a.trim(), b.trim());
            let (s, e) = if a.is_empty() {
                let n: u64 = b.parse().unwrap_or(0);
                (size.saturating_sub(n), size.saturating_sub(1))
            } else {
                (
                    a.parse().unwrap_or(0),
                    b.parse()
                        .unwrap_or(size.saturating_sub(1))
                        .min(size.saturating_sub(1)),
                )
            };
            if s >= size || s > e {
                let extra = format!("Content-Range: bytes */{size}\r\nETag: {etag}\r\n");
                return respond(conn, 416, "text/plain", &extra, b"", false).await;
            }
            (s, e)
        }
        None => (0, size.saturating_sub(1)),
    };
    let partial = range.is_some();
    let len = if size == 0 { 0 } else { end - start + 1 };
    let status = if partial {
        "206 Partial Content"
    } else {
        "200 OK"
    };
    let content_range = if partial {
        format!("Content-Range: bytes {start}-{end}/{size}\r\n")
    } else {
        String::new()
    };
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {len}\r\nAccept-Ranges: bytes\r\nETag: {etag}\r\n{content_range}{CORS}{DLNA_HEADERS}Connection: close\r\n\r\n"
    );
    write_response(conn, header.as_bytes(), STALLED_STREAM).await?;
    if head_only || len == 0 {
        return conn.flush().await;
    }
    file.seek(std::io::SeekFrom::Start(start)).await?;
    send_file_bytes(conn, &mut file, len, PAUSED_CLIENT).await?;
    conn.flush().await
}

async fn send_file_bytes(
    conn: &mut TcpStream,
    file: &mut tokio::fs::File,
    mut remaining: u64,
    idle: Duration,
) -> std::io::Result<()> {
    let mut buf = vec![0u8; remaining.min(256 * 1024) as usize];
    while remaining > 0 {
        let want = remaining.min(buf.len() as u64) as usize;
        let n = file.read(&mut buf[..want]).await?;
        if n == 0 {
            break;
        }
        write_response(conn, &buf[..n], idle).await?;
        remaining -= n as u64;
    }
    Ok(())
}

fn file_version(metadata: &std::fs::Metadata) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hash = DefaultHasher::new();
    metadata.len().hash(&mut hash);
    metadata.modified().ok().hash(&mut hash);
    metadata.created().ok().hash(&mut hash);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.dev().hash(&mut hash);
        metadata.ino().hash(&mut hash);
    }
    format!("\"{:x}\"", hash.finish())
}

/// A file that is still being written (MPEG-TS conversion): chunked until the encoder finishes.
async fn serve_cast_segments(
    conn: &mut TcpStream,
    job: &Job,
    head_only: bool,
) -> std::io::Result<()> {
    let requested = job.requested.as_ref().expect("cast jobs track demand");
    let mut segment = requested
        .load(Ordering::Acquire)
        .saturating_sub(BUFFER_BEHIND_SEGS);
    let header = format!("HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nTransfer-Encoding: chunked\r\n{CORS}{DLNA_HEADERS}Connection: close\r\n\r\n");
    write_response(conn, header.as_bytes(), STALLED_STREAM).await?;
    if head_only {
        return conn.flush().await;
    }
    let mut received = Instant::now();
    loop {
        let failure = job.error.lock().unwrap().clone();
        if let Some(message) = failure {
            return Err(std::io::Error::other(message));
        }
        if job.cancel.load(Ordering::Acquire)
            || segment
                < requested
                    .load(Ordering::Acquire)
                    .saturating_sub(BUFFER_BEHIND_SEGS)
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionAborted,
                "cast output is no longer available",
            ));
        }
        let path = job.dir.join(format!("seg{segment}.ts"));
        match tokio::fs::File::open(path).await {
            Ok(mut file) => {
                let size = file.metadata().await?.len();
                if size > 0 {
                    tokio::time::timeout(PAUSED_CLIENT, async {
                        conn.write_all(format!("{size:X}\r\n").as_bytes()).await?;
                        tokio::io::copy(&mut file, conn).await?;
                        conn.write_all(b"\r\n").await
                    })
                    .await
                    .map_err(|_| {
                        std::io::Error::new(std::io::ErrorKind::TimedOut, "TV stopped reading")
                    })??;
                }
                segment += 1;
                job.request_segment(segment);
                received = Instant::now();
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if job.done.load(Ordering::Acquire)
                    && job.eof.load(Ordering::Acquire)
                    && segment > job.frontier.load(Ordering::Acquire)
                {
                    break;
                }
                if job.done.load(Ordering::Acquire) || received.elapsed() > STALLED_STREAM {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "cast conversion stopped producing video",
                    ));
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            Err(e) => return Err(e),
        }
    }
    write_response(conn, b"0\r\n\r\n", STALLED_STREAM).await?;
    conn.flush().await
}

// ---------------------------------------------------------------------------
// Probing & encoder discovery
// ---------------------------------------------------------------------------

fn candidate_encoders() -> &'static [&'static str] {
    if cfg!(target_os = "macos") {
        &["h264_videotoolbox", "libx264"]
    } else if cfg!(windows) {
        // shinchiro's Windows libmpv ships GPU & Media Foundation H.264 encoders (no libx264).
        &[
            "h264_nvenc",
            "h264_qsv",
            "h264_amf",
            "h264_d3d12va",
            "h264_mf",
            "libx264",
        ]
    } else {
        &["h264_nvenc", "h264_qsv", "h264_vaapi", "libx264"]
    }
}

/// Encoder options. With a `bitrate` (kbit/s), x264 keeps its constant quality but is capped at
/// `maxrate`, and hardware encoders aim for `bitrate` with the same peak; without one, the old
/// defaults apply (casting and DLNA).
fn ovcopts_for(encoder: &str, gop: u32, bitrate: u32, maxrate: u32) -> String {
    let peak = if bitrate == 0 {
        0
    } else if maxrate == 0 {
        bitrate.saturating_mul(3) / 2
    } else {
        maxrate.max(bitrate)
    };
    let buf = peak.saturating_mul(2);
    if encoder == "libx264" {
        let base =
            format!("preset=veryfast,crf=21,g={gop},keyint_min={gop},sc_threshold=0,profile=high");
        if bitrate == 0 {
            base
        } else {
            format!("{base},maxrate={peak}k,bufsize={buf}k")
        }
    } else if bitrate == 0 {
        format!("b=6M,maxrate=10M,g={gop}")
    } else {
        format!("b={bitrate}k,maxrate={peak}k,bufsize={buf}k,g={gop}")
    }
}

/// Speed settings for hardware encoders (their defaults favour quality over real-time speed).
/// Only used once a test encode shows this computer's driver accepts them.
fn speed_opts(encoder: &str) -> &'static str {
    match encoder {
        "h264_nvenc" => ",preset=p2,rc-lookahead=0,bf=0",
        "h264_qsv" => ",preset=veryfast,async_depth=2,bf=0",
        "h264_amf" => ",quality=speed,bf=0",
        "h264_videotoolbox" => ",realtime=1",
        _ => "",
    }
}

fn test_encoder(name: &str, extra: &str) -> bool {
    let tmp = std::env::temp_dir().join(format!("tf-enc-{}-{}.ts", name, random_token()));
    let out = tmp.to_string_lossy().into_owned();
    let ovcopts = format!("b=2M,g=24{extra}");
    let opts = [
        ("o", out.as_str()),
        ("of", "mpegts"),
        ("ovc", name),
        ("ovcopts", ovcopts.as_str()),
        ("vf", "format=yuv420p"),
        ("aid", "no"),
        ("sid", "no"),
        ("keep-open", "no"),
    ];
    let ok = (|| -> Option<bool> {
        let core = Core::new(&opts).ok()?;
        core.api
            .command(
                core.h,
                &[
                    "loadfile",
                    "av://lavfi:testsrc2=size=320x180:rate=24:duration=1",
                    "replace",
                ],
            )
            .ok()?;
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut vo_ok = false;
        let mut clean_end = false;
        while Instant::now() < deadline {
            let ev = unsafe { &*(core.api.wait_event)(core.h, 0.2) };
            if ev.event_id == mpv::EVENT_PLAYBACK_RESTART {
                vo_ok = core.get("vo-configured").as_deref() == Some("yes");
                if !vo_ok {
                    break;
                }
            } else if ev.event_id == mpv::EVENT_END_FILE {
                let err = !ev.data.is_null()
                    && unsafe { &*(ev.data as *const mpv::EventEndFile) }.reason
                        == mpv::END_FILE_REASON_ERROR;
                clean_end = !err;
                break;
            } else if ev.event_id == mpv::EVENT_SHUTDOWN {
                break;
            }
        }
        drop(core);
        Some(vo_ok && clean_end)
    })()
    .unwrap_or(false);
    let size = std::fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0);
    let _ = std::fs::remove_file(&tmp);
    ok && size > 1000
}

fn pick_encoder() -> Result<&'static str, String> {
    if let Some(enc) = *ENCODER.lock().unwrap() {
        return Ok(enc);
    }
    let _discovery = ENCODER_DISCOVERY.lock().unwrap();
    if let Some(enc) = *ENCODER.lock().unwrap() {
        return Ok(enc);
    }
    for &cand in candidate_encoders() {
        // Probe the exact low-latency configuration first. A working hardware
        // encoder only needs one cold start. Older drivers may require defaults.
        let fast = !speed_opts(cand).is_empty() && test_encoder(cand, speed_opts(cand));
        if fast || test_encoder(cand, "") {
            ENCODER_FAST.store(fast, Ordering::Relaxed);
            let mut guard = ENCODER.lock().unwrap();
            *guard = Some(cand);
            return Ok(cand);
        }
    }
    Err("No working H.264 video encoder was found on this computer".into())
}

fn probe_str(v: &Value, k: &str) -> Option<String> {
    v.get(k)
        .and_then(Value::as_str)
        .filter(|x| !x.is_empty())
        .map(str::to_owned)
}

// Share one cold open when a group starts the same title. The map holds
// weak references so results (including errors) live only for this batch.
type PendingProbe = OnceLock<Result<StreamProbe, String>>;
fn probe_file(path: &Path) -> Result<StreamProbe, String> {
    static PENDING: OnceLock<Mutex<HashMap<PathBuf, std::sync::Weak<PendingProbe>>>> =
        OnceLock::new();
    let pending = {
        let mut jobs = PENDING.get_or_init(Default::default).lock().unwrap();
        jobs.retain(|_, job| job.strong_count() > 0);
        let entry = jobs.entry(path.to_path_buf()).or_default();
        entry.upgrade().unwrap_or_else(|| {
            let job = Arc::new(PendingProbe::new());
            *entry = Arc::downgrade(&job);
            job
        })
    };
    pending.get_or_init(|| probe_cached(path)).clone()
}

fn probe_cached(path: &Path) -> Result<StreamProbe, String> {
    let cache = PROBE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((at, hit)) = cache.lock().unwrap().get(path) {
        if at.elapsed() < PROBE_TTL {
            return Ok(hit.clone());
        }
    }
    let core = Core::new(&[
        ("vo", "null"),
        ("ao", "null"),
        ("pause", "yes"),
        ("sub-auto", "fuzzy"),
    ])?;
    let file = path.to_string_lossy().into_owned();
    core.api.command(core.h, &["loadfile", &file, "replace"])?;
    if core
        .wait_for(&[mpv::EVENT_FILE_LOADED], Duration::from_secs(15))
        .is_none()
    {
        return Err("Couldn't open this media file".into());
    }
    let tracks: Vec<Value> = core
        .get("track-list")
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default();
    let chapters_raw: Vec<Value> = core
        .get("chapter-list")
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default();
    let video = tracks.iter().find(|t| {
        probe_str(t, "type").as_deref() == Some("video")
            && !t["albumart"].as_bool().unwrap_or(false)
    });
    let duration = core
        .get("duration")
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.0)
        .max(0.0);
    let fps = core
        .get("container-fps")
        .and_then(|v| v.parse::<f64>().ok())
        .or_else(|| video.and_then(|v| v["demux-fps"].as_f64()))
        .filter(|f| *f > 1.0 && *f < 240.0)
        .unwrap_or(24.0);

    // Container metadata can omit PQ/HLG. The paused decoder reports the actual
    // transfer function only on its first frame. This work is shared by probe_file.
    let colour = video.and_then(|track| {
        core.wait_for(&[mpv::EVENT_PLAYBACK_RESTART], Duration::from_secs(2))?;
        let gamma = core.get("video-params/gamma");
        let matrix = core.get("video-params/colormatrix");
        Some(crate::media::frame_colour(
            gamma.as_deref(),
            matrix.as_deref(),
            track["dolby-vision-profile"].as_i64(),
        ))
    });
    let mut audio = Vec::new();
    let mut subs = Vec::new();
    for t in &tracks {
        let Some(id) = t["id"].as_i64() else { continue };
        match probe_str(t, "type").as_deref() {
            Some("audio") => audio.push(StreamAudioTrack {
                id,
                lang: probe_str(t, "lang"),
                title: probe_str(t, "title"),
                codec: probe_str(t, "codec"),
                channels: t["demux-channel-count"]
                    .as_i64()
                    .or_else(|| t["audio-channels"].as_i64()),
                default: t["default"].as_bool().unwrap_or(false),
                selected: t["selected"].as_bool().unwrap_or(false),
            }),
            Some("sub") => subs.push(StreamSubTrack {
                id,
                lang: probe_str(t, "lang"),
                title: probe_str(t, "title"),
                codec: probe_str(t, "codec"),
                forced: t["forced"].as_bool().unwrap_or(false),
                default: t["default"].as_bool().unwrap_or(false),
                selected: t["selected"].as_bool().unwrap_or(false),
                external: t["external"].as_bool().unwrap_or(false),
                external_filename: probe_str(t, "external-filename"),
            }),
            _ => {}
        }
    }
    let chapters = chapters_raw
        .iter()
        .map(|c| StreamChapter {
            title: probe_str(c, "title").unwrap_or_default(),
            time: c["time"].as_f64().unwrap_or(0.0),
        })
        .collect();
    let dimension = |param: &str, field: &str| {
        core.get(param)
            .and_then(|v| v.parse::<u64>().ok())
            .or_else(|| video.and_then(|v| v[field].as_u64()))
            .unwrap_or(0)
    };
    let width = dimension("video-params/w", "demux-w");
    let height = dimension("video-params/h", "demux-h");
    drop(core);

    let probe = StreamProbe {
        width,
        height,
        duration,
        fps,
        colour,
        audio,
        subs,
        chapters,
    };
    let mut cache = cache.lock().unwrap();
    cache.retain(|_, (at, _)| at.elapsed() < PROBE_TTL);
    while cache.len() >= PROBE_CACHE_MAX {
        let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, (at, _))| *at)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        cache.remove(&oldest);
    }
    cache.insert(path.to_path_buf(), (Instant::now(), probe.clone()));
    Ok(probe)
}

// ---------------------------------------------------------------------------
// Conversion jobs (headless mpv in encoding mode)
// ---------------------------------------------------------------------------

fn last_playlist_seg(playlist: &Path) -> Option<u32> {
    let text = std::fs::read_to_string(playlist).ok()?;
    text.lines().rev().find_map(|l| {
        l.trim()
            .strip_prefix("seg")?
            .strip_suffix(".ts")?
            .parse()
            .ok()
    })
}

fn remove_tmp_files(dir: &Path) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            if e.file_name().to_string_lossy().ends_with(".tmp") {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

fn prune_hls_segments(dir: &Path, demand: u32) {
    let oldest = demand.saturating_sub(BUFFER_BEHIND_SEGS);
    let newest = demand.saturating_add(BUFFER_AHEAD_SEGS + LOOKAHEAD_SEGS);
    remove_segments(dir, |idx| idx < oldest || idx > newest);
}

fn remove_segments(dir: &Path, remove: impl Fn(u32) -> bool) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for file in entries.flatten() {
            let name = file.file_name();
            let segment = name
                .to_str()
                .and_then(|name| name.strip_prefix("seg"))
                .and_then(|name| name.strip_suffix(".ts"))
                .and_then(|idx| idx.parse::<u32>().ok());
            if segment.is_some_and(&remove) {
                let _ = std::fs::remove_file(file.path());
            }
        }
    }
}

fn spawn_hls_job(
    path: &Path,
    opts: &StreamOptions,
    plan: &HlsPlan,
    start_seg: u32,
    dir: &Path,
    prev_done: Option<Arc<AtomicBool>>,
) -> Result<Job, String> {
    let id = random_token()[..12].to_string();
    let start = plan.origin + start_seg as f64 * plan.seg_len * plan.speed;
    let frontier = Arc::new(AtomicU32::new(start_seg));
    let requested = Arc::new(AtomicU32::new(start_seg));
    let cancel = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));
    let eof = Arc::new(AtomicBool::new(false));
    let error = Arc::new(Mutex::new(None));
    let job = Job {
        id,
        dir: dir.to_path_buf(),
        start,
        start_seg,
        frontier: frontier.clone(),
        requested: Some(requested.clone()),
        cancel: cancel.clone(),
        done: done.clone(),
        eof: eof.clone(),
        error: error.clone(),
    };
    let (path, opts, plan, dir) = (
        path.to_path_buf(),
        opts.clone(),
        plan.clone(),
        dir.to_path_buf(),
    );
    std::thread::spawn(move || {
        let _done = DoneOnDrop(done.clone());
        run_encode(
            path,
            opts,
            Output::Hls(plan, start_seg, frontier, requested),
            start,
            dir,
            prev_done,
            cancel,
            done,
            eof,
            error,
        );
    });
    Ok(job)
}

fn spawn_ts_job(
    path: &Path,
    opts: &StreamOptions,
    start: f64,
    root: &Path,
    token: &str,
    prev_done: Option<Arc<AtomicBool>>,
) -> Result<Job, String> {
    let id = random_token()[..12].to_string();
    let dir = root.join(&id);
    let frontier = Arc::new(AtomicU32::new(0));
    let requested = Arc::new(AtomicU32::new(0));
    let cancel = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));
    let eof = Arc::new(AtomicBool::new(false));
    let error = Arc::new(Mutex::new(None));
    let job = Job {
        id,
        dir: dir.clone(),
        start,
        start_seg: 0,
        frontier: frontier.clone(),
        requested: Some(requested.clone()),
        cancel: cancel.clone(),
        done: done.clone(),
        eof: eof.clone(),
        error: error.clone(),
    };
    let (path, opts) = (path.to_path_buf(), opts.clone());
    let token = token.to_owned();
    std::thread::spawn(move || {
        let _done = DoneOnDrop(done.clone());
        let fps = probe_file(&path).map(|p| p.fps).unwrap_or(24.0);
        let plan = HlsPlan::from_probe(0.0, fps);
        let output = Output::Hls(plan, 0, frontier, requested);
        run_encode(
            path,
            opts,
            output,
            start,
            dir,
            prev_done,
            cancel.clone(),
            done,
            eof,
            error.clone(),
        );
        if !cancel.load(Ordering::Acquire) {
            if let (Some(message), Ok(s)) = (error.lock().unwrap().clone(), shared()) {
                let _ = s.app.emit(
                    "cast-stream-error",
                    serde_json::json!({ "token": token, "message": message }),
                );
            }
        }
    });
    Ok(job)
}

/// Converts the whole file into `dir/download.mp4` (H.264/AAC, index at the front), for saving
/// offline. Progress (thousandths) is in the job's `frontier`.
fn spawn_mp4_job(
    path: &Path,
    opts: &StreamOptions,
    dir: &Path,
    prev_done: Option<Arc<AtomicBool>>,
) -> Result<Job, String> {
    let id = random_token()[..12].to_string();
    let progress = Arc::new(AtomicU32::new(0));
    let cancel = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));
    let eof = Arc::new(AtomicBool::new(false));
    let error = Arc::new(Mutex::new(None));
    let job = Job {
        id,
        dir: dir.to_path_buf(),
        start: 0.0,
        start_seg: 0,
        frontier: progress.clone(),
        requested: None,
        cancel: cancel.clone(),
        done: done.clone(),
        eof: eof.clone(),
        error: error.clone(),
    };
    let (path, opts, dir) = (path.to_path_buf(), opts.clone(), dir.to_path_buf());
    std::thread::spawn(move || {
        let _done = DoneOnDrop(done.clone());
        run_encode(
            path,
            opts,
            Output::Mp4(progress),
            0.0,
            dir,
            prev_done,
            cancel,
            done,
            eof,
            error,
        );
    });
    Ok(job)
}

/// Audio-only conversion to MP4: AAC for music a browser can't play (e.g. ALAC outside Safari), or
/// lossless ALAC for Safari, which plays FLAC but seeks inside it only roughly (the song and its
/// lyrics drifted apart after every seek). An MP4 has an exact index, so seeking is exact.
fn spawn_audio_job(path: &Path, root: &Path, lossless: bool) -> Job {
    let id = random_token()[..12].to_string();
    let dir = root.join(&id);
    let cancel = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));
    let error = Arc::new(Mutex::new(None));
    let job = Job {
        id,
        dir: dir.clone(),
        start: 0.0,
        start_seg: 0,
        frontier: Arc::new(AtomicU32::new(0)),
        requested: None,
        cancel: cancel.clone(),
        done: done.clone(),
        eof: Arc::new(AtomicBool::new(false)),
        error: error.clone(),
    };
    let path = path.to_path_buf();
    std::thread::spawn(move || {
        let _done = DoneOnDrop(done.clone());
        let result = run_audio_encode(&path, &dir.join("audio.m4a"), &cancel, lossless);
        if let Err(e) = result {
            let _ = std::fs::remove_file(dir.join("audio.m4a"));
            *error.lock().unwrap() = Some(e);
        }
        done.store(true, Ordering::Release);
    });
    job
}

fn run_audio_encode(
    path: &Path,
    out: &Path,
    cancel: &AtomicBool,
    lossless: bool,
) -> Result<(), String> {
    if let Some(dir) = out.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let out_s = out.to_string_lossy().into_owned();
    let mut opts = vec![
        ("o", out_s.as_str()),
        ("of", "ipod"),
        ("ofopts", "movflags=+faststart"),
        ("vid", "no"),
        ("sid", "no"),
        ("keep-open", "no"),
    ];
    if lossless {
        // Same samples, same rate and bit depth: only the container and codec change.
        opts.push(("oac", "alac"));
    } else {
        opts.extend([
            ("oac", "aac"),
            ("oacopts", "b=256k"),
            ("audio-samplerate", "48000"),
        ]);
    }
    let core = Core::new(&opts)?;
    let file = path.to_string_lossy().into_owned();
    core.api.command(core.h, &["loadfile", &file, "replace"])?;
    let deadline = Instant::now() + AUDIO_ENCODE_WAIT;
    let mut ok = false;
    while Instant::now() < deadline {
        if cancel.load(Ordering::Acquire) {
            let _ = core.api.command(core.h, &["stop"]);
            break;
        }
        let ev = unsafe { &*(core.api.wait_event)(core.h, 0.1) };
        if ev.event_id == mpv::EVENT_END_FILE {
            ok = ev.data.is_null()
                || unsafe { &*(ev.data as *const mpv::EventEndFile) }.reason
                    != mpv::END_FILE_REASON_ERROR;
            break;
        }
        if ev.event_id == mpv::EVENT_SHUTDOWN {
            break;
        }
    }
    drop(core); // finishes the MP4 (moves the index to the front)
    let size = std::fs::metadata(out).map(|m| m.len()).unwrap_or(0);
    if ok && size > 0 {
        Ok(())
    } else {
        Err("The song couldn’t be converted".into())
    }
}

#[allow(clippy::too_many_arguments)]
fn run_encode(
    path: PathBuf,
    opts: StreamOptions,
    output: Output,
    start: f64,
    dir: PathBuf,
    prev_done: Option<Arc<AtomicBool>>,
    cancel: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    eof: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
) {
    // Created here so callers holding the server lock don't touch the disk.
    if let Err(e) = std::fs::create_dir_all(&dir) {
        *error.lock().unwrap() = Some(e.to_string());
        done.store(true, Ordering::Release);
        return;
    }
    // A seek replaces the encoder in this cache directory. Only one writer can own it.
    if let Some(prev) = prev_done {
        let wait = Instant::now();
        while !prev.load(Ordering::Acquire) && wait.elapsed() < Duration::from_secs(30) {
            if cancel.load(Ordering::Acquire) {
                done.store(true, Ordering::Release);
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        if !prev.load(Ordering::Acquire) {
            *error.lock().unwrap() =
                Some("The previous conversion is taking too long to stop".into());
            return;
        }
    }
    if cancel.load(Ordering::Acquire) {
        done.store(true, Ordering::Release);
        return;
    }

    let _hls_writer = if let Output::Hls(plan, ..) = &output {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if cancel.load(Ordering::Acquire) {
                return;
            }
            match plan.writer.try_lock() {
                Ok(writer) => break Some(writer),
                Err(std::sync::TryLockError::Poisoned(e)) => break Some(e.into_inner()),
                Err(_) if Instant::now() >= deadline => {
                    *error.lock().unwrap() =
                        Some("The previous conversion is taking too long to stop".into());
                    return;
                }
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
    } else {
        None
    };
    let reservation = if matches!(output, Output::Mp4(_)) {
        let duration = if opts.length > 0.0 {
            opts.length
        } else {
            match probe_file(&path) {
                Ok(probe) if probe.duration.is_finite() && probe.duration > 0.0 => probe.duration,
                _ => {
                    *error.lock().unwrap() = Some(
                        "Couldn’t determine the duration needed to convert this download.".into(),
                    );
                    return;
                }
            }
        };
        match Mp4Reservation::claim(&dir, mp4_size_budget(&opts, duration)) {
            Ok(reservation) => Some(reservation),
            Err(message) => {
                *error.lock().unwrap() = Some(message.into());
                return;
            }
        }
    } else {
        None
    };
    let live = match &output {
        Output::Hls(plan, ..) => plan.live.as_ref(),
        _ => None,
    };
    let casting = opts.format == "ts";
    let check_space = || stream_space_error(casting, crate::disk::available(&dir).unwrap_or(0));
    if let Some(message) = matches!(output, Output::Hls(..))
        .then(check_space)
        .flatten()
    {
        *error.lock().unwrap() = Some(message.into());
        return;
    }
    let enc = match pick_encoder() {
        Ok(e) => e,
        Err(e) => {
            *error.lock().unwrap() = Some(e);
            done.store(true, Ordering::Release);
            return;
        }
    };

    // The bundled macOS player has a GPU output renderer but no headless vf=gpu.
    // Asking for it silently removed the entire filter chain, including scaling.
    let attempts: &[Convert] = if opts.reshape_dv {
        &[Convert::DolbyVision]
    } else if opts.tone_map {
        &[Convert::Filters, Convert::DolbyVision]
    } else {
        &[Convert::Plain]
    };
    // The muxer derives seg0.ts, seg1.ts, etc. from this playlist's stem.
    let m3u8 = dir.join("seg.m3u8");
    let mp4_part = dir.join(MP4_PART);
    let mp4_ready = dir.join(MP4_READY);
    let hls = match &output {
        Output::Hls(plan, start_seg, frontier, requested) => Some((
            plan.clone(),
            *start_seg,
            frontier.clone(),
            requested.clone(),
        )),
        _ => None,
    };
    let mp4_progress = match &output {
        Output::Mp4(p) => Some(p.clone()),
        _ => None,
    };

    for (attempt_idx, &mode) in attempts.iter().enumerate() {
        let retry = attempt_idx + 1 < attempts.len();
        let _ = std::fs::remove_file(&m3u8);
        match output {
            Output::Hls(..) => {}
            Output::Mp4(_) => {
                let _ = std::fs::remove_file(&mp4_part);
                let _ = std::fs::remove_file(&mp4_ready);
            }
        }
        remove_tmp_files(&dir);

        let gop = match &output {
            Output::Hls(plan, ..) => plan.gop,
            Output::Mp4(_) => 96,
        };
        let (bitrate, peak) = if casting && opts.bitrate == 0 {
            (6000, 10_000)
        } else {
            (opts.bitrate, opts.maxrate)
        };
        let mut ovcopts = ovcopts_for(enc, gop, bitrate, peak);
        if ENCODER_FAST.load(Ordering::Relaxed) {
            ovcopts.push_str(speed_opts(enc));
        }
        if opts.no_b_frames && !ovcopts.split(',').any(|option| option == "bf=0") {
            ovcopts.push_str(",bf=0");
        }
        // VideoToolbox otherwise omits the transfer and primaries in the H.264 bitstream.
        if enc == "h264_videotoolbox" && mode != Convert::Plain {
            ovcopts.push_str(",color_primaries=bt709,color_trc=bt709,colorspace=bt709");
        }
        let out = match output {
            Output::Hls(..) => &m3u8,
            Output::Mp4(_) => &mp4_part,
        }
        .to_string_lossy()
        .into_owned();
        let length = format!("{:.3}", opts.length);
        let start_s = if hls.is_some() {
            format!("{:.6}", start.max(0.0))
        } else {
            format!("{:.3}", start.max(0.0))
        };
        let (w, h) = (opts.width.max(2) & !1, opts.height.max(2) & !1);
        let mut vf = video_filter(mode, if opts.width > 0 { w } else { 0 }, h);
        let speed = hls.as_ref().map_or(1.0, |(plan, ..)| plan.speed);
        let mut af = "lavfi=[aresample=48000:async=1:min_hard_comp=0.02]".to_owned();
        let sub_scale = format!("{:.9}", 1.0 / speed);
        let sub_delay = format!(
            "{:.6}",
            start * (1.0 - 1.0 / speed) + opts.sub_delay / speed
        );
        if speed != 1.0 {
            // Anchor at the requested source frame, not the preceding keyframe.
            // Retiming the whole input from zero makes mpv discard the first
            // seconds of a resumed title during preroll.
            vf.push_str(&format!(
                ",lavfi=[setpts=(PTS-{start_s}/TB)/{speed}+{start_s}/TB]"
            ));
            af.pop();
            af.push_str(&format!(
                ",atempo={speed},asetpts=(STARTPTS-{start_s}/TB)/{speed}+{start_s}/TB+N/SR/TB]"
            ));
        }

        if opts.audio_delay != 0.0 {
            af.pop();
            af.push_str(&format!(
                ",asetpts=PTS+({:.6})/TB]",
                opts.audio_delay / speed
            ));
        }
        let aid = opts
            .aid
            .filter(|a| *a > 0)
            .map(|a| a.to_string())
            .unwrap_or_else(|| "auto".into());
        let sid = opts
            .sid
            .filter(|s| *s > 0)
            .map(|s| s.to_string())
            .unwrap_or_else(|| "no".into());
        let ofopts = hls.as_ref().map(|(plan, start_seg, ..)| {
            if live.is_some() {
                return "hls_time=1,hls_segment_type=mpegts,hls_list_size=12,hls_delete_threshold=4,hls_flags=temp_file+delete_segments".to_owned();
            }
            // Only the encoder reads this rolling index. Browsers receive the
            // full VOD timeline from HlsPlan, including after a seek.
            let list_size = BUFFER_BEHIND_SEGS + BUFFER_AHEAD_SEGS + LOOKAHEAD_SEGS + 1;
            let mut opts = format!(
                "hls_time={:.6},start_number={start_seg},hls_segment_type=mpegts,hls_list_size={list_size},hls_flags=temp_file",
                plan.seg_len
            );
            if speed != 1.0 && *start_seg > 0 {
                // Preserve the presentation clock across an encoder restart after a seek.
                let shift = *start_seg as f64 * plan.seg_len * (1.0 - speed);
                opts.push_str(&format!(",output_ts_offset={shift:.6}"));
            }
            opts
        });

        let mut options: Vec<(&str, &str)> = vec![
            ("o", &out),
            ("ovc", enc),
            ("ovcopts", &ovcopts),
            ("oac", "aac"),
            ("oacopts", "b=192k"),
            ("audio-channels", "stereo"),
            ("audio-samplerate", "48000"),
            ("start", &start_s),
            ("aid", &aid),
            ("sid", &sid),
            ("vf", &vf),
            (
                "hwdec",
                if mode == Convert::DolbyVision {
                    "no"
                } else {
                    "auto-copy-safe"
                },
            ),
            // Pixel-format conversions (10-bit to 8-bit and the like) take the quick path.
            ("sws-fast", "yes"),
            ("keep-open", "no"),
        ];
        if sid != "no" || opts.subtitle_file.is_some() {
            if opts.subtitle_file.is_none() {
                options.push(("sub-auto", "fuzzy"));
            }
            for (k, v) in opts
                .sub_style
                .iter()
                .filter(|(k, v)| sub_style_allowed(k, v))
            {
                options.push((k.as_str(), v.as_str()));
            }
        }
        if let Some(ref of_str) = ofopts {
            if let Some(source) = live {
                options.retain(|(key, _)| *key != "start");
                options.push(("network-timeout", "12"));
                options.push(("cache", "no"));
                options.push(("load-unsafe-playlists", "no"));
                if !source.referrer.is_empty() {
                    options.push(("referrer", &source.referrer));
                }
                if !source.user_agent.is_empty() {
                    options.push(("user-agent", &source.user_agent));
                }
            } else if !casting {
                // Preserve the movie timeline on seek. At a join, overlapping
                // audio packets can otherwise give two AAC frames the same
                // timestamp and make the HLS muxer stop mid-stream.
                options.push(("orawts", "yes"));
                options.push(("af", &af));
                if speed != 1.0 {
                    options.push(("sub-speed", &sub_scale));
                }
                if speed != 1.0 || opts.sub_delay != 0.0 {
                    options.push(("sub-delay", &sub_delay));
                }
            }
            options.push(("of", "hls"));
            options.push(("ofopts", of_str));
        } else if mp4_progress.is_some() {
            // The index goes to the front once the file is complete, so it plays while it loads.
            options.push(("of", "mp4"));
            options.push(("ofopts", "movflags=+faststart"));
        }
        if opts.length > 0.0 {
            options.push(("length", &length));
        }

        let core = match Core::new(&options) {
            Ok(c) => c,
            Err(e) => {
                if retry {
                    continue;
                }
                *error.lock().unwrap() = Some(e);
                break;
            }
        };

        let file = live
            .map(|source| source.url.clone())
            .unwrap_or_else(|| path.to_string_lossy().into_owned());
        // Core accepts optional player settings best-effort. A rejected conversion
        // filter must never send full-size HDR pixels down an SDR stream.
        if core.get("vf").unwrap_or_default().is_empty() {
            if retry {
                continue;
            }
            *error.lock().unwrap() = Some("The video conversion filter is unavailable".into());
            break;
        }
        let mut video_ok = false;
        let mut reached_eof = false;
        let mut end_err = false;
        let mut last_scan = Instant::now();
        let mut last_space_check = Instant::now();
        let mut encoding_paused = false;
        let mut retained_from = None;

        if let Err(e) = core.api.command(core.h, &["loadfile", &file, "replace"]) {
            *error.lock().unwrap() = Some(e);
            drop(core);
            break;
        }

        loop {
            if cancel.load(Ordering::Acquire) {
                let _ = core.api.command(core.h, &["stop"]);
                break;
            }
            if hls.is_some()
                && !encoding_paused
                && last_space_check.elapsed() >= Duration::from_millis(500)
            {
                last_space_check = Instant::now();
                if let Some(message) = check_space() {
                    let _ = core.api.command(core.h, &["stop"]);
                    drop(core);
                    let _ = std::fs::remove_dir_all(&dir);
                    *error.lock().unwrap() = Some(message.into());
                    return;
                }
            }
            if let Some((_, _, ref frontier, ref requested)) = hls {
                if live.is_none() && last_scan.elapsed() >= Duration::from_millis(100) {
                    last_scan = Instant::now();
                    let demand = requested.load(Ordering::Acquire);
                    if retained_from != Some(demand) {
                        prune_hls_segments(&dir, demand);
                        retained_from = Some(demand);
                    }
                    if !encoding_paused {
                        if let Some(last) = last_playlist_seg(&m3u8) {
                            frontier.store(last, Ordering::Release);
                        }
                    }
                    let pause = frontier.load(Ordering::Acquire)
                        >= demand.saturating_add(BUFFER_AHEAD_SEGS);
                    if pause != encoding_paused {
                        if let Err(e) =
                            core.api
                                .set_property(core.h, "pause", if pause { "yes" } else { "no" })
                        {
                            *error.lock().unwrap() = Some(e);
                            let _ = core.api.command(core.h, &["stop"]);
                            end_err = true;
                            break;
                        }
                        encoding_paused = pause;
                    }
                }
            }
            if let Some(ref progress) = mp4_progress {
                if last_scan.elapsed() >= Duration::from_millis(500) {
                    last_scan = Instant::now();
                    if reservation.as_ref().is_some_and(|space| !space.has_space()) {
                        let _ = core.api.command(core.h, &["stop"]);
                        drop(core);
                        let _ = std::fs::remove_file(&mp4_part);
                        *error.lock().unwrap() = Some(MP4_DISK_ERROR.into());
                        return;
                    }
                    let pos = core.get("time-pos").and_then(|v| v.parse::<f64>().ok());
                    let total = if opts.length > 0.0 {
                        Some(opts.length)
                    } else {
                        core.get("duration").and_then(|v| v.parse::<f64>().ok())
                    };
                    if let (Some(pos), Some(total)) = (pos, total.filter(|t| *t > 0.0)) {
                        progress.store(
                            ((pos / total).clamp(0.0, 0.999) * 1000.0) as u32,
                            Ordering::Release,
                        );
                    }
                }
            }
            let ev = unsafe { &*(core.api.wait_event)(core.h, 0.10) };
            if ev.event_id == mpv::EVENT_FILE_LOADED {
                if let Some(subtitle) = &opts.subtitle_file {
                    if let Err(e) = core
                        .api
                        .command(core.h, &["sub-add", &subtitle.to_string_lossy(), "select"])
                    {
                        *error.lock().unwrap() = Some(e);
                        break;
                    }
                }
            } else if ev.event_id == mpv::EVENT_PLAYBACK_RESTART {
                if core.get("vo-configured").as_deref() == Some("yes") {
                    video_ok = true;
                } else {
                    // A failed filter (e.g. headless GPU tone-mapping on some Windows setups) silently drops video.
                    end_err = true;
                    let _ = core.api.command(core.h, &["stop"]);
                    break;
                }
            } else if ev.event_id == mpv::EVENT_END_FILE {
                if !ev.data.is_null()
                    && unsafe { &*(ev.data as *const mpv::EventEndFile) }.reason
                        == mpv::END_FILE_REASON_ERROR
                {
                    end_err = true;
                } else {
                    reached_eof = true;
                }
                break;
            } else if ev.event_id == mpv::EVENT_SHUTDOWN {
                break;
            }
        }

        drop(core); // finalises muxer output and closes file handles

        if cancel.load(Ordering::Acquire) {
            if casting {
                let _ = std::fs::remove_dir_all(&dir);
            } else if hls.is_some() {
                // Stopping mid-encode flushes a partial trailing segment; remove only that trailing segment.
                if let Some(partial) = last_playlist_seg(&m3u8) {
                    let _ = std::fs::remove_file(dir.join(format!("seg{partial}.ts")));
                }
                let _ = std::fs::remove_file(&m3u8);
                // Temporary files are left for the next conversion (which may already be writing its own).
            } else if mp4_progress.is_some() {
                let _ = std::fs::remove_file(&mp4_part);
            }
            break;
        }

        if end_err || !video_ok {
            if let Some((_, start_seg, ..)) = &hls {
                // A failed attempt can outlive its rolling index. Drop its
                // cached output while we still own the directory writer.
                remove_segments(&dir, |idx| idx >= *start_seg);
            }
            let _ = std::fs::remove_file(&mp4_part);
            if retry {
                let _ = std::fs::remove_file(&m3u8);
                remove_tmp_files(&dir);
                continue;
            }
            *error.lock().unwrap() = Some("The video couldn’t be converted".into());
        } else if let Some(ref progress) = mp4_progress {
            // Only a file converted to the end is offered for download.
            let space_ok = reservation.as_ref().is_some_and(Mp4Reservation::has_space);
            let renamed = reached_eof && space_ok && std::fs::rename(&mp4_part, &mp4_ready).is_ok();
            if renamed {
                progress.store(1000, Ordering::Release);
                eof.store(true, Ordering::Release);
            } else {
                let _ = std::fs::remove_file(&mp4_part);
                *error.lock().unwrap() = Some(
                    if space_ok {
                        "The video couldn’t be converted"
                    } else {
                        MP4_DISK_ERROR
                    }
                    .into(),
                );
            }
        } else {
            if let Some((_, _, ref frontier, _)) = hls {
                if let Some(last) = last_playlist_seg(&m3u8) {
                    frontier.store(last, Ordering::Release);
                }
            }
            eof.store(reached_eof, Ordering::Release);
        }
        break;
    }

    if hls.is_some() && live.is_none() {
        let _ = std::fs::remove_file(&m3u8);
    }
    done.store(true, Ordering::Release);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Reads duration, frame rate, audio/subtitle tracks (incl. sidecar files) and chapters.
#[tauri::command]
pub async fn stream_probe(path: String) -> Result<StreamProbe, String> {
    let p = PathBuf::from(&path);
    if !crate::torrent::is_stream_handle(&path)
        && !tokio::fs::metadata(&p).await.is_ok_and(|m| m.is_file())
    {
        return Err(format!("File not found: {path}"));
    }
    tauri::async_runtime::spawn_blocking(move || probe_file(&p))
        .await
        .map_err(|e| e.to_string())?
}

/// Use the same track and delivery decisions as the standalone host.
#[tauri::command]
pub fn stream_video_plan(input: Value) -> Result<Value, Value> {
    truongflix_server::playback::video_plan(&input)
        .map_err(|e| serde_json::json!({"status":e.status, "message":e.message}))
}

/// Probes and returns the name of the H.264 encoder used for on-the-fly conversions.
#[tauri::command]
pub async fn stream_encoder() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| pick_encoder().map(str::to_owned))
        .await
        .map_err(|e| e.to_string())?
}

fn broadcast_segment(name: &str) -> Option<u32> {
    let n = name.strip_prefix("seg")?.strip_suffix(".ts")?;
    if n.is_empty() || !n.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    n.parse().ok()
}

/// Only the desktop resolves the selected playlist entry. The browser gets
/// a revocable stream token, never the provider URL, referrer or user agent.
#[tauri::command]
pub fn stream_live(mut source: crate::live::Transport, owner: String) -> Result<String, String> {
    source.url = source.validate()?.to_string();
    let token = random_token();
    let dir = stream_cache_dir(&token);
    let s = shared()?;
    let mut inner = s.inner.lock().unwrap();
    if !inner
        .web_sessions
        .values()
        .any(|session| session.id == owner && !session.expired(SystemTime::now()))
    {
        return Err("Sign in again".into());
    }
    let opts = StreamOptions {
        format: "broadcast".into(),
        bitrate: 4500,
        maxrate: 7000,
        ..Default::default()
    };
    let job = spawn_hls_job(
        Path::new(""),
        &opts,
        &HlsPlan::broadcast(source),
        0,
        &dir,
        None,
    )?;
    inner.streams.insert(
        token.clone(),
        Stream {
            path: PathBuf::new(),
            opts,
            dir,
            hls: None,
            job: Some(job),
            touched: Instant::now(),
            owner: Some(owner),
            open: tokio::sync::watch::channel(()).0,
        },
    );
    Ok(token)
}

/// Makes a file streamable; returns its token.
#[tauri::command]
pub async fn stream_register(
    path: String,
    options: StreamOptions,
    owner: Option<String>,
) -> Result<String, String> {
    // Validating an external subtitle can also involve a sleeping network drive.
    let mut options = tauri::async_runtime::spawn_blocking(move || sanitize_options(options))
        .await
        .map_err(|e| e.to_string())??;
    ensure_server(0).await?;
    let s = shared()?;
    let p = PathBuf::from(&path);
    if crate::torrent::is_stream_handle(&path) {
        if options.format != "hls" || owner.is_none() {
            return Err("This stream requires a browser playback session".into());
        }
    } else {
        let Some(metadata) = tokio::fs::metadata(&p).await.ok().filter(|m| m.is_file()) else {
            return Err(format!("File not found: {path}"));
        };
        if let Some(video) = &mut options.playback {
            // Use the selected file itself too: a companion can have changed
            // since the last scan while the main library row stayed the same.
            video.version.push_str(&format!(
                ":{}:{:?}",
                metadata.len(),
                metadata.modified().ok()
            ));
        }
    }
    let hls = if matches!(options.format.as_str(), "hls" | "mp4" | "ts") {
        let probe_path = p.clone();
        let probe = tauri::async_runtime::spawn_blocking(move || probe_file(&probe_path))
            .await
            .map_err(|e| e.to_string())?;
        if let Ok(probe) = &probe {
            options.apply_colour(probe.colour);
        }
        if options.reshape_dv
            && !tauri::async_runtime::spawn_blocking(crate::media::placebo_available)
                .await
                .map_err(|e| e.to_string())?
        {
            return Err("Dolby Vision reshaping unavailable".into());
        }
        if options.remux.is_some() {
            if owner.is_none() {
                return Err("A signed-in playback session is required".into());
            }
            probe?;
            remux::validate(&options, &p)?;
            None
        } else if options.format == "hls" {
            let probe = probe?;
            Some(HlsPlan::at_speed(
                probe.duration,
                probe.fps,
                options.hls_origin,
                options.hls_speed,
            ))
        } else {
            None
        }
    } else {
        None
    };
    let token = random_token();
    let dir = stream_cache_dir(&token);
    let mut inner = s.inner.lock().unwrap();
    if owner.as_ref().is_some_and(|id| {
        !inner
            .web_sessions
            .values()
            .any(|session| &session.id == id && !session.expired(SystemTime::now()))
    }) {
        return Err("Sign in again".into());
    }
    inner.check_pair(&mut options, owner.as_deref(), &p, Instant::now())?;
    inner.streams.insert(
        token.clone(),
        Stream {
            path: p,
            opts: options,
            dir,
            hls,
            job: None,
            touched: Instant::now(),
            owner,
            open: tokio::sync::watch::channel(()).0,
        },
    );
    Ok(token)
}

#[derive(Serialize)]
pub struct StreamUrl {
    /// Absolute URL a device on the network can open.
    url: String,
    /// Same, relative to the server (for the browser app).
    path: String,
    /// Where the stream starts (0 for direct & VOD HLS; requested time for live MPEG-TS).
    offset: f64,
}

/// URL for a registered stream starting at `start` seconds. `host` is the device that will play
/// it (its address picks the right network interface for the URL).
#[tauri::command]
pub async fn stream_url(
    _app: AppHandle,
    token: String,
    start: f64,
    host: Option<String>,
) -> Result<StreamUrl, String> {
    let port = ensure_server(0).await?;
    let s = shared()?;
    let seg_file = {
        let inner = s.inner.lock().unwrap();
        let st = inner.streams.get(&token).ok_or("Unknown stream")?;
        st.hls
            .as_ref()
            .map(|plan| st.dir.join(format!("seg{}.ts", plan.segment_at(start))))
    };
    let cached = match seg_file {
        Some(f) => tokio::fs::try_exists(f).await.unwrap_or(false),
        None => false,
    };
    let mut mux_ready = None;
    let (rel, offset) = {
        let mut inner = s.inner.lock().unwrap();
        let st = inner.streams.get_mut(&token).ok_or("Unknown stream")?;
        st.touched = Instant::now();
        match st.opts.format.as_str() {
            "direct" => (format!("/stream/{token}/file"), 0.0),
            "hls" if st.opts.remux.is_some() => {
                if let Some(old) = st.job.take() {
                    old.stop();
                    let dir = old.dir.clone();
                    cleanup_stream_dir(Some(old), dir);
                }
                let (job, ready) = remux::start(&st.path, &st.opts, &st.dir, start.max(0.0));
                let rel = format!("/stream/{token}/{}/index.m3u8", job.id);
                st.job = Some(job);
                mux_ready = Some(ready);
                (rel, 0.0)
            }
            "hls" => {
                let plan = st.hls.clone().ok_or("Missing HLS plan")?;
                let seg = plan.segment_at(start);
                if let Some(job) = st.job.as_ref().filter(|job| job.can_encode_segment(seg)) {
                    job.request_segment(seg);
                } else if !cached {
                    let prev = st.job.take().map(|old| {
                        old.stop();
                        old.done
                    });
                    st.job = Some(spawn_hls_job(
                        &st.path, &st.opts, &plan, seg, &st.dir, prev,
                    )?);
                }
                (format!("/stream/{token}/index.m3u8"), plan.origin)
            }
            "aac" | "alac" => {
                // One conversion per stream: the finished file serves every seek.
                let reuse = st.job.as_ref().is_some_and(|j| {
                    j.error.lock().unwrap().is_none() && !j.cancel.load(Ordering::Acquire)
                });
                if !reuse {
                    if let Some(old) = st.job.take() {
                        old.stop();
                    }
                    st.job = Some(spawn_audio_job(&st.path, &st.dir, st.opts.format == "alac"));
                }
                let job = st.job.as_ref().unwrap();
                (format!("/stream/{token}/{}/audio.m4a", job.id), 0.0)
            }
            "mp4" => {
                // One conversion per download; a failed one starts over when asked again.
                let keep = st.job.as_ref().is_some_and(|j| {
                    j.error.lock().unwrap().is_none() && !j.cancel.load(Ordering::Acquire)
                });
                if !keep {
                    let prev = st.job.take().map(|old| {
                        old.stop();
                        old.done
                    });
                    st.job = Some(spawn_mp4_job(&st.path, &st.opts, &st.dir, prev)?);
                }
                (format!("/stream/{token}/{MP4_READY}"), 0.0)
            }
            _ => {
                let reuse = st.job.as_ref().is_some_and(|j| {
                    (j.start - start).abs() < 0.5
                        && j.error.lock().unwrap().is_none()
                        && !j.cancel.load(Ordering::Acquire)
                });
                if !reuse {
                    let prev = st.job.take().map(|old| {
                        let (done, dir) = (old.done.clone(), old.dir.clone());
                        cleanup_stream_dir(Some(old), dir);
                        done
                    });
                    st.job = Some(spawn_ts_job(
                        &st.path, &st.opts, start, &st.dir, &token, prev,
                    )?);
                }
                let job = st.job.as_ref().unwrap();
                (
                    format!("/stream/{token}/{}/live.ts", job.id),
                    start.max(0.0),
                )
            }
        }
    };
    let offset = match mux_ready {
        Some(ready) => tokio::time::timeout(Duration::from_secs(9), ready)
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or("Direct streaming unavailable")?,
        None => offset,
    };
    let ip = host
        .as_deref()
        .and_then(local_ip_for)
        .map(|i| i.to_string())
        .or_else(|| lan_addresses().into_iter().next())
        .unwrap_or_else(|| "127.0.0.1".into());
    Ok(StreamUrl {
        url: format!("http://{ip}:{port}{rel}"),
        path: rel,
        offset,
    })
}

#[derive(Serialize, Debug, PartialEq)]
pub struct DownloadStatus {
    /// "converting" | "ready" | "failed"
    state: &'static str,
    /// 0–1.
    progress: f64,
    /// Bytes of the finished MP4 (0 until ready).
    size: u64,
    error: Option<String>,
}

fn download_status(job: Option<&Job>, ready_file: &Path) -> DownloadStatus {
    let Some(job) = job else {
        return DownloadStatus {
            state: "failed",
            progress: 0.0,
            size: 0,
            error: Some("The conversion hasn’t started".into()),
        };
    };
    if let Some(e) = job.error.lock().unwrap().clone() {
        return DownloadStatus {
            state: "failed",
            progress: 0.0,
            size: 0,
            error: Some(e),
        };
    }
    if job.finished_ok() {
        let size = std::fs::metadata(ready_file).map(|m| m.len()).unwrap_or(0);
        return DownloadStatus {
            state: "ready",
            progress: 1.0,
            size,
            error: None,
        };
    }
    if job.cancel.load(Ordering::Acquire) || job.done.load(Ordering::Acquire) {
        return DownloadStatus {
            state: "failed",
            progress: 0.0,
            size: 0,
            error: Some("The conversion stopped".into()),
        };
    }
    let progress = f64::from(job.frontier.load(Ordering::Acquire).min(999)) / 1000.0;
    DownloadStatus {
        state: "converting",
        progress,
        size: 0,
        error: None,
    }
}

/// How far a download's MP4 conversion has got.
#[tauri::command]
pub fn stream_download_status(token: String) -> Result<DownloadStatus, String> {
    let s = shared()?;
    let mut inner = s.inner.lock().unwrap();
    let st = inner.streams.get_mut(&token).ok_or("Unknown stream")?;
    if st.opts.format != "mp4" {
        return Err("Not a download".into());
    }
    st.touched = Instant::now();
    Ok(download_status(st.job.as_ref(), &st.dir.join(MP4_READY)))
}

/// Keeps a stream from expiring while it's in use but quiet: a paused TV or browser asks for nothing,
/// and was cut off after 15 minutes (resuming then failed). False when the stream is already gone.
#[tauri::command]
pub fn stream_touch(token: String) -> bool {
    let Ok(s) = shared() else { return false };
    let mut inner = s.inner.lock().unwrap();
    match inner.streams.get_mut(&token) {
        Some(st) => {
            st.touched = Instant::now();
            true
        }
        None => false,
    }
}

/// Stops a stream's conversion and deletes its temporary segments.
#[tauri::command]
pub fn stream_release(token: String) {
    if let Ok(s) = shared() {
        let removed = s.inner.lock().unwrap().streams.remove(&token);
        if let Some(st) = removed {
            cleanup_stream_dir(st.job, st.dir);
        }
    }
}

#[derive(Serialize)]
pub struct ServerInfo {
    local_name: Option<String>,
    port: u16,
    addresses: Vec<String>,
    web_enabled: bool,
    encoder: Option<String>,
    /// Sign-in paused after too many wrong codes (until a new code is made).
    login_paused: bool,
}

/// Serializes browser listener and HTTPS forwarding changes.
static BROWSER_ACCESS_APPLY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) fn public_info(nearby: bool) -> Option<String> {
    let inner = shared().ok()?.inner.lock().ok()?;
    if !inner.web_enabled || (nearby && inner.nearby.is_none()) {
        return None;
    }
    serde_json::to_string(inner.description.as_ref()?).ok()
}

#[tauri::command]
pub fn revoke_device_links(profile: u64) {
    desktop::revoke(None, Some(profile as i64));
    if let Ok(s) = shared() {
        s.inner.lock().unwrap().pairing.revoke_profile(profile);
    }
}

#[tauri::command]
pub fn link_device(
    window: tauri::WebviewWindow,
    code: String,
    approve: bool,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("Use the server's Devices settings.".into());
    }
    pairing::local(&code, approve)
}

/// Turns the browser app on/off (with its access code and port).
#[tauri::command]
pub async fn remote_access_set(
    enabled: bool,
    code: String,
    port: u16,
    name: Option<String>,
    discoverable: Option<bool>,
) -> Result<ServerInfo, String> {
    let _apply = BROWSER_ACCESS_APPLY.lock().await;
    let s = shared()?;
    let previous_port = {
        let inner = s.inner.lock().unwrap();
        (inner.web_enabled && inner.port != 0).then_some(inner.port)
    };
    let bound = if enabled {
        ensure_server(port).await?
    } else {
        s.inner.lock().unwrap().port
    };
    let advertise = enabled && discoverable.unwrap_or(true);
    let description = enabled.then(|| {
        crate::nearby::Description::local(
            &crate::storage::paths(&s.app).data,
            name.as_deref().unwrap_or_default(),
            bound,
        )
    });
    let (ended, paused) = {
        let mut inner = s.inner.lock().unwrap();
        let mut ended = Vec::new();
        if inner.access_code != code || !enabled {
            // A new code (or turning access off) signs everyone out and clears wrong-code lockouts.
            ended = inner.end_sessions(|_| false);
            inner.login.reset();
            inner.pairing = Default::default();
        }
        inner.description = description;
        inner.web_enabled = enabled;
        if !advertise {
            if let Some(task) = inner.nearby.take() {
                task.abort();
            }
        }
        inner.access_code = code;
        (ended, inner.login.paused())
    };
    announce_ended(&s.app, ended);
    if advertise {
        if s.inner.lock().unwrap().nearby.is_none() {
            let task = crate::nearby::advertise().await.ok();
            s.inner.lock().unwrap().nearby = task;
        }
        let needs_registration =
            previous_port != Some(bound) || s.inner.lock().unwrap().advertisement.is_none();
        if needs_registration {
            s.inner.lock().unwrap().advertisement.take();
            // Keep the existing desktop hostname so saved browser origins still work.
            let advertisement = tauri::async_runtime::spawn_blocking(move || {
                BrowserAdvertisement::start(([0, 0, 0, 0], bound).into(), pc_name())
            })
            .await
            .ok()
            .flatten();
            s.inner.lock().unwrap().advertisement = advertisement;
        }
    } else {
        s.inner.lock().unwrap().advertisement.take();
    }
    if enabled {
        crate::tailscale::reconcile_browser_port(s.app.clone(), previous_port, bound).await;
    }
    let local_name = s
        .inner
        .lock()
        .unwrap()
        .advertisement
        .as_ref()
        .map(|entry| entry.host.clone());
    let encoder = ENCODER.lock().unwrap().map(str::to_owned);
    Ok(ServerInfo {
        local_name,
        port: bound,
        addresses: lan_addresses(),
        web_enabled: enabled,
        encoder,
        login_paused: paused,
    })
}

#[tauri::command]
pub fn server_info() -> ServerInfo {
    let (port, web, paused, local_name) = shared()
        .map(|s| {
            let i = s.inner.lock().unwrap();
            (
                i.port,
                i.web_enabled,
                i.login.paused(),
                i.advertisement.as_ref().map(|entry| entry.host.clone()),
            )
        })
        .unwrap_or_default();
    let encoder = ENCODER.lock().unwrap().map(str::to_owned);
    ServerInfo {
        local_name,
        port,
        addresses: lan_addresses(),
        web_enabled: web,
        encoder,
        login_paused: paused,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionInfo {
    id: String,
    device: String,
    ip: String,
    signed_in_ms: u64,
    last_seen_ms: u64,
}

fn epoch_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Browsers signed in with the access code, most recently used first.
#[tauri::command]
pub fn remote_sessions() -> Vec<RemoteSessionInfo> {
    let Ok(s) = shared() else { return Vec::new() };
    let now = SystemTime::now();
    let (mut list, ended) = {
        let mut inner = s.inner.lock().unwrap();
        let ended = inner.end_sessions(|w| !w.expired(now));
        let list: Vec<_> = inner
            .web_sessions
            .values()
            .map(|w| RemoteSessionInfo {
                id: w.id.clone(),
                device: w.device.clone(),
                ip: w.ip.to_string(),
                signed_in_ms: epoch_ms(w.created),
                last_seen_ms: epoch_ms(w.last_used),
            })
            .collect();
        (list, ended)
    };
    announce_ended(&s.app, ended);
    list.sort_by(|a, b| b.last_seen_ms.cmp(&a.last_seen_ms));
    list
}

/// Signs one browser out (or every browser when `id` is None).
#[tauri::command]
pub fn remote_session_revoke(id: Option<String>) {
    let Ok(s) = shared() else { return };
    let ended = s
        .inner
        .lock()
        .unwrap()
        .end_sessions(|w| id.as_ref().is_some_and(|i| &w.id != i));
    announce_ended(&s.app, ended);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_and_cast_conversions_preserve_cache_free_space() {
        assert_eq!(
            stream_space_error(false, STREAM_DISK_FLOOR - 1),
            Some(STREAM_DISK_ERROR)
        );
        assert_eq!(stream_space_error(true, 0), Some(CAST_DISK_ERROR));
        assert_eq!(stream_space_error(false, STREAM_DISK_FLOOR), None);
    }

    #[tokio::test]
    async fn stalled_readers_release_the_response_and_slow_readers_get_every_byte() {
        let (mut writer, mut reader) = tokio::io::duplex(1);
        let error = write_response(&mut writer, b"ab", Duration::from_millis(10))
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
        assert_eq!(reader.read_u8().await.unwrap(), b'a');
        let mut bytes = [0; 4];
        let (sent, read) = tokio::join!(
            write_response(&mut writer, b"cdef", Duration::from_secs(2)),
            reader.read_exact(&mut bytes)
        );
        sent.unwrap();
        read.unwrap();
        assert_eq!(bytes, *b"cdef");
    }

    #[test]
    fn retries_only_retired_stream_directories() {
        let cache = tempfile::tempdir().unwrap();
        for name in [
            "streams",
            "streams-old-1234abcd",
            "streams-old-6789def0",
            "streams-old-unrelated",
        ] {
            std::fs::create_dir(cache.path().join(name)).unwrap();
        }
        std::fs::write(cache.path().join("streams-old-11223344"), b"file").unwrap();
        clear_old_stream_dirs(cache.path());
        assert!(cache.path().join("streams").is_dir());
        assert!(!cache.path().join("streams-old-1234abcd").exists());
        assert!(!cache.path().join("streams-old-6789def0").exists());
        assert!(cache.path().join("streams-old-unrelated").is_dir());
        assert!(cache.path().join("streams-old-11223344").is_file());
    }

    #[test]
    fn offline_conversion_reserves_space_before_starting() {
        let dir = tempfile::tempdir().unwrap();
        let opts = StreamOptions {
            bitrate: 35_000,
            maxrate: 52_500,
            ..Default::default()
        };
        assert!(mp4_size_budget(&opts, 7_200.0) > 47_000_000_000);
        assert!(Mp4Reservation::claim(dir.path(), u64::MAX).is_err());
    }

    #[test]
    fn live_tv_only_serves_numbered_transport_segments() {
        assert_eq!(broadcast_segment("seg105.ts"), Some(105));
        for bad in [
            "file",
            "seg.ts",
            "seg../file.ts",
            "seg-1.ts",
            "seg0.ts.tmp",
            "seg5000000000.ts",
        ] {
            assert_eq!(broadcast_segment(bad), None);
        }
    }

    #[test]
    fn hls_segment_cache_keeps_only_the_playback_window() {
        let dir = tempfile::tempdir().unwrap();
        for idx in [0, 60, 95, 100, 106, 129, 200] {
            std::fs::write(dir.path().join(format!("seg{idx}.ts")), b"segment").unwrap();
        }
        prune_hls_segments(dir.path(), 100);
        let segments: std::collections::BTreeSet<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            segments,
            ["seg100.ts", "seg106.ts", "seg95.ts"]
                .map(String::from)
                .into()
        );
    }

    #[test]
    fn concurrent_direct_viewers_have_independent_file_positions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shared.mp4");
        let data: Vec<u8> = (0..(512 * 1024)).map(|n| (n % 251) as u8).collect();
        std::fs::write(&path, &data).unwrap();
        tauri::async_runtime::block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let mut clients = Vec::new();
            for idx in 0..32 {
                clients.push(tauri::async_runtime::spawn(async move {
                    let mut client = TcpStream::connect(addr).await.unwrap();
                    let start = idx * 1024;
                    let end = start + 300_000;
                    let request = format!(
                        "GET /x HTTP/1.1\r\nRange: bytes={start}-{}\r\n\r\n",
                        end - 1
                    );
                    client.write_all(request.as_bytes()).await.unwrap();
                    let mut response = Vec::new();
                    client.read_to_end(&mut response).await.unwrap();
                    (start..end, response)
                }));
            }
            for _ in 0..clients.len() {
                let (mut conn, _) = listener.accept().await.unwrap();
                let file = path.clone();
                tauri::async_runtime::spawn(async move {
                    let req = read_request(&mut conn).await.unwrap();
                    serve_file_range(
                        &mut conn,
                        &file,
                        req.headers.get("range").map(String::as_str),
                        false,
                    )
                    .await
                    .unwrap();
                });
            }
            for client in clients {
                let (range, response) = client.await.unwrap();
                assert!(response.starts_with(b"HTTP/1.1 206"));
                let body = response
                    .windows(4)
                    .position(|bytes| bytes == b"\r\n\r\n")
                    .unwrap()
                    + 4;
                assert!(response[body..] == data[range]);
            }
        });
    }

    #[test]
    fn failed_conversion_cleanup_covers_segments_older_than_the_rolling_index() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "seg1.ts",
            "seg15.ts",
            "seg100.ts",
            "seg100.ts.tmp",
            "seg.m3u8",
        ] {
            std::fs::write(dir.path().join(name), b"data").unwrap();
        }
        remove_segments(dir.path(), |idx| idx >= 15);
        assert!(dir.path().join("seg1.ts").exists());
        assert!(!dir.path().join("seg15.ts").exists());
        assert!(!dir.path().join("seg100.ts").exists());
        assert!(dir.path().join("seg100.ts.tmp").exists());
        assert!(dir.path().join("seg.m3u8").exists());
    }

    /// Uses the 24 fps CI fixture, libmpv and ffprobe to check encoded frames.
    #[test]
    #[ignore]
    fn real_native_tv_resume() {
        let video = PathBuf::from(std::env::var("TRUONGFLIX_STREAM_TEST").unwrap());
        let probe = probe_file(&video).unwrap();
        let origin = 7.375; // Neither a segment boundary nor a keyframe in the CI fixture.
        let plan = HlsPlan::starting_at(probe.duration, probe.fps, origin);
        let dir = tempfile::tempdir().unwrap();
        let opts = StreamOptions {
            format: "hls".into(),
            width: 320,
            height: 180,
            hls_origin: origin,
            no_b_frames: true,
            ..Default::default()
        };
        let job = spawn_hls_job(&video, &opts, &plan, 0, dir.path(), None).unwrap();
        let first = dir.path().join("seg0.ts");
        let until = Instant::now() + Duration::from_secs(30);
        while !first.exists() && !job.done.load(Ordering::Acquire) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        job.stop();
        while !job.done.load(Ordering::Acquire) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            first.exists(),
            "missing opening TV segment: {:?}",
            job.error.lock().unwrap()
        );
        let result = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=start_time",
                "-of",
                "csv=p=0",
            ])
            .arg(first)
            .output()
            .unwrap();
        let output = String::from_utf8_lossy(&result.stdout);
        let pts: f64 = output
            .lines()
            .next()
            .expect("missing video timestamps")
            .trim()
            .parse()
            .unwrap();
        assert!(
            (pts - origin).abs() <= 1.0 / probe.fps + 0.001,
            "requested {origin}, got {pts}"
        );
    }

    // Also matches the real_native_tv_resume filter used by Linux CI.
    #[test]
    #[ignore]
    fn real_native_tv_resume_at_speed() {
        let video = PathBuf::from(std::env::var("TRUONGFLIX_STREAM_TEST").unwrap());
        let probe = probe_file(&video).unwrap();
        // Add short audible cues one second into the requested output segment at 1x and 2x.
        let temp = tempfile::tempdir().unwrap();
        let cues = temp.path().join("cues.mp4");
        let generated = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(&video)
            .args([
                "-af",
                "volume=0:enable='not(between(t,12.375,12.875)+between(t,17.375,18.375))'",
                "-c:v",
                "copy",
                "-c:a",
                "aac",
            ])
            .arg(&cues)
            .status()
            .unwrap();
        assert!(generated.success());
        for (speed, audio_delay) in [
            (0.5, 0.),
            (1.5, 0.),
            (2., 0.),
            (1., 0.5),
            (2., 0.5),
            (1., -0.5),
        ] {
            let video = if audio_delay == 0. { &video } else { &cues };
            let origin = 7.375;
            let plan = HlsPlan::at_speed(probe.duration, probe.fps, origin, speed);
            let dir = tempfile::tempdir().unwrap();
            let opts = StreamOptions {
                format: "hls".into(),
                width: 320,
                height: 180,
                hls_origin: origin,
                hls_speed: speed,
                no_b_frames: true,
                audio_delay,
                ..Default::default()
            };
            let segment = 2;
            let job = spawn_hls_job(video, &opts, &plan, segment, dir.path(), None).unwrap();
            let first = dir.path().join("seg2.ts");
            let until = Instant::now() + Duration::from_secs(30);
            while !first.exists() && !job.done.load(Ordering::Acquire) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(50));
            }
            job.stop();
            while !job.done.load(Ordering::Acquire) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(50));
            }
            assert!(
                first.exists(),
                "missing segment at {speed}x: {:?}",
                job.error.lock().unwrap()
            );
            let output = std::process::Command::new("ffprobe")
                .args([
                    "-v",
                    "error",
                    "-show_entries",
                    "stream=codec_type,start_time,duration",
                    "-of",
                    "json",
                ])
                .arg(&first)
                .output()
                .unwrap();
            let metadata: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            let streams = metadata["streams"].as_array().unwrap();
            assert_eq!(streams.len(), 2, "{metadata}");
            for stream in streams {
                let start: f64 = stream["start_time"].as_str().unwrap().parse().unwrap();
                let length: f64 = stream["duration"].as_str().unwrap().parse().unwrap();
                assert!(
                    (start - origin - 4.0).abs() < 0.15,
                    "timestamp at {speed}x: {stream}"
                );
                assert!(
                    (length - 2.0).abs() < 0.15,
                    "duration at {speed}x: {stream}"
                );
            }
            if audio_delay != 0.0 {
                let audio = std::process::Command::new("ffmpeg")
                    .args(["-v", "error", "-i"])
                    .arg(&first)
                    .args(["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"])
                    .output()
                    .unwrap();
                assert!(audio.status.success());
                let cue = audio
                    .stdout
                    .chunks_exact(2)
                    .position(|s| i16::from_le_bytes([s[0], s[1]]).unsigned_abs() > 800)
                    .expect("missing audible cue") as f64
                    / 8000.0;
                let expected = 1.0 + audio_delay / speed;
                assert!((cue - expected).abs() < 0.12,
                    "expected cue at {expected}s for {audio_delay}s delay at {speed}x, heard {cue}s");
            }
            assert_eq!(plan.segment_at(origin + 4.0 * speed), segment);
            let total = plan.seg_len * (plan.seg_count - 1) as f64 + plan.last_len;
            assert!((origin + total * speed - probe.duration).abs() < 0.25);
        }
    }

    /// Needs a local 120-second or longer video and a working libmpv installation.
    #[test]
    #[ignore]
    fn real_hls_waits_for_browser_demand() {
        let video = std::path::PathBuf::from(std::env::var("TRUONGFLIX_STREAM_TEST").unwrap());
        let probe = probe_file(&video).unwrap();
        let plan = HlsPlan::from_probe(probe.duration, probe.fps);
        assert!(plan.seg_count > 2 * BUFFER_AHEAD_SEGS + 5);
        let dir = tempfile::tempdir().unwrap();
        let opts = StreamOptions {
            format: "hls".into(),
            width: 320,
            height: 180,
            ..Default::default()
        };
        let job = spawn_hls_job(&video, &opts, &plan, 0, dir.path(), None).unwrap();
        let started = Instant::now();
        while job.frontier.load(Ordering::Acquire) < BUFFER_AHEAD_SEGS
            && !job.done.load(Ordering::Acquire)
            && started.elapsed() < Duration::from_secs(30)
        {
            std::thread::sleep(Duration::from_millis(50));
        }
        std::thread::sleep(Duration::from_secs(2));
        let waiting = job.frontier.load(Ordering::Acquire);
        assert!(
            !job.done.load(Ordering::Acquire),
            "{:?}",
            job.error.lock().unwrap()
        );
        assert!(
            (BUFFER_AHEAD_SEGS..=BUFFER_AHEAD_SEGS + 3).contains(&waiting),
            "encoded through {waiting}"
        );
        job.request_segment(waiting);
        let until = Instant::now() + Duration::from_secs(15);
        while job.frontier.load(Ordering::Acquire) <= waiting && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(job.frontier.load(Ordering::Acquire) > waiting);
        let demand = waiting + BUFFER_BEHIND_SEGS + 1;
        let cache_updated = Instant::now() + Duration::from_secs(15);
        // Visit the intervening segments as a browser would, then seek behind the retained window.
        while job.requested.as_ref().unwrap().load(Ordering::Acquire) < demand
            && Instant::now() < cache_updated
        {
            let next = demand.min(job.frontier.load(Ordering::Acquire));
            job.request_segment(next);
            std::thread::sleep(Duration::from_millis(50));
        }
        while dir.path().join(format!("seg{waiting}.ts")).exists() && Instant::now() < cache_updated
        {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(job.can_encode_segment(demand));
        assert!(!dir.path().join(format!("seg{waiting}.ts")).exists());
        assert!(
            !job.can_encode_segment(waiting),
            "the old encode cannot replay an evicted segment"
        );
        job.stop();
        let replay = spawn_hls_job(
            &video,
            &opts,
            &plan,
            waiting,
            dir.path(),
            Some(job.done.clone()),
        )
        .unwrap();
        let until = Instant::now() + Duration::from_secs(15);
        while !dir.path().join(format!("seg{waiting}.ts")).exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        let regenerated = dir.path().join(format!("seg{waiting}.ts")).is_file();
        replay.stop();
        assert!(regenerated, "{:?}", replay.error.lock().unwrap());
    }

    /// `TRUONGFLIX_LIBMPV=…/libmpv-2.dll cargo test --lib -- --ignored real_audio_transcode`
    #[test]
    #[ignore]
    fn real_audio_transcode() {
        use lofty::file::AudioFile;
        let root = std::env::temp_dir().join(format!("truongflix-audio-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        // An ALAC song (what Chrome and Edge can't play), made by libmpv itself.
        let alac = root.join("song.m4a");
        {
            let out = alac.to_string_lossy().into_owned();
            let core = Core::new(&[
                ("o", out.as_str()),
                ("of", "ipod"),
                ("oac", "alac"),
                ("vid", "no"),
                ("keep-open", "no"),
            ])
            .unwrap();
            core.api
                .command(
                    core.h,
                    &[
                        "loadfile",
                        "av://lavfi:sine=frequency=440:duration=4",
                        "replace",
                    ],
                )
                .unwrap();
            assert!(core
                .wait_for(&[mpv::EVENT_END_FILE], Duration::from_secs(20))
                .is_some());
        }
        let mut f = std::fs::File::open(&alac).unwrap();
        let src =
            lofty::mp4::Mp4File::read_from(&mut f, lofty::config::ParseOptions::new()).unwrap();
        assert_eq!(src.properties().codec(), Some(lofty::mp4::Mp4Codec::ALAC));

        let out = root.join("job/audio.m4a");
        run_audio_encode(&alac, &out, &AtomicBool::new(false), false).expect("converted");
        let mut f = std::fs::File::open(&out).unwrap();
        let aac =
            lofty::mp4::Mp4File::read_from(&mut f, lofty::config::ParseOptions::new()).unwrap();
        assert_eq!(aac.properties().codec(), Some(lofty::mp4::Mp4Codec::AAC));
        let secs = aac.properties().duration().as_secs_f64();
        assert!((secs - 4.0).abs() < 0.3, "duration {secs}");

        // Lossless for Safari: ALAC in an indexed MP4, same length.
        let out = root.join("lossless/audio.m4a");
        run_audio_encode(&alac, &out, &AtomicBool::new(false), true).expect("converted losslessly");
        let mut f = std::fs::File::open(&out).unwrap();
        let lossless =
            lofty::mp4::Mp4File::read_from(&mut f, lofty::config::ParseOptions::new()).unwrap();
        assert_eq!(
            lossless.properties().codec(),
            Some(lofty::mp4::Mp4Codec::ALAC)
        );
        let secs = lossless.properties().duration().as_secs_f64();
        assert!((secs - 4.0).abs() < 0.3, "duration {secs}");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// `TRUONGFLIX_STREAM_TEST=video.mkv cargo test -- --ignored real_stream --nocapture`
    #[test]
    #[ignore]
    fn real_stream_jobs_and_ranges() {
        let video = PathBuf::from(
            std::env::var("TRUONGFLIX_STREAM_TEST").expect("set TRUONGFLIX_STREAM_TEST"),
        );
        let root = std::env::temp_dir().join("truongflix-stream-test");
        let _ = std::fs::remove_dir_all(&root);

        let enc = pick_encoder().expect("a working H.264 encoder");
        println!("Selected encoder: {enc}");
        assert!(!test_encoder("definitely_no_such_encoder_123", ""));

        let probe = probe_file(&video).expect("probe video");
        println!(
            "Probed: duration={:.2}s fps={:.3} audio={} subs={}",
            probe.duration,
            probe.fps,
            probe.audio.len(),
            probe.subs.len()
        );
        assert!(probe.duration > 1.0);
        let plan = HlsPlan::from_probe(probe.duration, probe.fps);
        let playlist = plan.playlist();
        assert!(
            playlist.contains("#EXT-X-PLAYLIST-TYPE:VOD") && playlist.contains("#EXT-X-ENDLIST")
        );

        let start_seg = if plan.seg_count > 3 { 2 } else { 0 };
        for tone_map in [false, true] {
            let dir = root.join(format!("hls-{tone_map}"));
            let sid = probe.subs.first().map(|s| s.id);
            let opts = StreamOptions {
                format: "hls".into(),
                width: 1280,
                height: 720,
                tone_map,
                no_b_frames: !tone_map,
                aid: probe.audio.first().map(|a| a.id),
                sid,
                sub_style: vec![("sub-font-size".into(), "46".into())],
                ..Default::default()
            };
            let t = Instant::now();
            let job = spawn_hls_job(&video, &opts, &plan, start_seg, &dir, None).unwrap();
            let first = dir.join(format!("seg{start_seg}.ts"));
            while !first.exists()
                && !job.done.load(Ordering::Acquire)
                && t.elapsed() < Duration::from_secs(60)
            {
                std::thread::sleep(Duration::from_millis(80));
            }
            assert!(
                job.error.lock().unwrap().is_none(),
                "hls tone_map={tone_map}: {:?}",
                job.error.lock().unwrap()
            );
            assert!(
                std::fs::metadata(&first)
                    .map(|m| m.len() > 4000)
                    .unwrap_or(false),
                "missing {first:?}"
            );
            job.stop();
            while !job.done.load(Ordering::Acquire) && t.elapsed() < Duration::from_secs(15) {
                std::thread::sleep(Duration::from_millis(50));
            }
            let files: Vec<String> = std::fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            assert!(
                !files.iter().any(|f| f.ends_with(".tmp")),
                "temp files left: {files:?}"
            );
            println!(
                "hls tone_map={tone_map} first+cancel in {:?}: {files:?}",
                t.elapsed()
            );
        }

        // Live TS job (DLNA fallback).
        let ts_opts = StreamOptions {
            format: "ts".into(),
            width: 1280,
            height: 720,
            tone_map: false,
            aid: None,
            sid: None,
            sub_style: Vec::new(),
            ..Default::default()
        };
        let ts_job = spawn_ts_job(&video, &ts_opts, 0.0, &root, "test", None).unwrap();
        let t = Instant::now();
        while std::fs::metadata(ts_job.dir.join("seg0.ts"))
            .map(|m| m.len())
            .unwrap_or(0)
            < 10_000
            && !ts_job.done.load(Ordering::Acquire)
            && t.elapsed() < Duration::from_secs(60)
        {
            std::thread::sleep(Duration::from_millis(80));
        }
        assert!(
            ts_job.error.lock().unwrap().is_none(),
            "ts: {:?}",
            ts_job.error.lock().unwrap()
        );
        assert!(std::fs::metadata(ts_job.dir.join("seg0.ts")).unwrap().len() >= 10_000);
        tauri::async_runtime::block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let job = ts_job.clone();
            let serve = tauri::async_runtime::spawn(async move {
                let (mut conn, _) = listener.accept().await.unwrap();
                serve_cast_segments(&mut conn, &job, false).await.unwrap();
            });
            let mut conn = TcpStream::connect(addr).await.unwrap();
            let mut response = Vec::new();
            tokio::time::timeout(Duration::from_secs(90), conn.read_to_end(&mut response))
                .await
                .unwrap()
                .unwrap();
            serve.await.unwrap();
            let first_chunk = response
                .windows(4)
                .position(|bytes| bytes == b"\r\n\r\n")
                .unwrap()
                + 4;
            assert!(String::from_utf8_lossy(&response[..first_chunk])
                .contains("Content-Type: video/mp2t"));
            let start_ts = response[first_chunk..]
                .windows(2)
                .position(|bytes| bytes == b"\r\n")
                .unwrap()
                + first_chunk
                + 2;
            assert_eq!(response[start_ts], 0x47);
            assert!(response.ends_with(b"0\r\n\r\n"));
        });
        assert!(ts_job.finished_ok());
        if ts_job.frontier.load(Ordering::Acquire) > BUFFER_BEHIND_SEGS + BUFFER_AHEAD_SEGS + 3 {
            assert!(
                !ts_job.dir.join("seg0.ts").exists(),
                "sent segments should be retired"
            );
        }

        // Byte ranges over a real socket.
        tauri::async_runtime::block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let v = video.clone();
            tauri::async_runtime::spawn(async move {
                let (mut conn, _) = listener.accept().await.unwrap();
                let req = read_request(&mut conn).await.unwrap();
                serve_file_range(
                    &mut conn,
                    &v,
                    req.headers.get("range").map(String::as_str),
                    false,
                )
                .await
                .unwrap();
            });
            let mut c = TcpStream::connect(addr).await.unwrap();
            c.write_all(b"GET /x HTTP/1.1\r\nRange: bytes=100-199\r\n\r\n")
                .await
                .unwrap();
            let mut out = Vec::new();
            c.read_to_end(&mut out).await.unwrap();
            let text = String::from_utf8_lossy(&out);
            assert!(text.starts_with("HTTP/1.1 206"), "{text}");
            let body = &out[out.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4..];
            assert_eq!(body, &std::fs::read(&video).unwrap()[100..200]);
        });
        let _ = std::fs::remove_dir_all(&root);
    }

    /// `TRUONGFLIX_HDR_TEST=<HDR10 video>`: tone-mapping must convert without falling back, and
    /// writes one frame per mode next to the system temp dir for a visual check.
    #[test]
    #[ignore]
    fn real_hdr_tone_map() {
        let video =
            PathBuf::from(std::env::var("TRUONGFLIX_HDR_TEST").expect("set TRUONGFLIX_HDR_TEST"));
        let out = std::env::temp_dir().join("truongflix-hdr-test");
        let _ = std::fs::remove_dir_all(&out);
        std::fs::create_dir_all(&out).unwrap();
        let file = video.to_string_lossy().into_owned();
        for mode in [Convert::Filters, Convert::Plain] {
            let png = out
                .join(format!("{mode:?}.png"))
                .to_string_lossy()
                .into_owned();
            let vf = video_filter(mode, 960, 540);
            let core = Core::new(&[
                ("o", &png),
                ("ovc", "png"),
                ("of", "image2"),
                ("frames", "1"),
                ("start", "600"),
                ("vf", &vf),
                ("aid", "no"),
                ("sid", "no"),
            ])
            .unwrap();
            core.api
                .command(core.h, &["loadfile", &file, "replace"])
                .unwrap();
            assert!(
                core.wait_for(&[mpv::EVENT_END_FILE], Duration::from_secs(60))
                    .is_some(),
                "{mode:?} did not finish"
            );
            drop(core);
            let size = std::fs::metadata(&png).map(|m| m.len()).unwrap_or(0);
            println!("{mode:?}: {png} ({size} bytes)");
            assert!(size > 10_000, "{mode:?} wrote no frame");
        }

        let plan = HlsPlan::from_probe(probe_file(&video).unwrap().duration, 24.0);
        let opts = StreamOptions {
            format: "hls".into(),
            width: 1280,
            height: 720,
            tone_map: true,
            aid: None,
            sid: None,
            sub_style: Vec::new(),
            ..Default::default()
        };
        let dir = out.join("hls");
        let job = spawn_hls_job(&video, &opts, &plan, 100, &dir, None).unwrap();
        let first = dir.join("seg100.ts");
        let t = Instant::now();
        while !first.exists()
            && !job.done.load(Ordering::Acquire)
            && t.elapsed() < Duration::from_secs(90)
        {
            std::thread::sleep(Duration::from_millis(100));
        }
        job.stop();
        assert!(
            job.error.lock().unwrap().is_none(),
            "{:?}",
            job.error.lock().unwrap()
        );
        assert!(first.exists(), "no tone-mapped segment");
    }

    /// `TRUONGFLIX_STREAM_TEST=video.mkv cargo test -- --ignored real_download_mp4 --nocapture`:
    /// converts the first 20 seconds to a download MP4 and checks its index is at the front.
    #[test]
    #[ignore]
    fn real_download_mp4() {
        let video = PathBuf::from(
            std::env::var("TRUONGFLIX_STREAM_TEST").expect("set TRUONGFLIX_STREAM_TEST"),
        );
        let opts = StreamOptions {
            format: "mp4".into(),
            width: 1280,
            height: 720,
            bitrate: 3000,
            maxrate: 4500,
            length: 20.0,
            ..Default::default()
        };
        check_download_mp4(&video, &opts, "sdr");
        // `TRUONGFLIX_HDR_TEST=<HDR video>` also: a tone-mapped 4K download.
        if let Ok(hdr) = std::env::var("TRUONGFLIX_HDR_TEST") {
            let opts = StreamOptions {
                format: "mp4".into(),
                width: 3840,
                height: 2160,
                tone_map: true,
                bitrate: 35000,
                maxrate: 52500,
                length: 6.0,
                ..Default::default()
            };
            check_download_mp4(Path::new(&hdr), &opts, "hdr");
        }
    }

    fn check_download_mp4(video: &Path, opts: &StreamOptions, name: &str) {
        let dir = std::env::temp_dir().join(format!("truongflix-download-test-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        let video = video.to_path_buf();
        let t = Instant::now();
        let job = spawn_mp4_job(&video, opts, &dir, None).unwrap();
        let mut last = 0;
        while !job.done.load(Ordering::Acquire) && t.elapsed() < Duration::from_secs(180) {
            let p = job.frontier.load(Ordering::Acquire);
            assert!(p >= last, "progress went backwards");
            last = p;
            std::thread::sleep(Duration::from_millis(100));
        }
        let status = download_status(Some(&job), &dir.join(MP4_READY));
        assert_eq!(status.state, "ready", "{status:?}");
        assert!(!dir.join(MP4_PART).exists());
        let data = std::fs::read(dir.join(MP4_READY)).unwrap();
        assert_eq!(status.size, data.len() as u64);
        // Top-level boxes: ftyp first, moov before mdat (faststart).
        let mut boxes = Vec::new();
        let mut at = 0usize;
        while at + 8 <= data.len() {
            let size = u32::from_be_bytes(data[at..at + 4].try_into().unwrap()) as usize;
            boxes.push(String::from_utf8_lossy(&data[at + 4..at + 8]).into_owned());
            if size < 8 {
                break;
            }
            at += size;
        }
        let kbps = data.len() as f64 * 8.0 / 1000.0 / opts.length;
        println!(
            "{name}: {} bytes ({kbps:.0} kbit/s) in {:?}: {boxes:?}",
            data.len(),
            t.elapsed()
        );
        assert_eq!(boxes.first().map(String::as_str), Some("ftyp"));
        let moov = boxes.iter().position(|b| b == "moov").expect("moov box");
        let mdat = boxes.iter().position(|b| b == "mdat").expect("mdat box");
        assert!(moov < mdat, "index is not at the front: {boxes:?}");
        // At most the peak video rate plus audio, with headroom for the container.
        assert!(
            data.len() > 50_000 && kbps < (opts.maxrate + 192) as f64 * 1.3,
            "unexpected size {}",
            data.len()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decoded_colour_corrects_missing_tags_without_losing_known_dolby_vision() {
        use crate::media::FrameColour;
        let mut options = StreamOptions::default();
        options.apply_colour(Some(FrameColour::Hdr));
        assert!(options.tone_map && !options.reshape_dv);
        options.apply_colour(Some(FrameColour::DolbyVision));
        options.apply_colour(None);
        assert!(options.reshape_dv && options.tone_map);
        let graph = video_filter(Convert::DolbyVision, 1280, 720);
        assert!(graph.contains("w=1280:h=720:apply_dolbyvision=1"));
        assert!(graph.contains("color_trc=bt709"));
    }

    // Exercise the bundled FFmpeg filters without requiring an installed GPU driver.
    // libmpv can silently disable an unsupported filter and still write a valid PNG.
    #[test]
    fn bundled_hdr_conversion_outputs_requested_size() {
        if cfg!(target_os = "macos") && std::env::var_os("TRUONGFLIX_LIBMPV").is_none() {
            return;
        }
        let file = std::env::temp_dir().join(format!("tf-hdr-{}.png", random_token()));
        let out = file.to_string_lossy();
        let vf = video_filter(Convert::Filters, 320, 180);
        let core = Core::new(&[
            ("o", &out),
            ("ovc", "png"),
            ("of", "image2"),
            ("frames", "1"),
            ("vf", &vf),
            ("aid", "no"),
            ("sid", "no"),
            ("keep-open", "no"),
        ])
        .unwrap();
        let source = "av://lavfi:testsrc2=size=640x360:rate=24:duration=1,format=p010le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc";
        core.api
            .command(core.h, &["loadfile", source, "replace"])
            .unwrap();
        assert!(core
            .wait_for(&[mpv::EVENT_END_FILE], Duration::from_secs(30))
            .is_some());
        drop(core);
        let png = std::fs::read(&file).unwrap();
        let _ = std::fs::remove_file(&file);
        assert_eq!(&png[16..24], &[0, 0, 1, 64, 0, 0, 0, 180]);
    }

    #[test]
    fn filters_shrink_before_tone_mapping() {
        assert_eq!(
            video_filter(Convert::Plain, 1280, 720),
            "scale=1280:720:flags=bilinear,format=yuv420p"
        );
        assert_eq!(video_filter(Convert::Plain, 0, 0), "format=yuv420p");
        let hdr = video_filter(Convert::Filters, 1920, 1080);
        if cfg!(any(target_os = "macos", windows)) {
            assert!(hdr.starts_with("lavfi=[scale=w=1920:h=1080:flags=bilinear,format=p010le,scale=flags=bilinear:intent=perceptual:"), "{hdr}");
            assert!(
                hdr.contains("out_transfer=bt709:out_color_matrix=bt709"),
                "{hdr}"
            );
            assert!(video_filter(Convert::Filters, 0, 0).starts_with("lavfi=[scale=flags="));
        } else {
            assert!(
                hdr.starts_with(
                    "lavfi=[zscale=w=1920:h=1080:f=bilinear:t=linear:npl=100,format=gbrpf32le"
                ),
                "{hdr}"
            );
            assert!(
                hdr.ends_with("zscale=t=bt709:m=bt709:r=tv,format=yuv420p]"),
                "{hdr}"
            );
            assert!(
                video_filter(Convert::Filters, 0, 0).starts_with("lavfi=[zscale=t=linear:npl=100,")
            );
        }
        assert_eq!(speed_opts("h264_nvenc"), ",preset=p2,rc-lookahead=0,bf=0");
        assert_eq!(speed_opts("libx264"), "");
    }

    #[test]
    fn bitrate_caps_every_encoder() {
        // No bitrate: the defaults casting has always used.
        assert_eq!(
            ovcopts_for("libx264", 96, 0, 0),
            "preset=veryfast,crf=21,g=96,keyint_min=96,sc_threshold=0,profile=high"
        );
        assert_eq!(ovcopts_for("h264_nvenc", 96, 0, 0), "b=6M,maxrate=10M,g=96");
        // x264 keeps constant quality, capped at the peak.
        assert_eq!(
            ovcopts_for("libx264", 96, 4000, 6000),
            "preset=veryfast,crf=21,g=96,keyint_min=96,sc_threshold=0,profile=high,maxrate=6000k,bufsize=12000k"
        );
        for hw in [
            "h264_nvenc",
            "h264_qsv",
            "h264_amf",
            "h264_mf",
            "h264_videotoolbox",
            "h264_vaapi",
        ] {
            assert_eq!(
                ovcopts_for(hw, 48, 35000, 52500),
                "b=35000k,maxrate=52500k,bufsize=105000k,g=48"
            );
        }
        // A missing or too-low peak becomes 1.5 × the target.
        assert_eq!(
            ovcopts_for("h264_mf", 48, 800, 0),
            "b=800k,maxrate=1200k,bufsize=2400k,g=48"
        );
        assert_eq!(
            ovcopts_for("h264_mf", 48, 2000, 10),
            "b=2000k,maxrate=2000k,bufsize=4000k,g=48"
        );
    }

    #[test]
    fn connected_replacements_bind_to_the_active_owner_and_file_without_forwarding_grants() {
        let mut inner = Inner::default();
        let now = Instant::now();
        let path = Path::new("movie.mp4");
        let options: StreamOptions = serde_json::from_value(serde_json::json!({
            "format":"direct", "playback":{"kind":"movie","id":5,"profile":1,"version":"source","casting":false}
        })).unwrap();
        inner.streams.insert(
            "original".into(),
            Stream {
                path: path.to_owned(),
                opts: options.clone(),
                dir: PathBuf::new(),
                hls: None,
                job: None,
                touched: now,
                owner: Some("device".into()),
                open: tokio::sync::watch::channel(()).0,
            },
        );
        let mut candidate = options;
        candidate.playback.as_mut().unwrap().casting = true;
        assert!(inner
            .check_pair(&mut candidate, Some("device"), path, now)
            .is_err());
        candidate.paired_token = Some("original".into());
        assert_eq!(
            serde_json::to_value(&candidate)
                .unwrap()
                .get("paired_token"),
            None
        );
        assert!(inner
            .check_pair(&mut candidate.clone(), Some("other"), path, now)
            .is_err());
        assert!(inner
            .check_pair(
                &mut candidate.clone(),
                Some("device"),
                Path::new("extra.mp4"),
                now
            )
            .is_err());
        inner
            .check_pair(&mut candidate, Some("device"), path, now)
            .unwrap();
        assert!(candidate.paired_token.is_none());
        candidate.paired_token = Some("original".into());
        assert!(inner
            .check_pair(&mut candidate, Some("device"), path, now + IDLE_STREAM)
            .is_err());
    }

    #[test]
    fn stream_options_are_checked() {
        // Callers from before bitrates existed still deserialize.
        let old: StreamOptions = serde_json::from_str(r#"{"format":"hls","width":1920,"height":1080,"tone_map":false,"aid":null,"sid":null,"sub_style":[]}"#).unwrap();
        assert_eq!((old.bitrate, old.maxrate), (0, 0));
        let new: StreamOptions = serde_json::from_str(r#"{"format":"mp4","width":3840,"height":2160,"bitrate":35000,"maxrate":52500,"length":5}"#).unwrap();
        assert_eq!((new.bitrate, new.maxrate, new.length), (35000, 52500, 0.0));
        assert!(sanitize_options(StreamOptions {
            format: "exe".into(),
            ..Default::default()
        })
        .is_err());
        let wild = sanitize_options(StreamOptions {
            format: "mp4".into(),
            width: 99_999,
            height: 99_999,
            bitrate: u32::MAX,
            maxrate: u32::MAX,
            length: 3.0,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            (
                wild.width,
                wild.height,
                wild.bitrate,
                wild.maxrate,
                wild.length
            ),
            (
                MAX_WIDTH,
                MAX_HEIGHT,
                MAX_BITRATE_KBPS,
                MAX_BITRATE_KBPS * 2,
                0.0
            )
        );
    }

    #[test]
    fn download_status_reports_each_stage() {
        let job = || Job {
            id: "j".into(),
            dir: PathBuf::new(),
            start: 0.0,
            start_seg: 0,
            frontier: Arc::new(AtomicU32::new(0)),
            requested: None,
            cancel: Arc::new(AtomicBool::new(false)),
            done: Arc::new(AtomicBool::new(false)),
            eof: Arc::new(AtomicBool::new(false)),
            error: Arc::new(Mutex::new(None)),
        };
        let none = Path::new("no-such-file.mp4");
        assert_eq!(download_status(None, none).state, "failed");
        let j = job();
        j.frontier.store(1000, Ordering::Release);
        assert_eq!(
            download_status(Some(&j), none),
            DownloadStatus {
                state: "converting",
                progress: 0.999,
                size: 0,
                error: None
            }
        );
        j.done.store(true, Ordering::Release);
        assert_eq!(
            download_status(Some(&j), none).state,
            "failed",
            "ended without reaching the end"
        );
        j.eof.store(true, Ordering::Release);
        assert_eq!(download_status(Some(&j), none).state, "ready");
        *j.error.lock().unwrap() = Some("boom".into());
        assert_eq!(
            download_status(Some(&j), none).error.as_deref(),
            Some("boom")
        );
        let c = job();
        c.stop();
        assert_eq!(download_status(Some(&c), none).state, "failed");
    }

    #[test]
    fn malformed_escapes_never_panic() {
        // Used to slice through a multi-byte character and abort the app.
        assert_eq!(percent_decode_with("/%€", false), "/%€");
        assert_eq!(percent_decode_with("/%E2%82", false), "/\u{FFFD}");
        assert_eq!(percent_decode("%4"), "%4");
        assert_eq!(percent_decode("%41"), "A");
        assert_eq!(percent_decode_with("/a+b", false), "/a+b");
        assert_eq!(percent_decode("%zz%"), "%zz%");
    }

    #[test]
    fn subtitle_styles_are_allowlisted() {
        let style = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<Vec<_>>()
        };
        let ok = style(&[
            ("sub-font-size", "46"),
            ("sub-color", "#FFE600"),
            ("sub-font", "Segoe UI Semibold"),
            ("sub-border-style", "opaque-box"),
            ("sub-outline-size", "1.2"),
            ("sub-back-color", "#80000000"),
            ("sub-shadow-offset", "0"),
        ]);
        assert_eq!(sanitize_sub_style(ok.clone()), ok);
        let bad = style(&[
            ("o", "C:/Windows/evil.ts"),
            ("vf", "lavfi=[movie=x]"),
            ("sub-font-size", "46,o=x"),
            ("sub-color", "red\nx"),
            ("sub-font", "../../etc"),
            ("sub-file", "x.srt"),
            ("script-opts", "a=b"),
            ("sub-font-size", "NaN"),
        ]);
        assert!(sanitize_sub_style(bad).is_empty());
    }

    #[test]
    fn only_the_browser_app_is_served() {
        assert_eq!(app_asset_path("/").as_deref(), Some("remote.html"));
        assert_eq!(app_asset_path("/library").as_deref(), Some("remote.html"));
        assert_eq!(
            app_asset_path("/assets/remote-abc.js").as_deref(),
            Some("assets/remote-abc.js")
        );
        assert_eq!(
            app_asset_path("/favicon.png").as_deref(),
            Some("favicon.png")
        );
        for path in [
            "manifest.webmanifest",
            "offline-worker.js",
            "apple-touch-icon.png",
            "icon-192.png",
            "icon-512.png",
            "icon-maskable.png",
        ] {
            assert_eq!(app_asset_path(&format!("/{path}")).as_deref(), Some(path));
        }
        assert_eq!(app_asset_path("/offline").as_deref(), Some("remote.html"));
        assert_eq!(app_asset_path("/index.html"), None);
        assert_eq!(app_asset_path("/assets/../index.html"), None);
        assert_eq!(app_asset_path("/assets//x.js"), None);
        assert_eq!(app_asset_path("/src/main.tsx"), None);
    }

    #[test]
    fn tv_playlist_starts_on_the_requested_frame_and_counts_only_remaining_time() {
        let plan = HlsPlan::starting_at(140.0, 24.0, 75.375);
        assert_eq!(plan.origin, 75.375);
        assert_eq!(plan.segment_at(75.375), 0);
        assert_eq!(plan.segment_at(0.0), 0);
        assert_eq!(plan.segment_at(85.375), 5);
        assert_eq!(plan.segment_at(140.0), 32);
        assert_eq!(plan.seg_count, 33);
        assert!((plan.last_len - 0.625).abs() < 1e-6);
        assert!(plan
            .playlist()
            .contains("#EXTINF:0.625000,\nseg32.ts\n#EXT-X-ENDLIST"));
        assert_eq!(HlsPlan::starting_at(140.0, 24.0, -1.0).origin, 0.0);
        let tail = HlsPlan::starting_at(140.0, 24.0, 200.0);
        assert_eq!(tail.segment_at(200.0), 0);
        assert_eq!(tail.last_len, 0.5);
    }

    #[test]
    fn vod_playlist_and_query_strings() {
        assert_eq!(percent_decode("a%20b+c%2Fd"), "a b c/d");
        assert_eq!(percent_decode("%E2%9C%93"), "✓");
        assert!(local_ip_for("127.0.0.1").is_some());
        assert_eq!(random_token().len(), 32);

        let plan = HlsPlan::from_probe(1441.5, 24000.0 / 1001.0);
        assert_eq!(plan.gop, 48);
        assert!((plan.seg_len - 2.002).abs() < 1e-6);
        assert_eq!(plan.seg_count, 720);
        let m3u8 = plan.playlist();
        assert!(m3u8.contains("#EXT-X-PLAYLIST-TYPE:VOD"));
        assert!(m3u8.contains("#EXT-X-ENDLIST"));
        assert!(
            m3u8.contains("seg0.ts") && m3u8.contains("seg719.ts") && !m3u8.contains("seg720.ts")
        );
        let sum: f64 = m3u8
            .lines()
            .filter_map(|l| {
                l.strip_prefix("#EXTINF:")?
                    .strip_suffix(',')?
                    .parse::<f64>()
                    .ok()
            })
            .sum();
        assert!((sum - 1441.5).abs() < 0.01, "sum={sum}");
    }
}

/// Keep a ready MP4 outside the temporary streaming folders. A changed source
/// gets a new cache key and an unfinished conversion is never served.
#[tauri::command]
pub async fn optimize_video(
    app: AppHandle,
    source: PathBuf,
    height: u32,
    options: StreamOptions,
) -> Result<(), String> {
    static ACTIVE: AtomicBool = AtomicBool::new(false);
    if ACTIVE.swap(true, Ordering::AcqRel) {
        return Err("A video is already being optimized".into());
    }
    struct Release;
    impl Drop for Release {
        fn drop(&mut self) {
            ACTIVE.store(false, Ordering::Release);
        }
    }
    let _release = Release;
    let dir = crate::server_tools::optimized_dir(&app, &source, height)?;
    let options = sanitize_options(options)?;
    if options.format != "mp4" {
        return Err("Expected an MP4 conversion".into());
    }
    let ready = dir.join(MP4_READY);
    if ready.is_file() {
        return Ok(());
    }
    let job = spawn_mp4_job(&source, &options, &dir, None)?;
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let status = download_status(Some(&job), &ready);
        match status.state {
            "ready" => return Ok(()),
            "failed" => return Err(status.error.unwrap_or_else(|| "Conversion stopped".into())),
            _ => {}
        }
    }
}
