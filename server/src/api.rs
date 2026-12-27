use crate::*;
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{ConnectInfo, Request, State},
    response::{IntoResponse, Response},
    Router,
};
use http::{header, HeaderMap, HeaderValue};
use std::{
    io::{Read, Seek, SeekFrom},
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{mpsc, Semaphore},
};

pub(crate) fn env_options(config: Option<&Path>) -> Result {
    // Read an explicit settings file independently of the launching user's
    // environment. The same allowlist and validation apply to both modes.
    let mut settings = match config {
        Some(path) => {
            let raw = std::fs::read_to_string(path)
                .map_err(|_| Error::bad("Cannot read server settings."))?;
            let value: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
                .map_err(|_| Error::bad("Invalid server settings JSON."))?;
            let Value::Object(settings) = value else {
                return Err(Error::bad("Expected a JSON object of server settings."));
            };
            for (key, value) in &settings {
                let valid = match key.as_str() {
                    "TF_PROFILES" => value.is_array() || value.is_string(),
                    "TF_PORT" | "TF_RESERVE_BYTES" | "TF_BACKUP_HOURS" => {
                        value.is_u64() || value.is_string()
                    }
                    "TF_APPROVALS" | "TF_DISCOVERY" | "TF_DETECT_INTROS" => {
                        value.is_boolean() || value.is_string()
                    }
                    _ => value.is_string(),
                };
                if !valid {
                    return Err(Error::bad(
                        "Invalid server setting. Use strings for codes, PINs and paths.",
                    ));
                }
            }
            Some(settings)
        }
        None => {
            #[cfg(feature = "test-fixture")]
            if let Ok(value) = std::env::var("TF_TEST_OPTIONS") {
                return Ok(serde_json::from_str(&value)?);
            }
            None
        }
    };
    let mut env = |key: &str| match settings.as_mut() {
        Some(entries) => entries.remove(key).map(|value| match value {
            Value::String(s) => s,
            _ => value.to_string(),
        }),
        None => std::env::var(key).ok(),
    };
    let mut options = json!({});
    for (option, key) in [
        ("media", "TF_MEDIA"),
        ("data", "TF_DATA"),
        ("backupDir", "TF_BACKUP_DIR"),
        ("host", "TF_HOST"),
        ("name", "TF_NAME"),
        ("code", "TF_CODE"),
        ("tmdbKey", "TF_TMDB_KEY"),
        ("omdbKey", "TF_OMDB_KEY"),
        ("source", "TF_SOURCE"),
        ("sourceToken", "TF_SOURCE_TOKEN"),
        ("subtitleKey", "TF_OPENSUBTITLES_KEY"),
        ("subtitleUser", "TF_OPENSUBTITLES_USER"),
        ("subtitlePassword", "TF_OPENSUBTITLES_PASSWORD"),
    ] {
        if let Some(value) = env(key) {
            options[option] = json!(value);
        }
    }
    if let Some(port) = env("TF_PORT") {
        options["port"] = json!(port
            .parse::<u16>()
            .map_err(|_| Error::bad("Invalid TF_PORT"))?);
    }
    if let Some(hours) = env("TF_BACKUP_HOURS") {
        let hours = hours
            .parse::<u32>()
            .ok()
            .filter(|n| *n <= 8760)
            .ok_or_else(|| Error::bad("TF_BACKUP_HOURS must be 0 to 8760."))?;
        options["backupHours"] = json!(hours);
        require(
            hours == 0 || options["backupDir"].is_string(),
            400,
            "Choose TF_BACKUP_DIR for scheduled backups.",
        )?;
    }
    if let Some(dir) = options["backupDir"].as_str() {
        require(
            Path::new(dir).is_absolute(),
            400,
            "Choose an absolute TF_BACKUP_DIR.",
        )?;
    }
    if let Some(bytes) = env("TF_RESERVE_BYTES") {
        options["reserveBytes"] = json!(bytes
            .parse::<u64>()
            .map_err(|_| Error::bad("TF_RESERVE_BYTES must be a nonnegative number of bytes."))?);
    }
    let mut owner = json!({"name":"Home"});
    if let Some(pin) = env("TF_ADMIN_PIN") {
        owner["pin"] = json!(pin);
    }
    options["profiles"] = match env("TF_PROFILES") {
        Some(value) => {
            serde_json::from_str(&value).map_err(|_| Error::bad("Invalid TF_PROFILES JSON"))?
        }
        None => json!([owner]),
    };
    if let Some(value) = env("TF_APPROVALS") {
        options["approvals"] = json!(value == "true");
    }
    if let Some(value) = env("TF_DETECT_INTROS") {
        options["detectIntros"] = json!(value != "false");
    }
    if let Some(value) = env("TF_DISCOVERY") {
        options["discovery"] = json!(!matches!(
            value.trim().to_lowercase().as_str(),
            "false" | "0" | "off"
        ));
    }
    if settings.is_some_and(|remaining| !remaining.is_empty()) {
        return Err(Error::bad(
            "Unknown server setting. Use the documented TF_ names.",
        ));
    }
    Ok(options)
}

fn dist_dir() -> PathBuf {
    if let Some(path) = std::env::var_os("TF_DIST") {
        return PathBuf::from(path);
    }
    let mut dir = std::env::current_exe().unwrap_or_default();
    dir.pop();
    for prefix in [
        dir.clone(),
        dir.join(".."),
        dir.join("../../.."),
        PathBuf::new(),
    ] {
        let dist = prefix.join("dist");
        if dist.join("remote.html").is_file() {
            return dist;
        }
    }
    dir.join("dist")
}

pub fn run(
    config: Option<&Path>,
    ready: impl FnOnce(),
    shutdown: impl std::future::Future<Output = ()>,
) -> Result<()> {
    let options = env_options(config)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(serve(options, ready, shutdown));
    runtime.shutdown_timeout(Duration::from_secs(3));
    result
}

#[derive(Clone)]
struct Server {
    host: Host,
    dist: Arc<PathBuf>,
    permits: Arc<Semaphore>,
}

#[derive(Default)]
struct Lan {
    address: Option<SocketAddr>,
    listener: Option<tokio::task::JoinHandle<()>>,
}

impl Lan {
    async fn stop(&mut self) {
        if let Some(handle) = self.listener.take() {
            handle.abort();
            let _ = handle.await;
        }
        self.address = None;
    }

    async fn refresh(&mut self, port: u16, app: &Router, candidate: Option<Ipv4Addr>) -> bool {
        let next = candidate.map(|ip| SocketAddr::from((ip, port)));
        if self.address == next && !self.listener.as_ref().is_some_and(|h| h.is_finished()) {
            return false;
        }
        let previous = self.address;
        self.stop().await;
        if let Some(address) = next {
            match TcpListener::bind(address).await {
                Ok(socket) => {
                    let routes = app
                        .clone()
                        .into_make_service_with_connect_info::<SocketAddr>();
                    self.listener = Some(tokio::spawn(async move {
                        if let Err(e) = axum::serve(socket, routes).await {
                            eprintln!("LAN listener stopped: {e}");
                        }
                    }));
                    self.address = Some(address);
                    println!("Open http://{address} on your home network.");
                }
                Err(e) => eprintln!("Could not bind {address}: {e}. Retrying automatically."),
            }
        }
        previous != self.address
    }
}

#[cfg(test)]
#[tokio::test]
async fn automatic_listener_retries_and_releases_the_port() {
    let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = occupied.local_addr().unwrap();
    let mut lan = Lan::default();
    let app = Router::new();
    let ip = Some(Ipv4Addr::LOCALHOST);
    assert!(!lan.refresh(addr.port(), &app, ip).await);
    drop(occupied);
    assert!(lan.refresh(addr.port(), &app, ip).await);
    assert!(!lan.refresh(addr.port(), &app, ip).await);
    assert!(lan.refresh(addr.port(), &app, None).await);
    TcpListener::bind(addr).await.unwrap();
}

async fn serve(
    options: Value,
    ready: impl FnOnce(),
    shutdown: impl std::future::Future<Output = ()>,
) -> Result<()> {
    let binding = options["host"].as_str().unwrap_or("127.0.0.1");
    let automatic = binding.eq_ignore_ascii_case("auto");
    // Always keep localhost available in automatic mode, even before Wi-Fi comes up.
    let binding = if automatic { "127.0.0.1" } else { binding };
    let port = u16::try_from(options["port"].as_u64().unwrap_or(8732))
        .map_err(|_| Error::bad("Invalid port"))?;
    let socket = TcpListener::bind((binding, port))
        .await
        .map_err(|e| Error::bad(format!("Could not bind {binding}:{port}: {e}")))?;
    let address = socket.local_addr()?;
    let minutes = options["scanMinutes"]
        .as_u64()
        .filter(|&m| m > 0)
        .unwrap_or(30);
    let h = blocking(move || Host::open(options, address.port())).await?;
    let advertise = |address: SocketAddr| {
        let host = h.clone();
        async move {
            if !host.settings().discovery {
                return (None, None);
            }
            // Use the persistent library ID, independent of the editable display
            // name. mDNS and native discovery can each work without the other.
            let info = host.public_info();
            let browser = info["id"]
                .as_str()
                .and_then(|id| discovery::BrowserAdvertisement::start(address, id));
            if let Some(entry) = &browser {
                println!(
                    "Local network name: http://{}:{}",
                    entry.host,
                    address.port()
                );
            }
            let nearby = match discovery::advertise(address.ip(), false, move || {
                host.settings()
                    .discovery
                    .then(|| host.public_info().to_string().into_bytes())
            })
            .await
            {
                Ok(handle) => Some(handle),
                Err(_) => {
                    eprintln!("LAN discovery unavailable. Connect using the server address.");
                    None
                }
            };
            (nearby, browser)
        }
    };
    let mut changes = h.configuration.observe_discovery();

    let periodic = |interval: u64, immediate: bool, task: fn(&Host)| {
        let host = h.clone();
        tokio::spawn(async move {
            let mut first = immediate;
            loop {
                if !first {
                    tokio::time::sleep(Duration::from_secs(interval)).await;
                }
                first = false;
                if host.stopped() {
                    break;
                }
                let host = host.clone();
                if tokio::task::spawn_blocking(move || task(&host))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        })
    };
    let backups = h.options["backupDir"].is_string().then(|| {
        periodic(900, true, |h| {
            if let Err(e) = backup::scheduled(h) {
                eprintln!("Scheduled backup failed. Retrying in 15 minutes. {e}");
            }
        })
    });
    let cleanup = periodic(3600, false, |h| {
        let _ = h.clean_scratch();
        source::sweep(h);
    });
    let sweep = periodic(30, false, Host::sweep);
    let scans = periodic(60 * minutes.min(525600), false, |h| {
        if h.settings().auto_scan {
            if let Err(e) = h.scan() {
                eprintln!("Library scan failed: {e}")
            }
        }
    });
    let state = Server {
        host: h.clone(),
        dist: Arc::new(dist_dir()),
        permits: Arc::new(Semaphore::new(128)),
    };
    let app = Router::new().fallback(handle).with_state(state);
    println!("TruongFlix listening on port {}", address.port());
    if !address.ip().is_unspecified() {
        println!("Open http://{address} in a browser.");
    }
    let mut lan = Lan::default();
    let mut refresh = tokio::time::interval(Duration::from_secs(10));
    refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    if automatic {
        refresh.tick().await;
        lan.refresh(address.port(), &app, discovery::automatic_address())
            .await;
    }
    let (mut discovery, mut browser) = advertise(lan.address.unwrap_or(address)).await;
    let service = axum::serve(
        socket,
        app.clone()
            .into_make_service_with_connect_info::<SocketAddr>(),
    );
    let run = async { service.await };
    ready();
    tokio::pin!(run, shutdown);
    loop {
        tokio::select! {
            _=&mut shutdown=>break,
            result=&mut run=>{
                if let Err(e)=result {eprintln!("HTTP listener stopped: {e}");}
                break;
            }
            _=changes.changed()=>{}
            _=refresh.tick(), if automatic => {
                if !lan.refresh(address.port(), &app, discovery::automatic_address()).await {
                    continue;
                }
            }
        }
        if let Some(handle) = discovery.take() {
            handle.abort();
            let _ = handle.await;
        }
        drop(browser.take());
        (discovery, browser) = advertise(lan.address.unwrap_or(address)).await;
    }
    lan.stop().await;
    if let Some(job) = backups {
        job.abort();
    }
    cleanup.abort();
    drop(browser);
    sweep.abort();
    scans.abort();
    if let Some(handle) = discovery {
        handle.abort();
    }
    blocking(move || {
        h.close();
        Ok(())
    })
    .await
}
async fn blocking<T: Send + 'static>(
    run: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(run)
        .await
        .map_err(|_| Error::status(500))?
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        if self.status == 500 {
            eprintln!("Request failed: {self}");
        }
        let status = http::StatusCode::from_u16(self.status)
            .unwrap_or(http::StatusCode::INTERNAL_SERVER_ERROR);
        (status, axum::Json(json!({"error":self.message}))).into_response()
    }
}
async fn handle(
    State(s): State<Server>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    let mut response = match s.permits.clone().try_acquire_owned() {
        Ok(_permit) => respond(s, peer, request)
            .await
            .unwrap_or_else(Error::into_response),
        Err(_) => Error::status(503).into_response(),
    };
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

async fn respond(server: Server, peer: SocketAddr, req: Request) -> Result<Response> {
    let (parts, raw) = req.into_parts();
    let method = parts.method.as_str().to_owned();
    let Some(path) = parts.uri.path().strip_prefix("/api/") else {
        require(
            matches!(method.as_str(), "GET" | "HEAD"),
            405,
            "Invalid method",
        )?;
        let path = parts.uri.path().to_owned();
        return blocking(move || {
            let data = resource(&server, &path, &parts.headers, &method)?;
            media(&server.host, &path, data, &parts.headers, method == "HEAD")
        })
        .await;
    };
    let path = format!("/{path}");
    let header = |name: &str| {
        parts
            .headers
            .get(name)
            .and_then(|h| h.to_str().ok())
            .unwrap_or_default()
    };
    if parts.headers.contains_key("origin") {
        let origin = url::Url::parse(header("origin")).map_err(|_| Error::status(403))?;
        let authority = &origin[url::Position::BeforeHost..url::Position::AfterPort];
        require(
            matches!(origin.scheme(), "http" | "https")
                && !authority.is_empty()
                && authority.eq_ignore_ascii_case(header("host")),
            403,
            "Open TruongFlix from its own address.",
        )?;
    }
    require(
        matches!(method.as_str(), "POST" | "GET"),
        405,
        "Invalid method",
    )?;
    let h = server.host;
    if path == "/server/info" {
        require(method == "GET", 405, "Invalid method")?;
        return Ok(axum::Json(h.public_info()).into_response());
    }
    let body = if method == "POST" {
        check(
            header("content-type")
                .split(';')
                .next()
                .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json")),
        )?;
        let limit = protocol::body_limit(&path);
        let bytes = tokio::time::timeout(Duration::from_secs(20), to_bytes(raw, limit))
            .await
            .map_err(|_| Error::status(408))?
            .map_err(|_| Error::status(413))?;
        let value: Value = serde_json::from_slice(&bytes)?;
        check(value.is_object())?;
        value
    } else {
        json!({})
    };
    let query = Value::Object(
        url::form_urlencoded::parse(parts.uri.query().unwrap_or_default().as_bytes())
            .map(|(k, v)| (k.into_owned(), Value::String(v.into_owned())))
            .collect(),
    );
    let token = header("x-tf-token").to_string();
    let agent = header("user-agent").to_string();
    let value = blocking({
        let h = h.clone();
        move || {
            if matches!(
                path.as_str(),
                "/login" | "/pair/start" | "/pair/status" | "/pair/cancel"
            ) && method == "POST"
            {
                return auth::login(&h, &path, &peer.ip().to_string(), &body, &agent);
            }
            let (session, device) = h.auth.lock().session(&h.db, &token)?;
            if path == "/logout" && method == "POST" {
                return auth::logout(&h, &session);
            }
            let result = router::handle(&h, &method, &path, query, body, session.clone(), device)?;
            require(h.active(&session), 401, "Sign in again.")?;
            Ok(result)
        }
    })
    .await?;
    let bytes = serde_json::to_vec(&value)?;
    h.traffic.fetch_add(bytes.len() as u64, Ordering::Relaxed);
    Ok(([(header::CONTENT_TYPE, "application/json")], bytes).into_response())
}

fn resource(server: &Server, path: &str, headers: &HeaderMap, method: &str) -> Result<Resource> {
    let h = &server.host;
    let dist = &*server.dist;
    if matches!(path, "/" | "/remote.html" | "/offline") {
        let html = std::fs::read_to_string(dist.join("remote.html"))?.replacen(
            "<html ",
            "<html data-standalone=\"true\" ",
            1,
        );
        return Ok(Resource::Bytes(
            html.into_bytes(),
            "text/html;charset=utf-8".into(),
        ));
    }
    if matches!(
        path,
        "/favicon.svg"
            | "/offline-worker.js"
            | "/manifest.webmanifest"
            | "/apple-touch-icon.png"
            | "/icon-192.png"
            | "/icon-512.png"
            | "/icon-maskable.png"
    ) || path.strip_prefix("/assets/").is_some_and(|name| {
        name.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            && matches!(
                name.rsplit_once('.').map(|(_, ext)| ext),
                Some("js" | "css" | "woff2" | "png" | "webp" | "jpg" | "svg" | "jpeg")
            )
    }) {
        return Ok(Resource::File(dist.join(&path[1..])));
    }
    if path.starts_with("/stream/") {
        static MEDIA: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"^/stream/[a-f0-9]+/(?:[a-f0-9]+/)?(file|index\.m3u8|[0-9]+\.ts|sub-[0-9]+\.(?:srt|vtt|ass|ssa))$").unwrap()
        });
        require(MEDIA.is_match(path), 404, "Unavailable")?;
        return playback::resource(h, path, headers);
    }
    if let Some(key) = path.strip_prefix("/art/") {
        let file = h
            .index
            .images
            .read()
            .get(key)
            .cloned()
            .ok_or_else(|| Error::status(404))?;
        require(index::current_file(&file, None), 404, "Unavailable")?;
        return Ok(Resource::File(file));
    }
    if path.starts_with("/music-art/") || path.starts_with("/audio/") {
        return music::resource(h, path, headers);
    }
    if path.starts_with("/trailer/") {
        return catalog::resource(h, path, headers, method);
    }
    Err(Error::status(404))
}
fn content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
        .as_str()
    {
        "css" => "text/css",
        "js" => "text/javascript",
        "webmanifest" => "application/manifest+json",
        "svg" => "image/svg+xml",
        "woff2" => "font/woff2",
        "jpeg" | "jpg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mkv" => "video/x-matroska",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "aac" => "audio/aac",
        "m4a" => "audio/mp4",
        "ogg" | "opus" => "audio/ogg",
        "ts" => "video/mp2t",
        "m3u8" => "application/vnd.apple.mpegurl",
        "srt" => "application/x-subrip",
        "vtt" => "text/vtt",
        "ass" | "ssa" => "text/plain",
        _ => "application/octet-stream",
    }
}

fn range(value: &str, size: u64) -> Option<(u64, u64)> {
    let (a, b) = value.strip_prefix("bytes=")?.split_once('-')?;
    let number = |s: &str| {
        s.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| s.parse::<u64>().ok())
            .flatten()
    };
    let start = if a.is_empty() {
        size.saturating_sub(number(b)?)
    } else {
        number(a)?
    };
    let end = if a.is_empty() || b.is_empty() {
        size
    } else {
        size.min(number(b)?.saturating_add(1))
    };
    (start < end).then_some((start, end))
}

fn stream(h: &Host, path: &str, mut input: impl Read + Send + 'static) -> Body {
    let (tx, rx) = mpsc::channel::<std::io::Result<Bytes>>(3);
    let h = h.clone();
    let check: Option<fn(&Host, &str) -> bool> = match path.split('/').nth(1) {
        Some("stream") => Some(playback::open),
        Some("audio") => Some(music::open),
        Some("trailer") => Some(trailers::open),
        _ => None,
    };
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut buf = [0u8; 64 * 1024];
        while !h.stopped() && !tx.is_closed() {
            if check.is_some_and(|open| !open(&h, &path)) {
                break;
            }
            match input.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx
                        .blocking_send(Ok(Bytes::copy_from_slice(&buf[..n])))
                        .is_err()
                    {
                        break;
                    }
                    h.traffic.fetch_add(n as u64, Ordering::Relaxed);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    let _ = tx.blocking_send(Err(e));
                    break;
                }
            }
        }
    });
    Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx))
}

fn media(
    h: &Host,
    path: &str,
    data: Resource,
    headers: &HeaderMap,
    head: bool,
) -> Result<Response> {
    let mut builder = Response::builder();
    let mut file = None;
    let mut bytes = Vec::new();
    let (size, mime) = match data {
        Resource::Remote(remote) => {
            builder = builder.status(remote.status());
            for name in [
                header::CONTENT_LENGTH,
                header::CONTENT_TYPE,
                header::ACCEPT_RANGES,
                header::CONTENT_RANGE,
            ] {
                if let Some(value) = remote.headers().get(&name) {
                    builder = builder.header(name, value);
                }
            }
            let body = if head {
                Body::empty()
            } else {
                stream(h, path, remote)
            };
            return builder.body(body).map_err(|_| Error::status(502));
        }
        Resource::File(name) => {
            let mut options = std::fs::OpenOptions::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            }
            let mut reader = options
                .read(true)
                .open(&name)
                .map_err(|_| Error::status(404))?;
            let meta = reader.metadata()?;
            require(meta.is_file(), 404, "Unavailable")?;
            let size = if name.extension().is_some_and(|ext| ext == "m3u8") {
                let mut manifest = String::new();
                reader.read_to_string(&mut manifest)?;
                bytes = manifest
                    .replacen(
                        "#EXTM3U",
                        "#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES",
                        1,
                    )
                    .into_bytes();
                bytes.len() as u64
            } else {
                file = Some(reader);
                meta.len()
            };
            (size, content_type(&name).to_owned())
        }
        Resource::Bytes(content, mime) => {
            bytes = content;
            (bytes.len() as u64, mime)
        }
    };
    let (start, end) = if let Some(requested) = headers.get(header::RANGE) {
        let Some((start, end)) = requested.to_str().ok().and_then(|v| range(v, size)) else {
            return builder
                .status(416)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .map_err(|_| Error::status(500));
        };
        builder = builder.status(206).header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{}/{size}", end - 1),
        );
        (start, end)
    } else {
        (0, size)
    };
    let length = end - start;
    let body = if head || length == 0 {
        Body::empty()
    } else if let Some(mut reader) = file {
        if start != 0 {
            reader.seek(SeekFrom::Start(start))?;
        }
        stream(h, path, reader.take(length))
    } else {
        h.traffic.fetch_add(length, Ordering::Relaxed);
        Body::from(Bytes::from(bytes).slice(start as usize..end as usize))
    };
    builder
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, length)
        .header(header::CONTENT_TYPE, mime)
        .body(body)
        .map_err(|_| Error::status(500))
}

#[cfg(test)]
mod tests {
    use super::range;
    #[test]
    fn supports_open_ended_and_suffix_ranges() {
        assert_eq!(range("bytes=4-", 10), Some((4, 10)));
        assert_eq!(range("bytes=-3", 10), Some((7, 10)));
        assert_eq!(range("bytes=0-20", 10), Some((0, 10)));
        for input in [
            "bytes=0-3,5-9",
            "bytes=10-",
            "bytes=2-1",
            "bytes=-",
            "bytes=-0",
            "bytes=+1-5",
            "k=0-1",
        ] {
            assert_eq!(range(input, 10), None);
        }
    }
}
