//! Video grants, playback preparation and audio/video conversion.
//!
//! Session management uses a short-lived registry lock. File checks, database
//! writes, provider requests and waiting for FFmpeg happen outside this lock.
mod binding;
pub(crate) use binding::validate_pair;
pub use binding::VideoBinding;
mod desktop;
mod encoder;
mod media;
mod optimized;
pub(crate) use optimized::clean as clean_optimized;
mod plan;
pub mod process;
mod stream;
mod subtitles;
pub(crate) use subtitles::caption_present;
mod tracks;
mod vod;
pub use vod::playlist as vod_playlist;

use crate::{
    id, index, json, now, random, require, source, state, Context, Error, Host, Resource, Result,
    Value,
};
pub use desktop::video_plan;
use encoder::Encoder;
pub(crate) use media::validate as validate_markers;
pub use media::{companions, markers};
use parking_lot::Mutex;
#[cfg(test)]
pub(crate) use plan::{bitrates, AUDIO_KBPS};
use plan::{Format, Plan};
use std::{
    collections::{HashMap, VecDeque},
    fs::File,
    io::Read,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering},
        Arc,
    },
};
pub use stream::route;

const HOUR: i64 = 3_600_000;
const PLAY: &str = "play";
const DOWNLOAD: &str = "download";
const OFFLINE: &str = "offline";
const CHANGED: &str = "Playback changed.";
const BUSY: &str = "All conversion slots are busy.";
const MISSING: &str = "File unavailable.";

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
fn num(value: &Value) -> f64 {
    value.as_f64().unwrap_or_default()
}
fn current(f: &Value) -> bool {
    index::current_file(Path::new(text(&f["full"])), f["fingerprint"].as_str())
}
fn visible(h: &Host, p: &Value, f: &Value) -> bool {
    h.index
        .get(id(&f["id"]))
        .is_some_and(|fresh| fresh["fingerprint"] == f["fingerprint"] && index::allowed(&fresh, p))
}

#[derive(Default)]
pub struct Playback {
    registry: Mutex<Registry>,
    optimized: Mutex<()>,
    subtitles: subtitles::Provider,
    previews: AtomicUsize,
}

#[derive(Default)]
struct Registry {
    streams: HashMap<String, Arc<Session>>,
    pending: HashMap<(String, i64, &'static str), Pending>,
    cancelled: HashMap<(String, &'static str, String), i64>,
    optimization: Option<Arc<Encoder>>,
}
struct Pending {
    mark: String,
    operation: Option<String>,
}

#[derive(Default)]
struct Frames {
    cache: VecDeque<(i64, String)>,
    last: Option<i64>,
}

#[derive(Default)]
struct StreamState {
    revision: String,
    plan: Option<Plan>,
    encoder: Option<Arc<Encoder>>,
    reason: &'static str,
    position: f64,
    duration: f64,
    next: Value,
}

struct Session {
    token: String,
    public_id: String,
    title: String,
    session: String,
    profile: Value,
    device: String,
    kind: &'static str,
    operation: Option<String>,
    file: Value,
    source: Value,
    extra: bool,
    sidecars: tracks::Sidecars,
    cancelled: AtomicBool,
    expires: AtomicI64,
    held: AtomicBool,
    cast_parent: Option<String>,
    vod: Option<vod::Vod>,
    state: Mutex<StreamState>,
    activity: Mutex<Value>,
    matches: Mutex<Option<subtitles::Matches>>,
    frames: Mutex<Frames>,
}

impl Session {
    fn new(c: &Context, f: &Value, title: &Value, kind: &'static str) -> Self {
        let now = now();
        let meta = crate::library::watch_details(f, title);
        Self {
            token: random(),
            public_id: if kind == OFFLINE {
                String::new()
            } else {
                random()[..32].into()
            },
            title: text(&title["item"]["title"]).to_owned(),
            session: c.session.clone(),
            profile: c.p.clone(),
            device: c.device.clone(),
            kind,
            operation: None,
            file: f.clone(),
            source: Value::Null,
            extra: false,
            sidecars: HashMap::new(),
            cancelled: false.into(),
            expires: (now + HOUR).into(),
            held: false.into(),
            cast_parent: None,
            vod: None,
            state: Mutex::default(),
            matches: Mutex::default(),
            frames: Mutex::default(),
            activity: Mutex::new(json!({"f":{"id":f["id"]},"meta":meta,"lastProgress":now})),
        }
    }
    fn available(&self, h: &Host) -> bool {
        !self.cancelled.load(Ordering::Acquire)
            && self.expires.load(Ordering::Relaxed) > now()
            && h.active(&self.session)
            && h.profile(id(&self.profile["id"]))
                .is_some_and(|p| p["epoch"] == self.profile["epoch"])
            && visible(h, &self.profile, &self.file)
            && state::blocked(h, &self.profile).is_none()
    }
    fn stop(&self) {
        self.cancelled.store(true, Ordering::Release);
        let encoder = self.state.lock().encoder.take();
        if let Some(encoder) = encoder {
            encoder.stop();
        }
    }
    fn converting(&self) -> bool {
        let state = self.state.lock();
        state
            .plan
            .as_ref()
            .is_some_and(|plan| plan.format != Format::Direct)
            && state
                .encoder
                .as_ref()
                .is_none_or(|e| e.status().0 == "converting")
    }
    fn active(&self, h: &Host) -> Option<Value> {
        if self.public_id.is_empty() || !self.available(h) {
            return None;
        }
        let state = self.state.lock();
        let plan = state.plan.as_ref()?;
        let download = self.kind == DOWNLOAD;
        let (status, encoded) = state.encoder.as_ref().map_or(("ready", 0.), |e| e.status());
        let position = if download { encoded } else { state.position };
        let progress = if download && status == "ready" {
            1.
        } else if state.duration > 0. {
            (position / state.duration).clamp(0., 1.)
        } else {
            0.
        };
        Some(json!({
            "id":self.public_id,"profile":self.profile["name"],"device":self.device,
            "title":self.title,"kind":self.kind,"progress":progress,"method":plan.method(download),"reason":state.reason,
            "converted":plan.format!=Format::Direct && plan.remux!=Some("copy")
        }))
    }
}
impl Registry {
    fn slots(&self, except: Option<&str>) -> usize {
        self.streams
            .values()
            .filter(|s| Some(s.token.as_str()) != except && s.converting())
            .count()
            + usize::from(self.optimization.is_some())
    }
    fn remove(&mut self, mut predicate: impl FnMut(&Session) -> bool) -> Vec<Arc<Session>> {
        let mut stopped = Vec::new();
        self.streams.retain(|_, s| {
            if !predicate(s) {
                return true;
            }
            s.cancelled.store(true, Ordering::Release);
            stopped.push(Arc::clone(s));
            false
        });
        // A renderer has no independent playback session. Its stream
        // disappears as soon as the desktop grant is revoked.
        if !stopped.is_empty() {
            let parents = stopped.iter().map(|s| s.token.clone()).collect::<Vec<_>>();
            self.streams.retain(|_, s| {
                if s.cast_parent.as_ref().is_some_and(|v| parents.contains(v)) {
                    s.cancelled.store(true, Ordering::Release);
                    stopped.push(Arc::clone(s));
                    return false;
                }
                true
            });
        }
        stopped
    }
}

fn owned(c: &Context, token: &str, kind: &str) -> Result<Arc<Session>> {
    let s = c.h.playback.registry.lock().streams.get(token).cloned();
    let s = s
        .filter(|s| {
            s.session == c.session
                && (c.p.is_null() || s.profile["id"] == c.p["id"])
                && s.kind == kind
                && s.available(&c.h)
        })
        .ok_or_else(|| Error::new(403, "Playback ended. Open this title again."))?;
    s.expires.store(now() + HOUR, Ordering::Relaxed);
    source::touch(&c.h, &s.file);
    Ok(s)
}
fn stop_all(sessions: Vec<Arc<Session>>) {
    for s in sessions {
        s.stop();
    }
}
fn stop(h: &Host, token: &str) {
    let stopped = h.playback.registry.lock().remove(|s| s.token == token);
    stop_all(stopped);
}
fn snapshot(h: &Host) -> Vec<Arc<Session>> {
    h.playback
        .registry
        .lock()
        .streams
        .values()
        .cloned()
        .collect()
}

pub fn streams(h: &Host) -> Vec<Value> {
    snapshot(h)
        .into_iter()
        .filter_map(|s| s.active(h))
        .collect()
}
pub fn stop_stream(h: &Host, id: &str) -> bool {
    if id.is_empty() {
        return false;
    }
    let stopped = h.playback.registry.lock().remove(|s| s.public_id == id);
    let found = !stopped.is_empty();
    stop_all(stopped);
    found
}
pub fn revoke(h: &Host, session: Option<&str>, profile: Option<i64>) {
    let matches = |sid: &str, pid: i64| session == Some(sid) || profile == Some(pid);
    let stopped = {
        let mut registry = h.playback.registry.lock();
        registry
            .pending
            .retain(|(sid, pid, _), _| !matches(sid, *pid));
        registry
            .cancelled
            .retain(|(sid, _, _), _| session != Some(sid.as_str()));
        registry.remove(|s| matches(&s.session, id(&s.profile["id"])))
    };
    stop_all(stopped);
}
pub fn sweep(h: &Host) {
    for s in snapshot(h) {
        if !s.available(h) {
            stop(h, &s.token);
        }
    }
    let time = now();
    h.playback
        .registry
        .lock()
        .cancelled
        .retain(|_, until| *until > time);
}
pub fn close(h: &Host) {
    let (stopped, optimization) = {
        let mut registry = h.playback.registry.lock();
        registry.pending.clear();
        registry.cancelled.clear();
        (registry.remove(|_| true), registry.optimization.take())
    };
    stop_all(stopped);
    if let Some(e) = optimization {
        e.stop();
    }
}

fn parse_path(path: &str) -> Option<(&str, &str, &str)> {
    let (token, suffix) = path.strip_prefix("/stream/")?.split_once('/')?;
    let (revision, name) = match suffix.split_once('/') {
        Some(("", _)) => return None,
        Some(parts) => parts,
        None => ("", suffix),
    };
    (!name.contains('/') && !name.is_empty()).then_some((token, revision, name))
}
/// A response may outlive the player or its current seek revision. Check this
/// before writing each chunk without reading the database again.
pub fn open(h: &Host, path: &str) -> bool {
    let Some((token, revision, _)) = parse_path(path) else {
        return false;
    };
    !h.stopped()
        && h.playback
            .registry
            .lock()
            .streams
            .get(token)
            .is_some_and(|s| s.kind != OFFLINE && s.state.lock().revision == revision)
}

pub fn resource(h: &Host, path: &str, _headers: &http::HeaderMap) -> Result<Resource> {
    let missing = || Error::status(404);
    let (token, revision, name) = parse_path(path).ok_or_else(missing)?;
    let s = h
        .playback
        .registry
        .lock()
        .streams
        .get(token)
        .cloned()
        .ok_or_else(missing)?;
    require(s.kind != OFFLINE && s.available(h), 404, MISSING)?;
    let (direct, encoder) = {
        let state = s.state.lock();
        require(state.revision == revision, 404, MISSING)?;
        (
            state
                .plan
                .as_ref()
                .is_some_and(|plan| plan.format == Format::Direct),
            state.encoder.clone(),
        )
    };
    s.expires.store(now() + HOUR, Ordering::Relaxed);
    if name == "file" {
        if direct {
            require(current(&s.source), 404, MISSING)?;
            return Ok(Resource::File(
                Path::new(text(&s.source["full"])).to_owned(),
            ));
        }
        let e = encoder
            .filter(|e| s.kind == DOWNLOAD && e.status().0 == "ready")
            .ok_or_else(missing)?;
        return Ok(Resource::File(e.dir().join("video.mp4")));
    }
    if let Some((file, fingerprint)) = s.sidecars.get(name) {
        require(
            index::current_file(file, Some(fingerprint.as_str())),
            404,
            MISSING,
        )?;
        let mut bytes = Vec::new();
        File::open(file)?
            .take(subtitles::MAX_BYTES + 1)
            .read_to_end(&mut bytes)?;
        require(
            s.available(h) && !bytes.contains(&0) && bytes.len() as u64 <= subtitles::MAX_BYTES,
            404,
            MISSING,
        )?;
        let mime = if name.ends_with(".srt") {
            "application/x-subrip"
        } else if name.ends_with(".vtt") {
            "text/vtt"
        } else {
            "text/plain"
        };
        return Ok(Resource::Bytes(bytes, mime.into()));
    }
    if let Some(vod) = &s.vod {
        return vod.resource(h, &s, name);
    }
    let e = encoder.filter(|_| s.kind == PLAY).ok_or_else(missing)?;
    if name != "index.m3u8" {
        let segment = name
            .strip_suffix(".ts")
            .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<usize>().ok())
            .ok_or_else(missing)?;
        e.demand(segment);
    }
    Ok(Resource::File(e.dir().join(name)))
}
