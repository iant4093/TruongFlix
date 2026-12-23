//! A server page can request playback of its own opaque stream tokens only.
//! No remote origin gets Tauri IPC, file access or arbitrary player commands.
use super::*;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::Emitter;
use tokio::{io::AsyncWriteExt, net::TcpStream};

pub(super) const PLAY: &str = "/_truongflix/watch";
pub(super) const CONTROL: &str = "/_truongflix/control";
pub(super) const QUEUE: &str = "/_truongflix/queue";
pub(super) const PLAYERS: &str = "/_truongflix/players";
pub(super) const MARKERS: &str = "/_truongflix/markers";
pub(super) const STOP: &str = "/_truongflix/stop";

#[derive(Deserialize, Serialize, Clone)]
pub(crate) struct Marker {
    kind: String,
    start: f64,
    end: f64,
}

#[derive(Deserialize, Serialize, Clone)]
pub(crate) struct Movie {
    request: String,
    #[serde(skip_serializing)]
    token: String,
    title: String,
    subtitle: Option<String>,
    next: Option<String>,
    start: f64,
    speed: f64,
    #[serde(rename = "subStyle", skip_serializing_if = "Option::is_none")]
    sub_style: Option<truongflix_server::models::RemoteSubStyle>,
    aid: Option<u32>,
    sid: u32,
    skip: bool,
    #[serde(default)]
    edit: bool,
    #[serde(default)]
    players: bool,
    segments: Vec<Marker>,
    #[serde(skip_deserializing)]
    path: String,
    sidecars: Vec<String>,
}

struct Grant {
    request: String,
    origin: Url,
    local: String,
    files: Vec<String>,
    client: reqwest::Client,
    closed: tokio::sync::watch::Sender<bool>,
}
static GRANT: Mutex<Option<Grant>> = Mutex::new(None);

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
    let hex = |s: &str| s.bytes().all(|b| b.is_ascii_hexdigit());
    if request.request.len() != 32
        || !hex(&request.request)
        || ![32, 40].contains(&request.token.len())
        || !hex(&request.token)
        || request.start < 0.
        || request.start > 604800.
        || !(0.25..=4.).contains(&request.speed)
        || request.segments.len() > 16
        || request.segments.iter().any(|s| {
            !matches!(s.kind.as_str(), "intro" | "credits" | "recap")
                || s.start < 0.
                || s.end <= s.start
                || s.end > 604800.
        })
        || request.sidecars.len() > 16
        || request.sidecars.iter().any(|v| !valid_track(v))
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

pub(super) fn navigate(app: &AppHandle, home: &Url, url: &Url) {
    let Some((_, data)) = url.query_pairs().find(|(key, _)| key == "data") else {
        return;
    };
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
                    .is_some_and(|g| g.request == cmd.request)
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
                    .is_some_and(|g| g.request == page.request)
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
                .is_some_and(|g| g.request == reply.request)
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
                .is_some_and(|g| g.request == reply.request)
            {
                let _ = app.emit_to("main", "server-markers", reply);
            }
        }
        return;
    }
    if url.path() == STOP {
        if GRANT
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|g| g.request == data)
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
    let app = app.clone();
    let origin = home.join(&format!("/stream/{}/", movie.token)).unwrap();
    tauri::async_runtime::spawn(async move {
        let Some(viewer) = app.get_webview_window(LABEL) else {
            return;
        };
        let reject = || send(&viewer, &movie.request, "failed", serde_json::Value::Null);
        let Ok(port) = crate::stream::ensure_server(0).await else {
            return reject();
        };
        let Ok(client) = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
        else {
            return reject();
        };
        let local = format!(
            "http://127.0.0.1:{port}/_play/{}/",
            crate::stream::random_token()
        );
        let (closed, _) = tokio::sync::watch::channel(false);
        let grant = Grant {
            request: movie.request.clone(),
            origin,
            local: local.clone(),
            files: movie.sidecars.clone(),
            client,
            closed,
        };
        movie.path = format!("{local}file");
        {
            let mut lock = GRANT.lock().unwrap();
            if lock.is_some() || crate::player::active() {
                drop(lock);
                return reject();
            }
            *lock = Some(grant);
        }
        if app.emit_to("main", "server-video", &movie).is_err() {
            end(&movie.request);
            reject();
        }
    });
}

pub(crate) fn video_open() -> bool {
    GRANT.lock().unwrap().is_some()
}

pub(crate) fn tracks(path: &str) -> Vec<String> {
    GRANT
        .lock()
        .unwrap()
        .as_ref()
        .filter(|g| path.strip_prefix(&g.local) == Some("file"))
        .map(|g| g.files.iter().map(|f| format!("{}{f}", g.local)).collect())
        .unwrap_or_default()
}

fn end(request: &str) {
    let mut lock = GRANT.lock().unwrap();
    if lock.as_ref().is_some_and(|g| g.request == request) {
        if let Some(grant) = lock.take() {
            let _ = grant.closed.send(true);
        }
    }
}

pub(super) fn destroyed(app: &AppHandle) {
    if let Some(grant) = GRANT.lock().unwrap().take() {
        let _ = grant.closed.send(true);
        let _ = app.emit_to("main", "server-video-stop", grant.request);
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
        || !GRANT
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|g| g.request == request)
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
        "state" | "tracks" | "markers" | "players" | "queue" => {}
        _ => return,
    };
    send(&viewer, &request, &event, value.unwrap_or_default());
}

/// Forward byte ranges only. No redirection, credential forwarding or host supplied by mpv.
pub(crate) async fn serve(
    conn: &mut TcpStream,
    path: &str,
    head: bool,
    range: Option<&str>,
) -> std::io::Result<()> {
    let asset = GRANT.lock().unwrap().as_ref().and_then(|g| {
        let (_, prefix) = g.local.split_once("/_play/")?;
        let file = path.strip_prefix(prefix)?;
        if file != "file" && !g.files.iter().any(|v| v == file) {
            return None;
        }
        Some((
            g.client.clone(),
            g.origin.join(file).ok()?,
            g.closed.subscribe(),
        ))
    });
    let Some((client, source, mut closed)) = asset else {
        return conn
            .write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
            .await;
    };
    let run = async {
        let mut request = if head {
            client.head(source)
        } else {
            client.get(source)
        };
        if let Some(r) = range.filter(|v| v.len() < 100 && v.starts_with("bytes=")) {
            request = request.header("Range", r);
        }
        let mut res = match request.send().await {
            Ok(r) if matches!(r.status().as_u16(), 200 | 206 | 416) => r,
            _ => {
                return conn
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                    .await
            }
        };
        let mut headers = format!(
            "HTTP/1.1 {}\r\nCache-Control: no-store\r\nConnection: close\r\n",
            res.status()
        );
        for key in [
            "content-length",
            "content-range",
            "accept-ranges",
            "content-type",
        ] {
            if let Some(v) = res.headers().get(key).and_then(|s| s.to_str().ok()) {
                headers += &format!("{key}: {v}\r\n");
            }
        }
        headers += "\r\n";
        conn.write_all(headers.as_bytes()).await?;
        if !head {
            while let Some(bytes) = res.chunk().await.map_err(std::io::Error::other)? {
                conn.write_all(&bytes).await?;
            }
        }
        Ok(())
    };
    tokio::select! {result=run=>result,_=closed.changed()=>Ok(())}
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_handoff_allows_only_a_token_and_known_text_tracks() {
        let mut data = serde_json::json!({"token":"f".repeat(40),"request":"4".repeat(32),"title":"Example","subtitle":null,
            "start":3.5,"speed":1,"aid":1,"sid":0,"next":null,"skip":true,"segments":[],"sidecars":["sub-1.srt"],"path":"file:///etc/passwd"});
        let movie = decode(&data.to_string()).unwrap();
        assert_eq!(movie.path, "");
        assert!(serde_json::to_value(movie).unwrap().get("token").is_none());
        let style = serde_json::json!({"size":"large","background":"solid"});
        data["subStyle"] = style.clone();
        data["subStyle"]["font"] = serde_json::json!("/private/font");
        let movie = decode(&data.to_string()).unwrap();
        assert_eq!(serde_json::to_value(movie).unwrap()["subStyle"], style);
        for field in ["size", "background"] {
            data["subStyle"] = style.clone();
            data["subStyle"][field] = serde_json::json!("invalid");
            assert!(decode(&data.to_string()).is_none());
        }
        data["subStyle"] = style;
        for name in [
            "../../host",
            "sub-1.exe",
            "sub-0.srt?a",
            "https://site",
            "sub-.ass",
        ] {
            data["sidecars"] = serde_json::json!([name]);
            assert!(decode(&data.to_string()).is_none());
        }
        data["sidecars"] = serde_json::json!([]);
        data["token"] = serde_json::json!("../".repeat(12));
        assert!(decode(&data.to_string()).is_none());
    }
}
