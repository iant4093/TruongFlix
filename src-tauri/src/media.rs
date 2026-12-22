//! Background media analysis with hidden libmpv cores (no window, no audio output):
//! - `media_probe`: real stream info (resolution, codecs, HDR/Dolby Vision, audio, chapters)
//! - `extract_frames`: JPEG stills for scrub-bar thumbnails and hover cards
//! - `detect_intros`: finds the opening shared by a season's episodes from their audio

use crate::player::mpv::{self, Handle};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter};

/// Options that keep a background core silent and script-free.
const BASE: &[(&str, &str)] = &[
    ("config", "no"),
    ("terminal", "no"),
    ("msg-level", "all=no"),
    ("idle", "yes"),
    ("osc", "no"),
    ("load-scripts", "no"),
    ("ytdl", "no"),
    ("load-auto-profiles", "no"),
    ("load-commands", "no"),
    ("load-console", "no"),
    ("load-osd-console", "no"),
    ("load-context-menu", "no"),
    ("load-positioning", "no"),
    ("load-select", "no"),
    ("load-stats-overlay", "no"),
    ("input-default-bindings", "no"),
    ("sub-auto", "no"),
    ("audio-file-auto", "no"),
];

/// A headless mpv core, destroyed on drop.
pub(crate) struct Core {
    pub(crate) api: &'static mpv::Api,
    pub(crate) h: *mut Handle,
}

impl Core {
    pub(crate) fn new(options: &[(&str, &str)]) -> Result<Self, String> {
        let api = mpv::api()?;
        let h = unsafe { (api.create)() };
        if h.is_null() {
            return Err("libmpv could not be initialized".into());
        }
        for (k, v) in BASE.iter().chain(options) {
            let _ = api.set_option(h, k, v);
        }
        if let Err(e) = api.check(unsafe { (api.initialize)(h) }, "mpv initialize") {
            unsafe { (api.terminate_destroy)(h) };
            return Err(e);
        }
        Ok(Core { api, h })
    }

    pub(crate) fn get(&self, name: &str) -> Option<String> {
        self.api.get_property(self.h, name)
    }

    /// Waits for one of `ids`; returns the matching event id, or None on timeout / file error.
    pub(crate) fn wait_for(&self, ids: &[i32], timeout: Duration) -> Option<i32> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let ev = unsafe { &*(self.api.wait_event)(self.h, 0.2) };
            if ids.contains(&ev.event_id) {
                return Some(ev.event_id);
            }
            if ev.event_id == mpv::EVENT_END_FILE && !ev.data.is_null() {
                let end = unsafe { &*(ev.data as *const mpv::EventEndFile) };
                if end.reason == mpv::END_FILE_REASON_ERROR && !ids.contains(&mpv::EVENT_END_FILE) {
                    return None;
                }
            }
            if ev.event_id == mpv::EVENT_SHUTDOWN {
                return None;
            }
        }
        None
    }

    /// Stops the current file and waits until the core is idle again.
    fn reset(&self) {
        let _ = self.api.command(self.h, &["stop"]);
        self.wait_for(&[mpv::EVENT_IDLE], Duration::from_secs(5));
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        unsafe { (self.api.terminate_destroy)(self.h) };
    }
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Default)]
pub struct AudioTrack {
    lang: Option<String>,
    title: Option<String>,
    codec: Option<String>,
    profile: Option<String>,
    channels: Option<i64>,
    default: bool,
}

#[derive(Debug, Serialize, Default)]
pub struct SubTrack {
    lang: Option<String>,
    title: Option<String>,
    codec: Option<String>,
    forced: bool,
}

#[derive(Debug, Serialize)]
pub struct Chapter {
    title: String,
    time: f64,
}

#[derive(Debug, Serialize, Default)]
pub struct MediaInfo {
    duration: f64,
    width: i64,
    height: i64,
    video_codec: Option<String>,
    video_profile: Option<String>,
    /// Transfer function: "pq" (HDR10 / Dolby Vision), "hlg", "bt.1886" (SDR), …
    gamma: Option<String>,
    primaries: Option<String>,
    dv_profile: Option<i64>,
    /// File size in bytes.
    size: Option<u64>,
    /// Whether the end of the file could be decoded (false = truncated / incomplete download).
    tail_ok: Option<bool>,
    /// Set when the file exists but can't be opened or decoded at all.
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    audio: Vec<AudioTrack>,
    subs: Vec<SubTrack>,
    chapters: Vec<Chapter>,
}

fn s(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_owned)
}

fn probe_one(core: &Core, path: &str) -> Option<MediaInfo> {
    core.api.command(core.h, &["loadfile", path, "replace"]).ok()?;
    // Paused playback still decodes the first audio/video frames (needed for codec profiles
    // and HDR parameters), then fires PLAYBACK_RESTART.
    let ok = core.wait_for(&[mpv::EVENT_PLAYBACK_RESTART], Duration::from_secs(20)).is_some();
    let info = ok.then(|| {
        let tracks: Vec<Value> = core.get("track-list").and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
        let chapters: Vec<Value> = core.get("chapter-list").and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
        let video = tracks.iter().find(|t| s(t, "type").as_deref() == Some("video") && !t["albumart"].as_bool().unwrap_or(false));
        let num = |name: &str| core.get(name).and_then(|v| v.parse::<f64>().ok());
        let mut info = MediaInfo {
            duration: num("duration").unwrap_or(0.0),
            width: num("video-params/w").map(|v| v as i64).or_else(|| video.and_then(|v| v["demux-w"].as_i64())).unwrap_or(0),
            height: num("video-params/h").map(|v| v as i64).or_else(|| video.and_then(|v| v["demux-h"].as_i64())).unwrap_or(0),
            video_codec: video.and_then(|v| s(v, "codec")),
            video_profile: video.and_then(|v| s(v, "codec-profile")),
            gamma: core.get("video-params/gamma"),
            primaries: core.get("video-params/primaries"),
            dv_profile: video.and_then(|v| v["dolby-vision-profile"].as_i64()),
            ..Default::default()
        };
        for t in &tracks {
            match s(t, "type").as_deref() {
                Some("audio") => info.audio.push(AudioTrack {
                    lang: s(t, "lang"),
                    title: s(t, "title"),
                    codec: s(t, "codec"),
                    profile: s(t, "codec-profile").or_else(|| s(t, "codec-desc")),
                    channels: t["demux-channel-count"].as_i64().or_else(|| t["audio-channels"].as_i64()),
                    default: t["default"].as_bool().unwrap_or(false) || t["selected"].as_bool().unwrap_or(false),
                }),
                Some("sub") => info.subs.push(SubTrack {
                    lang: s(t, "lang"),
                    title: s(t, "title"),
                    codec: s(t, "codec"),
                    forced: t["forced"].as_bool().unwrap_or(false),
                }),
                _ => {}
            }
        }
        info.chapters = chapters
            .iter()
            .map(|c| Chapter { title: s(c, "title").unwrap_or_default(), time: c["time"].as_f64().unwrap_or(0.0) })
            .collect();
        info
    });
    let info = info.map(|mut info| {
        info.tail_ok = tail_decodes(core, info.duration);
        info
    });
    core.reset();
    info
}

/// Seeks near the end: a truncated file (interrupted download) runs out of data and ends instead
/// of decoding a frame there. None when it can't be told (very short file, timeout).
fn tail_decodes(core: &Core, duration: f64) -> Option<bool> {
    if duration < 30.0 {
        return None;
    }
    let target = format!("{:.3}", duration - 10.0);
    core.api.command(core.h, &["seek", &target, "absolute"]).ok()?;
    match core.wait_for(&[mpv::EVENT_PLAYBACK_RESTART, mpv::EVENT_END_FILE], Duration::from_secs(15))? {
        id if id == mpv::EVENT_PLAYBACK_RESTART => {
            // Some demuxers "restart" at the last packet they have; make sure we really got there.
            let pos = core.get("time-pos").and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
            Some(pos >= duration - 60.0)
        }
        _ => Some(false),
    }
}

/// Reads real stream info for each file (None when a file can't be opened).
#[tauri::command]
pub async fn media_probe(paths: Vec<String>) -> Result<Vec<Option<MediaInfo>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let core = Core::new(&[("vo", "null"), ("ao", "null"), ("pause", "yes"), ("hwdec", "no"), ("sid", "no")])?;
        Ok(paths
            .iter()
            .map(|p| {
                // Missing files (offline drive) are None; unreadable ones carry an error.
                let size = std::fs::metadata(p).ok().filter(|m| m.is_file())?.len();
                let mut info = probe_one(&core, p).unwrap_or_else(|| MediaInfo {
                    error: Some(if size == 0 { "empty file".into() } else { "couldn’t be opened or decoded".into() }),
                    ..Default::default()
                });
                info.size = Some(size);
                Some(info)
            })
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/// Monotonic job counter per lane ("scrub", "stills"): starting a new job cancels the previous one.
static LANES: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

fn bump_lane(lane: &str) -> u64 {
    let mut map = LANES.lock().unwrap();
    let entry = map.get_or_insert_with(HashMap::new).entry(lane.to_owned()).or_insert(0);
    *entry += 1;
    *entry
}

fn lane_is(lane: &str, generation: u64) -> bool {
    LANES.lock().unwrap().as_ref().and_then(|m| m.get(lane)).copied() == Some(generation)
}

#[derive(Clone, Serialize)]
struct FrameReady {
    lane: String,
    key: String,
    index: usize,
    time: f64,
    path: String,
}

fn grab_frame(core: &Core, video: &str, time: f64, tmp: &Path, dest: &Path) -> bool {
    let _ = std::fs::remove_dir_all(tmp);
    if std::fs::create_dir_all(tmp).is_err() {
        return false;
    }
    let _ = core.api.set_property(core.h, "vo-image-outdir", &tmp.to_string_lossy());
    let _ = core.api.set_property(core.h, "start", &format!("{time:.3}"));
    if core.api.command(core.h, &["loadfile", video, "replace"]).is_err() {
        return false;
    }
    core.wait_for(&[mpv::EVENT_END_FILE], Duration::from_secs(20));
    let written = std::fs::read_dir(tmp)
        .ok()
        .and_then(|mut d| d.find_map(|e| e.ok().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "jpg"))));
    match written {
        Some(file) => std::fs::rename(&file, dest).or_else(|_| std::fs::copy(&file, dest).map(|_| ())).is_ok(),
        None => false,
    }
}

/// Options for the seeking frame grabber (see `open_seeker`); `vf` is the scale (and colour) filter.
fn seeker_options(vf: &str) -> [(&str, &str); 10] {
    [
        ("vo", "null"),
        ("audio", "no"),
        ("sid", "no"),
        ("pause", "yes"),
        ("keep-open", "yes"),
        ("hr-seek", "no"),
        ("hwdec", "auto-copy-safe"),
        ("vf", vf),
        ("screenshot-format", "jpg"),
        ("screenshot-jpeg-quality", "72"),
    ]
}

/// Options for the reopen-per-frame grabber (`grab_frame`).
fn reopen_options(vf: &str) -> [(&str, &str); 9] {
    [
        ("vo", "image"),
        ("vo-image-format", "jpg"),
        ("vo-image-jpeg-quality", "72"),
        ("audio", "no"),
        ("sid", "no"),
        ("frames", "1"),
        ("hr-seek", "no"),
        ("hwdec", "auto-copy-safe"),
        ("vf", vf),
    ]
}

/// Opens `video` once, paused, for `seek_frame`. Reopening the file for every frame (`grab_frame`)
/// repeats the container probe and decoder setup each time: about 10x slower, and much worse for
/// slow-to-open files (MPEG-TS, large MP4s, network shares), so scrub previews took ages to appear.
fn open_seeker(core: &Core, video: &str) -> bool {
    core.api.command(core.h, &["loadfile", video, "replace"]).is_ok()
        && core.wait_for(&[mpv::EVENT_PLAYBACK_RESTART], Duration::from_secs(20)).is_some()
}

/// Seeks the opened file to the keyframe at or before `time` and saves that frame as `dest`.
fn seek_frame(core: &Core, time: f64, tmp: &Path, dest: &Path) -> bool {
    if std::fs::create_dir_all(tmp).is_err() {
        return false;
    }
    if core.api.command(core.h, &["seek", &format!("{time:.3}"), "absolute+keyframes"]).is_err()
        || core.wait_for(&[mpv::EVENT_PLAYBACK_RESTART], Duration::from_secs(10)).is_none()
    {
        return false;
    }
    // Written beside the cache and moved in whole, so a half-written file is never taken as cached.
    let file = tmp.join("frame.jpg");
    let _ = std::fs::remove_file(&file);
    core.api.command(core.h, &["screenshot-to-file", &file.to_string_lossy(), "video"]).is_ok()
        && std::fs::metadata(&file).is_ok_and(|m| m.len() > 0)
        && std::fs::rename(&file, dest).or_else(|_| std::fs::copy(&file, dest).map(|_| ())).is_ok()
}

// ---------------------------------------------------------------------------
// Frame colours: HDR and Dolby Vision stills come out as normal SDR
// ---------------------------------------------------------------------------

/// What a file's pictures need to come out as normal-coloured SDR stills.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FrameColour {
    /// SDR: only scaled.
    Sdr,
    /// HDR10 / HLG, or Dolby Vision with an HDR10 base layer (profiles 7 and 8): tone-mapped.
    Hdr,
    /// Dolby Vision with no compatible base layer (profile 5). Decoded as it is, its pictures are
    /// purple and green: the Dolby Vision reshaping has to be applied before tone mapping.
    DolbyVision,
}

impl FrameColour {
    fn marker(self) -> &'static str {
        match self {
            FrameColour::Sdr => "sdr",
            // Refresh cached HDR previews made when an unavailable filter
            // could silently leave the original PQ or HLG values in the JPEG.
            FrameColour::Hdr => "hdr-v2",
            FrameColour::DolbyVision => "dovi",
        }
    }

    fn from_marker(s: &str) -> Option<Self> {
        match s.trim() {
            "sdr" => Some(FrameColour::Sdr),
            "hdr-v2" => Some(FrameColour::Hdr),
            "dovi" => Some(FrameColour::DolbyVision),
            _ => None,
        }
    }
}

/// Classifies a video from what mpv reports once a frame is decoded: `video-params/gamma` (the
/// transfer function), `video-params/colormatrix`, and the track's `dolby-vision-profile`.
pub(crate) fn frame_colour(gamma: Option<&str>, colormatrix: Option<&str>, dv_profile: Option<i64>) -> FrameColour {
    // Profile 5 only looks right reshaped. mpv calls every picture with Dolby Vision metadata
    // "dolbyvision", also profiles 7 and 8, whose HDR10 base layer tone-maps fine without it; so
    // the matrix only decides when the profile is unknown.
    match dv_profile {
        Some(5) => return FrameColour::DolbyVision,
        None if colormatrix == Some("dolbyvision") => return FrameColour::DolbyVision,
        _ => {}
    }
    match gamma {
        Some("pq" | "hlg" | "st2084" | "arib-std-b67" | "v-log" | "s-log1" | "s-log2") => FrameColour::Hdr,
        _ => FrameColour::Sdr,
    }
}

/// Use the same HDR10/HLG conversion for stills and for remote playback. The
/// macOS and Windows bundles have perceptual swscale but may omit zscale.
/// A height of -2 preserves the aspect ratio and rounds to an even pixel count.
pub(crate) fn hdr_filter(width: u32, height: i64) -> String {
    if cfg!(any(target_os = "macos", windows)) {
        // Keep the decoded 10-bit precision through the resize. A single
        // perceptual scale would tone-map the full 4K input on every frame.
        let resize = if width > 0 { format!("scale=w={width}:h={height}:flags=bilinear,format=p010le,") } else { String::new() };
        format!("lavfi=[{resize}scale=flags=bilinear:intent=perceptual:out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv,format=yuv420p]")
    } else {
        let resize = if width > 0 { format!("w={width}:h={height}:f=bilinear:") } else { String::new() };
        format!("lavfi=[zscale={resize}t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p]")
    }
}

/// One way of turning a decoded picture into an SDR still.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FrameTone {
    /// Scaled only.
    Plain,
    /// FFmpeg's libplacebo filter (on the GPU, through Vulkan): applies Dolby Vision reshaping, then
    /// tone-maps HDR to SDR BT.709.
    Placebo,
    /// CPU tone mapping for HDR10 and HLG, without Dolby Vision reshaping.
    Cpu,
}

/// The ways to try, best first. HDR goes through FFmpeg's CPU tone mapping first: setting up
/// libplacebo's Vulkan device costs a couple of seconds per request, too slow for hover stills.
/// Profile 5 Dolby Vision needs libplacebo; without it there's no way at all, and no still beats a
/// purple and green one. (`Placebo` is skipped where it isn't available: `placebo_available`.)
pub(crate) fn frame_tones(colour: FrameColour) -> Vec<FrameTone> {
    match colour {
        FrameColour::Sdr => vec![FrameTone::Plain],
        FrameColour::Hdr => vec![FrameTone::Cpu, FrameTone::Placebo, FrameTone::Plain],
        FrameColour::DolbyVision => vec![FrameTone::Placebo],
    }
}

/// The mpv `vf` for a still `width` pixels wide.
pub(crate) fn frame_filter(tone: FrameTone, width: u32) -> String {
    match tone {
        FrameTone::Plain => format!("scale={width}:-2"),
        FrameTone::Placebo => format!(
            "lavfi=[libplacebo=w={width}:h=-2:apply_dolbyvision=1:tonemapping=auto:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p]"
        ),
        FrameTone::Cpu => hdr_filter(width, -2),
    }
}

/// Whether FFmpeg's libplacebo filter works here (it needs Vulkan). Tried once, on a test picture.
pub(crate) fn placebo_available() -> bool {
    static OK: OnceLock<bool> = OnceLock::new();
    *OK.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("truongflix-placebo-{}", std::process::id()));
        let ok = (|| {
            let core = Core::new(&seeker_options(&frame_filter(FrameTone::Placebo, 64))).ok()?;
            if !open_seeker(&core, "av://lavfi:testsrc2=size=128x72:rate=5:duration=2") {
                return None;
            }
            let dest = dir.join("test.jpg");
            seek_frame(&core, 0.0, &dir.join("tmp"), &dest).then_some(())
        })()
        .is_some();
        let _ = std::fs::remove_dir_all(&dir);
        if !ok {
            eprintln!("[frames] libplacebo unavailable: Dolby Vision stills are skipped, HDR ones tone-mapped on the CPU");
        }
        ok
    })
}

/// Records which colour handling a frames folder's stills were made with. Folders without it hold
/// stills from before HDR was tone-mapped (HDR grey, Dolby Vision purple and green).
const COLOUR_FILE: &str = ".colour-v1";

fn read_colour(dir: &Path) -> Option<FrameColour> {
    std::fs::read_to_string(dir.join(COLOUR_FILE)).ok().and_then(|s| FrameColour::from_marker(&s))
}

/// Reads the colour of the file an opened core is showing.
fn colour_of(core: &Core) -> FrameColour {
    let tracks: Vec<Value> = core.get("track-list").and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
    let video = tracks.iter().find(|t| s(t, "type").as_deref() == Some("video") && t["selected"].as_bool().unwrap_or(true));
    frame_colour(
        core.get("video-params/gamma").as_deref(),
        core.get("video-params/colormatrix").as_deref(),
        video.and_then(|v| v["dolby-vision-profile"].as_i64()),
    )
}

/// One check per frames folder at a time (lanes ask for the same file at once).
fn folder_lock(dir: &Path) -> std::sync::Arc<Mutex<()>> {
    static LOCKS: Mutex<Option<HashMap<PathBuf, std::sync::Arc<Mutex<()>>>>> = Mutex::new(None);
    let mut map = LOCKS.lock().unwrap();
    let map = map.get_or_insert_with(HashMap::new);
    if map.len() > 256 {
        map.retain(|_, lock| std::sync::Arc::strong_count(lock) > 1);
    }
    map.entry(dir.to_path_buf()).or_default().clone()
}

/// The colour of `path`'s pictures, recorded in `dir` the first time. A file first checked here may
/// have stills cached by an older version: kept when SDR, removed (made again) when HDR. Returns
/// the file already opened with the plain scale filter when it is SDR, to grab its frames with.
fn check_colour(dir: &Path, path: &str, plain_vf: &str) -> (Option<FrameColour>, Option<Core>) {
    if let Some(colour) = read_colour(dir) {
        return (Some(colour), None);
    }
    let lock = folder_lock(dir);
    let _held = lock.lock().unwrap();
    if let Some(colour) = read_colour(dir) {
        return (Some(colour), None);
    }
    let Some(core) = Core::new(&seeker_options(plain_vf)).ok().filter(|core| open_seeker(core, path)) else {
        return (None, None);
    };
    let colour = colour_of(&core);
    if colour != FrameColour::Sdr {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for e in entries.flatten() {
                if e.path().extension().is_some_and(|x| x == "jpg") {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }
    let _ = std::fs::write(dir.join(COLOUR_FILE), colour.marker());
    (Some(colour), (colour == FrameColour::Sdr).then_some(core))
}

const FRAME_CACHE_BYTES: u64 = 512 * 1024 * 1024;
const FRAME_CACHE_TTL: Duration = Duration::from_secs(14 * 24 * 3600);
static FRAME_CACHE: Mutex<Option<FrameCache>> = Mutex::new(None);

#[derive(Default)]
struct FrameCache {
    active: HashMap<PathBuf, usize>,
    swept: Option<Instant>,
}

struct FrameAccess(PathBuf);

impl FrameAccess {
    fn begin(root: &Path, dir: PathBuf) -> std::io::Result<Self> {
        let sweep = {
            let mut state = FRAME_CACHE.lock().unwrap();
            let state = state.get_or_insert_with(FrameCache::default);
            *state.active.entry(dir.clone()).or_default() += 1;
            let due = state.swept.is_none_or(|t| t.elapsed() >= Duration::from_secs(60));
            if due {
                state.swept = Some(Instant::now());
            }
            due
        };
        let access = FrameAccess(dir);
        std::fs::create_dir_all(&access.0)?;
        let _ = std::fs::write(access.0.join(".access"), b"");
        if sweep {
            prune_frames(root);
        }
        Ok(access)
    }
}

impl Drop for FrameAccess {
    fn drop(&mut self) {
        if let Some(cache) = FRAME_CACHE.lock().unwrap().as_mut() {
            if let Some(count) = cache.active.get_mut(&self.0) {
                *count -= 1;
                if *count == 0 {
                    cache.active.remove(&self.0);
                }
            }
        }
    }
}

fn prune_frames(root: &Path) {
    let now = SystemTime::now();
    let Ok(entries) = std::fs::read_dir(root) else { return };
    let mut total: u64 = 0;
    let mut folders = Vec::new();
    for entry in entries.flatten().filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir())) {
        let folder = entry.path();
        let last = std::fs::metadata(folder.join(".access")).or_else(|_| entry.metadata())
            .and_then(|meta| meta.modified()).unwrap_or(now);
        let size = std::fs::read_dir(&folder).into_iter().flatten().flatten()
            .filter_map(|file| file.metadata().ok()).filter(|meta| meta.is_file()).map(|meta| meta.len()).sum::<u64>();
        total = total.saturating_add(size);
        folders.push((last, size, folder));
    }
    folders.sort_by_key(|(last, _, _)| *last);
    for (last, size, folder) in folders {
        if total <= FRAME_CACHE_BYTES && now.duration_since(last).unwrap_or_default() <= FRAME_CACHE_TTL {
            break;
        }
        let mut cache = FRAME_CACHE.lock().unwrap();
        let cache = cache.get_or_insert_with(FrameCache::default);
        if !cache.active.contains_key(&folder)
            && !std::fs::metadata(folder.join(".access")).and_then(|meta| meta.modified()).is_ok_and(|accessed| accessed > last)
            && std::fs::remove_dir_all(&folder).is_ok()
        {
            total = total.saturating_sub(size);
        }
    }
}

/// Extracts JPEG frames at `times` into the app cache (`frames/<key>/<width>_<ms>.jpg`), emitting
/// `frame-ready` for each one as it lands. Cached frames are returned immediately.
#[tauri::command]
pub async fn extract_frames(
    app: AppHandle,
    path: String,
    key: String,
    times: Vec<f64>,
    width: u32,
    lane: String,
) -> Result<Vec<Option<String>>, String> {
    // The lane names a temporary folder, so it must be a plain name.
    if !valid_lane(&lane) {
        return Err("Invalid frame lane".into());
    }
    let generation = bump_lane(&lane);
    let root = crate::storage::paths(&app).cache.join("frames");
    let dir = root.join(sanitize(&key));
    tauri::async_runtime::spawn_blocking(move || {
        let _access = FrameAccess::begin(&root, dir.clone()).map_err(|e| e.to_string())?;
        let emit = |index: usize, p: &str| {
            let _ = app.emit("frame-ready", FrameReady { lane: lane.clone(), key: key.clone(), index, time: times[index], path: p.to_owned() });
        };
        Ok(frames_into(&dir, &path, &times, width, || lane_is(&lane, generation), &lane, generation, emit))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Remote clients receive only a small JPEG. Keep work bounded even if several viewers scrub at once.
#[tauri::command]
pub async fn remote_preview(app: AppHandle, path: String, time: f64) -> Result<String, String> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let slot = SLOTS.try_acquire().map_err(|_| "Previews busy")?;
    let root = crate::storage::paths(&app).cache.join("frames");
    tauri::async_runtime::spawn_blocking(move || {
        let _slot = slot;
        preview_jpeg(&root, &path, time).ok_or_else(|| "Preview unavailable".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn preview_jpeg(root: &Path, path: &str, time: f64) -> Option<String> {
    use base64::Engine;
    use sha2::{Digest, Sha256};
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    if !time.is_finite() || time < 0.0 {
        return None;
    }
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let stamp = format!("{path}|{}|{:?}", meta.len(), meta.modified().ok()?);
    let dir = root.join(format!("remote-{:x}", Sha256::digest(stamp)));
    let _access = FrameAccess::begin(root, dir.clone()).ok()?;
    let generation = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let frame = frames_into(&dir, path, &[time], 240, || true, "remote", generation, |_, _| {}).pop()??;
    let jpeg = std::fs::read(frame).ok()?;
    if !jpeg.starts_with(&[0xff, 0xd8]) || jpeg.len() > 160_000 {
        return None;
    }
    Some(base64::engine::general_purpose::STANDARD.encode(jpeg))
}

/// The work of `extract_frames`, without the app (tests call it directly). `current` turns false
/// once a newer request on the same lane replaced this one.
#[allow(clippy::too_many_arguments)]
fn frames_into(
    dir: &Path,
    path: &str,
    times: &[f64],
    width: u32,
    current: impl Fn() -> bool,
    lane: &str,
    generation: u64,
    emit: impl Fn(usize, &str),
) -> Vec<Option<String>> {
    let dests: Vec<PathBuf> = times.iter().map(|t| dir.join(format!("{width}_{}.jpg", (t * 1000.0).round() as i64))).collect();
    let file_ok = Path::new(path).is_file();
    let plain_vf = frame_filter(FrameTone::Plain, width);
    // HDR and Dolby Vision files are tone-mapped (stills cached before that are made again).
    let (colour, mut opened) = if file_ok { check_colour(dir, path, &plain_vf) } else { (read_colour(dir), None) };
    let mut out: Vec<Option<String>> = dests.iter().map(|d| d.is_file().then(|| d.to_string_lossy().into_owned())).collect();
    for (i, p) in out.iter().enumerate() {
        if let Some(p) = p {
            emit(i, p);
        }
    }
    let mut missing: Vec<usize> = (0..dests.len()).filter(|&i| out[i].is_none()).collect();
    if missing.is_empty() || !file_ok || !current() {
        return out;
    }
    let colour = colour.unwrap_or(FrameColour::Sdr);
    let tones = frame_tones(colour);
    // Each request gets its own scratch folder: overlapping requests used to share one, and an
    // older request could save a newer one's frame under its own (wrong) time, cached for good.
    let tmp = dir.join(format!(".tmp-{lane}-{generation}"));
    for (n, &tone) in tones.iter().enumerate() {
        if tone == FrameTone::Placebo && !placebo_available() {
            continue;
        }
        let vf = frame_filter(tone, width);
        let last_way = n + 1 == tones.len();
        // Open the file once and seek between frames; if that doesn't work for this file, fall
        // back to reopening it for each frame.
        let mut seeker = match opened.take() {
            Some(core) if tone == FrameTone::Plain => Some(core),
            _ => Core::new(&seeker_options(&vf)).ok().filter(|core| open_seeker(core, path)),
        };
        let mut reopen: Option<Core> = None;
        let mut made = 0;
        let mut left = Vec::new();
        for (k, &i) in missing.iter().enumerate() {
            if !current() {
                break; // superseded by a newer request
            }
            let mut saved = false;
            if let Some(core) = &seeker {
                saved = seek_frame(core, times[i], &tmp, &dests[i]);
                if !saved {
                    seeker = None; // a failed seek can leave it stuck; reopen per frame from here
                }
            }
            if !saved {
                if reopen.is_none() {
                    reopen = Core::new(&reopen_options(&vf)).ok();
                }
                saved = reopen.as_ref().is_some_and(|core| grab_frame(core, path, times[i], &tmp, &dests[i]));
            }
            if saved {
                made += 1;
                let p = dests[i].to_string_lossy().into_owned();
                emit(i, &p);
                out[i] = Some(p);
            } else if made == 0 && !last_way {
                // Not one frame this way (a colour filter that won't run here): try the next.
                left = missing[k..].to_vec();
                break;
            }
        }
        if left.is_empty() {
            break;
        }
        missing = left;
    }
    let _ = std::fs::remove_dir_all(&tmp);
    out
}

fn valid_lane(lane: &str) -> bool {
    (1..=32).contains(&lane.len()) && lane.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn sanitize(key: &str) -> String {
    key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).take(80).collect()
}

// ---------------------------------------------------------------------------
// Intro detection (audio fingerprints)
// ---------------------------------------------------------------------------

pub const SAMPLE_RATE: usize = 5512;
const FRAME: usize = 2048;
const HOP: usize = 256;
pub const FPS: f64 = SAMPLE_RATE as f64 / HOP as f64; // ≈ 21.5 fingerprints per second
const BANDS: usize = 33;
const MAX_BIT_ERRORS: u32 = 10;
/// Frames too quiet to fingerprint (silence would "match" across any two episodes).
const SILENT: u32 = u32::MAX;
const MIN_INTRO_S: f64 = 15.0;
const MAX_INTRO_S: f64 = 150.0;

pub(crate) fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * std::f32::consts::PI / len as f32;
        let (wr, wi) = (ang.cos(), ang.sin());
        for start in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1.0f32, 0.0f32);
            for k in 0..len / 2 {
                let (a, b) = (start + k, start + k + len / 2);
                let tr = re[b] * cr - im[b] * ci;
                let ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                let ncr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = ncr;
            }
        }
        len <<= 1;
    }
}

/// 32-bit sub-fingerprint per hop from energy differences across 33 log-spaced bands (300–2000 Hz).
pub fn fingerprint(samples: &[i16]) -> Vec<u32> {
    if samples.len() < FRAME * 2 {
        return Vec::new();
    }
    let edges: Vec<usize> = (0..=BANDS)
        .map(|b| {
            let f = 300.0 * (2000.0f64 / 300.0).powf(b as f64 / BANDS as f64);
            (f * FRAME as f64 / SAMPLE_RATE as f64).round() as usize
        })
        .collect();
    let window: Vec<f32> =
        (0..FRAME).map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (FRAME - 1) as f32).cos()).collect();
    let (mut re, mut im) = (vec![0f32; FRAME], vec![0f32; FRAME]);
    let mut prev: Option<[f32; BANDS]> = None;
    let mut out = Vec::with_capacity(samples.len() / HOP);
    let mut pos = 0;
    while pos + FRAME <= samples.len() {
        let mut energy_total = 0.0f32;
        for i in 0..FRAME {
            let x = samples[pos + i] as f32 / 32768.0;
            energy_total += x * x;
            re[i] = x * window[i];
            im[i] = 0.0;
        }
        fft(&mut re, &mut im);
        let mut bands = [0f32; BANDS];
        for (b, band) in bands.iter_mut().enumerate() {
            *band = (edges[b]..edges[b + 1].max(edges[b] + 1)).map(|k| re[k] * re[k] + im[k] * im[k]).sum::<f32>();
        }
        let rms = (energy_total / FRAME as f32).sqrt();
        let fp = match prev {
            Some(p) if rms > 0.003 => {
                let mut bits = 0u32;
                for m in 0..BANDS - 1 {
                    if (bands[m] - bands[m + 1]) - (p[m] - p[m + 1]) > 0.0 {
                        bits |= 1 << m;
                    }
                }
                bits
            }
            _ => SILENT,
        };
        if prev.is_some() {
            out.push(fp);
        }
        prev = Some(bands);
        pos += HOP;
    }
    out
}

/// Chance matches (≈2.5% of frames) can extend a run past the real shared audio. Trims hits from
/// both ends until each edge sits in a dense neighbourhood (≥ 30% matches within ±1 s).
/// Returns (first, last, hit count).
fn trim_run(hits: &[isize]) -> Option<(isize, isize, isize)> {
    let window = FPS as isize;
    let need = (window * 2 * 3 / 10) as usize; // 30% of a 2 s window
    let dense = |idx: usize| {
        let c = hits[idx];
        let lo = hits.partition_point(|&h| h < c - window);
        let hi = hits.partition_point(|&h| h <= c + window);
        hi - lo >= need
    };
    let first = (0..hits.len()).find(|&i| dense(i))?;
    let last = (first..hits.len()).rev().find(|&i| dense(i))?;
    Some((hits[first], hits[last], (last - first + 1) as isize))
}

/// A stretch of audio two episodes share: (a_start, a_end, b_start, b_end) seconds.
pub type Shared = (f64, f64, f64, f64);

/// How many shared stretches are kept per pair of episodes.
const MAX_SHARED: usize = 4;

/// Longest stretch of audio shared by two fingerprints.
#[cfg(test)]
pub fn shared_segment(a: &[u32], b: &[u32]) -> Option<Shared> {
    shared_segments(a, b).into_iter().next()
}

/// Stretches of audio shared by two fingerprints, longest first, none overlapping another in
/// either episode. Besides the intro, two episodes can share a recap's clips.
pub fn shared_segments(a: &[u32], b: &[u32]) -> Vec<Shared> {
    let gap_allowed = (FPS * 1.5) as isize;
    let min_len = (FPS * MIN_INTRO_S) as isize;
    let max_len = (FPS * MAX_INTRO_S) as isize;
    let (na, nb) = (a.len() as isize, b.len() as isize);
    let mut runs: Vec<(isize, isize, isize)> = Vec::new(); // (start_a, end_a, shift)
    for shift in -(nb - 1)..na {
        let (lo, hi) = (shift.max(0), na.min(nb + shift));
        if hi - lo < min_len {
            continue;
        }
        let hits: Vec<isize> = (lo..hi)
            .filter(|&i| {
                let (x, y) = (a[i as usize], b[(i - shift) as usize]);
                x != SILENT && y != SILENT && (x ^ y).count_ones() <= MAX_BIT_ERRORS
            })
            .collect();
        if (hits.len() as isize) < min_len * 4 / 10 {
            continue; // can't possibly contain a long-enough dense run
        }
        // Split into runs at gaps, then evaluate each.
        let mut start = 0;
        for k in 1..=hits.len() {
            if k == hits.len() || hits[k] - hits[k - 1] > gap_allowed {
                if let Some((s, e, n)) = trim_run(&hits[start..k]) {
                    let len = e - s + 1;
                    if len >= min_len && len <= max_len && n * 10 >= len * 4 {
                        runs.push((s, e, shift));
                    }
                }
                start = k;
            }
        }
    }
    // Longest first (the earliest shift wins a tie); a near-miss shift of a stretch already taken
    // overlaps it and is dropped.
    runs.sort_by_key(|&(s, e, _)| std::cmp::Reverse(e - s));
    let mut picked: Vec<(isize, isize, isize)> = Vec::new();
    for (s, e, shift) in runs {
        if picked.len() == MAX_SHARED {
            break;
        }
        let apart = |&(ps, pe, pshift): &(isize, isize, isize)| (e < ps || s > pe) && (e - shift < ps - pshift || s - shift > pe - pshift);
        if picked.iter().all(apart) {
            picked.push((s, e, shift));
        }
    }
    let t = |f: isize| f as f64 / FPS;
    picked.into_iter().map(|(s, e, shift)| (t(s), t(e + 1), t(s - shift), t(e + 1 - shift))).collect()
}

/// A stretch one episode shares with another: its range here and the matching range there.
struct Match {
    pair: usize,
    here: [f64; 2],
    other: usize,
    there: [f64; 2],
}

fn overlaps(x: [f64; 2], y: [f64; 2]) -> bool {
    let common = x[1].min(y[1]) - x[0].max(y[0]);
    common > 0.5 * (x[1] - x[0]).min(y[1] - y[0])
}

/// Each episode's intro from the stretches it shares with its neighbours (`shared[i]` is between
/// episode i and i + 1). The intro repeats in every episode, while a recap's clips turn up in one
/// or two, and a recap can run for any length before the intro. So a stretch is scored by how many
/// pairs share it, here and in the episode it matched, and only then by length.
pub fn pick_intros(shared: &[Vec<Shared>], episodes: usize) -> Vec<Option<[f64; 2]>> {
    let mut found: Vec<Vec<Match>> = (0..episodes).map(|_| Vec::new()).collect();
    for (pair, list) in shared.iter().enumerate().take(episodes.saturating_sub(1)) {
        for &(a0, a1, b0, b1) in list {
            found[pair].push(Match { pair, here: [a0, a1], other: pair + 1, there: [b0, b1] });
            found[pair + 1].push(Match { pair, here: [b0, b1], other: pair, there: [a0, a1] });
        }
    }
    let support = |ep: usize, range: [f64; 2]| {
        let mut pairs: Vec<usize> = found[ep].iter().filter(|m| overlaps(m.here, range)).map(|m| m.pair).collect();
        pairs.dedup();
        pairs.len()
    };
    let len = |r: [f64; 2]| r[1] - r[0];
    (0..episodes)
        .map(|ep| {
            let mut best: Option<(usize, [f64; 2])> = None;
            for m in &found[ep] {
                let score = support(ep, m.here) + support(m.other, m.there);
                if best.is_none_or(|(bs, br)| score > bs || (score == bs && len(m.here) > len(br))) {
                    best = Some((score, m.here));
                }
            }
            best.map(|(_, r)| r)
        })
        .collect()
}

/// Decodes the first `seconds` of audio to mono 16-bit PCM at `SAMPLE_RATE`.
fn decode_audio(path: &str, seconds: f64, tmp: &Path) -> Option<Vec<i16>> {
    let file = tmp.to_string_lossy().into_owned();
    let end = format!("{seconds:.0}");
    let rate = SAMPLE_RATE.to_string();
    let core = Core::new(&[
        ("vo", "null"),
        ("vid", "no"),
        ("sid", "no"),
        ("ao", "pcm"),
        ("ao-pcm-file", &file),
        ("ao-pcm-waveheader", "no"),
        ("audio-format", "s16"),
        ("audio-channels", "mono"),
        ("audio-samplerate", &rate),
        ("untimed", "yes"),
        ("end", &end),
        ("hwdec", "no"),
        ("keep-open", "no"),
    ])
    .ok()?;
    core.api.command(core.h, &["loadfile", path, "replace"]).ok()?;
    core.wait_for(&[mpv::EVENT_END_FILE], Duration::from_secs(300))?;
    drop(core); // flushes and closes the PCM file
    let bytes = std::fs::read(tmp).ok()?;
    let _ = std::fs::remove_file(tmp);
    Some(bytes.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect())
}

#[derive(Clone, Serialize)]
struct IntroProgress {
    done: usize,
    total: usize,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum IntroResult {
    Unavailable,
    Checked { intro: Option<[f64; 2]> },
}

/// For a season's episodes (in order), returns each episode's intro as [start, end] seconds.
/// Each episode is compared with its neighbours; see `pick_intros`.
#[tauri::command]
pub async fn detect_intros(app: AppHandle, paths: Vec<String>, window_seconds: f64) -> Result<Vec<IntroResult>, String> {
    let tmp_dir = crate::storage::paths(&app).cache.join("intro-analysis");
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let work = tempfile::tempdir_in(&tmp_dir).map_err(|e| e.to_string())?;
        let total = paths.len();
        let prints: Vec<Vec<u32>> = paths
            .iter()
            .enumerate()
            .map(|(i, p)| {
                let fp = decode_audio(p, window_seconds, &work.path().join(format!("{i}.pcm"))).map(|s| fingerprint(&s)).unwrap_or_default();
                let _ = app.emit("intro-progress", IntroProgress { done: i + 1, total });
                fp
            })
            .collect();
        let shared: Vec<Vec<Shared>> = prints.windows(2).map(|w| shared_segments(&w[0], &w[1])).collect();
        Ok(pick_intros(&shared, total).into_iter().enumerate().map(|(i, intro)| {
            let missing = prints[i].is_empty() || (intro.is_none() && (
                i.checked_sub(1).is_some_and(|j| prints[j].is_empty()) || prints.get(i + 1).is_some_and(Vec::is_empty)
            ));
            if missing { IntroResult::Unavailable } else { IntroResult::Checked { intro } }
        }).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic pseudo-random "audio": a sequence of short notes with varying pitch.
    fn melody(seconds: f64, seed: u64) -> Vec<i16> {
        let mut state = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let mut next = move || {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (state >> 33) as f64 / (1u64 << 31) as f64
        };
        let n = (seconds * SAMPLE_RATE as f64) as usize;
        let mut out = Vec::with_capacity(n);
        let (mut f1, mut f2, mut left) = (440.0, 660.0, 0usize);
        for i in 0..n {
            if left == 0 {
                f1 = 250.0 + next() * 1500.0;
                f2 = 300.0 + next() * 1400.0;
                left = (SAMPLE_RATE as f64 * (0.12 + next() * 0.3)) as usize;
            }
            left -= 1;
            let t = i as f64 / SAMPLE_RATE as f64;
            let v = 0.3 * (2.0 * std::f64::consts::PI * f1 * t).sin() + 0.2 * (2.0 * std::f64::consts::PI * f2 * t).sin() + 0.05 * (next() - 0.5);
            out.push((v * 20000.0) as i16);
        }
        out
    }

    fn episode(cold_open: f64, intro: &[i16], after: f64, seed: u64) -> Vec<i16> {
        let mut v = melody(cold_open, seed);
        v.extend_from_slice(intro);
        v.extend(melody(after, seed + 100));
        v
    }

    #[test]
    fn finds_shared_intro_at_different_offsets() {
        let intro = melody(40.0, 7);
        let a = fingerprint(&episode(25.0, &intro, 60.0, 1));
        let b = fingerprint(&episode(70.0, &intro, 40.0, 2));
        let (a0, a1, b0, b1) = shared_segment(&a, &b).expect("intro not found");
        assert!((a0 - 25.0).abs() < 1.5 && (a1 - 65.0).abs() < 1.5, "a: {a0:.1}–{a1:.1}");
        assert!((b0 - 70.0).abs() < 1.5 && (b1 - 110.0).abs() < 1.5, "b: {b0:.1}–{b1:.1}");
    }

    fn intros_of(episodes: &[Vec<i16>]) -> Vec<Option<[f64; 2]>> {
        let prints: Vec<Vec<u32>> = episodes.iter().map(|e| fingerprint(e)).collect();
        let shared: Vec<Vec<Shared>> = prints.windows(2).map(|w| shared_segments(&w[0], &w[1])).collect();
        pick_intros(&shared, prints.len())
    }

    fn assert_near(found: Option<[f64; 2]>, start: f64, end: f64, what: &str) {
        let [s, e] = found.unwrap_or_else(|| panic!("{what}: no intro"));
        assert!((s - start).abs() < 1.5 && (e - end).abs() < 1.5, "{what}: {s:.1}–{e:.1}, expected {start}–{end}");
    }

    fn concat(parts: &[&[i16]]) -> Vec<i16> {
        parts.concat()
    }

    #[test]
    fn intro_at_the_start_is_unchanged() {
        let intro = melody(30.0, 7);
        let eps: Vec<Vec<i16>> = (0..3).map(|k| concat(&[&intro, &melody(90.0, 20 + k)])).collect();
        for (k, found) in intros_of(&eps).into_iter().enumerate() {
            assert_near(found, 0.0, 30.0, &format!("episode {}", k + 1));
        }
    }

    /// "Previously on…" recaps of different lengths before the intro. Episodes 1 and 2 also share
    /// a scene longer than the intro (2's recap replays it), which used to win as the "intro".
    #[test]
    fn finds_intro_after_recaps_of_varying_length() {
        let intro = melody(30.0, 7);
        let scene = melody(45.0, 50);
        let eps = vec![
            concat(&[&melody(20.0, 1), &scene, &melody(10.0, 2), &intro, &melody(60.0, 3)]),
            concat(&[&melody(15.0, 4), &scene, &melody(40.0, 5), &intro, &melody(60.0, 6)]),
            concat(&[&melody(80.0, 8), &intro, &melody(60.0, 9)]),
            concat(&[&melody(35.0, 10), &intro, &melody(60.0, 11)]),
        ];
        let found = intros_of(&eps);
        assert_near(found[0], 75.0, 105.0, "episode 1");
        assert_near(found[1], 100.0, 130.0, "episode 2");
        assert_near(found[2], 80.0, 110.0, "episode 3");
        assert_near(found[3], 35.0, 65.0, "episode 4");
    }

    #[test]
    fn unrelated_audio_and_silence_do_not_match() {
        let a = fingerprint(&melody(120.0, 11));
        let b = fingerprint(&melody(120.0, 12));
        assert_eq!(shared_segment(&a, &b), None);
        let silence = vec![0i16; SAMPLE_RATE * 60];
        assert_eq!(shared_segment(&fingerprint(&silence), &fingerprint(&silence)), None);
    }

    #[test]
    fn dolby_vision_and_hdr_are_told_apart() {
        // Profile 5: no compatible base layer, so it needs reshaping (however mpv labels it).
        assert_eq!(frame_colour(Some("pq"), Some("bt.2020-ncl"), Some(5)), FrameColour::DolbyVision);
        assert_eq!(frame_colour(None, None, Some(5)), FrameColour::DolbyVision);
        assert_eq!(frame_colour(Some("pq"), Some("dolbyvision"), None), FrameColour::DolbyVision);
        // Profiles 7 and 8 carry an HDR10 base layer: tone mapping alone looks right.
        assert_eq!(frame_colour(Some("pq"), Some("dolbyvision"), Some(8)), FrameColour::Hdr);
        assert_eq!(frame_colour(Some("pq"), Some("bt.2020-ncl"), Some(8)), FrameColour::Hdr);
        assert_eq!(frame_colour(Some("pq"), Some("bt.2020-ncl"), Some(7)), FrameColour::Hdr);
        assert_eq!(frame_colour(Some("pq"), Some("bt.2020-ncl"), None), FrameColour::Hdr);
        assert_eq!(frame_colour(Some("hlg"), Some("bt.2020-ncl"), None), FrameColour::Hdr);
        // 8.2 (SDR base layer) and ordinary SDR.
        assert_eq!(frame_colour(Some("bt.1886"), Some("bt.709"), Some(8)), FrameColour::Sdr);
        assert_eq!(frame_colour(Some("bt.1886"), Some("bt.709"), None), FrameColour::Sdr);
        assert_eq!(frame_colour(None, None, None), FrameColour::Sdr);
        for c in [FrameColour::Sdr, FrameColour::Hdr, FrameColour::DolbyVision] {
            assert_eq!(FrameColour::from_marker(c.marker()), Some(c));
        }
        assert_eq!(FrameColour::from_marker("purple"), None);
        assert_eq!(FrameColour::from_marker("hdr"), None);
    }

    #[test]
    fn hdr_stills_are_tone_mapped() {
        use FrameTone::*;
        assert_eq!(frame_tones(FrameColour::Sdr), vec![Plain]);
        // HDR: CPU tone mapping first (quick), libplacebo if that won't run, washed out last.
        assert_eq!(frame_tones(FrameColour::Hdr), vec![Cpu, Placebo, Plain]);
        // Profile 5 only with the Dolby Vision reshaping: never decoded as-is (purple and green).
        assert_eq!(frame_tones(FrameColour::DolbyVision), vec![Placebo]);

        assert_eq!(frame_filter(Plain, 640), "scale=640:-2");
        let placebo = frame_filter(Placebo, 640);
        for part in ["libplacebo=w=640:h=-2", "apply_dolbyvision=1", "tonemapping=auto", "color_primaries=bt709", "color_trc=bt709", "format=yuv420p"] {
            assert!(placebo.contains(part), "{placebo} lacks {part}");
        }
        let hdr = frame_filter(Cpu, 240);
        assert!(hdr.contains("w=240:h=-2"), "{hdr}");
        if cfg!(any(target_os = "macos", windows)) {
            assert!(hdr.contains("intent=perceptual:out_primaries=bt709:out_transfer=bt709"), "{hdr}");
        } else {
            assert!(hdr.starts_with("lavfi=[zscale=") && hdr.contains("tonemap=tonemap=hable"), "{hdr}");
        }
    }

    /// Average luma, chroma and saturation of a picture (FFmpeg's signalstats, through mpv).
    fn picture_stats(path: &Path) -> HashMap<String, f64> {
        let core = Core::new(&[("vo", "null"), ("ao", "null"), ("pause", "yes"), ("vf", "@stats:lavfi=[format=yuv444p,signalstats]")]).unwrap();
        assert!(open_seeker(&core, &path.to_string_lossy()), "couldn't open {}", path.display());
        let mut stats = HashMap::new();
        for _ in 0..20 {
            if let Some(json) = core.get("vf-metadata/stats") {
                let map: HashMap<String, String> = serde_json::from_str(&json).unwrap_or_default();
                for (k, v) in map {
                    if let (Some(name), Ok(v)) = (k.strip_prefix("lavfi.signalstats."), v.parse::<f64>()) {
                        stats.insert(name.to_owned(), v);
                    }
                }
                if !stats.is_empty() {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!stats.is_empty(), "no picture stats for {}", path.display());
        stats
    }

    // An unsupported filter can leave a valid but unconverted preview.
    // Exercise the same path as timeline hover with a synthetic PQ frame.
    #[test]
    fn bundled_hdr_preview_changes_the_pixels() {
        if cfg!(target_os = "macos") && std::env::var_os("TRUONGFLIX_LIBMPV").is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let source = "av://lavfi:testsrc2=size=640x360:rate=24:duration=1,format=p010le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc";
        let capture = |tone| {
            let path = dir.path().join(format!("{tone:?}.jpg"));
            let core = Core::new(&seeker_options(&frame_filter(tone, 320))).unwrap();
            assert!(open_seeker(&core, source));
            core.api.command(core.h, &["screenshot-to-file", &path.to_string_lossy(), "video"]).unwrap();
            drop(core);
            picture_stats(&path)
        };
        let plain = capture(FrameTone::Plain);
        let mapped = capture(FrameTone::Cpu);
        let change: f64 = ["YAVG", "UAVG", "VAVG"].iter().map(|k| (plain[*k] - mapped[*k]).abs()).sum();
        assert!(change > 4.0 && mapped["YMAX"] > 25.0, "HDR conversion failed: {plain:?} -> {mapped:?}");
    }

    /// Stills of a real Dolby Vision (or HDR) file come out with normal colours, and stills cached
    /// before (decoded as they were) are made again:
    /// `TRUONGFLIX_DV_TEST="a.mkv|b.mkv" cargo test --lib -- --ignored real_hdr_stills --nocapture`
    #[test]
    #[ignore]
    fn real_hdr_stills() {
        let files = std::env::var("TRUONGFLIX_DV_TEST").expect("set TRUONGFLIX_DV_TEST");
        let root = std::env::temp_dir().join("truongflix-dv-test");
        let _ = std::fs::remove_dir_all(&root);
        for (n, path) in files.split('|').enumerate() {
            let dir = root.join(n.to_string());
            std::fs::create_dir_all(&dir).unwrap();
            let times = [300.0, 600.0, 900.0];
            // What an older version left in the cache: the same stills decoded as they are.
            let old_dir = dir.join("old");
            std::fs::create_dir_all(&old_dir).unwrap();
            let plain = Core::new(&seeker_options(&frame_filter(FrameTone::Plain, 320))).unwrap();
            assert!(open_seeker(&plain, path));
            let colour = colour_of(&plain);
            println!("{path}: {colour:?} (gamma {:?}, matrix {:?})", plain.get("video-params/gamma"), plain.get("video-params/colormatrix"));
            for t in times {
                assert!(seek_frame(&plain, t, &dir.join("tmp"), &dir.join(format!("320_{}.jpg", (t * 1000.0) as i64))));
                std::fs::copy(dir.join(format!("320_{}.jpg", (t * 1000.0) as i64)), old_dir.join(format!("as-is_{}.jpg", (t * 1000.0) as i64))).unwrap();
            }
            drop(plain);
            let _ = std::fs::remove_file(dir.join(COLOUR_FILE));

            let t0 = Instant::now();
            let emitted = Mutex::new(Vec::new());
            let out = frames_into(&dir, path, &times, 320, || true, "test", 1, |i, p| emitted.lock().unwrap().push((i, p.to_owned())));
            println!("  {} stills in {:?}; libplacebo {}", out.iter().flatten().count(), t0.elapsed(), placebo_available());
            assert_eq!(read_colour(&dir), Some(colour), "colour not recorded");
            if colour == FrameColour::DolbyVision && !placebo_available() {
                // No Vulkan: no right-coloured way, so no stills, and the stale pink ones are gone.
                assert!(out.iter().all(Option::is_none), "profile 5 stills without libplacebo: {out:?}");
                continue;
            }
            assert!(out.iter().all(Option::is_some), "missing stills: {out:?}");
            for t in times {
                let ms = (t * 1000.0) as i64;
                let new = picture_stats(&dir.join(format!("320_{ms}.jpg")));
                let old = picture_stats(&old_dir.join(format!("as-is_{ms}.jpg")));
                println!(
                    "  {t:>5}s  as-is: Y {:>5.1} U {:>5.1} V {:>5.1} sat {:>5.1} | now: Y {:>5.1} U {:>5.1} V {:>5.1} sat {:>5.1}",
                    old["YAVG"], old["UAVG"], old["VAVG"], old["SATAVG"], new["YAVG"], new["UAVG"], new["VAVG"], new["SATAVG"]
                );
                // The colours were converted (as-is, profile 5 is pink and green and HDR10 is grey);
                // look at the stills too: the numbers alone can't tell a tint from a warm scene.
                if colour != FrameColour::Sdr {
                    let change = (new["YAVG"] - old["YAVG"]).abs() + (new["UAVG"] - old["UAVG"]).abs() + (new["VAVG"] - old["VAVG"]).abs();
                    assert!(change > 4.0, "still at {t}s looks like the as-is one: {new:?}");
                    assert!(new["YMAX"] > 25.0, "still at {t}s is black: {new:?}");
                }
            }
            // HDR without libplacebo (no Vulkan): FFmpeg's CPU tone mapping must run too.
            if colour == FrameColour::Hdr {
                let cpu = Core::new(&seeker_options(&frame_filter(FrameTone::Cpu, 320))).unwrap();
                assert!(open_seeker(&cpu, path), "CPU tone mapping didn't open");
                let dest = dir.join("cpu_300000.jpg");
                assert!(seek_frame(&cpu, 300.0, &dir.join("tmp"), &dest), "CPU tone mapping made no still");
                let s = picture_stats(&dest);
                println!("  CPU 300s: Y {:>5.1} U {:>5.1} V {:>5.1} sat {:>5.1}", s["YAVG"], s["UAVG"], s["VAVG"], s["SATAVG"]);
            }
            // Cached now: a second request makes nothing new.
            let again = frames_into(&dir, path, &times, 320, || true, "test", 2, |_, _| {});
            assert_eq!(again, out);
            println!("  stills in {}", dir.display());
        }
    }

    #[test]
    fn frame_lanes_are_plain_names() {
        for ok in ["scrub", "stills", "hover-2", "a_b"] {
            assert!(valid_lane(ok), "{ok}");
        }
        for bad in ["", "..", "../x", "a/b", "a\\b", "C:", &"x".repeat(33), "lane name"] {
            assert!(!valid_lane(bad), "{bad}");
        }
    }

    /// `TRUONGFLIX_PROBE_TEST=file.mkv cargo test -- --ignored real_probe --nocapture`
    #[test]
    #[ignore]
    fn real_probe_and_frames() {
        let path = std::env::var("TRUONGFLIX_PROBE_TEST").expect("set TRUONGFLIX_PROBE_TEST");
        let core = Core::new(&[("vo", "null"), ("ao", "null"), ("pause", "yes"), ("hwdec", "no"), ("sid", "no")]).unwrap();
        let t = Instant::now();
        let info = probe_one(&core, &path).expect("probe failed");
        println!("probe {:?}: {}", t.elapsed(), serde_json::to_string(&info).unwrap());
        let again = probe_one(&core, &path).expect("second probe on the same core failed");
        assert_eq!(again.width, info.width);

        let frames = Core::new(&[
            ("vo", "image"), ("vo-image-format", "jpg"), ("audio", "no"), ("sid", "no"),
            ("frames", "1"), ("hr-seek", "no"), ("vf", "scale=320:-2"),
        ])
        .unwrap();
        let dir = std::env::temp_dir().join("truongflix-frames-test");
        std::fs::create_dir_all(&dir).unwrap();
        let t = Instant::now();
        for (i, at) in [2.0, 8.0, 15.0].iter().enumerate() {
            let dest = dir.join(format!("{i}.jpg"));
            assert!(grab_frame(&frames, &path, *at, &dir.join("tmp"), &dest), "frame {i} failed");
            assert!(std::fs::metadata(&dest).unwrap().len() > 1000);
        }
        let preview = preview_jpeg(&dir, &path, 5.0).expect("remote preview");
        assert!(preview.starts_with("/9j/"));
        assert_eq!(preview_jpeg(&dir, &path, 5.0), Some(preview));
        assert!(preview_jpeg(&dir, &path, f64::NAN).is_none());
        println!("3 frames in {:?} → {}", t.elapsed(), dir.display());
    }

    /// Full pipeline through libmpv on real files:
    /// `TRUONGFLIX_INTRO_TEST="a.mkv|b.mkv" cargo test --release -- --ignored real_intro --nocapture`
    #[test]
    #[ignore]
    fn real_intro_detection() {
        let files = std::env::var("TRUONGFLIX_INTRO_TEST").expect("set TRUONGFLIX_INTRO_TEST");
        let paths: Vec<&str> = files.split('|').collect();
        let tmp = std::env::temp_dir().join("truongflix-intro-test");
        std::fs::create_dir_all(&tmp).unwrap();
        let t = Instant::now();
        let prints: Vec<Vec<u32>> =
            paths.iter().enumerate().map(|(i, p)| fingerprint(&decode_audio(p, 600.0, &tmp.join(format!("{i}.pcm"))).unwrap())).collect();
        println!("decoded + fingerprinted {} files in {:?}", paths.len(), t.elapsed());
        let shared: Vec<Vec<Shared>> = prints.windows(2).map(|w| shared_segments(&w[0], &w[1])).collect();
        for list in &shared {
            println!("shared: {:?}", list.iter().map(|(a, b, c, d)| format!("{a:.1}–{b:.1} / {c:.1}–{d:.1}")).collect::<Vec<_>>());
        }
        println!("intros: {:?}", pick_intros(&shared, prints.len()));
    }
}
