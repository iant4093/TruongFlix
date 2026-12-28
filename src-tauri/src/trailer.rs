//! Resolves public trailer video/audio streams and relays only those URLs over loopback.
//! The banner plays both tracks on one HTML video timeline.

use reqwest::Client;
use serde::Serialize;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    process::Command,
    sync::{OnceCell, Semaphore},
};

const MAX_MEDIA: u64 = 256 * 1024 * 1024;
const FORMAT: &str = "bv[ext=mp4][vcodec^=avc1.][height<=1080][protocol=https]+ba[ext=m4a][acodec=mp4a.40.2][protocol=https]/b[ext=mp4][vcodec^=avc1.][acodec=mp4a.40.2][height<=1080][protocol=https]";
const PROGRESSIVE_FORMAT: &str =
    "b[ext=mp4][vcodec^=avc1.][acodec=mp4a.40.2][height<=1080][protocol=https]";
static PORT: OnceCell<u16> = OnceCell::const_new();
static CACHE: Mutex<Vec<Arc<Cached>>> = Mutex::new(Vec::new());
// Keep a slow banner lookup from blocking a different title, while coalescing
// duplicate extractions (including callers with different library identities).
static RESOLVE: Semaphore = Semaphore::const_new(2);
type Resolver = tokio::sync::Mutex<()>;
fn resolver_for(key: &str, progressive: bool) -> Arc<Resolver> {
    use std::{collections::HashMap, sync::Weak};
    type Resolvers = HashMap<(String, bool), Weak<Resolver>>;
    static ACTIVE: OnceLock<Mutex<Resolvers>> = OnceLock::new();
    let mut active = ACTIVE.get_or_init(Default::default).lock().unwrap();
    active.retain(|_, value| value.strong_count() > 0);
    let entry = active.entry((key.to_owned(), progressive)).or_default();
    entry.upgrade().unwrap_or_else(|| {
        let lock = Arc::new(Resolver::new(()));
        *entry = Arc::downgrade(&lock);
        lock
    })
}
static CLIENT: OnceLock<Client> = OnceLock::new();
static REQUESTS: Semaphore = Semaphore::const_new(12);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrailerSource {
    video_url: String,
    audio_url: Option<String>,
    video_codec: String,
    audio_codec: Option<String>,
    width: u64,
    height: u64,
}
#[derive(Clone)]
struct Track {
    url: String,
    mime: &'static str,
    user_agent: String,
    referrer: String,
}
struct Cached {
    key: String,
    progressive: bool,
    token: String,
    source: TrailerSource,
    video: Track,
    audio: Option<Track>,
    expires: Instant,
    refreshed: OnceCell<Option<Resolved>>,
}

fn valid_key(key: &str) -> bool {
    key.len() == 11
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn allowed_url(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| {
        u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.port().is_none_or(|p| p == 443)
            && u.host_str()
                .is_some_and(|h| h.ends_with(".googlevideo.com"))
    })
}
fn client() -> Result<Client, String> {
    if let Some(c) = CLIENT.get() {
        return Ok(c.clone());
    }
    let c = Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::custom(|a| {
            if a.previous().len() >= 4 || !allowed_url(a.url().as_str()) {
                a.stop()
            } else {
                a.follow()
            }
        }))
        .build()
        .map_err(|_| "Could not create trailer relay")?;
    let _ = CLIENT.set(c.clone());
    Ok(c)
}
// Locate only the installed runtime, never an executable on PATH. Linux keeps
// its Python libraries outside usr/lib so linuxdeploy doesn't repackage them
// as dependencies of the player. Both the AppImage and .deb have a usr/bin.
fn runtime_dir(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    let base = if cfg!(target_os = "linux") {
        dir.parent()?.join("libexec/TruongFlix")
    } else if cfg!(target_os = "macos") {
        dir.parent()?.join("Resources")
    } else {
        dir.to_path_buf()
    };
    Some(base.join("trailer-runtime"))
}

fn helper(name: &str) -> Result<PathBuf, String> {
    let executable = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| runtime_dir(&exe))
    {
        let path = dir.join(&executable);
        if path.is_file() {
            return Ok(path);
        }
    }
    #[cfg(debug_assertions)]
    {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("bin/trailer-runtime")
            .join(executable);
        if path.is_file() {
            return Ok(path);
        }
    }
    Err("The trailer helpers are missing. Reinstall TruongFlix to restore them.".into())
}
fn track(value: &Value, mime: &'static str) -> Result<Track, String> {
    let url = value["url"]
        .as_str()
        .filter(|u| allowed_url(u))
        .ok_or("No supported trailer stream was available")?;
    let header = |name: &str| {
        value["http_headers"][name]
            .as_str()
            .filter(|s| s.len() <= 1024 && !s.chars().any(char::is_control))
            .unwrap_or("")
            .to_string()
    };
    Ok(Track {
        url: url.into(),
        mime,
        user_agent: header("User-Agent"),
        referrer: header("Referer"),
    })
}
struct Resolved {
    video: Track,
    audio: Option<Track>,
    video_codec: String,
    audio_codec: Option<String>,
    width: u64,
    height: u64,
}

fn avc_codec(value: &Value) -> Option<&str> {
    let codec = value.as_str()?;
    let profile = codec.strip_prefix("avc1.")?;
    (profile.len() == 6 && profile.bytes().all(|b| b.is_ascii_hexdigit())).then_some(codec)
}

fn parse_source(data: &[u8], progressive: bool) -> Result<(Resolved, Option<Resolved>), String> {
    if data.len() > 8 * 1024 * 1024 {
        return Err("Trailer metadata exceeded its size limit".into());
    }
    let info: Value = serde_json::from_slice(data).map_err(|_| "Invalid trailer metadata")?;
    if info["is_live"].as_bool() == Some(true)
        || info["duration"]
            .as_f64()
            .is_none_or(|d| !(1.0..=900.0).contains(&d))
    {
        return Err("This source is not a short trailer".into());
    }
    match info["requested_formats"].as_array().map(Vec::as_slice) {
        None => Ok((parse_selection(&info, None)?, None)),
        Some([video, audio]) if !progressive => {
            let selection = parse_selection(video, Some(audio))?;
            let fallback = info["formats"].as_array().and_then(|formats| {
                // yt-dlp lists formats from least to most preferred.
                formats
                    .iter()
                    .rev()
                    .find_map(|format| parse_selection(format, None).ok())
            });
            Ok((selection, fallback))
        }
        _ => Err("Unexpected trailer track layout".into()),
    }
}

fn parse_selection(video: &Value, audio: Option<&Value>) -> Result<Resolved, String> {
    let video_codec = avc_codec(&video["vcodec"]).ok_or("Unsupported trailer video codec")?;
    if video["ext"] != "mp4" || video["protocol"] != "https" {
        return Err("No compatible HD trailer video was available".into());
    }
    let width = video["width"].as_u64().unwrap_or(0);
    let height = video["height"].as_u64().unwrap_or(0);
    if width == 0 || height == 0 || height > 1080 {
        return Err("Invalid trailer dimensions".into());
    }
    let audio = match audio {
        Some(audio)
            if video["acodec"] == "none"
                && audio["vcodec"] == "none"
                && audio["acodec"] == "mp4a.40.2"
                && audio["ext"] == "m4a"
                && audio["protocol"] == "https" =>
        {
            Some(track(audio, "audio/mp4")?)
        }
        None if video["acodec"] == "mp4a.40.2" => None,
        _ => return Err("No compatible trailer audio was available".into()),
    };
    Ok(Resolved {
        video: track(video, "video/mp4")?,
        audio_codec: audio.as_ref().map(|_| "mp4a.40.2".into()),
        audio,
        video_codec: video_codec.into(),
        width,
        height,
    })
}
async fn extract(key: &str, progressive: bool) -> Result<(Resolved, Option<Resolved>), String> {
    let mut command = Command::new(helper("yt-dlp")?);
    command.args([
        "--ignore-config",
        "--no-plugin-dirs",
        "--no-playlist",
        "--no-warnings",
        "--no-progress",
        "--no-cache-dir",
        "--socket-timeout",
        "10",
        "--retries",
        "1",
        "--extractor-retries",
        "1",
        "--skip-download",
        "--check-formats",
        "--dump-single-json",
        "--no-js-runtimes",
        "--js-runtimes",
        &format!("deno:{}", helper("deno")?.display()),
        "--extractor-args",
        "youtube-ejs:jitless=true",
        "--format",
        if progressive {
            PROGRESSIVE_FORMAT
        } else {
            FORMAT
        },
        &format!("https://www.youtube.com/watch?v={key}"),
    ]);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let (child, _tree) = crate::process::spawn_async(&mut command)
        .map_err(|_| "Could not start the trailer resolver")?;
    let output = tokio::time::timeout(Duration::from_secs(35), child.wait_with_output())
        .await
        .map_err(|_| "The trailer provider took too long to respond")?
        .map_err(|_| "Could not start the trailer resolver")?;
    if !output.status.success() {
        return Err("This trailer is unavailable from the video provider".into());
    }
    parse_source(&output.stdout, progressive)
}
fn cached(key: &str, progressive: bool) -> Option<TrailerSource> {
    CACHE
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find(|c| c.key == key && c.progressive == progressive && c.expires > Instant::now())
        .map(|c| c.source.clone())
}

fn mp4_box(bytes: &[u8]) -> Option<(&[u8], &[u8], &[u8])> {
    let size = u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
    Some((bytes.get(4..8)?, bytes.get(8..size)?, bytes.get(size..)?))
}

fn is_fragmented_mp4(bytes: &[u8]) -> bool {
    let Some((b"ftyp", _, mut remaining)) = mp4_box(bytes) else {
        return false;
    };
    while let Some((kind, mut payload, rest)) = mp4_box(remaining) {
        if kind == b"moov" {
            // MediaSource requires a movie extends box in the initialization segment.
            while let Some((child, _, rest)) = mp4_box(payload) {
                if child == b"mvex" {
                    return true;
                }
                payload = rest;
            }
            return false;
        }
        remaining = rest;
    }
    false
}

async fn verify_track(track: &Track, fragmented: bool) -> Result<(), String> {
    let (range, limit) = if fragmented {
        ("bytes=0-4095", 4096)
    } else {
        ("bytes=0-31", 32)
    };
    let mut response = fetch_track(track, Some(range), false)
        .await
        .map_err(|_| "Trailer media could not be reached")?;
    let mut prefix = Vec::with_capacity(limit);
    while prefix.len() < limit {
        let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Trailer media could not be read")?
        else {
            break;
        };
        prefix.extend(chunk.iter().take(limit - prefix.len()).copied());
    }
    if prefix.get(4..8) != Some(b"ftyp") {
        return Err("Invalid trailer media".into());
    }
    if fragmented && !is_fragmented_mp4(&prefix) {
        return Err("Trailer tracks are not compatible with MediaSource".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn trailer_resolve(
    key: String,
    refresh: Option<bool>,
    progressive: Option<bool>,
) -> Result<TrailerSource, String> {
    if !valid_key(&key) {
        return Err("Invalid trailer video ID".into());
    }
    let progressive = progressive.unwrap_or(false);
    if !refresh.unwrap_or(false) {
        if let Some(s) = cached(&key, progressive) {
            return Ok(s);
        }
    }
    let resolver = resolver_for(&key, progressive);
    let _guard = tokio::time::timeout(Duration::from_secs(40), resolver.lock())
        .await
        .map_err(|_| "Trailer resolver is busy")?;
    if !refresh.unwrap_or(false) {
        if let Some(s) = cached(&key, progressive) {
            return Ok(s);
        }
    }
    let _permit = tokio::time::timeout(Duration::from_secs(40), RESOLVE.acquire())
        .await
        .map_err(|_| "Trailer resolver is busy")?
        .map_err(|_| "Trailer resolver closed")?;
    let (mut selection, fallback) = extract(&key, progressive).await?;
    // Metadata can resolve before a CDN endpoint responds reliably. Verify the actual media,
    // not just extraction success, before handing a fresh source to WebKit/WebView2.
    if let Some(ref audio) = selection.audio {
        if let Err(error) = tokio::try_join!(
            verify_track(&selection.video, true),
            verify_track(audio, true)
        ) {
            selection = fallback.ok_or(error)?;
            verify_track(&selection.video, false).await?;
        }
    } else {
        verify_track(&selection.video, false).await?;
    }
    let Resolved {
        video,
        audio,
        video_codec,
        audio_codec,
        width,
        height,
    } = selection;
    let port = PORT.get_or_try_init(start_server).await?;
    let mut random = [0u8; 24];
    getrandom::getrandom(&mut random).map_err(|_| "Could not create trailer session")?;
    let token: String = random.iter().map(|b| format!("{b:02x}")).collect();
    let base = format!("http://127.0.0.1:{port}/media/{token}");
    let source = TrailerSource {
        video_url: format!("{base}/video"),
        audio_url: audio.as_ref().map(|_| format!("{base}/audio")),
        video_codec,
        audio_codec,
        width,
        height,
    };
    let mut cache = CACHE.lock().unwrap();
    cache.retain(|c| c.expires > Instant::now());
    if cache.len() >= 24 {
        cache.remove(0);
    }
    cache.push(Arc::new(Cached {
        key,
        progressive,
        token,
        source: source.clone(),
        video,
        audio,
        expires: Instant::now() + Duration::from_secs(1800),
        refreshed: OnceCell::new(),
    }));
    Ok(source)
}
async fn start_server() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| "Could not start the trailer relay")?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    tokio::spawn(async move {
        while let Ok((mut conn, _)) = listener.accept().await {
            tokio::spawn(async move {
                let Ok(_permit) = REQUESTS.try_acquire() else {
                    let _ = reply(&mut conn, 503).await;
                    return;
                };
                let _ = serve(&mut conn).await;
            });
        }
    });
    Ok(port)
}
const CORS: &str = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length\r\n";
async fn reply(conn: &mut TcpStream, status: u16) -> std::io::Result<()> {
    conn.write_all(
        format!("HTTP/1.1 {status} Error\r\n{CORS}Content-Length: 0\r\nConnection: close\r\n\r\n")
            .as_bytes(),
    )
    .await
}
fn valid_range(range: &str) -> bool {
    range
        .strip_prefix("bytes=")
        .and_then(|s| s.split_once('-'))
        .is_some_and(|(a, b)| {
            (!a.is_empty() || !b.is_empty())
                && a.bytes().chain(b.bytes()).all(|b| b.is_ascii_digit())
                && a.len() <= 20
                && b.len() <= 20
        })
}
impl Track {
    // Reacquiring a URL must not splice a different encoding into an existing
    // SourceBuffer. The resolver uses the same trailer ID. Check the format,
    // exact revision and byte length as well, never the temporary URL.
    fn revision(&self) -> Option<(u64, u64, u64)> {
        let url = reqwest::Url::parse(&self.url).ok()?;
        let field = |name: &str| {
            url.query_pairs()
                .find(|(key, _)| key == name)?
                .1
                .parse::<u64>()
                .ok()
                .filter(|value| *value > 0)
        };
        Some((field("itag")?, field("lmt")?, field("clen")?))
    }

    fn replacement<'a>(&self, source: &'a Option<Resolved>) -> Option<&'a Track> {
        let source = source.as_ref()?;
        let revision = self.revision()?;
        let next = if self.mime == "video/mp4" {
            &source.video
        } else {
            source.audio.as_ref()?
        };
        (next.mime == self.mime && next.revision() == Some(revision)).then_some(next)
    }
}

impl Cached {
    async fn refresh(&self) -> Option<Resolved> {
        let _permit = tokio::time::timeout(Duration::from_secs(8), RESOLVE.acquire())
            .await
            .ok()?
            .ok()?;
        extract(&self.key, self.progressive)
            .await
            .ok()
            .map(|(tracks, _)| tracks)
    }
}

// A provider can stop serving a temporary URL partway through a trailer.
// Refresh at most once per cached source, shared by both tracks, and resume
// the exact failed range before writing anything to the player's connection.
async fn fetch_cached_track(
    track: &Track,
    range: Option<&str>,
    head: bool,
    refreshed: &OnceCell<Option<Resolved>>,
    refresh: impl std::future::Future<Output = Option<Resolved>>,
) -> Result<reqwest::Response, u16> {
    if let Some(source) = refreshed.get() {
        return fetch_track(track.replacement(source).unwrap_or(track), range, head).await;
    }
    match fetch_track(track, range, head).await {
        Err(502) if !head && range.is_some() && track.revision().is_some() => {
            let source = refreshed.get_or_init(|| refresh).await;
            let next = track.replacement(source).ok_or(502u16)?;
            fetch_track(next, range, false).await
        }
        result => result,
    }
}

async fn relay(
    conn: &mut TcpStream,
    source: &Cached,
    track: &Track,
    range: Option<&str>,
    head: bool,
) -> std::io::Result<()> {
    let response =
        fetch_cached_track(track, range, head, &source.refreshed, source.refresh()).await;
    let mut response = match response {
        Ok(r) => r,
        Err(status) => return reply(conn, status).await,
    };
    let status = response.status().as_u16();
    if status != 200 && status != 206 {
        return reply(conn, if status == 416 { 416 } else { 502 }).await;
    }
    if response.content_length().is_some_and(|len| len > MAX_MEDIA) {
        return reply(conn, 413).await;
    }
    let mut header = format!("HTTP/1.1 {status} OK\r\nContent-Type: {}\r\nCache-Control: no-store\r\nAccept-Ranges: bytes\r\n{CORS}Connection: close\r\n", track.mime);
    for name in ["content-length", "content-range"] {
        if let Some(value) = response.headers().get(name).and_then(|v| v.to_str().ok()) {
            header.push_str(&format!("{name}: {value}\r\n"));
        }
    }
    header.push_str("\r\n");
    conn.write_all(header.as_bytes()).await?;
    if head {
        return Ok(());
    }
    let mut sent = 0u64;
    while let Some(chunk) = response.chunk().await.map_err(std::io::Error::other)? {
        sent += chunk.len() as u64;
        if sent > MAX_MEDIA {
            return Ok(());
        }
        conn.write_all(&chunk).await?;
    }
    Ok(())
}
async fn fetch_track(
    track: &Track,
    range: Option<&str>,
    head: bool,
) -> Result<reqwest::Response, u16> {
    let client = client().map_err(|_| 502u16)?;
    for attempt in 0..4 {
        let mut request = if head {
            client.head(&track.url)
        } else {
            client.get(&track.url)
        };
        request = request
            .header("Accept", "*/*")
            .header("Accept-Language", "en-us,en;q=0.5")
            .header("Sec-Fetch-Mode", "navigate")
            .header("Accept-Encoding", "identity");
        if !track.user_agent.is_empty() {
            request = request.header("User-Agent", &track.user_agent);
        }
        if !track.referrer.is_empty() {
            request = request.header("Referer", &track.referrer);
        }
        if let Some(r) = range {
            request = request.header("Range", r);
        }
        if let Ok(Ok(response)) = tokio::time::timeout(Duration::from_secs(8), request.send()).await
        {
            let status = response.status().as_u16();
            if status == 200 || status == 206 || status == 416 {
                return Ok(response);
            }
            if status != 403 && status < 500 {
                return Err(502);
            }
        }
        if attempt < 3 {
            tokio::time::sleep(Duration::from_millis([250, 750, 1500][attempt])).await;
        }
    }
    Err(502)
}
async fn serve(conn: &mut TcpStream) -> std::io::Result<()> {
    let mut request = Vec::new();
    let mut buf = [0; 1024];
    loop {
        let n = match tokio::time::timeout(Duration::from_secs(5), conn.read(&mut buf)).await {
            Ok(Ok(n)) if n > 0 => n,
            _ => return Ok(()),
        };
        request.extend_from_slice(&buf[..n]);
        if request.len() > 8192 {
            return reply(conn, 431).await;
        }
        if request.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let text = String::from_utf8_lossy(&request);
    let mut first = text.lines().next().unwrap_or_default().split_whitespace();
    let method = first.next().unwrap_or_default();
    let path = first.next().unwrap_or_default();
    if method == "OPTIONS" {
        return reply(conn, 204).await;
    }
    if method != "GET" && method != "HEAD" {
        return reply(conn, 405).await;
    }
    let range = text
        .lines()
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.eq_ignore_ascii_case("range"))
        .map(|(_, v)| v.trim());
    serve_track(
        conn,
        path.strip_prefix("/media/").unwrap_or_default(),
        range,
        method == "HEAD",
    )
    .await
}

pub(crate) async fn serve_web(
    conn: &mut TcpStream,
    path: &str,
    range: Option<&str>,
    head: bool,
) -> std::io::Result<()> {
    let Ok(_permit) = REQUESTS.try_acquire() else {
        return reply(conn, 503).await;
    };
    serve_track(conn, path, range, head).await
}

async fn serve_track(
    conn: &mut TcpStream,
    path: &str,
    range: Option<&str>,
    head: bool,
) -> std::io::Result<()> {
    let mut parts = path.split('/');
    let token = parts.next().unwrap_or_default();
    let kind = parts.next().unwrap_or_default();
    if token.len() != 48 || parts.next().is_some() {
        return reply(conn, 404).await;
    }
    let source = CACHE
        .lock()
        .unwrap()
        .iter()
        .find(|c| c.token == token && c.expires > Instant::now())
        .cloned();
    let Some(source) = source else {
        return reply(conn, 404).await;
    };
    let track = match kind {
        "video" => Some(&source.video),
        "audio" => source.audio.as_ref(),
        _ => None,
    };
    let Some(track) = track else {
        return reply(conn, 404).await;
    };
    if range.is_some_and(|r| !valid_range(r)) {
        return reply(conn, 416).await;
    }
    relay(conn, &source, track, range, head).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn locates_the_private_trailer_runtime_beside_the_installed_app() {
        let (exe, expected) = if cfg!(target_os = "linux") {
            (
                "AppDir/usr/bin/truongflix",
                "AppDir/usr/libexec/TruongFlix/trailer-runtime",
            )
        } else if cfg!(target_os = "macos") {
            (
                "Contents/MacOS/truongflix",
                "Contents/Resources/trailer-runtime",
            )
        } else {
            ("TruongFlix/truongflix.exe", "TruongFlix/trailer-runtime")
        };
        assert_eq!(
            runtime_dir(Path::new(exe)).as_deref(),
            Some(Path::new(expected))
        );
    }

    #[test]
    fn only_identical_trailer_requests_share_the_resolver() {
        use std::sync::Arc;
        let lock = resolver_for("abcdefghijk", false);
        assert!(Arc::ptr_eq(&lock, &resolver_for("abcdefghijk", false)));
        assert!(!Arc::ptr_eq(&lock, &resolver_for("abcdefghijk", true)));
        assert!(!Arc::ptr_eq(&lock, &resolver_for("12345678901", false)));
    }

    #[test]
    fn validates_video_keys_urls_and_ranges() {
        assert!(valid_key("84o1Q6fB20k"));
        for key in ["../settings", "abcdefghijk/more", "https://example.org"] {
            assert!(!valid_key(key));
        }
        assert!(allowed_url(
            "https://rr1.googlevideo.com/videoplayback?expire=123"
        ));
        for url in [
            "http://rr1.googlevideo.com/video",
            "https://googlevideo.com.evil.org/video",
            "https://127.0.0.1/video",
            "https://rr1.googlevideo.com:1234/video",
            "https://user@rr1.googlevideo.com/video",
        ] {
            assert!(!allowed_url(url));
        }
        for r in ["bytes=0-100", "bytes=100-", "bytes=-100"] {
            assert!(valid_range(r));
        }
        for r in ["bytes=-", "bytes=0-1,5-6", "bytes=0-1\r\nX: x", "bytes=a-b"] {
            assert!(!valid_range(r));
        }
    }
    #[test]
    fn requires_compatible_short_video_with_audio() {
        let info = serde_json::json!({"duration":120,"requested_formats":[
            {"url":"https://rr1.googlevideo.com/video","width":1920,"height":1080,"vcodec":"avc1.640028","acodec":"none","ext":"mp4","protocol":"https"},
            {"url":"https://rr1.googlevideo.com/audio","vcodec":"none","acodec":"mp4a.40.2","ext":"m4a","protocol":"https"}
        ], "formats":[
            {"url":"https://rr1.googlevideo.com/progressive","width":640,"height":360,"vcodec":"avc1.42001E","acodec":"mp4a.40.2","ext":"mp4","protocol":"https"},
            {"url":"https://rr1.googlevideo.com/video","width":1920,"height":1080,"vcodec":"avc1.640028","acodec":"none","ext":"mp4","protocol":"https"}
        ]});
        let (source, fallback) = parse_source(info.to_string().as_bytes(), false).unwrap();
        assert!(source.audio.is_some());
        assert_eq!(source.video_codec, "avc1.640028");
        assert_eq!(source.audio_codec.as_deref(), Some("mp4a.40.2"));
        assert_eq!((source.width, source.height), (1920, 1080));
        let fallback = fallback.unwrap();
        assert_eq!(fallback.height, 360);
        assert_eq!(
            fallback.video.url,
            "https://rr1.googlevideo.com/progressive"
        );
        assert!(fallback.audio.is_none());
        assert!(parse_source(info.to_string().as_bytes(), true).is_err());
        let mut bad = info.clone();
        bad["duration"] = serde_json::json!(7200);
        assert!(parse_source(bad.to_string().as_bytes(), false).is_err());
        let mut bad = info.clone();
        bad["requested_formats"][0]["url"] = serde_json::json!("https://localhost/secret");
        assert!(parse_source(bad.to_string().as_bytes(), false).is_err());
        let mut bad = info.clone();
        bad["requested_formats"].as_array_mut().unwrap().pop();
        assert!(parse_source(bad.to_string().as_bytes(), false).is_err());
        let mut bad = info.clone();
        bad["requested_formats"][0]["vcodec"] = serde_json::json!("avc1.640028;injected");
        assert!(parse_source(bad.to_string().as_bytes(), false).is_err());
        let mut bad = info;
        bad["requested_formats"][1]["acodec"] = serde_json::json!("opus");
        assert!(parse_source(bad.to_string().as_bytes(), false).is_err());
    }
    #[test]
    fn permits_only_combined_avc_and_aac_as_progressive_fallback() {
        let mut info = serde_json::json!({
            "duration":120,"url":"https://rr1.googlevideo.com/video","width":640,"height":360,
            "vcodec":"avc1.42001E","acodec":"mp4a.40.2","ext":"mp4","protocol":"https"
        });
        for progressive in [false, true] {
            let (source, _) = parse_source(info.to_string().as_bytes(), progressive).unwrap();
            assert!(source.audio.is_none());
            assert!(source.audio_codec.is_none());
            assert_eq!(source.video_codec, "avc1.42001E");
        }
        info["acodec"] = serde_json::json!("none");
        assert!(parse_source(info.to_string().as_bytes(), true).is_err());
    }
    #[test]
    fn verifies_the_mp4_initialization_segment_supports_fragmentation() {
        let fragmented = b"\0\0\0\x08ftyp\0\0\0\x08free\0\0\0\x18moov\0\0\0\x08mvhd\0\0\0\x08mvex";
        assert!(is_fragmented_mp4(fragmented));
        assert!(!is_fragmented_mp4(&fragmented[..fragmented.len() - 1]));
        assert!(!is_fragmented_mp4(
            b"\0\0\0\x08ftyp\0\0\0\x10moov\0\0\0\x08mvhd"
        ));
    }
    #[tokio::test]
    async fn relay_server_requires_an_active_token() {
        assert!(trailer_resolve("../settings".into(), None, None)
            .await
            .is_err());
        let port = start_server().await.unwrap();
        let client = Client::new();
        for path in [
            "/",
            "/api/library",
            "/media/invalid/video",
            "/media/000000000000000000000000000000000000000000000000/video",
        ] {
            assert_eq!(
                client
                    .get(format!("http://127.0.0.1:{port}{path}"))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                404
            );
        }
        assert_eq!(
            client
                .post(format!("http://127.0.0.1:{port}/"))
                .send()
                .await
                .unwrap()
                .status(),
            405
        );
    }
    #[tokio::test]
    async fn relay_preserves_byte_ranges_and_does_not_expose_source_urls() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = origin.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            let (mut conn, _) = origin.accept().await.unwrap();
            let mut buf = [0; 4096];
            let n = conn.read(&mut buf).await.unwrap();
            let request = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            assert!(request.contains("range: bytes=2-4\r\n"));
            conn.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 2-4/5\r\nConnection: close\r\n\r\ndeo").await.unwrap();
        });
        let token = "ffffffffffffffffffffffffffffffffffffffffffffffff";
        CACHE.lock().unwrap().push(Arc::new(Cached {
            refreshed: OnceCell::new(),
            key: "fixture".into(),
            progressive: false,
            token: token.into(),
            expires: Instant::now() + Duration::from_secs(30),
            source: TrailerSource {
                video_url: String::new(),
                audio_url: None,
                video_codec: "avc1.640028".into(),
                audio_codec: None,
                width: 1920,
                height: 1080,
            },
            video: Track {
                url: format!("http://{addr}/private-source"),
                mime: "video/mp4",
                user_agent: String::new(),
                referrer: String::new(),
            },
            audio: None,
        }));
        assert!(cached("fixture", false).is_some());
        assert!(cached("fixture", true).is_none());
        let port = start_server().await.unwrap();
        let url = format!("http://127.0.0.1:{port}/media/{token}/video");
        let response = Client::new()
            .get(&url)
            .header("Range", "bytes=2-4")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.headers()["content-range"], "bytes 2-4/5");
        assert_eq!(response.headers()["access-control-allow-origin"], "*");
        assert!(response.headers().get("location").is_none());
        assert_eq!(response.text().await.unwrap(), "deo");
        upstream.await.unwrap();
        CACHE.lock().unwrap().retain(|c| c.token != token);
        assert_eq!(Client::new().get(url).send().await.unwrap().status(), 404);
    }
    fn fixture_track(url: &str, mime: &'static str) -> Track {
        Track {
            url: url.into(),
            mime,
            user_agent: String::new(),
            referrer: String::new(),
        }
    }

    #[test]
    fn a_refreshed_trailer_cannot_mix_encodings_or_revisions() {
        let original = fixture_track("https://a.test/?itag=136&lmt=123&clen=500", "video/mp4");
        let mut new = Some(Resolved {
            video: fixture_track("https://b.test/?clen=500&itag=136&lmt=123", "video/mp4"),
            audio: None,
            video_codec: "avc1.640028".into(),
            audio_codec: None,
            width: 1280,
            height: 720,
        });
        assert!(original.replacement(&new).is_some());
        for query in [
            "clen=500&itag=137&lmt=123",
            "clen=500&itag=136&lmt=124",
            "clen=501&itag=136&lmt=123",
            "clen=500&itag=136",
            "clen=500&itag=136&lmt=",
        ] {
            new.as_mut().unwrap().video.url = format!("https://b.test/?{query}");
            assert!(original.replacement(&new).is_none());
        }
        assert!(original.replacement(&None).is_none());
    }

    #[tokio::test]
    async fn one_refresh_resumes_the_exact_range_and_covers_both_tracks() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = origin.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            for (path, status) in [("old", 410), ("audio", 206), ("video", 206), ("audio", 410)] {
                let (mut conn, _) = origin.accept().await.unwrap();
                let mut buf = [0; 4096];
                let n = conn.read(&mut buf).await.unwrap();
                let request = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                assert!(request.starts_with(&format!("get /{path}?")));
                assert!(request.contains("range: bytes=2-4\r\n"));
                conn.write_all(format!("HTTP/1.1 {status} Test\r\nContent-Length: 3\r\nContent-Range: bytes 2-4/5\r\nConnection: close\r\n\r\ndeo").as_bytes()).await.unwrap();
            }
        });
        let track = |path: &str, mime: &'static str| {
            fixture_track(
                &format!("http://{addr}/{path}?itag=140&lmt=123&clen=5"),
                mime,
            )
        };
        let audio = track("old", "audio/mp4");
        let video = track("old", "video/mp4");
        let once = OnceCell::new();
        let refresh = async {
            Some(Resolved {
                video: track("video", "video/mp4"),
                audio: Some(track("audio", "audio/mp4")),
                video_codec: "avc1.640028".into(),
                audio_codec: Some("mp4a.40.2".into()),
                width: 1280,
                height: 720,
            })
        };
        let range = Some("bytes=2-4");
        let response = fetch_cached_track(&audio, range, false, &once, refresh)
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.text().await.unwrap(), "deo");
        let unexpected = || async { panic!("must not refresh twice") };
        let response = fetch_cached_track(&video, range, false, &once, unexpected())
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(
            fetch_cached_track(&audio, range, false, &once, unexpected())
                .await
                .unwrap_err(),
            502
        );
        upstream.await.unwrap();
    }

    #[tokio::test]
    async fn retries_a_temporary_provider_failure_before_failing_the_video() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = origin.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            for status in [503, 206] {
                let (mut conn, _) = origin.accept().await.unwrap();
                let mut request = [0; 1024];
                let _ = conn.read(&mut request).await.unwrap();
                conn.write_all(
                    format!(
                        "HTTP/1.1 {status} Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            }
        });
        let track = Track {
            url: format!("http://{addr}/video"),
            mime: "video/mp4",
            user_agent: String::new(),
            referrer: String::new(),
        };
        assert_eq!(
            fetch_track(&track, Some("bytes=0-31"), false)
                .await
                .unwrap()
                .status(),
            206
        );
        upstream.await.unwrap();
    }
}
