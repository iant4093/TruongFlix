//! A server page can request playback of its own opaque stream tokens only.
//! No remote origin gets Tauri IPC, file access or arbitrary player commands.
use super::*;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri::Emitter;
use tokio::{io::AsyncWriteExt, net::TcpStream, sync::watch};

mod proxy;
mod tools;
mod vod;
pub(crate) use proxy::serve;
use proxy::Source;
use tools::Tools;
pub(crate) use vod::{cast_manifest, cast_segment};

pub(super) const PLAY: &str = "/_truongflix/watch";
pub(super) const CONTROL: &str = "/_truongflix/control";
pub(super) const QUEUE: &str = "/_truongflix/queue";
pub(super) const PLAYERS: &str = "/_truongflix/players";
pub(super) const MARKERS: &str = "/_truongflix/markers";
pub(super) const TOOL: &str = "/_truongflix/tool";
pub(super) const STOP: &str = "/_truongflix/stop";

#[derive(Deserialize, Serialize, Clone)]
pub(crate) struct Marker {
    kind: String,
    start: f64,
    end: f64,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "lowercase")]
enum MediaType {
    Episode,
    Movie,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
enum SleepTimer {
    Episode {},
    Minutes {
        minutes: u8,
        #[serde(rename = "endsAt")]
        ends_at: u64,
    },
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Movie {
    request: String,
    #[serde(skip_serializing)]
    token: String,
    title: String,
    subtitle: Option<String>,
    next: Option<String>,
    start: f64,
    speed: f64,
    #[serde(default)]
    paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    delay: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sleep: Option<SleepTimer>,
    #[serde(rename = "subStyle", skip_serializing_if = "Option::is_none")]
    sub_style: Option<truongflix_server::models::RemoteSubStyle>,
    aid: Option<u32>,
    sid: u32,
    skip: bool,
    #[serde(default)]
    edit: bool,
    #[serde(default)]
    players: bool,
    #[serde(default)]
    tools: bool,
    #[serde(default)]
    hls: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    media_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    media_type: Option<MediaType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    party_from: Option<String>,
    segments: Vec<Marker>,
    #[serde(skip_deserializing)]
    path: String,
    sidecars: Vec<String>,
}

/// Navigation callbacks and asynchronous opens belong to this particular
/// webview instance, even when another server subsequently reuses its label.
#[derive(Default)]
pub(super) struct ViewerState {
    closed: bool,
    loading: Option<(String, watch::Sender<()>)>,
}
pub(super) type Viewer = Arc<Mutex<ViewerState>>;

struct Grant {
    request: String,
    viewer: Viewer,
    home: Url,
    port: u16,
    client: reqwest::Client,
    active: Source,
    tools: Option<Tools>,
}

impl Grant {
    fn sources(&self) -> impl Iterator<Item = &Source> {
        std::iter::once(&self.active).chain(self.tools.as_ref().and_then(Tools::staged))
    }

    fn owns(&self, viewer: &Viewer, request: &str) -> bool {
        Arc::ptr_eq(&self.viewer, viewer) && self.request == request
    }

    fn activate(&mut self, path: &str) {
        if let Some(next) = self
            .tools
            .as_mut()
            .and_then(|tools| tools.activate(Some(path), None))
        {
            self.active = next;
        }
    }
}

static GRANT: Mutex<Option<Grant>> = Mutex::new(None);

fn valid_id(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_token(s: &str) -> bool {
    matches!(s.len(), 32 | 40) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_tracks(names: &[String]) -> bool {
    names.len() <= 16 && names.iter().all(|v| valid_track(v))
}

pub(crate) fn valid_track(name: &str) -> bool {
    let Some((id, ext)) = name.strip_prefix("sub-").and_then(|s| s.split_once('.')) else {
        return false;
    };
    matches!(ext, "srt" | "vtt" | "ssa" | "ass")
        && !id.is_empty()
        && id.len() <= 10
        && id.bytes().all(|v| v.is_ascii_digit())
}

fn decode(data: &str) -> Option<Movie> {
    if data.len() > 8192 {
        return None;
    }
    let request: Movie = serde_json::from_str(data).ok()?;
    if let Some(SleepTimer::Minutes { minutes, ends_at }) = &request.sleep {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_millis() as u64;
        if !matches!(minutes, 15 | 30 | 45 | 60 | 90)
            || *ends_at > now + u64::from(*minutes) * 60_000
        {
            return None;
        }
    }
    if !valid_id(&request.request)
        || !valid_token(&request.token)
        || request
            .party_from
            .as_deref()
            .is_some_and(|id| !valid_id(id) || id == request.request)
        || request.media_type.is_some() != request.media_id.is_some()
        || request
            .media_id
            .is_some_and(|id| !(1..=9_007_199_254_740_991).contains(&id))
        || request.hls && (!request.tools || !request.sidecars.is_empty())
        || request.start < 0.
        || request.start > 604800.
        || !(0.25..=4.).contains(&request.speed)
        || request.delay.is_some_and(|v| !(-10.0..=10.0).contains(&v))
        || request.segments.len() > 16
        || request.segments.iter().any(|s| {
            !matches!(s.kind.as_str(), "intro" | "credits" | "recap")
                || s.start < 0.
                || s.end <= s.start
                || s.end > 604800.
        })
        || !valid_tracks(&request.sidecars)
    {
        return None;
    }
    Some(request)
}

fn send(viewer: &WebviewWindow, request: &str, event: &str, value: serde_json::Value) {
    let data = serde_json::json!({"request":request,"event":event,"value":value});
    let _ = viewer.eval(format!(
        "window.dispatchEvent(new CustomEvent('tf-native-video',{{detail:{data}}}));"
    ));
}

pub(super) fn navigate(app: &AppHandle, home: &Url, url: &Url, viewer: &Viewer) {
    if viewer.lock().unwrap().closed || url.query().is_some_and(|q| q.len() > tools::LIMIT * 3 + 16)
    {
        return;
    }
    let Some((_, data)) = url.query_pairs().find(|(key, _)| key == "data") else {
        return;
    };
    if url.path() == TOOL {
        return tools::navigate(app, &data, viewer);
    }
    if url.path() == CONTROL {
        #[derive(Deserialize, Serialize, Clone)]
        struct Control {
            request: String,
            action: String,
            position: Option<f64>,
        }
        if data.len() > 160 {
            return;
        }
        if let Ok(cmd) = serde_json::from_str::<Control>(&data) {
            let valid = match cmd.action.as_str() {
                "pause" | "resume" => true,
                "seek" => cmd
                    .position
                    .is_some_and(|value| (0.0..=604800.0).contains(&value)),
                _ => false,
            };
            if valid
                && GRANT
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|g| g.owns(viewer, &cmd.request))
            {
                let _ = app.emit_to("main", "server-video-control", cmd);
            }
        }
        return;
    }
    if url.path() == QUEUE {
        #[derive(Deserialize, Serialize, Clone)]
        struct Entry {
            key: String,
            label: String,
        }
        #[derive(Deserialize, Serialize, Clone)]
        struct Page {
            request: String,
            revision: u32,
            offset: u32,
            total: u32,
            conflict: bool,
            next: Option<String>,
            tracks: Vec<Entry>,
            details: std::collections::BTreeMap<String, String>,
        }
        if data.len() > 65536 {
            return;
        }
        if let Ok(page) = serde_json::from_str::<Page>(&data) {
            if page.tracks.len() <= 32
                && page.offset.saturating_add(page.tracks.len() as u32) <= page.total
                && page.details.len() <= 32
                && GRANT
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|g| g.owns(viewer, &page.request))
            {
                let _ = app.emit_to("main", "server-video-queue", page);
            }
        }
        return;
    }
    if url.path() == PLAYERS {
        #[derive(Deserialize, Serialize, Clone)]
        struct Result {
            request: String,
            id: String,
            result: serde_json::Value,
        }
        if data.len() > 24576 {
            return;
        }
        if let Ok(reply) = serde_json::from_str::<Result>(&data) {
            if GRANT
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|g| g.owns(viewer, &reply.request))
            {
                let _ = app.emit_to("main", "server-players", reply);
            }
        }
        return;
    }
    if url.path() == MARKERS && data.len() < 180 {
        #[derive(Deserialize, Serialize, Clone)]
        struct Reply {
            request: String,
            id: String,
            ok: bool,
        }
        if let Ok(reply) = serde_json::from_str::<Reply>(&data) {
            if GRANT
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|g| g.owns(viewer, &reply.request))
            {
                let _ = app.emit_to("main", "server-markers", reply);
            }
        }
        return;
    }
    if url.path() == STOP {
        {
            let mut state = viewer.lock().unwrap();
            if state.loading.as_ref().is_some_and(|(id, _)| *id == data) {
                state.loading = None;
            }
        }
        if GRANT
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|g| g.owns(viewer, &data))
        {
            let _ = app.emit_to("main", "server-video-stop", data.as_ref());
        }
        return;
    }
    if url.path() != PLAY {
        return;
    }
    let Some(mut movie) = decode(&data) else {
        return;
    };
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let mut cancelled = {
        let mut state = viewer.lock().unwrap();
        // A duplicate navigation must never be interpreted as a failure of
        // the active request. That would cause the viewer to release its token.
        let current = GRANT
            .lock()
            .unwrap()
            .as_ref()
            .map(|g| g.owns(viewer, &movie.request));
        if state.closed
            || current == Some(true)
            || state
                .loading
                .as_ref()
                .is_some_and(|(id, _)| id == &movie.request)
        {
            return;
        }
        if current.is_some() || crate::player::active() {
            drop(state);
            return send(&window, &movie.request, "failed", serde_json::Value::Null);
        }
        let (tx, rx) = watch::channel(());
        state.loading = Some((movie.request.clone(), tx));
        rx
    };
    let viewer = viewer.clone();
    let app = app.clone();
    let home = home.clone();
    tauri::async_runtime::spawn(async move {
        let prepared = tokio::select! {
            biased;
            _ = cancelled.changed() => return,
            result = prepare(&movie, &home, &viewer) => result,
        };
        let accepted = {
            let mut state = viewer.lock().unwrap();
            if state.closed || cancelled.has_changed().is_err() {
                return;
            }
            state.loading = None;
            let mut slot = GRANT.lock().unwrap();
            if let Some(grant) = prepared.filter(|_| slot.is_none() && !crate::player::active()) {
                movie.path = grant.active.path();
                *slot = Some(grant);
                true
            } else {
                false
            }
        };
        if !accepted || app.emit_to("main", "server-video", &movie).is_err() {
            if accepted {
                end(&movie.request);
            }
            send(&window, &movie.request, "failed", serde_json::Value::Null);
        }
    });
}

fn client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(45))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
}

async fn prepare(movie: &Movie, home: &Url, viewer: &Viewer) -> Option<Grant> {
    let port = crate::stream::ensure_server(0).await.ok()?;
    let client = client().ok()?;
    let origin = home.join(&format!("/stream/{}/", movie.token)).ok()?;
    let vod = if movie.hls {
        Some(proxy::manifest(&client, &origin).await?)
    } else {
        None
    };
    Some(Grant {
        request: movie.request.clone(),
        viewer: viewer.clone(),
        home: home.clone(),
        port,
        client,
        active: Source::new(port, origin, movie.sidecars.clone(), vod),
        tools: movie.tools.then(Tools::default),
    })
}

pub(crate) fn video_open() -> bool {
    GRANT.lock().unwrap().is_some()
}

pub(crate) fn tracks(path: &str) -> Vec<String> {
    GRANT
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|g| g.sources().find(|s| s.matches(path)).map(Source::tracks))
        .unwrap_or_default()
}

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub(crate) enum NativeSource {
    File,
    Vod,
}

/// Returns whether the path is an authorized HLS manifest, a direct file or an
/// ordinary local source. Never treat a discarded capability as a local file.
pub(crate) fn player_source(
    path: &str,
    subtitle: Option<&str>,
) -> Result<Option<NativeSource>, String> {
    let slot = GRANT.lock().unwrap();
    if let Some(grant) = &*slot {
        let source = grant
            .sources()
            .find(|s| s.matches(path))
            .ok_or("This server video is no longer active.")?;
        if subtitle.is_some_and(|sub| !source.tracks().iter().any(|s| s == sub)) {
            return Err("This subtitle does not belong to the current server video.".into());
        }
        return Ok(Some(if path.ends_with("/index.m3u8") {
            NativeSource::Vod
        } else {
            NativeSource::File
        }));
    }
    if path.starts_with("http://127.0.0.1:") && path.contains("/_play/") {
        return Err("This server video is no longer active.".into());
    }
    Ok(None)
}

pub(crate) fn rendered(path: &str) {
    if let Some(grant) = GRANT.lock().unwrap().as_mut() {
        grant.activate(path);
    }
}

pub(crate) fn playback_path(request: &str) -> Option<String> {
    GRANT
        .lock()
        .unwrap()
        .as_ref()
        .filter(|g| g.request == request)
        .map(|g| g.active.path())
}

pub(crate) fn cast_source(request: &str) -> Option<(Url, watch::Receiver<bool>)> {
    GRANT
        .lock()
        .unwrap()
        .as_ref()
        .filter(|g| g.request == request)
        .and_then(|g| g.tools.as_ref()?.cast())
}

fn end(request: &str) {
    let mut lock = GRANT.lock().unwrap();
    if lock.as_ref().is_some_and(|g| g.request == request) {
        *lock = None;
    }
}

pub(super) fn destroyed(app: &AppHandle, viewer: &Viewer) {
    {
        let mut state = viewer.lock().unwrap();
        state.closed = true;
        state.loading = None;
    }
    let grant = GRANT
        .lock()
        .unwrap()
        .take_if(|g| Arc::ptr_eq(&g.viewer, viewer));
    if let Some(grant) = grant {
        let _ = app.emit_to("main", "server-video-stop", grant.request.clone());
    }
}

/// The viewer only receives progress and playback controls for its active movie.
#[tauri::command]
pub(crate) fn server_video_event(
    window: WebviewWindow,
    request: String,
    event: String,
    value: Option<serde_json::Value>,
) {
    if window.label() != "main"
        || GRANT
            .lock()
            .unwrap()
            .as_ref()
            .is_none_or(|g| g.request != request)
    {
        return;
    }
    let app = window.app_handle();
    let Some(viewer) = app.get_webview_window(LABEL) else {
        return end(&request);
    };
    match event.as_str() {
        "open" => {
            if let Ok(size) = viewer.inner_size() {
                let _ = window.set_size(size);
            }
            if let Ok(pos) = viewer.outer_position() {
                let _ = window.set_position(pos);
            }
            let _ = viewer.hide();
            crate::background::restore_library(app);
        }
        "closed" | "failed" | "next" | "web" | "mini" | "party" => {
            end(&request);
            if let Ok(size) = window.inner_size() {
                let _ = viewer.set_size(size);
            }
            if let Ok(pos) = window.outer_position() {
                let _ = viewer.set_position(pos);
            }
            if super::focus(app) {
                crate::background::hide_main(app);
            }
        }
        "tool" => {
            if !GRANT
                .lock()
                .unwrap()
                .as_mut()
                .filter(|g| g.request == request)
                .and_then(|g| g.tools.as_mut())
                .is_some_and(|tools| value.as_ref().is_some_and(|v| tools.register(v)))
            {
                return;
            }
        }
        "state" | "tracks" | "markers" | "players" | "queue" => {}
        _ => return,
    };
    send(&viewer, &request, &event, value.unwrap_or_default());
}

#[cfg(test)]
mod tests;
