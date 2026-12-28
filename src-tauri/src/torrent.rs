//! Built-in BitTorrent engine powered by `librqbit` (`stream` & `download` modes, sequential HTTP
//! byte-range streaming for `libmpv` / VLC / Cast, live rate limits, magnet & `.torrent` inspection,
//! and OS handler registration for `magnet:` + `.torrent`).

pub(crate) mod markers;

use librqbit::api::TorrentIdOrHash;
use librqbit::dht::{DhtPersistenceConfig, Id20};
use librqbit::limits::LimitsConfig;
use librqbit::{
    torrent_from_bytes, AddTorrent, AddTorrentOptions, AddTorrentResponse, ConnectionOptions,
    DhtSessionConfig, ListenerMode, ListenerOptions, Magnet, ManagedTorrent, ManagedTorrentState,
    PeerConnectionOptions, Session, SessionOptions, SessionPersistenceConfig, TorrentStatsState,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{ErrorKind, SeekFrom};
use std::net::SocketAddr;
use std::num::{NonZeroU32, NonZeroUsize};
use std::path::{Component, Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const SAMPLE_KEYWORDS: &[&str] = &["sample", "trailer", "featurette"];
const SAMPLE_MAX_BYTES: u64 = 60 * 1024 * 1024;
const MAX_TORRENT_METADATA_BYTES: usize = 16 * 1024 * 1024;
const TORRENT_METADATA_TOO_LARGE: &str = "Torrent metadata exceeds the 16 MiB limit.";

/// WireGuard tunnels carry 1420-byte packets (1280 on some providers). Larger uTP packets are
/// fragmented or dropped inside a VPN, which stalls transfers.
const UTP_LINK_MTU: usize = 1400;
/// Well-known anycast DNS resolvers, used only to check that outgoing IPv6 connections work.
const IPV6_PROBE_TARGETS: [&str; 2] = ["[2606:4700:4700::1111]:443", "[2001:4860:4860::8888]:443"];
const SETTINGS_RECHECK_INTERVAL: Duration = Duration::from_secs(2);
const NETWORK_RECHECK_INTERVAL: Duration = Duration::from_secs(120);
const MAGNET_METADATA_LIMIT: Duration = Duration::from_secs(120);
/// VPN tunnels add latency and jitter, so give peers longer before treating them as dead, and send
/// keep-alives often enough that the tunnel's NAT does not forget idle connections.
const PEER_READ_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const PEER_KEEP_ALIVE_INTERVAL: Duration = Duration::from_secs(60);

/// VPNs commonly block IPv6. When outgoing IPv6 connections fail, peers would otherwise hold
/// connection slots open on IPv6 addresses that can never connect.
async fn ipv6_reachable() -> bool {
    async fn probe(target: &str) -> bool {
        let Ok(addr) = target.parse::<SocketAddr>() else {
            return false;
        };
        matches!(
            tokio::time::timeout(Duration::from_secs(2), TcpStream::connect(addr)).await,
            Ok(Ok(_))
        )
    }
    let (a, b) = tokio::join!(probe(IPV6_PROBE_TARGETS[0]), probe(IPV6_PROBE_TARGETS[1]));
    a || b
}

fn default_true() -> bool {
    true
}

fn default_peer_limit() -> usize {
    128
}

#[cfg(unix)]
fn reserve_transfer_descriptors() {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return;
    }
    let mut target = limit.rlim_max.min(16_384);
    while target > limit.rlim_cur {
        let raised = libc::rlimit {
            rlim_cur: target,
            rlim_max: limit.rlim_max,
        };
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raised) } == 0 {
            return;
        }
        target /= 2;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TorrentEngineConfig {
    /// Listening TCP/uTP port (`0` = OS-assigned port).
    #[serde(default)]
    pub listen_port: u16,
    #[serde(default = "default_true")]
    pub enable_upnp: bool,
    #[serde(default = "default_true")]
    pub enable_dht: bool,
    #[serde(default = "default_true")]
    pub enable_lsd: bool,
    #[serde(default)]
    pub disable_trackers: bool,
    /// Download rate cap in KiB/s (`0` = unlimited).
    #[serde(default)]
    pub max_download_kbps: u32,
    /// Upload rate cap in KiB/s (`0` = unlimited).
    #[serde(default)]
    pub max_upload_kbps: u32,
    /// Max peers per torrent (`0` = default 128).
    #[serde(default = "default_peer_limit")]
    pub peer_limit: usize,
    /// Optional custom folder for temporary sequential streams.
    #[serde(default)]
    pub stream_cache_dir: Option<String>,
}

impl Default for TorrentEngineConfig {
    fn default() -> Self {
        Self {
            listen_port: 0,
            enable_upnp: true,
            enable_dht: true,
            enable_lsd: true,
            disable_trackers: false,
            max_download_kbps: 0,
            max_upload_kbps: 0,
            peer_limit: 128,
            stream_cache_dir: None,
        }
    }
}

impl TorrentEngineConfig {
    fn requires_session_restart(&self, other: &Self) -> bool {
        self.listen_port != other.listen_port
            || self.enable_upnp != other.enable_upnp
            || self.enable_dht != other.enable_dht
            || self.enable_lsd != other.enable_lsd
            || self.disable_trackers != other.disable_trackers
            || self.peer_limit != other.peer_limit
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InspectedFile {
    pub index: usize,
    pub name: String,
    pub relative_path: String,
    pub size: u64,
    pub is_video: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InspectTorrentRes {
    pub info_hash: String,
    pub name: String,
    pub total_bytes: u64,
    pub is_magnet: bool,
    pub metadata_ready: bool,
    pub files: Vec<InspectedFile>,
    pub trackers: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AddTorrentReq {
    pub source: String,
    pub is_stream: bool,
    pub output_folder: Option<String>,
    pub sub_folder: Option<String>,
    pub only_files: Option<Vec<usize>>,
    /// Add another selection to a media download without dropping unfinished episodes.
    #[serde(default)]
    pub extend_selection: bool,
    #[serde(default)]
    pub paused: bool,
    pub initial_peers: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TorrentFileStatus {
    pub index: usize,
    pub name: String,
    pub relative_path: String,
    pub full_path: String,
    pub size: u64,
    pub downloaded_bytes: u64,
    pub included: bool,
    pub is_video: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TorrentFileRevision {
    metadata: String,
    progress: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TorrentStatus {
    pub info_hash: String,
    pub name: String,
    /// `"resolving" | "initializing" | "downloading" | "seeding" | "paused" | "completed" | "error"`
    pub state: String,
    pub progress_bytes: u64,
    pub total_bytes: u64,
    pub uploaded_bytes: u64,
    pub progress_pct: f64,
    pub download_speed_bps: u64,
    pub upload_speed_bps: u64,
    pub eta_secs: Option<u64>,
    pub peers_live: u32,
    pub peers_connecting: u32,
    pub peers_seen: u32,
    pub finished: bool,
    pub paused: bool,
    pub error: Option<String>,
    pub output_folder: String,
    pub listen_port: Option<u16>,
    pub files: Vec<TorrentFileStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_revision: Option<TorrentFileRevision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_progress: Option<Vec<(usize, u64)>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OsHandlerStatus {
    pub magnet_registered: bool,
    pub torrent_file_registered: bool,
    pub platform: String,
}

struct PendingMagnet {
    info_hash: String,
    name: String,
    output_folder: String,
    paused: bool,
    error: Option<String>,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Serialize, Deserialize)]
enum TorrentFileDelete {
    StreamCache(PathBuf),
    Download {
        folder: PathBuf,
        folder_identity: String,
        files: Vec<PathBuf>,
        identities: HashMap<PathBuf, String>,
        empty_placeholders: Vec<PathBuf>,
    },
}

impl TorrentFileDelete {
    async fn remove(&self) -> Result<(), String> {
        match self {
            Self::StreamCache(path) => match tokio::fs::remove_dir_all(path).await {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    let root = path.parent().unwrap();
                    tokio::fs::metadata(root).await.map(|_| ()).map_err(|e| {
                        format!(
                            "Could not access stream cache folder '{}': {e}",
                            root.display()
                        )
                    })
                }
                Err(e) => Err(format!(
                    "Could not delete stream cache '{}': {e}",
                    path.display()
                )),
            },
            Self::Download {
                folder,
                folder_identity,
                files,
                identities,
                empty_placeholders,
            } => {
                if files.is_empty() && empty_placeholders.is_empty() {
                    return Ok(());
                }
                let root = tokio::fs::canonicalize(folder).await.map_err(|e| {
                    format!(
                        "Could not access download folder '{}': {e}",
                        folder.display()
                    )
                })?;
                if download_folder_identity(&root).as_ref() != Some(folder_identity) {
                    return Err("The download folder changed. Its files were kept.".into());
                }
                let mut dirs = HashSet::new();
                for (relative, empty_only) in files
                    .iter()
                    .map(|p| (p, false))
                    .chain(empty_placeholders.iter().map(|p| (p, true)))
                {
                    if relative.as_os_str().is_empty()
                        || relative
                            .components()
                            .any(|part| !matches!(part, Component::Normal(_)))
                    {
                        return Err("The torrent contains an invalid file path.".into());
                    }
                    let path = root.join(relative);
                    let parent = path.parent().unwrap_or(&root);
                    let real_parent = match tokio::fs::canonicalize(parent).await {
                        Ok(real_parent) if real_parent.starts_with(&root) => real_parent,
                        Ok(_) => {
                            return Err(format!(
                                "File is outside the download folder: '{}'",
                                path.display()
                            ))
                        }
                        Err(e) if e.kind() == ErrorKind::NotFound => continue,
                        Err(e) => {
                            return Err(format!("Could not access '{}': {e}", parent.display()))
                        }
                    };
                    let path = real_parent.join(relative.file_name().unwrap());
                    if !empty_only {
                        match tokio::fs::symlink_metadata(&path).await {
                            Err(e) if e.kind() == ErrorKind::NotFound => continue,
                            Ok(meta)
                                if meta.is_file()
                                    && deletion_identity(&path).as_ref().is_some_and(
                                        |identity| identities.get(relative) == Some(identity),
                                    ) => {}
                            Ok(_)
                                if identities
                                    .get(relative)
                                    .is_some_and(|identity| identity.split('-').count() == 2) =>
                            {
                                return Err("An older TruongFlix version started this cleanup. The remaining files were kept. Remove the transfer with the keep-files option, then review the files before deleting them.".into());
                            }
                            _ => {
                                return Err(format!(
                                    "File changed or could not be verified: '{}'",
                                    path.display()
                                ))
                            }
                        }
                    }
                    if empty_only
                        && !tokio::fs::symlink_metadata(&path)
                            .await
                            .is_ok_and(|meta| meta.file_type().is_file() && meta.len() == 0)
                    {
                        continue;
                    }
                    match tokio::fs::remove_file(&path).await {
                        Ok(()) => {}
                        Err(e) if e.kind() == ErrorKind::NotFound => {}
                        Err(e) => {
                            return Err(format!("Could not delete '{}': {e}", path.display()))
                        }
                    }
                    for dir in parent.ancestors().take_while(|dir| *dir != root) {
                        dirs.insert(dir.to_path_buf());
                    }
                }
                // Subdirectories may also hold other titles, so remove only empty directories.
                let mut dirs: Vec<_> = dirs.into_iter().collect();
                dirs.sort_unstable_by_key(|dir| std::cmp::Reverse(dir.components().count()));
                for dir in dirs {
                    let _ = tokio::fs::remove_dir(&dir).await;
                }
                Ok(())
            }
        }
    }
}

const TORRENT_BYTES_MAX_ENTRIES: usize = 64;
const TORRENT_BYTES_MAX_TOTAL: usize = 64 * 1024 * 1024;

#[derive(Clone)]
struct CachedTorrent {
    bytes: Vec<u8>,
    preview_peer: Option<(std::sync::Weak<Session>, std::time::Instant, SocketAddr)>,
}

impl CachedTorrent {
    fn recent_peer(&self, session: &Arc<Session>) -> Option<SocketAddr> {
        let (source, previewed, address) = self.preview_peer.as_ref()?;
        (previewed.elapsed() < Duration::from_secs(120) && source.ptr_eq(&Arc::downgrade(session)))
            .then_some(*address)
    }
}

/// `.torrent` metadata by info hash, oldest dropped first once it holds too much. Losing an entry
/// only means a magnet has to fetch its metadata again.
#[derive(Default)]
struct TorrentBytesCache {
    entries: HashMap<String, CachedTorrent>,
    order: std::collections::VecDeque<String>,
    total: usize,
}

impl TorrentBytesCache {
    fn insert(&mut self, hash: String, bytes: Vec<u8>) {
        self.insert_metadata(
            hash,
            CachedTorrent {
                bytes,
                preview_peer: None,
            },
        );
    }

    fn insert_metadata(&mut self, hash: String, metadata: CachedTorrent) {
        self.remove(&hash);
        self.total += metadata.bytes.len();
        self.order.push_back(hash.clone());
        self.entries.insert(hash, metadata);
        while self.entries.len() > TORRENT_BYTES_MAX_ENTRIES
            || (self.total > TORRENT_BYTES_MAX_TOTAL && self.entries.len() > 1)
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(old) = self.entries.remove(&oldest) {
                self.total -= old.bytes.len();
            }
        }
    }

    fn get(&self, hash: &str) -> Option<&CachedTorrent> {
        self.entries.get(hash)
    }

    fn remove(&mut self, hash: &str) {
        if let Some(old) = self.entries.remove(hash) {
            self.total -= old.bytes.len();
            self.order.retain(|h| h != hash);
        }
    }
}

/// A torrent's file list never changes, so it's built once per torrent and folder rather than on
/// every status poll; only progress and selection are filled in each time.
type FileList = Arc<Vec<TorrentFileStatus>>;
static FILE_LISTS: Mutex<Option<HashMap<String, (PathBuf, FileList)>>> = Mutex::new(None);

fn forget_file_list(hash: &str) {
    if let Some(map) = FILE_LISTS.lock().unwrap().as_mut() {
        map.remove(hash);
    }
}

pub struct TorrentManager {
    app_data_dir: PathBuf,
    downloads: PathBuf,
    default_stream_cache: PathBuf,
    config: tokio::sync::RwLock<TorrentEngineConfig>,
    session: tokio::sync::Mutex<Option<Arc<Session>>>,
    applied_config: Mutex<Option<TorrentEngineConfig>>,
    cached_torrent_bytes: Mutex<TorrentBytesCache>,
    pending_magnets: Mutex<HashMap<String, PendingMagnet>>,
    pending_file_deletes: tokio::sync::Mutex<HashMap<String, TorrentFileDelete>>,
    download_markers: tokio::sync::Mutex<HashMap<String, bool>>,
    stream_server: tokio::sync::OnceCell<(u16, String)>,
    /// Whether the current session was started IPv4-only because IPv6 was unreachable.
    ipv4_only: AtomicBool,
}

static MANAGER: OnceLock<Arc<TorrentManager>> = OnceLock::new();
static PENDING_OPEN_LINKS: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// The torrent engine, if something has started it (the tray never starts it by itself).
pub(crate) fn running_manager() -> Option<Arc<TorrentManager>> {
    MANAGER.get().cloned()
}

#[cfg(windows)]
pub(crate) async fn completed_download_files(hash: &str) -> Result<TorrentStatus, String> {
    let missing =
        "The game download is not ready. Download the installer again if its transfer was removed.";
    let id = Id20::from_str(hash).map_err(|_| missing.to_string())?;
    let manager = running_manager().ok_or(missing)?;
    let session = manager.session.lock().await;
    let handle = session
        .as_ref()
        .and_then(|s| s.get(TorrentIdOrHash::Hash(id)))
        .ok_or(missing)?;
    let status = TorrentManager::status_from_handle(&handle, None);
    if !status.finished {
        return Err(missing.into());
    }
    Ok(status)
}

/// The folder streamed torrents download into, if the torrent engine has been configured.
pub(crate) async fn current_stream_cache_root() -> Option<PathBuf> {
    Some(MANAGER.get()?.stream_cache_root().await)
}

// Only accept byte-range handles minted by this instance. Never let the web
// client supply a URL for the transcoder to open.
pub(crate) fn is_stream_handle(path: &str) -> bool {
    let Some((port, secret)) = MANAGER.get().and_then(|m| m.stream_server.get()) else {
        return false;
    };
    valid_stream_path(path, *port, secret)
}

fn valid_stream_path(path: &str, port: u16, secret: &str) -> bool {
    let prefix = format!("http://127.0.0.1:{port}/torrent/{secret}/");
    let Some((hash, index)) = path.strip_prefix(&prefix).and_then(|s| s.split_once('/')) else {
        return false;
    };
    hash.len() == 40
        && hash.bytes().all(|b| b.is_ascii_hexdigit())
        && index.bytes().all(|b| b.is_ascii_digit())
        && index.parse::<usize>().is_ok()
}

#[test]
fn stream_handles_are_instance_bound() {
    let url = format!("http://127.0.0.1:123/torrent/key/{}/1", "a".repeat(40));
    assert!(valid_stream_path(&url, 123, "key"));
    assert!(!valid_stream_path(&url, 123, "wrong"));
    assert!(!valid_stream_path(&url, 124, "key"));
    assert!(!valid_stream_path(&(url + "/../2"), 123, "key"));
}

fn global_manager(app: &AppHandle) -> Result<Arc<TorrentManager>, String> {
    if let Some(m) = MANAGER.get() {
        return Ok(m.clone());
    }
    let paths = crate::storage::paths(app);
    let mgr = TorrentManager::with_paths(
        paths.data.clone(),
        paths.downloads.clone(),
        paths.stream_cache.clone(),
    );
    if MANAGER.set(mgr.clone()).is_ok() {
        mgr.start_network_watch();
    }
    Ok(MANAGER.get().cloned().unwrap_or(mgr))
}

#[tauri::command]
pub async fn torrent_stream_cache(app: AppHandle) -> Result<PathBuf, String> {
    Ok(global_manager(&app)?.stream_cache_root().await)
}

fn kbps_to_bps(kbps: u32) -> Option<NonZeroU32> {
    if kbps == 0 {
        None
    } else {
        NonZeroU32::new(kbps.saturating_mul(1024))
    }
}

fn is_video_candidate(rel_path: &Path, size: u64) -> bool {
    let Some(fname) = rel_path.file_name().map(|n| n.to_string_lossy()) else {
        return false;
    };
    if fname.starts_with("._") {
        return false;
    }
    if !crate::scanner::has_video_extension(rel_path) {
        return false;
    }
    let lower = fname.to_ascii_lowercase();
    !(size < SAMPLE_MAX_BYTES && SAMPLE_KEYWORDS.iter().any(|k| lower.contains(k)))
}

pub fn sanitize_folder_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => out.push(' '),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    let collapsed = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim_matches('.').trim();
    if trimmed.is_empty() {
        "Torrent".to_string()
    } else {
        trimmed.to_string()
    }
}

#[derive(Serialize, Deserialize)]
struct DownloadFolder {
    path: PathBuf,
    identity: String,
}

fn download_folder_identity(path: &Path) -> Option<String> {
    if !std::fs::symlink_metadata(path).ok()?.file_type().is_dir() {
        return None;
    }
    let (volume, file) = crate::scanner::folder_identity(path)?;
    Some(format!("{volume:x}-{file:x}"))
}

fn deletion_identity(path: &Path) -> Option<String> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let (volume, file) = crate::scanner::filesystem_identity(path)?;
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    let created = metadata
        .created()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|age| age.as_nanos())
        .unwrap_or(0);
    Some(format!(
        "{volume:x}-{file:x}-{}-{modified:x}-{created:x}",
        metadata.len()
    ))
}

fn recorded_download_folder(records: &Path, hash: &str) -> Option<DownloadFolder> {
    serde_json::from_reader(std::fs::File::open(records.join(format!("{hash}.json"))).ok()?).ok()
}

/// Keep ownership outside the payload so torrent files cannot overwrite it.
fn claim_download_folder(
    records: &Path,
    base: &Path,
    name: &str,
    hash: &str,
) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(base)?;
    std::fs::create_dir_all(records)?;
    let record = records.join(format!("{hash}.json"));
    if let Some(previous) = recorded_download_folder(records, hash) {
        if previous.path.parent() == Some(base)
            && download_folder_identity(&previous.path).as_ref() == Some(&previous.identity)
        {
            return Ok(previous.path);
        }
    }

    let short_hash = hash.get(..12).unwrap_or(hash);
    let qualified = format!("{name} [{short_hash}]");
    for attempt in 0..100 {
        let path = match attempt {
            0 => base.join(name),
            1 => base.join(&qualified),
            n => base.join(format!("{qualified} ({n})")),
        };
        match std::fs::create_dir(&path) {
            Ok(()) => {
                if let Some(identity) = download_folder_identity(&path) {
                    let save = || -> std::io::Result<()> {
                        let mut temp = tempfile::NamedTempFile::new_in(records)?;
                        serde_json::to_writer(
                            &mut temp,
                            &DownloadFolder {
                                path: path.clone(),
                                identity,
                            },
                        )?;
                        temp.as_file().sync_all()?;
                        temp.persist(&record)?;
                        Ok(())
                    };
                    if let Err(error) = save() {
                        let _ = std::fs::remove_dir(&path);
                        return Err(error);
                    }
                }
                return Ok(path);
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::new(
        ErrorKind::AlreadyExists,
        "No unused download folder is available",
    ))
}

fn decode_percent(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let max_encoded = MAX_TORRENT_METADATA_BYTES.div_ceil(3) * 4;
    if input.len() > max_encoded {
        return Err(TORRENT_METADATA_TOO_LARGE.into());
    }
    let mut out = Vec::with_capacity((input.len() * 3 / 4).min(MAX_TORRENT_METADATA_BYTES));
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes().filter(|b| !b.is_ascii_whitespace()) {
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return Err("Invalid base64 character in torrent data".into()),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            if out.len() == MAX_TORRENT_METADATA_BYTES {
                return Err(TORRENT_METADATA_TOO_LARGE.into());
            }
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

fn normalize_file_url_or_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.to_ascii_lowercase().starts_with("magnet:") {
        return Some(trimmed.to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("file://") {
        let rest = rest.strip_prefix("localhost").unwrap_or(rest);
        let decoded = decode_percent(rest);
        #[cfg(windows)]
        let path_str = decoded
            .strip_prefix('/')
            .filter(|s| s.as_bytes().get(1) == Some(&b':'))
            .unwrap_or(&decoded)
            .replace('/', "\\");
        #[cfg(not(windows))]
        let path_str = decoded;
        if path_str.to_ascii_lowercase().ends_with(".torrent") {
            return Some(path_str);
        }
        return None;
    }
    if trimmed.to_ascii_lowercase().ends_with(".torrent") && Path::new(trimmed).exists() {
        return Some(trimmed.to_string());
    }
    None
}

fn push_open_link(app: &AppHandle, link: String) {
    {
        let mut q = PENDING_OPEN_LINKS.lock().unwrap();
        if !q.contains(&link) {
            q.push(link.clone());
        }
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    let _ = app.emit("torrent-open-link", link);
}

/// Captures `magnet:` URIs and `.torrent` file paths passed at cold start.
pub fn capture_startup_args(app: &AppHandle, args: &[String]) {
    for arg in args.iter().skip(1) {
        if let Some(norm) = normalize_file_url_or_path(arg) {
            push_open_link(app, norm);
        }
    }
}

/// Handles macOS/iOS `RunEvent::Opened` URLs (e.g. double-clicking a `.torrent` file in Finder).
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn handle_opened_urls<'a, I: IntoIterator<Item = &'a str>>(app: &AppHandle, urls: I) {
    for raw in urls {
        if let Some(norm) = normalize_file_url_or_path(raw) {
            push_open_link(app, norm);
        }
    }
}

/// Handles secondary-instance `argv` forwarded by `tauri-plugin-single-instance`.
pub fn handle_cli_args(app: &AppHandle, argv: &[String]) {
    let mut matched = false;
    for arg in argv.iter().skip(1) {
        if let Some(norm) = normalize_file_url_or_path(arg) {
            push_open_link(app, norm);
            matched = true;
        }
    }
    if !matched {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

fn parse_torrent_bytes_meta(bytes: &[u8]) -> Result<InspectTorrentRes, String> {
    let parsed = torrent_from_bytes(bytes).map_err(|e| format!("Invalid .torrent file: {e:#}"))?;
    let info_hash = parsed.info_hash.as_string();
    let trackers = parsed
        .iter_announce()
        .filter_map(|t| std::str::from_utf8(t.as_ref()).ok().map(|s| s.to_owned()))
        .collect::<Vec<_>>();
    let validated = parsed
        .info
        .data
        .validate()
        .map_err(|e| format!("Invalid torrent info dictionary: {e:#}"))?;
    let name = validated
        .name()
        .map(|n| n.into_owned())
        .unwrap_or_else(|| format!("Torrent {}", &info_hash[..8]));

    let mut files = Vec::new();
    let mut total_bytes = 0u64;
    for (idx, fd) in validated.iter_file_details().enumerate() {
        let rel = fd.filename.to_pathbuf();
        let fname = rel
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| format!("file_{idx}"));
        let rel_str = rel.to_string_lossy().into_owned();
        let len = fd.len;
        total_bytes = total_bytes.saturating_add(len);
        let is_video = is_video_candidate(&rel, len);
        files.push(InspectedFile {
            index: idx,
            name: fname,
            relative_path: rel_str,
            size: len,
            is_video,
        });
    }
    // If all video files were tiny (e.g., short clips under 60 MB named with sample/trailer),
    // fall back to extension check so valid short clips still register as video.
    if !files.iter().any(|f| f.is_video) {
        for f in &mut files {
            if crate::scanner::has_video_extension(Path::new(&f.relative_path)) {
                f.is_video = true;
            }
        }
    }

    Ok(InspectTorrentRes {
        info_hash,
        name,
        total_bytes,
        is_magnet: false,
        metadata_ready: true,
        files,
        trackers,
    })
}

fn random_hex_128() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::getrandom(&mut bytes);
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn content_type_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "mp4" | "m4v" => "video/mp4",
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        "avi" => "video/x-msvideo",
        "mov" => "video/quicktime",
        "ts" => "video/mp2t",
        _ => "application/octet-stream",
    }
}

fn parse_byte_range(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        Some((start, total - 1))
    } else {
        let start: u64 = start_s.parse().ok()?;
        if start >= total {
            return None;
        }
        let end = if end_s.is_empty() {
            total - 1
        } else {
            end_s.parse::<u64>().ok()?.min(total - 1)
        };
        if start > end {
            None
        } else {
            Some((start, end))
        }
    }
}

impl TorrentManager {
    #[cfg(test)]
    pub fn new(app_data_dir: PathBuf) -> Arc<Self> {
        Self::with_paths(
            app_data_dir.clone(),
            app_data_dir.join("downloads"),
            app_data_dir.join("stream-cache"),
        )
    }

    fn with_paths(
        app_data_dir: PathBuf,
        downloads: PathBuf,
        default_stream_cache: PathBuf,
    ) -> Arc<Self> {
        #[cfg(unix)]
        reserve_transfer_descriptors();
        Arc::new(Self {
            app_data_dir,
            downloads,
            default_stream_cache,
            config: tokio::sync::RwLock::new(TorrentEngineConfig::default()),
            session: tokio::sync::Mutex::new(None),
            applied_config: Mutex::new(None),
            cached_torrent_bytes: Mutex::new(TorrentBytesCache::default()),
            pending_magnets: Mutex::new(HashMap::new()),
            pending_file_deletes: tokio::sync::Mutex::new(HashMap::new()),
            download_markers: Default::default(),
            stream_server: tokio::sync::OnceCell::new(),
            ipv4_only: AtomicBool::new(false),
        })
    }

    /// Restarts the session when IPv6 reachability changes, e.g. after connecting to a VPN.
    fn start_network_watch(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        tauri::async_runtime::spawn(async move {
            let mut last_network_check = tokio::time::Instant::now();
            #[cfg(target_os = "macos")]
            let mut download_activity = None;
            loop {
                tokio::time::sleep(SETTINGS_RECHECK_INTERVAL).await;
                let Some(mgr) = weak.upgrade() else { return };
                #[cfg(target_os = "macos")]
                if mgr.has_active_download().await {
                    download_activity.get_or_insert_with(|| {
                        crate::background::nap::Activity::begin("Downloading torrents")
                    });
                } else {
                    download_activity = None;
                }
                let network_check = last_network_check.elapsed() >= NETWORK_RECHECK_INTERVAL;
                if network_check {
                    last_network_check = tokio::time::Instant::now();
                }
                if let Err(error) = mgr.reconcile_session(network_check).await {
                    eprintln!("[torrent] restart after settings or network change failed: {error}");
                }
            }
        });
    }

    fn session_options(
        &self,
        cfg: &TorrentEngineConfig,
        listen_port: u16,
        ipv4_only: bool,
        dht_port: Option<u16>,
    ) -> SessionOptions {
        let dht = cfg.enable_dht.then(|| DhtSessionConfig {
            bootstrap_addrs: None,
            // `None` reuses the port persisted in dht.json; explicit `Some(0)`
            // overrides it with an OS-assigned port (see start_session).
            port: dht_port,
            persistence: Some(DhtPersistenceConfig {
                dump_interval: None,
                config_filename: Some(self.app_data_dir.join("torrent-dht").join("dht.json")),
            }),
        });
        SessionOptions {
            dht,
            disable_trackers: cfg.disable_trackers,
            fastresume: true,
            persistence: Some(SessionPersistenceConfig::Json {
                folder: Some(self.app_data_dir.join("torrent-session")),
            }),
            listen: Some(ListenerOptions {
                mode: ListenerMode::TcpAndUtp,
                listen_addr: SocketAddr::from(([0, 0, 0, 0], listen_port)),
                enable_upnp_port_forwarding: cfg.enable_upnp,
                ipv4_only,
                utp_opts: Some(librqbit_utp::SocketOpts {
                    link_mtu: NonZeroUsize::new(UTP_LINK_MTU),
                    ..Default::default()
                }),
                ..Default::default()
            }),
            connect: Some(ConnectionOptions {
                peer_opts: Some(PeerConnectionOptions {
                    read_write_timeout: Some(PEER_READ_WRITE_TIMEOUT),
                    keep_alive_interval: Some(PEER_KEEP_ALIVE_INTERVAL),
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ratelimits: LimitsConfig {
                download_bps: kbps_to_bps(cfg.max_download_kbps),
                upload_bps: kbps_to_bps(cfg.max_upload_kbps),
            },
            peer_limit: Some(if cfg.peer_limit == 0 {
                128
            } else {
                cfg.peer_limit
            }),
            disable_local_service_discovery: !cfg.enable_lsd,
            ipv4_only,
            ..Default::default()
        }
    }

    pub async fn stream_cache_root(&self) -> PathBuf {
        let cfg = self.config.read().await;
        if let Some(custom) = cfg
            .stream_cache_dir
            .as_ref()
            .filter(|s| !s.trim().is_empty())
        {
            PathBuf::from(custom)
        } else {
            self.default_stream_cache.clone()
        }
    }

    pub async fn ensure_session(&self) -> Result<Arc<Session>, String> {
        let mut guard = self.session.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }

        let cfg = self.config.read().await.clone();
        let session = self.start_session(&cfg, !ipv6_reachable().await).await?;
        *guard = Some(session.clone());
        Ok(session)
    }

    async fn start_session(
        &self,
        cfg: &TorrentEngineConfig,
        ipv4_only: bool,
    ) -> Result<Arc<Session>, String> {
        let default_dir = self.downloads.clone();
        let _ = std::fs::create_dir_all(&default_dir);
        let _ = std::fs::create_dir_all(self.app_data_dir.join("torrent-session"));
        let _ = std::fs::create_dir_all(self.app_data_dir.join("torrent-dht"));

        let opts = self.session_options(cfg, cfg.listen_port, ipv4_only, None);
        let session = match Session::new_with_opts(default_dir.clone(), opts).await {
            Ok(s) => s,
            Err(first_err) => {
                // The persisted DHT port can become unbindable (e.g. a Windows
                // excluded port range reserved after it was saved, or another
                // process now using it), and a configured listen port can be in
                // use. Retry once with OS-assigned DHT and listen ports instead
                // of failing the whole session.
                eprintln!("[torrent] session start failed ({first_err:#}); retrying with OS-assigned ports");
                let fallback_opts = self.session_options(cfg, 0, ipv4_only, Some(0));
                Session::new_with_opts(default_dir, fallback_opts)
                    .await
                    .map_err(|_| format!("Failed to start BitTorrent session: {first_err:#}"))?
            }
        };

        // Restored torrents start sequential; only streams (kept in the stream cache) stay that way.
        let cache_root = self.stream_cache_root().await;
        session.with_torrents(|torrents| {
            for (_, handle) in torrents {
                handle.set_sequential(handle.output_folder().starts_with(&cache_root));
            }
        });

        *self.applied_config.lock().unwrap() = Some(cfg.clone());
        self.ipv4_only.store(ipv4_only, Ordering::Relaxed);
        Ok(session)
    }

    pub async fn configure(&self, new_cfg: TorrentEngineConfig) -> Result<Option<u16>, String> {
        *self.config.write().await = new_cfg;
        self.reconcile_session(false).await
    }

    async fn reconcile_session(&self, check_network: bool) -> Result<Option<u16>, String> {
        // Keep restarts serialized with Add, delete and cancellation so a new magnet cannot start
        // on a session about to stop.
        let _transfers = self.pending_file_deletes.lock().await;
        self.reconcile_session_locked(check_network).await
    }

    /// Called only while the transfer mutation lock is held.
    async fn reconcile_session_locked(&self, check_network: bool) -> Result<Option<u16>, String> {
        let mut guard = self.session.lock().await;
        let cfg = self.config.read().await.clone();
        let applied = self.applied_config.lock().unwrap().clone();
        let should_apply = applied
            .as_ref()
            .is_some_and(|applied| applied.requires_session_restart(&cfg));
        if let Some(session) = guard.as_ref() {
            let limits = session.ratelimits.get_config();
            let download = kbps_to_bps(cfg.max_download_kbps);
            let upload = kbps_to_bps(cfg.max_upload_kbps);
            if download != limits.download_bps {
                session.ratelimits.set_download_bps(download);
            }
            if upload != limits.upload_bps {
                session.ratelimits.set_upload_bps(upload);
            }
            let previous_port = session.listen_addr().map(|addr| addr.port());
            if (!should_apply && !check_network)
                || self
                    .pending_magnets
                    .lock()
                    .unwrap()
                    .values()
                    .any(|magnet| magnet.error.is_none())
            {
                return Ok(previous_port);
            }
            let ipv4_only = !ipv6_reachable().await;
            if !should_apply && ipv4_only == self.ipv4_only.load(Ordering::Relaxed) {
                return Ok(previous_port);
            }
            let old = guard.take().expect("active torrent session");
            old.stop().await;
            let restarted = self.start_session(&cfg, ipv4_only).await?;
            let port = restarted.listen_addr().map(|addr| addr.port());
            *guard = Some(restarted);
            return Ok(port);
        }
        if applied.is_some() {
            // A failed replacement leaves a desired configuration to retry.
            let session = self.start_session(&cfg, !ipv6_reachable().await).await?;
            let port = session.listen_addr().map(|addr| addr.port());
            *guard = Some(session);
            return Ok(port);
        }
        Ok(None)
    }

    pub async fn inspect_source(&self, source: &str) -> Result<InspectTorrentRes, String> {
        let trimmed = source.trim();
        if trimmed.is_empty() {
            return Err("Enter a magnet link or choose a .torrent file".into());
        }

        // 1. Base64-encoded `.torrent` bytes (e.g. drag-and-drop File in webview)
        if let Some(b64) = trimmed.strip_prefix("base64:") {
            let bytes = decode_base64(b64)?;
            let res = parse_torrent_bytes_meta(&bytes)?;
            self.cached_torrent_bytes
                .lock()
                .unwrap()
                .insert(res.info_hash.clone(), bytes);
            return Ok(res);
        }

        // 2. Magnet URI or 40-hex infohash
        let is_hex_hash = trimmed.len() == 40
            && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
            && !Path::new(trimmed).exists();
        if trimmed.to_ascii_lowercase().starts_with("magnet:") || is_hex_hash {
            let magnet =
                Magnet::parse(trimmed).map_err(|e| format!("Invalid magnet link: {e:#}"))?;
            let id20 = magnet.as_id20().ok_or_else(|| {
                "Only BitTorrent v1 (btih) magnet links are supported".to_string()
            })?;
            let info_hash = id20.as_string();

            if let Some(cached) = self
                .cached_torrent_bytes
                .lock()
                .unwrap()
                .get(&info_hash)
                .cloned()
            {
                if let Ok(mut parsed) = parse_torrent_bytes_meta(&cached.bytes) {
                    parsed.is_magnet = true;
                    if parsed.trackers.is_empty() {
                        parsed.trackers = magnet.trackers;
                    }
                    return Ok(parsed);
                }
            }

            let name = magnet
                .name
                .map(|n| decode_percent(&n))
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| format!("Magnet {}", &info_hash[..8]));

            return Ok(InspectTorrentRes {
                info_hash,
                name,
                total_bytes: 0,
                is_magnet: true,
                metadata_ready: false,
                files: Vec::new(),
                trackers: magnet.trackers,
            });
        }

        // 3. HTTP / HTTPS `.torrent` URL
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| e.to_string())?;
            let mut resp = client
                .get(trimmed)
                .send()
                .await
                .map_err(|e| format!("Failed to download .torrent URL: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!(
                    "Server returned HTTP {} for .torrent URL",
                    resp.status()
                ));
            }
            if resp
                .content_length()
                .is_some_and(|len| len > MAX_TORRENT_METADATA_BYTES as u64)
            {
                return Err(TORRENT_METADATA_TOO_LARGE.into());
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|e| format!("Failed reading .torrent response: {e}"))?
            {
                if chunk.len() > MAX_TORRENT_METADATA_BYTES - bytes.len() {
                    return Err(TORRENT_METADATA_TOO_LARGE.into());
                }
                bytes.extend_from_slice(&chunk);
            }
            let res = parse_torrent_bytes_meta(&bytes)?;
            self.cached_torrent_bytes
                .lock()
                .unwrap()
                .insert(res.info_hash.clone(), bytes);
            return Ok(res);
        }

        // 4. Local `.torrent` file (plain path or `file://` URL)
        let local_path = if trimmed.starts_with("file://") {
            normalize_file_url_or_path(trimmed)
                .ok_or_else(|| format!("Invalid .torrent file URL: {trimmed}"))?
        } else {
            trimmed.to_string()
        };
        let file = tokio::fs::File::open(&local_path)
            .await
            .map_err(|e| format!("Cannot read .torrent file '{local_path}': {e}"))?;
        let metadata = file
            .metadata()
            .await
            .map_err(|e| format!("Cannot read .torrent file '{local_path}': {e}"))?;
        if !metadata.is_file() {
            return Err("Choose a regular .torrent file.".into());
        }
        if metadata.len() > MAX_TORRENT_METADATA_BYTES as u64 {
            return Err(TORRENT_METADATA_TOO_LARGE.into());
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        file.take(MAX_TORRENT_METADATA_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|e| format!("Cannot read .torrent file '{local_path}': {e}"))?;
        if bytes.len() > MAX_TORRENT_METADATA_BYTES {
            return Err(TORRENT_METADATA_TOO_LARGE.into());
        }
        let res = parse_torrent_bytes_meta(&bytes)?;
        self.cached_torrent_bytes
            .lock()
            .unwrap()
            .insert(res.info_hash.clone(), bytes);
        Ok(res)
    }

    pub async fn inspect_files_live(
        &self,
        source: &str,
        timeout_ms: u64,
    ) -> Result<InspectTorrentRes, String> {
        let fast = self.inspect_source(source).await?;
        if fast.metadata_ready {
            return Ok(fast);
        }

        let session = self.ensure_session().await?;
        let add_fut = session.add_torrent(
            AddTorrent::from_url(source.trim().to_string()),
            Some(AddTorrentOptions {
                list_only: true,
                ..Default::default()
            }),
        );
        match tokio::time::timeout(
            Duration::from_millis(timeout_ms.clamp(500, 30_000)),
            add_fut,
        )
        .await
        {
            Ok(Ok(AddTorrentResponse::ListOnly(list_res))) => {
                let bytes = list_res.torrent_bytes.to_vec();
                let mut parsed = parse_torrent_bytes_meta(&bytes)?;
                parsed.is_magnet = true;
                let preview_peer = list_res
                    .seen_peers
                    .first()
                    .filter(|_| !list_res.info.info().private)
                    .map(|address| {
                        (
                            Arc::downgrade(&session),
                            std::time::Instant::now(),
                            *address,
                        )
                    });
                self.cached_torrent_bytes.lock().unwrap().insert_metadata(
                    parsed.info_hash.clone(),
                    CachedTorrent {
                        bytes,
                        preview_peer,
                    },
                );
                Ok(parsed)
            }
            _ => Ok(fast),
        }
    }

    fn status_from_handle(handle: &ManagedTorrent, listen_port: Option<u16>) -> TorrentStatus {
        Self::status_with_file_revision(handle, listen_port, None)
    }

    fn status_with_file_revision(
        handle: &ManagedTorrent,
        listen_port: Option<u16>,
        known: Option<&TorrentFileRevision>,
    ) -> TorrentStatus {
        let stats = handle.stats();
        let info_hash = handle.info_hash().as_string();
        let output_folder_path = handle.output_folder().to_path_buf();
        let output_folder = output_folder_path.to_string_lossy().into_owned();
        let selection = handle.only_files().map(|mut selected| {
            selected.sort_unstable();
            selected
        });
        let only_set: Option<HashSet<usize>> = selection
            .as_ref()
            .map(|selected| selected.iter().copied().collect());

        let cached = FILE_LISTS
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|m| m.get(&info_hash))
            .filter(|(folder, _)| *folder == output_folder_path)
            .map(|(_, list)| list.clone());
        let list = match cached {
            Some(list) => list,
            None => {
                let mut built = Vec::new();
                let has_metadata = handle
                    .with_metadata(|meta| {
                        for (idx, fi) in meta.file_infos.iter().enumerate() {
                            if fi.attrs.padding {
                                continue;
                            }
                            let rel = &fi.relative_filename;
                            built.push(TorrentFileStatus {
                                index: idx,
                                name: rel
                                    .file_name()
                                    .map(|n| n.to_string_lossy().into_owned())
                                    .unwrap_or_else(|| format!("file_{idx}")),
                                relative_path: rel.to_string_lossy().into_owned(),
                                full_path: output_folder_path
                                    .join(rel)
                                    .to_string_lossy()
                                    .into_owned(),
                                size: fi.len,
                                downloaded_bytes: 0,
                                included: true,
                                is_video: is_video_candidate(rel, fi.len),
                            });
                        }
                    })
                    .is_ok();
                if !built.iter().any(|f| f.is_video) {
                    for f in &mut built {
                        if crate::scanner::has_video_extension(Path::new(&f.relative_path)) {
                            f.is_video = true;
                        }
                    }
                }
                let list = Arc::new(built);
                // Before metadata arrives (magnets) the list is empty; build it again next time.
                if has_metadata {
                    FILE_LISTS
                        .lock()
                        .unwrap()
                        .get_or_insert_with(HashMap::new)
                        .insert(
                            info_hash.clone(),
                            (output_folder_path.clone(), list.clone()),
                        );
                }
                list
            }
        };
        let mut metadata = DefaultHasher::new();
        output_folder_path.hash(&mut metadata);
        list.len().hash(&mut metadata);
        selection.hash(&mut metadata);
        let mut progress = DefaultHasher::new();
        stats.file_progress.hash(&mut progress);
        let revision = TorrentFileRevision {
            metadata: format!("{:x}", metadata.finish()),
            progress: format!("{:x}", progress.finish()),
        };
        let reuse_metadata = known.is_some_and(|previous| previous.metadata == revision.metadata);

        let files = if reuse_metadata {
            Vec::new()
        } else {
            list.iter()
                .map(|f| TorrentFileStatus {
                    downloaded_bytes: stats.file_progress.get(f.index).copied().unwrap_or(0),
                    included: only_set.as_ref().is_none_or(|s| s.contains(&f.index)),
                    ..f.clone()
                })
                .collect()
        };
        let file_progress = known
            .filter(|previous| reuse_metadata && previous.progress != revision.progress)
            .map(|_| {
                stats
                    .file_progress
                    .iter()
                    .copied()
                    .enumerate()
                    .filter(|(_, bytes)| *bytes > 0)
                    .collect()
            });

        let name = handle
            .name()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| format!("Torrent {}", &info_hash[..8]));

        let (download_speed_bps, upload_speed_bps, peers_live, peers_connecting, peers_seen) =
            if let Some(live) = &stats.live {
                let ps = &live.snapshot.peer_stats;
                (
                    live.download_speed.as_bytes(),
                    live.upload_speed.as_bytes(),
                    ps.live,
                    ps.connecting,
                    ps.seen,
                )
            } else {
                (0, 0, 0, 0, 0)
            };

        let eta_secs = if !stats.finished
            && download_speed_bps > 0
            && stats.total_bytes > stats.progress_bytes
        {
            Some((stats.total_bytes - stats.progress_bytes) / download_speed_bps)
        } else {
            None
        };

        let progress_pct = if stats.total_bytes > 0 {
            ((stats.progress_bytes as f64 / stats.total_bytes as f64) * 100.0).clamp(0.0, 100.0)
        } else if stats.finished {
            100.0
        } else {
            0.0
        };

        let state = match stats.state {
            TorrentStatsState::Error => "error",
            TorrentStatsState::Initializing { .. } => "initializing",
            TorrentStatsState::Paused => {
                if stats.finished {
                    "completed"
                } else {
                    "paused"
                }
            }
            TorrentStatsState::Live => {
                if stats.finished {
                    "seeding"
                } else {
                    "downloading"
                }
            }
        }
        .to_string();

        TorrentStatus {
            info_hash,
            name,
            state,
            progress_bytes: stats.progress_bytes,
            total_bytes: stats.total_bytes,
            uploaded_bytes: stats.uploaded_bytes,
            progress_pct,
            download_speed_bps,
            upload_speed_bps,
            eta_secs,
            peers_live,
            peers_connecting,
            peers_seen,
            finished: stats.finished,
            paused: handle.is_paused(),
            error: stats.error,
            output_folder,
            listen_port,
            files,
            file_revision: Some(revision),
            file_progress,
        }
    }

    pub async fn add_torrent(
        self: &Arc<Self>,
        req: AddTorrentReq,
        app: Option<AppHandle>,
    ) -> Result<TorrentStatus, String> {
        let inspected = self.inspect_source(&req.source).await?;
        let info_hash = inspected.info_hash.clone();
        let id20 = Id20::from_str(&info_hash).map_err(|e| format!("Invalid info_hash: {e}"))?;

        let deletions = self.pending_file_deletes.lock().await;
        if deletions.contains_key(&info_hash)
            || tokio::fs::try_exists(self.file_delete_path(&info_hash))
                .await
                .map_err(|error| error.to_string())?
        {
            return Err("Retry deleting this torrent's remaining files, or remove the transfer while keeping its files, before adding it again.".into());
        }

        // If this is a retry after discovery failed, use the latest settings even when the
        // background reconciliation tick has not run yet.
        self.reconcile_session_locked(false).await?;
        let session = self.ensure_session().await?;
        let listen_port = session.listen_addr().map(|a| a.port());
        let cache_dir = self.stream_cache_root().await.join(&info_hash);

        // If already managed in session, return (and optionally unpause / update file selection).
        let check_mode = |folder: &Path| {
            if req.is_stream && folder != cache_dir {
                return Err("This torrent is already in your downloads. Play it from Downloads or your library.".into());
            }
            if !req.is_stream && folder == cache_dir {
                return Err("This torrent is already a stream. Use Keep in Library in Torrents to save it permanently.".into());
            }
            Ok::<(), String>(())
        };
        if let Some(existing) = session.get(TorrentIdOrHash::Hash(id20)) {
            check_mode(existing.output_folder())?;
            let current = existing
                .only_files()
                .map(|files| files.into_iter().collect::<HashSet<_>>());
            let requested = if req.extend_selection {
                // None on the handle means every file is already included. Only expand a subset
                // to all when the caller has actually inspected the file list.
                current.as_ref().map(|selected| {
                    let mut next = selected.clone();
                    if let Some(only) = &req.only_files {
                        next.extend(only);
                    } else if inspected.metadata_ready {
                        next.extend(inspected.files.iter().map(|file| file.index));
                    }
                    next
                })
            } else {
                req.only_files
                    .as_ref()
                    .map(|only| only.iter().copied().collect())
            };
            if let Some(set) = requested.filter(|set| Some(set) != current.as_ref()) {
                session.update_only_files(&existing, &set).await
                    .map_err(|e| format!("Could not add the selected files. Wait for file checking to finish and retry: {e:#}"))?;
            }
            if !req.paused && existing.is_paused() && !existing.stats().finished {
                let _ = session.unpause(&existing).await;
            }
            let status = Self::status_from_handle(&existing, listen_port);
            self.update_marker(&session, &existing, &status).await;
            return Ok(status);
        }

        let target_dir = if req.is_stream {
            tokio::fs::create_dir_all(&cache_dir).await.map_err(|e| {
                format!("Cannot create stream cache '{}': {e}", cache_dir.display())
            })?;
            cache_dir.clone()
        } else {
            let base = req
                .output_folder
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| self.downloads.clone());
            let name = sanitize_folder_name(
                req.sub_folder
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(&inspected.name),
            );
            let records = self.app_data_dir.join("torrent-download-folders");
            let error_path = base.clone();
            let hash = info_hash.clone();
            tokio::task::spawn_blocking(move || {
                claim_download_folder(&records, &base, &name, &hash)
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| {
                format!(
                    "Cannot reserve a download folder in '{}': {e}",
                    error_path.display()
                )
            })?
        };
        let target_dir_str = target_dir.to_string_lossy().into_owned();

        let initial_peers: Option<Vec<SocketAddr>> = req.initial_peers.as_ref().map(|list| {
            list.iter()
                .filter_map(|s| s.parse::<SocketAddr>().ok())
                .collect()
        });

        let mut opts = AddTorrentOptions {
            paused: req.paused,
            only_files: req.only_files.clone(),
            overwrite: true,
            output_folder: Some(target_dir_str.clone()),
            initial_peers,
            sequential: Some(req.is_stream),
            magnet_metadata_timeout: Some(MAGNET_METADATA_LIMIT),
            ..Default::default()
        };

        let cached_bytes = self
            .cached_torrent_bytes
            .lock()
            .unwrap()
            .get(&info_hash)
            .cloned();

        if let Some(cached) = cached_bytes {
            if inspected.is_magnet && !req.paused && opts.initial_peers.is_none() {
                opts.initial_peers = cached.recent_peer(&session).map(|address| vec![address]);
            }
            let resp = session
                .add_torrent(AddTorrent::from_bytes(cached.bytes), Some(opts))
                .await
                .map_err(|e| format!("Failed to add torrent: {e:#}"))?;
            let handle = resp
                .into_handle()
                .ok_or_else(|| "Unexpected list-only response when adding torrent".to_string())?;
            let status = Self::status_from_handle(&handle, listen_port);
            self.update_marker(&session, &handle, &status).await;
            return Ok(status);
        }

        // Unresolved magnet link: check if already resolving in background
        {
            let pending = self.pending_magnets.lock().unwrap();
            if let Some(pm) = pending.get(&info_hash) {
                check_mode(Path::new(&pm.output_folder))?;
                return Ok(TorrentStatus {
                    info_hash: pm.info_hash.clone(),
                    name: pm.name.clone(),
                    state: if pm.error.is_some() {
                        "error".into()
                    } else {
                        "resolving".into()
                    },
                    progress_bytes: 0,
                    total_bytes: 0,
                    uploaded_bytes: 0,
                    progress_pct: 0.0,
                    download_speed_bps: 0,
                    upload_speed_bps: 0,
                    eta_secs: None,
                    peers_live: 0,
                    peers_connecting: 0,
                    peers_seen: 0,
                    finished: false,
                    paused: pm.paused,
                    error: pm.error.clone(),
                    output_folder: pm.output_folder.clone(),
                    listen_port,
                    files: Vec::new(),
                    file_revision: None,
                    file_progress: None,
                });
            }
        }

        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Result<TorrentStatus, String>>();
        let mgr_clone = self.clone();
        let session_clone = session.clone();
        let source_owned = req.source.trim().to_string();
        let hash_clone = info_hash.clone();

        let (start_tx, start_rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            if start_rx.await.is_err() {
                return;
            }
            let res = session_clone
                .add_torrent(AddTorrent::from_url(source_owned), Some(opts))
                .await;
            match res {
                Ok(resp) => {
                    mgr_clone
                        .pending_magnets
                        .lock()
                        .unwrap()
                        .remove(&hash_clone);
                    if let Some(handle) = resp.into_handle() {
                        let _ = handle.with_metadata(|m| {
                            mgr_clone
                                .cached_torrent_bytes
                                .lock()
                                .unwrap()
                                .insert(hash_clone.clone(), m.torrent_bytes.to_vec());
                        });
                        let st = Self::status_from_handle(
                            &handle,
                            session_clone.listen_addr().map(|a| a.port()),
                        );
                        mgr_clone.update_marker(&session_clone, &handle, &st).await;
                        if let Some(app_h) = app.as_ref() {
                            let _ = app_h.emit("torrent-metadata-ready", &st);
                        }
                        let _ = done_tx.send(Ok(st));
                    }
                }
                Err(e) => {
                    let msg = format!("{e:#}");
                    if let Some(pm) = mgr_clone
                        .pending_magnets
                        .lock()
                        .unwrap()
                        .get_mut(&hash_clone)
                    {
                        pm.error = Some(msg.clone());
                    }
                    let _ = done_tx.send(Err(msg));
                }
            }
        });

        self.pending_magnets.lock().unwrap().insert(
            info_hash.clone(),
            PendingMagnet {
                info_hash: info_hash.clone(),
                name: inspected.name.clone(),
                output_folder: target_dir_str.clone(),
                paused: req.paused,
                error: None,
                task,
            },
        );
        let _ = start_tx.send(());

        match tokio::time::timeout(Duration::from_millis(350), done_rx).await {
            Ok(Ok(Ok(status))) => Ok(status),
            Ok(Ok(Err(err))) => Err(err),
            _ => Ok(TorrentStatus {
                info_hash,
                name: inspected.name,
                state: "resolving".into(),
                progress_bytes: 0,
                total_bytes: 0,
                uploaded_bytes: 0,
                progress_pct: 0.0,
                download_speed_bps: 0,
                upload_speed_bps: 0,
                eta_secs: None,
                peers_live: 0,
                peers_connecting: 0,
                peers_seen: 0,
                finished: false,
                paused: req.paused,
                error: None,
                output_folder: target_dir_str,
                listen_port,
                files: Vec::new(),
                file_revision: None,
                file_progress: None,
            }),
        }
    }

    #[cfg(test)]
    pub async fn list_torrents(&self) -> Vec<TorrentStatus> {
        self.list_torrents_with_revisions(None).await
    }

    #[cfg(any(target_os = "macos", test))]
    async fn has_active_download(&self) -> bool {
        if self
            .pending_magnets
            .lock()
            .unwrap()
            .values()
            .any(|pending| pending.error.is_none() && !pending.paused)
        {
            return true;
        }
        let session = self.session.lock().await.clone();
        session.is_some_and(|session| {
            session.with_torrents(|torrents| {
                for (_, handle) in torrents {
                    if !handle.is_paused()
                        && matches!(Self::activity_state(handle), "initializing" | "downloading")
                    {
                        return true;
                    }
                }
                false
            })
        })
    }

    fn activity_state(handle: &ManagedTorrent) -> &'static str {
        handle.with_state(|state| match state {
            ManagedTorrentState::Initializing(_) => "initializing",
            ManagedTorrentState::Paused(_) => "paused",
            ManagedTorrentState::Live(live) if live.get_hns().is_some_and(|h| h.finished()) => {
                "seeding"
            }
            ManagedTorrentState::Live(_) => "downloading",
            _ => "error",
        })
    }

    pub async fn activity_states(&self) -> Vec<(&'static str, bool)> {
        let session = self.session.lock().await.clone();
        let (seen, mut states) = session
            .map(|session| {
                session.with_torrents(|iter| {
                    let mut seen = HashSet::new();
                    let mut states = Vec::new();
                    for (_, handle) in iter {
                        seen.insert(handle.info_hash().as_string());
                        states.push((Self::activity_state(handle), handle.is_paused()));
                    }
                    (seen, states)
                })
            })
            .unwrap_or_default();
        for (hash, pending) in self.pending_magnets.lock().unwrap().iter() {
            if !seen.contains(hash) && pending.error.is_none() {
                states.push(("resolving", pending.paused));
            }
        }
        states
    }

    pub(crate) async fn unfinished_paths(&self, audio: bool) -> HashSet<PathBuf> {
        let Some(session) = self.session.lock().await.clone() else {
            return HashSet::new();
        };
        session.with_torrents(|torrents| {
            let mut partial = HashSet::new();
            for (_, handle) in torrents {
                let _ = handle.with_metadata(|meta| {
                    let mut progress = None;
                    for (index, file) in meta.file_infos.iter().enumerate() {
                        let media = if audio {
                            crate::music::has_audio_extension(&file.relative_filename)
                        } else {
                            crate::scanner::has_video_extension(&file.relative_filename)
                        };
                        if file.attrs.padding || !media {
                            continue;
                        }
                        let bytes = progress.get_or_insert_with(|| handle.stats().file_progress);
                        if bytes.get(index).copied().unwrap_or_default() < file.len {
                            partial.insert(crate::music::audio_path_key(
                                &handle.output_folder().join(&file.relative_filename),
                            ));
                        }
                    }
                });
            }
            partial
        })
    }

    // On restart an older session may not have a marker yet. Only access disk on state changes.
    async fn update_marker(
        &self,
        session: &Session,
        handle: &ManagedTorrent,
        status: &TorrentStatus,
    ) {
        let mut markers = self.download_markers.lock().await;
        if markers.get(&status.info_hash) == Some(&status.finished) {
            return;
        }
        // A poll can have read the old handle just before cleanup took the marker lock.
        // Never recreate its active marker after the handle has been removed or replaced.
        if !session
            .get(TorrentIdOrHash::Hash(handle.info_hash()))
            .is_some_and(|current| std::ptr::eq(current.as_ref(), handle))
        {
            return;
        }
        match markers::publish(&self.app_data_dir, handle, !status.finished, false).await {
            Ok(()) => {
                markers.insert(status.info_hash.clone(), status.finished);
            }
            Err(error) => eprintln!("[torrents] could not update download marker: {error}"),
        }
    }

    async fn list_torrents_with_revisions(
        &self,
        known: Option<&HashMap<String, TorrentFileRevision>>,
    ) -> Vec<TorrentStatus> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();

        let existing_session = { self.session.lock().await.clone() };
        let listen_port = existing_session
            .as_ref()
            .and_then(|s| s.listen_addr().map(|a| a.port()));

        if let Some(session) = existing_session {
            let handles = session
                .with_torrents(|iter| iter.map(|(_, handle)| handle.clone()).collect::<Vec<_>>());
            for handle in handles {
                let revision = known.and_then(|known| known.get(&handle.info_hash().as_string()));
                let st = Self::status_with_file_revision(&handle, listen_port, revision);
                self.update_marker(&session, &handle, &st).await;
                seen.insert(st.info_hash.clone());
                out.push(st);
            }
            if let Some(map) = FILE_LISTS.lock().unwrap().as_mut() {
                map.retain(|hash, _| seen.contains(hash));
            }
        }

        let pending = self.pending_magnets.lock().unwrap();
        for (hash, pm) in pending.iter() {
            if seen.contains(hash) {
                continue;
            }
            out.push(TorrentStatus {
                info_hash: pm.info_hash.clone(),
                name: pm.name.clone(),
                state: if pm.error.is_some() {
                    "error".into()
                } else {
                    "resolving".into()
                },
                progress_bytes: 0,
                total_bytes: 0,
                uploaded_bytes: 0,
                progress_pct: 0.0,
                download_speed_bps: 0,
                upload_speed_bps: 0,
                eta_secs: None,
                peers_live: 0,
                peers_connecting: 0,
                peers_seen: 0,
                finished: false,
                paused: pm.paused,
                error: pm.error.clone(),
                output_folder: pm.output_folder.clone(),
                listen_port,
                files: Vec::new(),
                file_revision: None,
                file_progress: None,
            });
        }

        out
    }

    fn download_delete_plan(
        &self,
        handle: &ManagedTorrent,
        hash: &str,
        delete_included: bool,
    ) -> Result<TorrentFileDelete, String> {
        let folder = handle.output_folder().to_path_buf();
        let selected = handle
            .only_files()
            .map(|files| files.into_iter().collect::<HashSet<_>>());
        let records = self.app_data_dir.join("torrent-download-folders");
        let owned = selected.is_some()
            && recorded_download_folder(&records, hash).is_some_and(|record| {
                record.path == folder
                    && download_folder_identity(&folder).as_ref() == Some(&record.identity)
            });
        let mut files = Vec::new();
        let mut empty_placeholders = Vec::new();
        handle
            .with_metadata(|meta| {
                for (index, file) in meta
                    .file_infos
                    .iter()
                    .enumerate()
                    .filter(|(_, file)| !file.attrs.padding)
                {
                    if selected
                        .as_ref()
                        .is_none_or(|selected| selected.contains(&index))
                    {
                        if delete_included {
                            files.push(file.relative_filename.to_path_buf());
                        }
                    } else if owned && file.len > 0 {
                        empty_placeholders.push(file.relative_filename.to_path_buf());
                    }
                }
            })
            .map_err(|e| format!("Could not read torrent files: {e:#}"))?;
        if files.iter().chain(&empty_placeholders).any(|path| {
            path.as_os_str().is_empty()
                || path
                    .components()
                    .any(|part| !matches!(part, Component::Normal(_)))
        }) {
            return Err("The torrent contains an invalid file path.".into());
        }
        let folder_identity =
            download_folder_identity(&folder).ok_or("Could not verify the download folder.")?;
        let identities = files
            .iter()
            .filter_map(|path| Some((path.clone(), deletion_identity(&folder.join(path))?)))
            .collect();
        Ok(TorrentFileDelete::Download {
            folder,
            folder_identity,
            files,
            identities,
            empty_placeholders,
        })
    }

    fn file_delete_path(&self, hash: &str) -> PathBuf {
        self.app_data_dir
            .join("torrent-file-deletes")
            .join(format!("{hash}.json"))
    }

    async fn save_download_delete(
        &self,
        path: &Path,
        plan: &TorrentFileDelete,
    ) -> Result<(), String> {
        let content = serde_json::to_vec(plan).map_err(|error| error.to_string())?;
        let write = async {
            tokio::fs::create_dir_all(path.parent().unwrap()).await?;
            let temporary = path.with_extension("tmp");
            let mut file = tokio::fs::File::create(&temporary).await?;
            file.write_all(&content).await?;
            file.sync_all().await?;
            drop(file);
            tokio::fs::rename(temporary, path).await
        };
        write
            .await
            .map_err(|error| format!("Could not save the torrent cleanup plan: {error}"))
    }

    pub async fn action(
        &self,
        info_hash: &str,
        action: &str,
        stream_cache_path: Option<&Path>,
    ) -> Result<(), String> {
        let clean_hash = info_hash.trim().to_ascii_lowercase();
        let id20 = Id20::from_str(&clean_hash).map_err(|e| format!("Invalid torrent hash: {e}"))?;

        if matches!(
            action,
            "delete_keep_files" | "delete_with_files" | "delete_stream_cache" | "remove_transfer"
        ) {
            let mut deletions = self.pending_file_deletes.lock().await;
            let saved_delete = self.file_delete_path(&clean_hash);
            if action != "remove_transfer" && !deletions.contains_key(&clean_hash) {
                match tokio::fs::read(&saved_delete).await {
                    Ok(bytes) => {
                        let plan = serde_json::from_slice::<TorrentFileDelete>(&bytes).map_err(
                            |error| format!("Could not load the torrent cleanup plan: {error}"),
                        )?;
                        if !matches!(plan, TorrentFileDelete::Download { .. }) {
                            return Err("Could not verify the saved download cleanup plan.".into());
                        }
                        deletions.insert(clean_hash.clone(), plan);
                    }
                    Err(error) if error.kind() == ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(format!("Could not load the torrent cleanup plan: {error}"))
                    }
                }
            }
            let cache_dir = self.stream_cache_root().await.join(&clean_hash);
            let cache_only = action == "delete_stream_cache" || stream_cache_path.is_some();
            let session = self.session.lock().await.clone();
            if cache_only
                && (stream_cache_path != Some(cache_dir.as_path())
                    || session
                        .as_ref()
                        .and_then(|s| s.get(TorrentIdOrHash::Hash(id20)))
                        .is_some_and(|h| h.output_folder() != cache_dir)
                    || matches!(
                        deletions.get(&clean_hash),
                        Some(TorrentFileDelete::Download { .. })
                    )
                    || self
                        .pending_magnets
                        .lock()
                        .unwrap()
                        .get(&clean_hash)
                        .is_some_and(|p| Path::new(&p.output_folder) != cache_dir))
            {
                return Err(
                    "This torrent is outside the configured stream cache. Its files were kept."
                        .into(),
                );
            }
            self.cached_torrent_bytes
                .lock()
                .unwrap()
                .remove(&clean_hash);
            forget_file_list(&clean_hash);
            let pending = self.pending_magnets.lock().unwrap().remove(&clean_hash);
            let cancelled_pending = pending.is_some();
            if let Some(pending) = pending {
                pending.task.abort();
                let _ = pending.task.await;
            }
            let handle = session
                .as_ref()
                .and_then(|s| s.get(TorrentIdOrHash::Hash(id20)));
            if cache_only
                && handle
                    .as_ref()
                    .is_some_and(|h| h.output_folder() != cache_dir)
            {
                return Err(
                    "This torrent is outside the configured stream cache. Its files were kept."
                        .into(),
                );
            }
            let delete_files = matches!(action, "delete_with_files" | "delete_stream_cache");
            let mut markers = self.download_markers.lock().await;
            if delete_files && !deletions.contains_key(&clean_hash) {
                let plan = if cache_only {
                    TorrentFileDelete::StreamCache(cache_dir)
                } else if let Some(handle) = handle.as_ref() {
                    let folder = handle.output_folder().to_path_buf();
                    if folder == cache_dir {
                        TorrentFileDelete::StreamCache(cache_dir)
                    } else {
                        let needs_pause = handle.with_state(|state| {
                            matches!(
                                state,
                                ManagedTorrentState::Initializing(_) | ManagedTorrentState::Live(_)
                            )
                        });
                        if let Some(session) = session.as_ref().filter(|_| needs_pause) {
                            if let Err(error) = session.pause(handle).await {
                                if !handle.is_paused() {
                                    return Err(format!(
                                        "Could not pause torrent before deleting files: {error:#}"
                                    ));
                                }
                            }
                        }
                        markers::publish(&self.app_data_dir, handle, false, true)
                            .await
                            .map_err(|error| {
                                format!("Could not record the incomplete files: {error}")
                            })?;
                        tokio::time::timeout(Duration::from_secs(5), handle.prepare_file_removal()).await
                            .map_err(|_| "The torrent is still preparing files. Try deleting it again shortly.")?
                            .map_err(|error| format!("Could not stop torrent before deleting files: {error:#}"))?;
                        self.download_delete_plan(handle, &clean_hash, true)?
                    }
                } else if cancelled_pending {
                    // A magnet without a torrent handle has no known download files.
                    return Ok(());
                } else {
                    return Err("This torrent is no longer active. Delete its downloaded files from the Library.".into());
                };
                if matches!(plan, TorrentFileDelete::Download { .. }) {
                    self.save_download_delete(&saved_delete, &plan).await?;
                }
                deletions.insert(clean_hash.clone(), plan);
            }

            let keep_cleanup = (!delete_files && !cache_only)
                .then(|| {
                    handle.as_ref().and_then(|handle| {
                        self.download_delete_plan(handle, &clean_hash, false).ok()
                    })
                })
                .flatten();

            if let (Some(session), Some(handle)) = (session, handle) {
                if !delete_files && !cache_only && markers.get(&clean_hash) != Some(&true) {
                    markers::publish(&self.app_data_dir, &handle, false, false)
                        .await
                        .map_err(|error| {
                            format!("Could not record the incomplete files: {error}")
                        })?;
                }
                markers.remove(&clean_hash);
                session
                    .delete(TorrentIdOrHash::Hash(id20), false)
                    .await
                    .map_err(|e| format!("Could not stop torrent: {e:#}"))?;
            }

            if delete_files {
                if let Some(plan) = deletions.get(&clean_hash) {
                    plan.remove().await?;
                }
            }
            if let Some(cleanup) = keep_cleanup {
                // Stopping seeding still keeps every real file. Empty placeholders are best-effort.
                let _ = cleanup.remove().await;
            }
            // Automatic seeding cleanup must leave failed file deletions available to retry.
            if action != "delete_keep_files" {
                match tokio::fs::remove_file(&saved_delete).await {
                    Ok(()) => {}
                    Err(error) if error.kind() == ErrorKind::NotFound => {}
                    Err(error) => return Err(format!("Could not finish torrent cleanup: {error}")),
                }
                deletions.remove(&clean_hash);
            }
            return Ok(());
        }

        let deletions = self.pending_file_deletes.lock().await;
        if matches!(action, "discard_pending_error" | "pause_pending") {
            let pending = {
                let mut magnets = self.pending_magnets.lock().unwrap();
                if magnets
                    .get(&clean_hash)
                    .is_some_and(|m| action == "pause_pending" || m.error.is_some())
                {
                    magnets.remove(&clean_hash)
                } else {
                    None
                }
            };
            if let Some(pending) = pending {
                pending.task.abort();
                let _ = pending.task.await;
            }
            if action == "discard_pending_error" {
                return Ok(());
            }
        }

        let session = self.session.lock().await.clone();
        let handle = session
            .as_ref()
            .and_then(|s| s.get(TorrentIdOrHash::Hash(id20)));
        match action {
            "pause" | "pause_pending" => {
                if let (Some(session), Some(h)) = (session, handle) {
                    let errored =
                        h.with_state(|s| matches!(s, librqbit::ManagedTorrentState::Error(_)));
                    if !h.is_paused() && !errored {
                        session.pause(&h).await.map_err(|e| format!("{e:#}"))?;
                    }
                }
                Ok(())
            }
            "resume" => {
                if deletions.contains_key(&clean_hash)
                    || tokio::fs::try_exists(self.file_delete_path(&clean_hash))
                        .await
                        .map_err(|error| error.to_string())?
                {
                    return Err(
                        "Finish the pending file cleanup or remove the transfer before resuming."
                            .into(),
                    );
                }
                if let (Some(session), Some(h)) = (session, handle) {
                    // A torrent stopped by an error (disk full, a share that dropped) starts again
                    // from its files: it used to stay at "Error" until removed and added again.
                    let errored =
                        h.with_state(|s| matches!(s, librqbit::ManagedTorrentState::Error(_)));
                    if h.is_paused() || errored {
                        if errored
                            && !tokio::fs::metadata(h.output_folder())
                                .await
                                .is_ok_and(|meta| meta.is_dir())
                        {
                            return Err(
                                "Reconnect the download folder before resuming this torrent."
                                    .into(),
                            );
                        }
                        session.unpause(&h).await.map_err(|e| format!("{e:#}"))?;
                    }
                } else {
                    return Err("The saved transfer is unavailable. Reconnect its drive and restart TruongFlix or add it again.".into());
                }
                Ok(())
            }
            other => Err(format!("Unknown torrent action: {other}")),
        }
    }

    pub async fn set_only_files(
        &self,
        info_hash: &str,
        only_files: Vec<usize>,
    ) -> Result<(), String> {
        let id20 =
            Id20::from_str(info_hash.trim()).map_err(|e| format!("Invalid info_hash: {e}"))?;
        let session = self.ensure_session().await?;
        if let Some(handle) = session.get(TorrentIdOrHash::Hash(id20)) {
            let set: HashSet<usize> = only_files.into_iter().collect();
            session
                .update_only_files(&handle, &set)
                .await
                .map_err(|e| format!("Failed to update file selection: {e:#}"))?;
        }
        Ok(())
    }

    async fn ensure_stream_server(self: &Arc<Self>) -> Result<(u16, String), String> {
        let mgr = self.clone();
        self.stream_server
            .get_or_try_init(|| async move {
                let listener = TcpListener::bind("127.0.0.1:0")
                    .await
                    .map_err(|e| format!("Failed to bind local torrent stream server: {e}"))?;
                let port = listener
                    .local_addr()
                    .map_err(|e| format!("Failed to inspect local stream port: {e}"))?
                    .port();
                let secret = random_hex_128();
                let secret_for_loop = secret.clone();
                let mgr_for_loop = mgr.clone();

                // At most 32 connections at once (players open a few per seek).
                let slots = Arc::new(tokio::sync::Semaphore::new(32));
                tokio::spawn(async move {
                    loop {
                        let Ok((socket, _)) = listener.accept().await else {
                            break;
                        };
                        let Ok(slot) = slots.clone().try_acquire_owned() else {
                            continue;
                        };
                        let mgr_conn = mgr_for_loop.clone();
                        let sec_conn = secret_for_loop.clone();
                        tokio::spawn(async move {
                            let _ = serve_stream_connection(socket, mgr_conn, sec_conn).await;
                            drop(slot);
                        });
                    }
                });

                Ok((port, secret))
            })
            .await
            .cloned()
    }

    pub async fn stream_url(
        self: &Arc<Self>,
        info_hash: &str,
        file_index: Option<usize>,
    ) -> Result<String, String> {
        let id20 =
            Id20::from_str(info_hash.trim()).map_err(|e| format!("Invalid info_hash: {e}"))?;
        let session = self.ensure_session().await?;

        // Wait up to 20s if magnet metadata is currently resolving in background.
        let handle = {
            let mut found = session.get(TorrentIdOrHash::Hash(id20));
            if found.is_none() {
                for _ in 0..80 {
                    let has_pending = self
                        .pending_magnets
                        .lock()
                        .unwrap()
                        .contains_key(&id20.as_string());
                    if !has_pending {
                        found = session.get(TorrentIdOrHash::Hash(id20));
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    found = session.get(TorrentIdOrHash::Hash(id20));
                    if found.is_some() {
                        break;
                    }
                }
            }
            found.ok_or_else(|| {
                "Torrent is not active or metadata has not resolved yet".to_string()
            })?
        };

        let deletions = self.pending_file_deletes.lock().await;
        let hash = id20.as_string();
        if deletions.contains_key(&hash)
            || tokio::fs::try_exists(self.file_delete_path(&hash))
                .await
                .map_err(|error| error.to_string())?
        {
            return Err("Finish the pending file cleanup before streaming this torrent.".into());
        }
        let current = self
            .session
            .lock()
            .await
            .as_ref()
            .and_then(|s| s.get(TorrentIdOrHash::Hash(id20)));
        if !current.is_some_and(|current| Arc::ptr_eq(&current, &handle)) {
            return Err("This transfer was removed before playback started.".into());
        }
        let chosen_idx = match file_index {
            Some(i) => i,
            None => handle
                .with_metadata(|meta| {
                    meta.file_infos
                        .iter()
                        .enumerate()
                        .filter(|(_, fi)| !fi.attrs.padding)
                        .max_by_key(|(_, fi)| {
                            (is_video_candidate(&fi.relative_filename, fi.len), fi.len)
                        })
                        .map(|(idx, _)| idx)
                        .unwrap_or(0)
                })
                .map_err(|e| format!("Torrent metadata unavailable: {e:#}"))?,
        };

        // Ensure the chosen file is enabled in `only_files` if a subset was selected.
        if let Some(current_only) = handle.only_files() {
            if !current_only.contains(&chosen_idx) {
                let mut updated: HashSet<usize> = current_only.into_iter().collect();
                updated.insert(chosen_idx);
                let _ = session.update_only_files(&handle, &updated).await;
            }
        }

        if handle.is_paused() && !handle.stats().finished {
            let _ = session.unpause(&handle).await;
        }
        drop(deletions);

        let (port, secret) = self.ensure_stream_server().await?;
        Ok(format!(
            "http://127.0.0.1:{port}/torrent/{secret}/{}/{chosen_idx}",
            id20.as_string()
        ))
    }
}

/// Resolves once the other side has closed the connection (or it broke).
async fn peer_gone(socket: &TcpStream) {
    let mut probe = [0u8; 1];
    loop {
        match socket.peek(&mut probe).await {
            Ok(0) | Err(_) => return,
            // It sent more (a pipelined request): check again later.
            Ok(_) => tokio::time::sleep(Duration::from_secs(1)).await,
        }
    }
}

async fn serve_stream_connection(
    mut socket: TcpStream,
    mgr: Arc<TorrentManager>,
    expected_secret: String,
) -> Result<(), ()> {
    let _ = socket.set_nodelay(true);
    let mut hdr_buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        let n = tokio::time::timeout(Duration::from_secs(10), socket.read(&mut chunk))
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?;
        if n == 0 {
            return Err(());
        }
        hdr_buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = hdr_buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if hdr_buf.len() > 16 * 1024 {
            return Err(());
        }
    };

    let req_text = String::from_utf8_lossy(&hdr_buf[..header_end]);
    let mut lines = req_text.split("\r\n");
    let first_line = lines.next().ok_or(())?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next().ok_or(())?;
    let raw_path = parts.next().ok_or(())?;

    if method != "GET" && method != "HEAD" {
        let _ = socket
            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return Ok(());
    }

    let path_only = raw_path.split('?').next().unwrap_or(raw_path);
    // Expected: /torrent/<secret>/<info_hash>/<file_idx>
    let segs: Vec<&str> = path_only.trim_start_matches('/').split('/').collect();
    if segs.len() < 4 || segs[0] != "torrent" {
        let _ = socket
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return Ok(());
    }
    if segs[1] != expected_secret {
        let _ = socket
            .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return Ok(());
    }

    let Ok(id20) = Id20::from_str(segs[2]) else {
        let _ = socket
            .write_all(
                b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .await;
        return Ok(());
    };
    let Ok(file_idx) = segs[3].parse::<usize>() else {
        let _ = socket
            .write_all(
                b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .await;
        return Ok(());
    };

    let mut range_header: Option<String> = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range_header = Some(v.trim().to_string());
            }
        }
    }

    let session = mgr.ensure_session().await.map_err(|_| ())?;
    let Some(handle) = session.get(TorrentIdOrHash::Hash(id20)) else {
        let _ = socket
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return Ok(());
    };

    let _ = tokio::time::timeout(Duration::from_secs(15), handle.wait_until_initialized()).await;

    let mime = handle
        .with_metadata(|m| {
            m.file_infos
                .get(file_idx)
                .map(|fi| content_type_for_path(&fi.relative_filename))
                .unwrap_or("application/octet-stream")
        })
        .unwrap_or("application/octet-stream");

    let mut fstream = match handle.clone().stream(file_idx).await {
        Ok(s) => s,
        Err(_) => {
            let _ = socket
                .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            return Ok(());
        }
    };

    let total = fstream.len();
    let (status_line, start, end, content_range_hdr) = if let Some(rh) = range_header {
        if let Some((s, e)) = parse_byte_range(&rh, total) {
            (
                "HTTP/1.1 206 Partial Content",
                s,
                e,
                format!("Content-Range: bytes {s}-{e}/{total}\r\n"),
            )
        } else {
            let hdr = format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = socket.write_all(hdr.as_bytes()).await;
            return Ok(());
        }
    } else if total == 0 {
        ("HTTP/1.1 200 OK", 0, 0, String::new())
    } else {
        ("HTTP/1.1 200 OK", 0, total - 1, String::new())
    };

    let body_len = if total == 0 { 0 } else { end - start + 1 };
    if start > 0 {
        fstream.seek(SeekFrom::Start(start)).await.map_err(|_| ())?;
    }

    let response_hdr = format!(
        "{status_line}\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\n{content_range_hdr}Content-Length: {body_len}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    );
    socket
        .write_all(response_hdr.as_bytes())
        .await
        .map_err(|_| ())?;

    if method == "HEAD" || body_len == 0 {
        let _ = socket.flush().await;
        return Ok(());
    }

    let mut remaining = body_len;
    let mut buf = vec![0u8; 64 * 1024];
    while remaining > 0 {
        let to_read = (remaining as usize).min(buf.len());
        // Waiting for a piece ends when the player hangs up (it seeked elsewhere) or nothing arrives
        // for 5 minutes: an abandoned request used to keep asking for pieces at the old spot forever.
        let n = tokio::select! {
            read = tokio::time::timeout(Duration::from_secs(300), fstream.read(&mut buf[..to_read])) => match read {
                Ok(Ok(n)) => n,
                _ => return Err(()),
            },
            _ = peer_gone(&socket) => return Err(()),
        };
        if n == 0 {
            break;
        }
        tokio::time::timeout(Duration::from_secs(60), socket.write_all(&buf[..n]))
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?;
        remaining -= n as u64;
    }
    let _ = socket.flush().await;
    Ok(())
}

// ============================================================================
// OS Default Handler Check & Registration (`magnet:` + `.torrent`)
// ============================================================================

#[cfg(target_os = "macos")]
mod macos_launch_services {
    use std::ffi::{c_char, c_void};

    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CFIndex = isize;
    type CFStringEncoding = u32;
    type LSRolesMask = u32;
    type OSStatus = i32;

    const K_CF_STRING_ENCODING_UTF8: CFStringEncoding = 0x0800_0100;
    const K_LS_ROLES_ALL: LSRolesMask = 0xFFFF_FFFF;
    const K_LS_ROLES_VIEWER: LSRolesMask = 0x0000_0002;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithBytes(
            alloc: CFAllocatorRef,
            bytes: *const u8,
            num_bytes: CFIndex,
            encoding: CFStringEncoding,
            is_external_representation: u8,
        ) -> CFStringRef;
        fn CFStringGetLength(the_string: CFStringRef) -> CFIndex;
        fn CFStringGetMaximumSizeForEncoding(
            length: CFIndex,
            encoding: CFStringEncoding,
        ) -> CFIndex;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: CFIndex,
            encoding: CFStringEncoding,
        ) -> u8;
        fn CFRelease(cf: CFTypeRef);
    }

    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSCopyDefaultHandlerForURLScheme(in_url_scheme: CFStringRef) -> CFStringRef;
        fn LSSetDefaultHandlerForURLScheme(
            in_url_scheme: CFStringRef,
            in_handler_bundle_id: CFStringRef,
        ) -> OSStatus;
        fn UTTypeCreatePreferredIdentifierForTag(
            in_tag_class: CFStringRef,
            in_tag: CFStringRef,
            in_conforming_to_uti: CFStringRef,
        ) -> CFStringRef;
        fn LSCopyDefaultRoleHandlerForContentType(
            in_content_type: CFStringRef,
            in_role: LSRolesMask,
        ) -> CFStringRef;
        fn LSSetDefaultRoleHandlerForContentType(
            in_content_type: CFStringRef,
            in_role: LSRolesMask,
            in_handler_bundle_id: CFStringRef,
        ) -> OSStatus;
    }

    struct CfStr(CFStringRef);
    impl CfStr {
        fn new(s: &str) -> Option<Self> {
            let ptr = unsafe {
                CFStringCreateWithBytes(
                    std::ptr::null(),
                    s.as_ptr(),
                    s.len() as CFIndex,
                    K_CF_STRING_ENCODING_UTF8,
                    0,
                )
            };
            if ptr.is_null() {
                None
            } else {
                Some(Self(ptr))
            }
        }

        fn from_owned(ptr: CFStringRef) -> Option<Self> {
            if ptr.is_null() {
                None
            } else {
                Some(Self(ptr))
            }
        }

        fn to_rust_string(&self) -> Option<String> {
            unsafe {
                let len = CFStringGetLength(self.0);
                let cap = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
                if cap <= 0 {
                    return None;
                }
                let mut buf = vec![0u8; cap as usize];
                let ok = CFStringGetCString(
                    self.0,
                    buf.as_mut_ptr() as *mut c_char,
                    cap,
                    K_CF_STRING_ENCODING_UTF8,
                );
                if ok == 0 {
                    return None;
                }
                let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
                Some(String::from_utf8_lossy(&buf[..nul]).into_owned())
            }
        }
    }

    impl Drop for CfStr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn torrent_uti() -> Option<CfStr> {
        let tag_class = CfStr::new("public.filename-extension")?;
        let ext = CfStr::new("torrent")?;
        let uti_ptr =
            unsafe { UTTypeCreatePreferredIdentifierForTag(tag_class.0, ext.0, std::ptr::null()) };
        CfStr::from_owned(uti_ptr)
    }

    pub fn check(bundle_id: &str) -> (bool, bool) {
        let magnet_ok = CfStr::new("magnet")
            .and_then(|s| CfStr::from_owned(unsafe { LSCopyDefaultHandlerForURLScheme(s.0) }))
            .and_then(|h| h.to_rust_string())
            .map(|h| h.eq_ignore_ascii_case(bundle_id))
            .unwrap_or(false);

        let torrent_ok = torrent_uti()
            .and_then(|uti| {
                CfStr::from_owned(unsafe {
                    LSCopyDefaultRoleHandlerForContentType(uti.0, K_LS_ROLES_VIEWER)
                })
                .or_else(|| {
                    CfStr::from_owned(unsafe {
                        LSCopyDefaultRoleHandlerForContentType(uti.0, K_LS_ROLES_ALL)
                    })
                })
            })
            .and_then(|h| h.to_rust_string())
            .map(|h| h.eq_ignore_ascii_case(bundle_id))
            .unwrap_or(false);

        (magnet_ok, torrent_ok)
    }

    pub fn register(bundle_id: &str) -> Result<(), String> {
        let bid = CfStr::new(bundle_id).ok_or_else(|| "Invalid bundle identifier".to_string())?;
        let scheme = CfStr::new("magnet").ok_or_else(|| "Invalid scheme".to_string())?;
        let status_magnet = unsafe { LSSetDefaultHandlerForURLScheme(scheme.0, bid.0) };

        let mut status_torrent = 0;
        if let Some(uti) = torrent_uti() {
            status_torrent =
                unsafe { LSSetDefaultRoleHandlerForContentType(uti.0, K_LS_ROLES_ALL, bid.0) };
        }
        if let Some(alt_uti) = CfStr::new("org.bittorrent.torrent") {
            let _ =
                unsafe { LSSetDefaultRoleHandlerForContentType(alt_uti.0, K_LS_ROLES_ALL, bid.0) };
        }

        if status_magnet != 0 && status_torrent != 0 {
            return Err(format!(
                "macOS LaunchServices returned status {status_magnet} / {status_torrent}"
            ));
        }
        Ok(())
    }
}

#[cfg(windows)]
mod windows_assoc {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use tauri::AppHandle;
    use tauri_plugin_deep_link::DeepLinkExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn run_reg(args: &[&str]) -> Result<String, String> {
        let out = Command::new(crate::system32("reg.exe"))
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("Failed to invoke reg.exe: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).into_owned())
        }
    }

    pub fn check(app: &AppHandle) -> (bool, bool) {
        let magnet_ok = app.deep_link().is_registered("magnet").unwrap_or(false);
        let torrent_ok = run_reg(&["query", r"HKCU\Software\Classes\.torrent", "/ve"])
            .map(|s| s.contains("TruongFlix.torrent"))
            .unwrap_or(false);
        (magnet_ok, torrent_ok)
    }

    pub fn register(app: &AppHandle) -> Result<(), String> {
        app.deep_link()
            .register("magnet")
            .map_err(|e| format!("Failed registering magnet protocol: {e}"))?;
        let exe = std::env::current_exe()
            .map_err(|e| format!("Cannot locate executable path: {e}"))?
            .to_string_lossy()
            .into_owned();
        let icon_val = format!("\"{exe}\",0");
        let cmd_val = format!("\"{exe}\" \"%1\"");

        run_reg(&[
            "add",
            r"HKCU\Software\Classes\TruongFlix.torrent",
            "/ve",
            "/d",
            "BitTorrent File",
            "/f",
        ])?;
        run_reg(&[
            "add",
            r"HKCU\Software\Classes\TruongFlix.torrent\DefaultIcon",
            "/ve",
            "/d",
            &icon_val,
            "/f",
        ])?;
        run_reg(&[
            "add",
            r"HKCU\Software\Classes\TruongFlix.torrent\shell\open\command",
            "/ve",
            "/d",
            &cmd_val,
            "/f",
        ])?;
        run_reg(&[
            "add",
            r"HKCU\Software\Classes\.torrent",
            "/ve",
            "/d",
            "TruongFlix.torrent",
            "/f",
        ])?;
        Ok(())
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub async fn torrent_configure(
    app: AppHandle,
    config: TorrentEngineConfig,
) -> Result<Option<u16>, String> {
    let mgr = global_manager(&app)?;
    mgr.configure(config).await
}

/// Starts the engine, which brings back the torrents saved by the last run (downloads carry on,
/// finished ones seed). It used to start only when something new was added or streamed, so after
/// a restart downloads sat at "Paused" with no way to resume them.
#[tauri::command]
pub async fn torrent_start(
    app: AppHandle,
    only_if_saved: Option<bool>,
) -> Result<Option<u16>, String> {
    let mgr = global_manager(&app)?;
    if only_if_saved == Some(true) {
        let path = mgr.app_data_dir.join("torrent-session/session.json");
        match tokio::fs::read(path).await {
            Ok(bytes) => {
                let db: serde_json::Value =
                    serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
                if db["torrents"]
                    .as_object()
                    .is_none_or(|entries| entries.is_empty())
                {
                    return Ok(None);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        }
    }
    let session = mgr.ensure_session().await?;
    Ok(session.listen_addr().map(|a| a.port()))
}

#[tauri::command]
pub async fn torrent_inspect(app: AppHandle, source: String) -> Result<InspectTorrentRes, String> {
    let mgr = global_manager(&app)?;
    mgr.inspect_source(&source).await
}

#[tauri::command]
pub async fn torrent_inspect_files(
    app: AppHandle,
    source: String,
    timeout_ms: Option<u64>,
) -> Result<InspectTorrentRes, String> {
    let mgr = global_manager(&app)?;
    mgr.inspect_files_live(&source, timeout_ms.unwrap_or(9_000))
        .await
}

#[tauri::command]
pub async fn torrent_add(app: AppHandle, req: AddTorrentReq) -> Result<TorrentStatus, String> {
    let mgr = global_manager(&app)?;
    mgr.add_torrent(req, Some(app)).await
}

#[tauri::command]
pub async fn torrent_list(
    app: AppHandle,
    known: Option<HashMap<String, TorrentFileRevision>>,
) -> Result<Vec<TorrentStatus>, String> {
    let mgr = global_manager(&app)?;
    Ok(mgr.list_torrents_with_revisions(known.as_ref()).await)
}

#[tauri::command]
pub async fn torrent_action(
    app: AppHandle,
    info_hash: String,
    action: String,
    stream_cache_path: Option<String>,
) -> Result<(), String> {
    let mgr = global_manager(&app)?;
    mgr.action(
        &info_hash,
        &action,
        stream_cache_path.as_deref().map(Path::new),
    )
    .await
}

#[tauri::command]
pub async fn torrent_set_only_files(
    app: AppHandle,
    info_hash: String,
    only_files: Vec<usize>,
) -> Result<(), String> {
    let mgr = global_manager(&app)?;
    mgr.set_only_files(&info_hash, only_files).await
}

#[tauri::command]
pub async fn torrent_stream_url(
    app: AppHandle,
    info_hash: String,
    file_index: Option<usize>,
) -> Result<String, String> {
    let mgr = global_manager(&app)?;
    mgr.stream_url(&info_hash, file_index).await
}

/// Read a bounded prefix to prioritise opening pieces without starting a player.
#[tauri::command]
pub async fn torrent_prime(
    app: AppHandle,
    info_hash: String,
    file_index: usize,
    bytes: u64,
) -> Result<(), String> {
    let url = global_manager(&app)?
        .stream_url(&info_hash, Some(file_index))
        .await?;
    let mut response = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|_| "Stream client unavailable")?
        .get(url)
        .header(
            "Range",
            format!("bytes=0-{}", bytes.clamp(1, 64 * 1024 * 1024) - 1),
        )
        .send()
        .await
        .map_err(|_| "Still connecting")?;
    if response.status().as_u16() != 206 {
        return Err("Stream not ready".into());
    }
    while response
        .chunk()
        .await
        .map_err(|_| "Buffering interrupted")?
        .is_some()
    {}
    Ok(())
}

#[tauri::command]
pub fn torrent_take_pending_links() -> Vec<String> {
    let mut q = PENDING_OPEN_LINKS.lock().unwrap();
    std::mem::take(&mut *q)
}

#[cfg(target_os = "linux")]
pub(crate) mod linux_assoc;

#[tauri::command]
pub fn torrent_check_os_handler(app: AppHandle) -> OsHandlerStatus {
    if crate::portable::active() {
        return OsHandlerStatus {
            magnet_registered: false,
            torrent_file_registered: false,
            platform: std::env::consts::OS.into(),
        };
    }
    #[cfg(target_os = "macos")]
    {
        let (m, t) = macos_launch_services::check(&app.config().identifier);
        OsHandlerStatus {
            magnet_registered: m,
            torrent_file_registered: t,
            platform: "macos".into(),
        }
    }
    #[cfg(windows)]
    {
        let (m, t) = windows_assoc::check(&app);
        OsHandlerStatus {
            magnet_registered: m,
            torrent_file_registered: t,
            platform: "windows".into(),
        }
    }
    #[cfg(target_os = "linux")]
    {
        let (m, t) = linux_assoc::check(&app);
        OsHandlerStatus {
            magnet_registered: m,
            torrent_file_registered: t,
            platform: "linux".into(),
        }
    }
}

#[tauri::command]
pub fn torrent_register_os_handler(app: AppHandle) -> Result<OsHandlerStatus, String> {
    if crate::portable::active() {
        return Err("Portable copies do not change default applications.".into());
    }
    #[cfg(target_os = "macos")]
    {
        macos_launch_services::register(&app.config().identifier)?;
        Ok(torrent_check_os_handler(app))
    }
    #[cfg(windows)]
    {
        windows_assoc::register(&app)?;
        Ok(torrent_check_os_handler(app))
    }
    #[cfg(target_os = "linux")]
    {
        linux_assoc::register(&app)?;
        Ok(torrent_check_os_handler(app))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use librqbit::CreateTorrentOptions;

    #[test]
    fn distinct_downloads_never_claim_each_others_folders() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path().join("downloads");
        let records = root.path().join("records");
        let original = base.join("Title");
        std::fs::create_dir_all(&original).unwrap();
        std::fs::write(original.join("episode.mkv"), b"existing video").unwrap();

        let first = claim_download_folder(&records, &base, "Title", "aaaaaaaaaaaa").unwrap();
        std::fs::write(first.join("episode.mkv"), b"first transfer").unwrap();
        let second = claim_download_folder(&records, &base, "Title", "bbbbbbbbbbbb").unwrap();
        assert_ne!(first, original);
        assert_ne!(first, second);
        assert_eq!(
            std::fs::read(original.join("episode.mkv")).unwrap(),
            b"existing video"
        );

        if download_folder_identity(&first).is_some() {
            assert_eq!(
                claim_download_folder(&records, &base, "Title", "aaaaaaaaaaaa").unwrap(),
                first
            );
            std::fs::rename(&first, base.join("Moved")).unwrap();
            std::fs::create_dir(&first).unwrap();
            assert_ne!(
                claim_download_folder(&records, &base, "Title", "aaaaaaaaaaaa").unwrap(),
                first
            );
        }
    }

    #[test]
    fn torrent_metadata_cache_stays_bounded() {
        let mut cache = TorrentBytesCache::default();
        for i in 0..TORRENT_BYTES_MAX_ENTRIES + 10 {
            cache.insert(format!("{i:040}"), vec![0; 10]);
        }
        assert_eq!(cache.entries.len(), TORRENT_BYTES_MAX_ENTRIES);
        assert!(cache.get(&format!("{:040}", 0)).is_none());
        assert!(cache
            .get(&format!("{:040}", TORRENT_BYTES_MAX_ENTRIES + 9))
            .is_some());
        cache.insert("big".into(), vec![0; TORRENT_BYTES_MAX_TOTAL]);
        assert_eq!(cache.entries.len(), 1);
        assert_eq!(cache.total, TORRENT_BYTES_MAX_TOTAL);
        cache.remove("big");
        assert_eq!(
            (cache.entries.len(), cache.total, cache.order.len()),
            (0, 0, 0)
        );
    }

    fn temp_test_dir(prefix: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "truongflix_torrent_test_{prefix}_{}_{}",
            std::process::id(),
            random_hex_128()
        ));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[tokio::test]
    async fn torrent_inspection_limits_local_metadata_reads() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("wrong-file.torrent");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(MAX_TORRENT_METADATA_BYTES as u64 + 1)
            .unwrap();
        let mgr = TorrentManager::new(root.path().to_path_buf());
        let error = mgr
            .inspect_source(path.to_str().unwrap())
            .await
            .unwrap_err();
        assert_eq!(error, TORRENT_METADATA_TOO_LARGE);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn adding_episodes_preserves_selection_and_all_files_expands_a_subset() {
        let root = tempfile::tempdir().unwrap();
        let manager = TorrentManager::new(root.path().to_path_buf());
        manager
            .configure(TorrentEngineConfig {
                enable_dht: false,
                enable_upnp: false,
                enable_lsd: false,
                disable_trackers: true,
                ..Default::default()
            })
            .await
            .unwrap();
        let source = root.path().join("season.torrent");
        let mut metadata = String::from("d4:infod5:filesl");
        for index in 0..3 {
            metadata.push_str(&format!("d6:lengthi1e4:pathl7:{index:03}.mkvee"));
        }
        metadata.push_str(
            "e4:name10:collection12:piece lengthi16384e6:pieces20:00000000000000000000ee",
        );
        std::fs::write(&source, metadata).unwrap();
        let request = |only_files| AddTorrentReq {
            source: source.to_string_lossy().into_owned(),
            is_stream: false,
            extend_selection: true,
            output_folder: None,
            sub_folder: None,
            only_files,
            paused: true,
            initial_peers: None,
        };
        let first = manager
            .add_torrent(request(Some(vec![1])), None)
            .await
            .unwrap();
        let session = manager.ensure_session().await.unwrap();
        let handle = session
            .get(TorrentIdOrHash::Hash(first.info_hash.parse().unwrap()))
            .unwrap();
        assert!(
            !handle.is_sequential(),
            "library downloads should prefer rare pieces"
        );
        tokio::time::timeout(Duration::from_secs(10), handle.wait_until_initialized())
            .await
            .unwrap()
            .unwrap();
        let more = manager
            .add_torrent(request(Some(vec![2])), None)
            .await
            .unwrap();
        assert_eq!(
            more.files
                .iter()
                .filter(|f| f.included)
                .map(|f| f.index)
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
        let all = manager.add_torrent(request(None), None).await.unwrap();
        assert_eq!(all.files.iter().filter(|f| f.included).count(), 3);
        session.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn disconnected_transfer_can_resume_with_original_selection() {
        let root = tempfile::tempdir().unwrap();
        let manager = TorrentManager::new(root.path().to_path_buf());
        let settings = TorrentEngineConfig {
            enable_dht: false,
            enable_upnp: false,
            enable_lsd: false,
            disable_trackers: true,
            ..Default::default()
        };
        manager.configure(settings.clone()).await.unwrap();
        let session = manager.start_session(&settings, true).await.unwrap();
        *manager.session.lock().await = Some(session.clone());
        let source = root.path().join("collection.torrent");
        let mut metadata = String::from("d4:infod5:filesl");
        for index in 0..2 {
            metadata.push_str(&format!("d6:lengthi1e4:pathl7:{index:03}.mkvee"));
        }
        metadata.push_str(
            "e4:name10:collection12:piece lengthi16384e6:pieces20:00000000000000000000ee",
        );
        std::fs::write(&source, metadata).unwrap();
        let added = manager
            .add_torrent(
                AddTorrentReq {
                    extend_selection: false,
                    source: source.to_string_lossy().into_owned(),
                    is_stream: false,
                    output_folder: None,
                    sub_folder: None,
                    only_files: Some(vec![1]),
                    paused: true,
                    initial_peers: None,
                },
                None,
            )
            .await
            .unwrap();
        session.stop().await;
        *manager.session.lock().await = None;
        drop(session);
        let offline = root.path().join("offline");
        std::fs::rename(&added.output_folder, &offline).unwrap();
        std::fs::remove_file(&source).unwrap();
        let restored = manager.start_session(&settings, true).await.unwrap();
        *manager.session.lock().await = Some(restored.clone());
        let failed = manager.list_torrents().await.pop().unwrap();
        assert_eq!(failed.state, "error");
        assert!(manager
            .action(&added.info_hash, "resume", None)
            .await
            .is_err());
        assert!(!Path::new(&added.output_folder).exists());
        std::fs::rename(&offline, &added.output_folder).unwrap();
        manager
            .action(&added.info_hash, "resume", None)
            .await
            .unwrap();
        let resumed = manager.list_torrents().await.pop().unwrap();
        assert!(resumed.error.is_none());
        assert_eq!(resumed.output_folder, added.output_folder);
        assert!(!resumed.paused);
        assert!(!resumed.files[0].included && resumed.files[1].included);
        restored.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn large_torrent_can_be_removed_during_initialization() {
        let root = tempfile::tempdir().unwrap();
        let manager = TorrentManager::new(root.path().to_path_buf());
        let settings = TorrentEngineConfig {
            enable_dht: false,
            enable_upnp: false,
            enable_lsd: false,
            disable_trackers: true,
            ..Default::default()
        };
        manager.configure(settings.clone()).await.unwrap();
        let session = manager.start_session(&settings, true).await.unwrap();
        *manager.session.lock().await = Some(session.clone());
        let source = root.path().join("collection.torrent");
        let mut metadata = String::from("d4:infod5:filesl");
        for index in 0..300 {
            metadata.push_str(&format!("d6:lengthi1e4:pathl7:{index:03}.mkvee"));
        }
        metadata.push_str(
            "e4:name10:collection12:piece lengthi16384e6:pieces20:00000000000000000000ee",
        );
        std::fs::write(&source, metadata).unwrap();
        let added = manager
            .add_torrent(
                AddTorrentReq {
                    extend_selection: false,
                    source: source.to_string_lossy().into_owned(),
                    is_stream: false,
                    output_folder: None,
                    sub_folder: None,
                    only_files: None,
                    paused: true,
                    initial_peers: None,
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(added.files.len(), 300);
        manager
            .action(&added.info_hash, "delete_with_files", None)
            .await
            .unwrap();
        assert!(!Path::new(&added.output_folder).join("299.mkv").exists());
        assert!(manager.list_torrents().await.is_empty());
        session.stop().await;
    }

    #[tokio::test]
    async fn cleanup_only_removes_empty_unselected_placeholders() {
        let root = tempfile::tempdir().unwrap();
        let empty = root.path().join("episode2.mkv");
        let retained = root.path().join("episode3.mkv");
        std::fs::write(&empty, []).unwrap();
        std::fs::write(&retained, b"existing video").unwrap();
        TorrentFileDelete::Download {
            folder: root.path().to_path_buf(),
            folder_identity: download_folder_identity(root.path()).unwrap(),
            files: Vec::new(),
            identities: HashMap::new(),
            empty_placeholders: vec!["episode2.mkv".into(), "episode3.mkv".into()],
        }
        .remove()
        .await
        .unwrap();
        assert!(!empty.exists());
        assert!(retained.exists());
    }

    #[tokio::test]
    async fn deferred_network_configuration_is_applied_after_a_magnet_finishes() {
        let root = tempfile::tempdir().unwrap();
        let mgr = TorrentManager::new(root.path().to_path_buf());
        let initial = TorrentEngineConfig {
            enable_dht: false,
            enable_upnp: false,
            enable_lsd: false,
            ..Default::default()
        };
        mgr.configure(initial.clone()).await.unwrap();
        let session = mgr.ensure_session().await.unwrap();
        let hash = "cab507494d02ebb1178b38f2e9d7be299c86b862".to_string();
        mgr.pending_magnets.lock().unwrap().insert(
            hash.clone(),
            PendingMagnet {
                info_hash: hash.clone(),
                name: "Test".into(),
                output_folder: String::new(),
                paused: false,
                error: None,
                task: tokio::spawn(std::future::pending()),
            },
        );
        let desired = TorrentEngineConfig {
            peer_limit: 64,
            ..initial.clone()
        };
        assert!(mgr.has_active_download().await);
        mgr.pending_magnets
            .lock()
            .unwrap()
            .get_mut(&hash)
            .unwrap()
            .paused = true;
        assert!(!mgr.has_active_download().await);
        mgr.configure(desired.clone()).await.unwrap();
        assert_eq!(mgr.applied_config.lock().unwrap().as_ref(), Some(&initial));
        let pending = mgr.pending_magnets.lock().unwrap().remove(&hash).unwrap();
        pending.task.abort();
        mgr.reconcile_session(false).await.unwrap();
        assert_eq!(mgr.applied_config.lock().unwrap().as_ref(), Some(&desired));
        assert!(!Arc::ptr_eq(&mgr.ensure_session().await.unwrap(), &session));
        mgr.ensure_session().await.unwrap().stop().await;
    }

    #[tokio::test]
    async fn stalled_magnet_expires_before_registering_a_transfer() {
        let root = tempfile::tempdir().unwrap();
        let mgr = TorrentManager::new(root.path().to_path_buf());
        let settings = TorrentEngineConfig {
            enable_dht: false,
            enable_upnp: false,
            enable_lsd: false,
            disable_trackers: true,
            ..Default::default()
        };
        let session = mgr.start_session(&settings, true).await.unwrap();
        // The local peer accepts connections at the TCP layer and never sends metadata.
        let peer = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let hash = "cab507494d02ebb1178b38f2e9d7be299c86b862";
        let result = session
            .add_torrent(
                AddTorrent::from_url(format!("magnet:?xt=urn:btih:{hash}")),
                Some(AddTorrentOptions {
                    initial_peers: Some(vec![peer.local_addr().unwrap()]),
                    magnet_metadata_timeout: Some(Duration::from_millis(100)),
                    ..Default::default()
                }),
            )
            .await;
        let Err(error) = result else {
            panic!("stalled magnet unexpectedly completed")
        };
        assert!(error
            .to_string()
            .contains("Timed out fetching magnet metadata"));
        assert!(session
            .get(TorrentIdOrHash::Hash(hash.parse().unwrap()))
            .is_none());
        session.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn session_starts_when_the_persisted_dht_port_is_unavailable() {
        let root = tempfile::tempdir().unwrap();
        let mgr = TorrentManager::new(root.path().join("appdata"));
        let dht_file = root
            .path()
            .join("appdata")
            .join("torrent-dht")
            .join("dht.json");
        std::fs::create_dir_all(dht_file.parent().unwrap()).unwrap();
        // Seed a persisted DHT file so its OS-assigned port becomes the stored
        // port a later session tries to reuse.
        let raw = Session::new_with_opts(
            root.path().join("raw-downloads"),
            SessionOptions {
                dht: Some(DhtSessionConfig {
                    bootstrap_addrs: Some(vec![]),
                    port: None,
                    persistence: Some(DhtPersistenceConfig {
                        dump_interval: Some(Duration::from_millis(100)),
                        config_filename: Some(dht_file.clone()),
                    }),
                }),
                persistence: None,
                listen: Some(ListenerOptions {
                    mode: ListenerMode::TcpOnly,
                    listen_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
                    enable_upnp_port_forwarding: false,
                    ipv4_only: true,
                    ..Default::default()
                }),
                ipv4_only: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let mut stored_port = None;
        for _ in 0..100 {
            if let Ok(contents) = std::fs::read_to_string(&dht_file) {
                stored_port = contents
                    .split("\"addr\":\"")
                    .nth(1)
                    .and_then(|rest| rest.split('"').next())
                    .and_then(|addr| addr.rsplit(':').next())
                    .and_then(|port| port.parse().ok());
                if stored_port.is_some() {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let stored_port = stored_port.expect("raw session never persisted its DHT port");
        raw.stop().await;
        // Occupy the stored port, as a Windows excluded range or another process would.
        let _blocker = tokio::net::UdpSocket::bind(("0.0.0.0", stored_port))
            .await
            .unwrap();
        let settings = TorrentEngineConfig {
            enable_dht: true,
            enable_upnp: false,
            enable_lsd: false,
            disable_trackers: true,
            ..Default::default()
        };
        let session = mgr.start_session(&settings, true).await.unwrap();
        session.stop().await;
    }

    #[tokio::test]
    async fn inactive_file_deletion_requires_a_managed_stream_cache() {
        let root = temp_test_dir("inactive_deletion");
        let mgr = TorrentManager::new(root.clone());
        let hash = "cab507494d02ebb1178b38f2e9d7be299c86b862";
        let cache_dir = mgr.stream_cache_root().await.join(hash);
        std::fs::create_dir_all(&cache_dir).unwrap();
        let file = cache_dir.join("video.mp4");
        std::fs::write(&file, b"test").unwrap();

        assert!(mgr.action(hash, "delete_with_files", None).await.is_err());
        assert!(file.exists());
        mgr.action(hash, "delete_with_files", Some(&cache_dir))
            .await
            .unwrap();
        assert!(!cache_dir.exists());
        mgr.action(hash, "delete_with_files", Some(&cache_dir))
            .await
            .unwrap();

        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn failed_file_deletion_can_retry_after_the_handle_is_gone() {
        let root = temp_test_dir("file_deletion_retry");
        let mgr = TorrentManager::new(root.clone());
        let hash = "cab507494d02ebb1178b38f2e9d7be299c86b862";
        let file = root.join("video.mp4");
        let parked = root.join("parked.mp4");
        std::fs::write(&file, b"test").unwrap();
        let relative = PathBuf::from("video.mp4");
        let identity = deletion_identity(&file).unwrap();
        let plan = TorrentFileDelete::Download {
            folder: root.clone(),
            folder_identity: download_folder_identity(&root).unwrap(),
            files: vec![relative.clone()],
            identities: HashMap::from([(relative, identity)]),
            empty_placeholders: Vec::new(),
        };
        mgr.save_download_delete(&mgr.file_delete_path(hash), &plan)
            .await
            .unwrap();
        std::fs::rename(&file, &parked).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert!(mgr.action(hash, "delete_with_files", None).await.is_err());
        drop(mgr);
        std::fs::remove_dir(&file).unwrap();
        std::fs::rename(&parked, &file).unwrap();
        let mgr = TorrentManager::new(root.clone());
        mgr.action(hash, "delete_with_files", None).await.unwrap();
        assert!(!file.exists());
        assert!(!mgr.pending_file_deletes.lock().await.contains_key(hash));
        assert!(!mgr.file_delete_path(hash).exists());

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn test_sanitize_and_range_parser() {
        assert_eq!(
            sanitize_folder_name("  Dune: Part Two (2024) / 4K?*  "),
            "Dune Part Two (2024) 4K"
        );
        assert_eq!(parse_byte_range("bytes=0-1023", 5000), Some((0, 1023)));
        assert_eq!(parse_byte_range("bytes=100-", 5000), Some((100, 4999)));
        assert_eq!(parse_byte_range("bytes=-500", 5000), Some((4500, 4999)));
        assert_eq!(parse_byte_range("bytes=6000-7000", 5000), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_magnet_fast_inspect() {
        let root = temp_test_dir("magnet_inspect");
        let mgr = TorrentManager::new(root.join("appdata"));
        let res = mgr
            .inspect_source(
                "magnet:?xt=urn:btih:cab507494d02ebb1178b38f2e9d7be299c86b862&dn=Big.Buck.Bunny.2008.1080p.mp4&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337",
            )
            .await
            .unwrap();
        assert_eq!(res.info_hash, "cab507494d02ebb1178b38f2e9d7be299c86b862");
        assert_eq!(res.name, "Big.Buck.Bunny.2008.1080p.mp4");
        assert!(res.is_magnet);
        assert!(!res.metadata_ready);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_local_swarm_download_http_range_stream_and_seeding_cleanup() {
        let root = temp_test_dir("swarm");
        let seeder_dir = root.join("seeder");
        let leecher_appdata = root.join("leecher_appdata");
        let movies_library = root.join("Movies");
        std::fs::create_dir_all(&seeder_dir).unwrap();
        std::fs::create_dir_all(&movies_library).unwrap();

        // Create a deterministic 256 KiB synthetic MP4 payload to seed locally.
        let src_video = seeder_dir.join("Sintel.2010.1080p.mp4");
        let payload: Vec<u8> = (0..(256 * 1024))
            .map(|i| ((i * 31 + 7) & 0xff) as u8)
            .collect();
        std::fs::write(&src_video, &payload).unwrap();

        // Spin up an isolated local seeder Session (no DHT/trackers/LSD).
        let seeder_session = Session::new_with_opts(
            seeder_dir.clone(),
            SessionOptions {
                dht: None,
                disable_trackers: true,
                disable_local_service_discovery: true,
                persistence: None,
                listen: Some(ListenerOptions {
                    mode: ListenerMode::TcpOnly,
                    listen_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
                    enable_upnp_port_forwarding: false,
                    ipv4_only: true,
                    ..Default::default()
                }),
                ipv4_only: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let seeder_addr = seeder_session.listen_addr().expect("seeder listen addr");
        let (created, _seeder_handle) = seeder_session
            .create_and_serve_torrent(
                &src_video,
                CreateTorrentOptions {
                    name: Some("Sintel.2010.1080p.mp4"),
                    piece_length: Some(16 * 1024),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        let torrent_file = root.join("sintel.torrent");
        std::fs::write(&torrent_file, created.as_bytes().unwrap()).unwrap();

        // Configure our TorrentManager with local-only settings.
        let mgr = TorrentManager::new(leecher_appdata);
        mgr.configure(TorrentEngineConfig {
            listen_port: 0,
            enable_upnp: false,
            enable_dht: false,
            enable_lsd: false,
            disable_trackers: true,
            max_download_kbps: 0,
            max_upload_kbps: 0,
            peer_limit: 32,
            stream_cache_dir: Some(root.join("stream-cache").to_string_lossy().into_owned()),
        })
        .await
        .unwrap();

        // 1. Inspect `.torrent` file
        let inspected = mgr
            .inspect_source(torrent_file.to_str().unwrap())
            .await
            .unwrap();
        assert!(inspected.metadata_ready);
        assert_eq!(inspected.files.len(), 1);
        assert!(inspected.files[0].is_video);
        assert_eq!(inspected.total_bytes, payload.len() as u64);

        // 2. Add as Download into Movies library with clean subfolder
        let added = mgr
            .add_torrent(
                AddTorrentReq {
                    extend_selection: false,
                    source: torrent_file.to_str().unwrap().to_string(),
                    is_stream: false,
                    output_folder: Some(movies_library.to_string_lossy().into_owned()),
                    sub_folder: Some("Sintel (2010)".into()),
                    only_files: None,
                    paused: true,
                    initial_peers: Some(vec![format!("127.0.0.1:{}", seeder_addr.port())]),
                },
                None,
            )
            .await
            .unwrap();

        // 3. Immediately open HTTP byte-range stream URL and verify 206 Partial Content!
        let stream_url = mgr.stream_url(&added.info_hash, Some(0)).await.unwrap();
        let client = reqwest::Client::new();
        let range_resp = client
            .get(&stream_url)
            .header("Range", "bytes=100-1123")
            .send()
            .await
            .unwrap();
        assert_eq!(range_resp.status().as_u16(), 206);
        let range_bytes = range_resp.bytes().await.unwrap();
        assert_eq!(range_bytes.len(), 1024);
        assert_eq!(&range_bytes[..], &payload[100..1124]);

        // 4. Wait for full download completion
        let mut finished = false;
        for _ in 0..80 {
            let list = mgr.list_torrents().await;
            if let Some(t) = list.first() {
                if t.finished {
                    finished = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(
            finished,
            "torrent should finish downloading from local seeder"
        );

        let reported = mgr.list_torrents().await.pop().unwrap();
        assert!(!mgr.has_active_download().await);
        let revisions =
            HashMap::from([(reported.info_hash.clone(), reported.file_revision.unwrap())]);
        let unchanged = mgr
            .list_torrents_with_revisions(Some(&revisions))
            .await
            .pop()
            .unwrap();
        assert!(unchanged.finished);
        assert!(unchanged.files.is_empty());
        assert!(unchanged.file_progress.is_none());

        let downloaded_file = movies_library
            .join("Sintel (2010)")
            .join("Sintel.2010.1080p.mp4");
        assert!(downloaded_file.is_file());
        assert_eq!(std::fs::read(&downloaded_file).unwrap(), payload);

        assert!(mgr
            .add_torrent(
                AddTorrentReq {
                    extend_selection: false,
                    source: torrent_file.to_str().unwrap().to_string(),
                    is_stream: true,
                    output_folder: None,
                    sub_folder: None,
                    only_files: None,
                    paused: false,
                    initial_peers: None,
                },
                None
            )
            .await
            .is_err());
        let cache = mgr.stream_cache_root().await.join(&added.info_hash);
        assert!(mgr
            .action(&added.info_hash, "delete_stream_cache", Some(&cache))
            .await
            .is_err());
        assert_eq!(std::fs::read(&downloaded_file).unwrap(), payload);

        // Stop uploads without invalidating an in-progress viewer's URL. mpv seeks and
        // opens new byte ranges after completion, so the paused handle must keep serving.
        mgr.action(&added.info_hash, "pause", None).await.unwrap();
        for (start, end) in [(4096, 5119), (payload.len() - 1024, payload.len() - 1)] {
            let response = client
                .get(&stream_url)
                .header("Range", format!("bytes={start}-{end}"))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 206);
            assert_eq!(&response.bytes().await.unwrap()[..], &payload[start..=end]);
        }
        assert!(
            mgr.list_torrents().await[0].paused,
            "range requests must not resume seeding"
        );

        // 5. Verify `delete_keep_files` (hit-and-run / stop seeding on complete):
        // removes torrent from active session while keeping the downloaded media file intact!
        mgr.action(&added.info_hash, "delete_keep_files", None)
            .await
            .unwrap();
        assert!(mgr.list_torrents().await.is_empty());
        assert!(downloaded_file.is_file());

        // 6. A real cached stream can still be deleted without touching the saved download.
        let session = mgr.ensure_session().await.unwrap();
        let cached = CachedTorrent {
            bytes: std::fs::read(&torrent_file).unwrap(),
            preview_peer: Some((
                Arc::downgrade(&session),
                std::time::Instant::now(),
                seeder_addr,
            )),
        };
        assert!(cached.recent_peer(&seeder_session).is_none());
        mgr.cached_torrent_bytes
            .lock()
            .unwrap()
            .insert_metadata(added.info_hash.clone(), cached);
        let stream_added = mgr
            .add_torrent(
                AddTorrentReq {
                    extend_selection: false,
                    source: format!("magnet:?xt=urn:btih:{}", added.info_hash),
                    is_stream: true,
                    output_folder: None,
                    sub_folder: None,
                    only_files: None,
                    paused: false,
                    initial_peers: None,
                },
                None,
            )
            .await
            .unwrap();
        let stream_id = TorrentIdOrHash::Hash(stream_added.info_hash.parse().unwrap());
        assert!(
            session.get(stream_id).unwrap().is_sequential(),
            "streams should fetch pieces in order"
        );
        for _ in 0..80 {
            if mgr
                .list_torrents()
                .await
                .iter()
                .any(|t| t.info_hash == stream_added.info_hash && t.finished)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let cached_stream_file =
            PathBuf::from(&stream_added.output_folder).join("Sintel.2010.1080p.mp4");
        assert_eq!(std::fs::read(&cached_stream_file).unwrap(), payload);
        let stream_folder = Path::new(&stream_added.output_folder);
        mgr.action(
            &stream_added.info_hash,
            "delete_stream_cache",
            Some(stream_folder),
        )
        .await
        .unwrap();
        assert!(!cached_stream_file.exists());
        assert!(downloaded_file.is_file());

        seeder_session.stop().await;
        let _ = std::fs::remove_dir_all(&root);
    }
}
