//! Soulseek, for downloading albums from Browse → Music.
//!
//! One session, logged in with the user's own Soulseek account (from Settings). An album download
//! first searches the network for "artist album", then the album alone as needed. It keeps folders that
//! hold every track of the album's tracklist in an allowed audio format (`matching`), and
//! schedules tracks across compatible copies. A failed file is retried, and songs one person can’t send
//! come from the next copy in the same format. Each file is checked, retagged, and the album is
//! filed into the music folder (`library`). Files arrive in a hidden staging folder inside the
//! music folder, so the library never sees half an album.
//!
//! People can also search Soulseek themselves and pick a folder: for an album page it's checked
//! against the tracklist and filed as that album; otherwise its audio is kept as it is.
//!
//! Playlist imports fetch songs one by one, or several songs of one album together: one search
//! for the album, and the songs from the folder that has the most of them, each filed as a song.

pub mod library;
pub mod matching;
mod parallel;
mod router;

use library::{AlbumRequest, AlbumSongsRequest, PickedCopy, SongRequest};
use matching::{basename, extension, Candidate, Offer, PartialCandidate, WantSong, WantTrack};
use serde::{Deserialize, Serialize};
use soulseek_rs::{Client, ClientSettings, ClientVersion, DownloadStatus, PeerAddress};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, TryRecvError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const SERVER: (&str, u16) = ("server.slsknet.org", 2242);
/// The hidden folder (inside the music folder) albums are downloaded into before they're filed.
pub const STAGING: &str = ".truongflix-incoming";
/// Check for ready senders early. Keep the existing interval before
/// broadening the search, so this never increases the search rate.
const READY_AFTER: Duration = Duration::from_secs(2);
const SEARCH_MIN: Duration = Duration::from_secs(6);
/// …or any complete copy at all…
const SEARCH_TIME: Duration = Duration::from_secs(12);
/// …and gives up after this.
const SEARCH_MAX: Duration = Duration::from_secs(20);
/// Copies tried per album before giving up.
const MAX_SOURCES: usize = 6;
/// Times each file is asked for from the same person.
const FILE_TRIES: u32 = 2;
/// How long a source may keep the files queued without sending anything.
const QUEUE_PATIENCE: Duration = Duration::from_secs(150);
/// How long a transfer may stall once it has started.
const STALL_PATIENCE: Duration = Duration::from_secs(90);
/// How long a song's transfer may stall.
const SONG_STALL_PATIENCE: Duration = Duration::from_secs(60);
/// Searches are sent at least this far apart (at most 10 a minute). Soulseek's server cuts off an
/// account that searches faster for a few minutes, and then ignores its sign-ins for a while:
/// measured on 27 Nov 2026, two accounts were each cut off after 6–10 minutes at 18–19 searches a
/// minute, and neither could sign in again afterwards.
const SEARCH_GAP: Duration = Duration::from_millis(6000);
/// Each person who answers a search connects to us on their own, and a home router remembers
/// every connection for minutes after it closes: past a few thousand it stops working for the
/// whole network. So after a widely answered search, the next one waits until those connections
/// average out to about this many a second.
const NEW_PEERS_PER_SECOND: f64 = 20.0;
/// The longest wait between searches. (The patched library also rations the connections answers
/// arrive on, so this only spreads searches out; see `vendor/soulseek-rs-lib/PATCHES.md`.)
const SEARCH_GAP_MAX: Duration = Duration::from_secs(10);
/// While a song's searches have found nothing, the next backup search goes out this long after the
/// last one (see `matching::song_fallback_queries`).
const SONG_FALLBACK_AFTER: Duration = Duration::from_secs(5);
/// A song search stops early once a few ready-to-send copies have answered…
const SONG_SEARCH_MIN: Duration = Duration::from_secs(2);
/// …or once any copy has, this long after its last search went out (also how long the last
/// backup is given before the song counts as not found).
const SONG_SEARCH_TIME: Duration = Duration::from_secs(6);
/// The most a song's search (backups included) may take.
const SONG_SEARCH_LIMIT: Duration = Duration::from_secs(60);
/// How long the last files may sit in the queue after the person's others have arrived (the
/// next one normally starts within seconds).
const TAIL_PATIENCE: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// "offline" | "connecting" | "online" | "error"
    pub state: &'static str,
    pub username: String,
    pub message: String,
}

impl Status {
    fn offline() -> Self {
        Status {
            state: "offline",
            username: String::new(),
            message: String::new(),
        }
    }
}

static SESSION: Mutex<Option<Arc<Client>>> = Mutex::new(None);

/// What Soulseek has been doing (searches and how many answered, transfers, connection drops),
/// newest last, for the Downloads panel's activity log.
static ACTIVITY: Mutex<Option<std::collections::VecDeque<String>>> = Mutex::new(None);
const ACTIVITY_LINES: usize = 600;

/// The activity log on disk too (`<app log folder>/soulseek.log`), so it survives a restart and
/// can be read while an import runs.
static LOG_FILE: Mutex<Option<PathBuf>> = Mutex::new(None);
const LOG_FILE_MAX: u64 = 4 * 1024 * 1024;

fn note(line: impl Into<String>) {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let stamp = format!(
        "{:02}:{:02}:{:02}",
        (secs / 3600) % 24,
        (secs / 60) % 60,
        secs % 60
    );
    let message = line.into();
    let line = format!(
        "{stamp} UTC  {}",
        message.chars().take(2048).collect::<String>()
    );
    if let Some(path) = LOG_FILE.lock().unwrap().clone() {
        use std::io::Write;
        // Started afresh once it grows large.
        let line = crate::error_log::redact(&line);
        let fresh =
            std::fs::metadata(&path).is_ok_and(|m| m.len() + line.len() as u64 + 1 > LOG_FILE_MAX);
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(!fresh)
            .write(true)
            .truncate(fresh)
            .open(&path);
        if let Ok(mut file) = file {
            let _ = writeln!(file, "{line}");
        }
    }
    let mut log = ACTIVITY.lock().unwrap();
    let log = log.get_or_insert_with(Default::default);
    if log.len() >= ACTIVITY_LINES {
        log.pop_front();
    }
    log.push_back(line);
}

/// The activity log, oldest first.
#[tauri::command]
pub fn slsk_activity() -> Vec<String> {
    ACTIVITY
        .lock()
        .unwrap()
        .as_ref()
        .map(|l| l.iter().cloned().collect())
        .unwrap_or_default()
}
static STATUS: Mutex<Option<Status>> = Mutex::new(None);

fn set_status(app: &AppHandle, status: Status) {
    *STATUS.lock().unwrap() = Some(status.clone());
    let _ = app.emit("slsk-status", status);
}

fn session() -> Result<Arc<Client>, String> {
    SESSION.lock().unwrap().clone().ok_or_else(|| {
        "Not connected to Soulseek. Add your Soulseek account in Settings → Music.".to_string()
    })
}

fn valid_username(name: &str) -> bool {
    (1..=30).contains(&name.len())
        && name.chars().all(|c| c.is_ascii_graphic() || c == ' ')
        && name.trim() == name
}

/// The server to use: Soulseek's own, or a local test server (`TRUONGFLIX_SLSK_SERVER=host:port`)
/// in debug builds.
fn server_address() -> PeerAddress {
    if cfg!(debug_assertions) {
        if let Some((host, port)) = std::env::var("TRUONGFLIX_SLSK_SERVER")
            .ok()
            .as_deref()
            .and_then(|s| s.rsplit_once(':'))
        {
            if let Ok(port) = port.parse() {
                return PeerAddress::new(host.to_string(), port);
            }
        }
    }
    PeerAddress::new(SERVER.0.to_string(), SERVER.1)
}

#[tauri::command]
pub fn slsk_status() -> Status {
    STATUS
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(Status::offline)
}

/// What the session logged in with, so a dropped connection can log in again by itself.
#[derive(Clone)]
struct Login {
    username: String,
    password: String,
    port: u16,
}

static LOGIN: Mutex<Option<Login>> = Mutex::new(None);
static SHARED_FOLDERS: Mutex<(u64, Vec<String>)> = Mutex::new((0, Vec::new()));

/// Bumped by every login and disconnect the user makes, so an automatic reconnect that finishes
/// after one of those doesn't override it.
static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Connections to other people kept open at once (the library allows 512, a thread each). When
/// full, the oldest is closed for each new one, so this must stay well above how many people
/// answer one search, or their answers are cut off before they arrive.
const MAX_PEERS: usize = 256;

/// Waits between automatic reconnects after the server drops the connection.
const RECONNECT_WAITS: [u64; 6] = [3, 6, 12, 24, 45, 60];

/// Why a sign-in wasn't answered: the server ignores an account's sign-ins for a while after
/// cutting it off for searching too much.
pub const PAUSED: &str = "Soulseek is pausing this account for a while (it does that after a lot of searching). TruongFlix carries on by itself once it’s let back in.";

/// Connects and logs in; a listening port that's already in use (another Soulseek app) doesn't
/// stop the login. Says whether we're listening.
fn log_in(login: &Login) -> Result<(Client, bool), String> {
    let attempt = |listen: bool| -> Result<Client, String> {
        let mut client = Client::with_settings(ClientSettings {
            username: login.username.clone(),
            password: login.password.clone(),
            server_address: server_address(),
            enable_listen: listen && login.port != 0,
            listen_port: login.port,
            shared_directories: Vec::new(),
            accept_children: false,
            version: ClientVersion::default(),
        });
        client
            .connect()
            .map_err(|e| format!("Couldn’t reach Soulseek: {e}"))?;
        match client.login() {
            Ok(true) => {
                client.set_max_peers(MAX_PEERS);
                Ok(client)
            }
            Ok(false) => Err("Soulseek didn’t accept that username and password.".into()),
            // The server took the connection but never answered the sign-in.
            Err(soulseek_rs::SoulseekRs::Timeout) => Err(PAUSED.into()),
            Err(e) => Err(format!("Soulseek login failed: {e}")),
        }
    };
    match attempt(true) {
        Ok(client) => Ok((client, login.port != 0)),
        Err(e) if login.port != 0 && e.starts_with("Couldn’t reach") => {
            attempt(false).map(|client| (client, false))
        }
        Err(e) => Err(e),
    }
}

/// Whether a failed login means the internet (or the router) is down, rather than Soulseek
/// refusing or pausing the account.
fn network_down(error: &str) -> bool {
    error.starts_with("Couldn’t reach") || error.contains("Not connected to server")
}

/// Opens (or closes) our listening port on the home router to match a new session: the port the
/// session really listens on (after a reconnect, the old session can still hold the configured one
/// for a moment, and the library then listens on another).
fn open_port(client: &Client) {
    match client.listen_port() {
        Some(port) => router::keep_open(port),
        None => router::close(),
    }
}

/// Closes the port opened on the router (when the app quits).
pub fn close_on_exit() {
    router::close();
}

/// Makes `client` the session and starts watching it.
fn go_online(
    app: &AppHandle,
    client: Client,
    generation: u64,
    login: Option<Login>,
) -> Result<Status, String> {
    let client = Arc::new(client);
    {
        let mut session = SESSION.lock().unwrap();
        if GENERATION.load(Ordering::SeqCst) != generation {
            return Err("Soulseek sign-in was replaced.".into());
        }
        if let Some(login) = login {
            *LOGIN.lock().unwrap() = Some(login);
        }
        open_port(&client);
        *session = Some(client.clone());
    }
    let (revision, shared) = SHARED_FOLDERS.lock().unwrap().clone();
    let updating = client.clone();
    std::thread::spawn(move || {
        let _ = updating.set_shared_directories_at(shared, revision);
    });
    let online = Status {
        state: "online",
        username: client.username().to_string(),
        message: String::new(),
    };
    set_status(app, online.clone());
    watch_session(app.clone(), client, generation);
    Ok(online)
}

/// Logs in (replacing any session). `port` is where other users connect to us (0: don't listen;
/// downloads then only work through the server's relayed connections). `shared` folders are
/// offered to other users; empty shares nothing.
#[tauri::command]
pub async fn slsk_connect(
    app: AppHandle,
    username: String,
    password: String,
    port: u16,
    shared: Vec<String>,
    share_revision: u64,
) -> Result<Status, String> {
    if !valid_username(&username) {
        return Err(
            "Soulseek usernames are 1–30 letters, digits or symbols, without spaces at either end."
                .into(),
        );
    }
    if password.is_empty() {
        return Err("Enter your Soulseek password.".into());
    }
    {
        let mut folders = SHARED_FOLDERS.lock().unwrap();
        if share_revision >= folders.0 {
            *folders = (share_revision, shared);
        }
    }
    {
        let dir = crate::storage::paths(&app).logs.clone();
        if std::fs::create_dir_all(&dir).is_ok() {
            *LOG_FILE.lock().unwrap() = Some(dir.join("soulseek.log"));
        }
    }
    {
        let dir = crate::storage::paths(&app).data.clone();
        matching::remember_dropped_in(dir.join("soulseek-dropped.json"));
        router::remember_in(dir);
    }
    let login = Login {
        username: username.clone(),
        password,
        port,
    };
    let handle = app.clone();
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        if GENERATION.load(Ordering::SeqCst) != generation {
            return Err("Soulseek sign-in was replaced.".into());
        }
        if let Some(previous) = SESSION.lock().unwrap().take() {
            let _ = previous.set_shared_directories_at(Vec::new(), u64::MAX);
        }
        set_status(
            &handle,
            Status {
                state: "connecting",
                username: username.clone(),
                message: String::new(),
            },
        );
        match log_in(&login) {
            Ok((client, _)) => {
                note(format!(
                    "Logged in (listening on port {})",
                    client.listen_port().unwrap_or(0)
                ));
                go_online(&handle, client, generation, Some(login))
            }
            Err(message) => {
                note(format!("Login failed: {message}"));
                set_status(
                    &handle,
                    Status {
                        state: "error",
                        username,
                        message: message.clone(),
                    },
                );
                Err(message)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn slsk_set_sharing(shared: Vec<String>, revision: u64) -> Result<(), String> {
    {
        let mut folders = SHARED_FOLDERS.lock().unwrap();
        if revision <= folders.0 {
            return Ok(());
        }
        *folders = (revision, shared.clone());
    }
    let session = SESSION.lock().unwrap().clone();
    if let Some(session) = session {
        tauri::async_runtime::spawn_blocking(move || {
            session
                .set_shared_directories_at(shared, revision)
                .map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())??;
    }
    Ok(())
}

/// Watches the session. When the server drops the connection, the app logs in again by itself
/// (a few times, waiting longer each time); when the account logs in somewhere else, it stops.
fn watch_session(app: AppHandle, client: Arc<Client>, generation: u64) {
    let mut told = false;
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(3));
        // The server sends the phrases it blocks shortly after login; searches containing one
        // are never answered.
        if !told {
            let phrases = client.excluded_search_phrases();
            if !phrases.is_empty() {
                told = true;
                note(format!(
                    "Soulseek blocks searches containing any of {} phrases: {}",
                    phrases.len(),
                    phrases.join(", ")
                ));
            }
        }
        let current = SESSION
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|c| Arc::ptr_eq(c, &client));
        if !current || GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        let Some(loss) = client.session_loss() else {
            continue;
        };
        let previous = {
            let mut session = SESSION.lock().unwrap();
            if !session
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &client))
            {
                return;
            }
            session.take()
        };
        if let Some(previous) = previous {
            let _ = previous.set_shared_directories_at(Vec::new(), u64::MAX);
        }
        note(format!("Connection lost: {loss}"));
        let username = client.username().to_string();
        if matches!(loss, soulseek_rs::SessionLoss::Displaced) {
            set_status(
                &app,
                Status {
                    state: "error",
                    username,
                    message: "Your Soulseek account logged in somewhere else.".into(),
                },
            );
            return;
        }
        let login = LOGIN
            .lock()
            .unwrap()
            .clone()
            .filter(|l| l.username == username);
        // Someone signed in again (or out) since: theirs wins.
        let superseded =
            || GENERATION.load(Ordering::SeqCst) != generation || SESSION.lock().unwrap().is_some();
        if let Some(login) = login {
            let mut message = "The connection to Soulseek dropped. Reconnecting…".to_string();
            for wait in RECONNECT_WAITS {
                set_status(
                    &app,
                    Status {
                        state: "connecting",
                        username: username.clone(),
                        message: message.clone(),
                    },
                );
                std::thread::sleep(Duration::from_secs(wait));
                if superseded() {
                    return;
                }
                match log_in(&login) {
                    Ok((fresh, _)) => {
                        // Logging in takes a few seconds: check again before taking over.
                        if superseded() {
                            return;
                        }
                        note("Reconnected");
                        router::network_ok();
                        let _ = go_online(&app, fresh, generation, None);
                        return;
                    }
                    Err(e) => {
                        note(format!("Reconnect failed: {e}"));
                        // The internet itself is gone, not just Soulseek: with the port open, that
                        // may be the router choking on everyone connecting in.
                        if router::is_open() && network_down(&e) {
                            router::network_failed();
                        }
                        message = e;
                    }
                }
            }
            if superseded() {
                return;
            }
            if message == PAUSED {
                set_status(
                    &app,
                    Status {
                        state: "error",
                        username,
                        message,
                    },
                );
                return;
            }
        }
        if superseded() {
            return;
        }
        set_status(
            &app,
            Status {
                state: "error",
                username,
                message: format!("Lost the connection to Soulseek: {loss}"),
            },
        );
        return;
    });
}

#[tauri::command]
pub fn slsk_disconnect(app: AppHandle) {
    GENERATION.fetch_add(1, Ordering::SeqCst);
    if let Some(previous) = SESSION.lock().unwrap().take() {
        let _ = previous.set_shared_directories_at(Vec::new(), u64::MAX);
    }
    LOGIN.lock().unwrap().take();
    std::thread::spawn(router::close);
    // Signing out stops what's running too (each job holds its own handle to the session).
    if let Some(jobs) = JOBS.lock().unwrap().as_ref() {
        for running in jobs.values() {
            running.cancel.store(true, Ordering::SeqCst);
        }
    }
    set_status(&app, Status::offline());
}

// ---------------------------------------------------------------------------
// Album jobs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub user: String,
    pub format: String,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    /// "album" | "folder" | "song"
    pub kind: String,
    /// The playlist import a song belongs to.
    pub group: Option<String>,
    pub release_id: String,
    pub album: String,
    pub artist: String,
    pub cover: Option<String>,
    /// "searching" | "queued" | "downloading" | "checking" | "done" | "failed" | "cancelled"
    pub state: String,
    pub message: String,
    /// Why a song wasn't found: "no-answer" (Soulseek didn't answer the search), "not-shared",
    /// "quality", "no-match", "blocked", "connection" (the connection dropped meanwhile) or
    /// "download" (copies were found but none could be downloaded). Worth another try later for
    /// "no-answer", "not-shared", "connection" and "download".
    pub code: Option<String>,
    pub bytes: u64,
    pub total: u64,
    pub files_done: usize,
    pub files_total: usize,
    pub source: Option<Source>,
    /// Where the album was filed.
    pub path: Option<String>,
}

struct Running {
    job: Job,
    cancel: Arc<AtomicBool>,
}

static JOBS: Mutex<Option<HashMap<String, Running>>> = Mutex::new(None);

/// Updates a job and tells the app (when there is one: tests run jobs without it).
struct Reporter<'a> {
    app: Option<&'a AppHandle>,
    id: &'a str,
}

impl Reporter<'_> {
    fn set(&self, change: impl FnOnce(&mut Job)) {
        let snapshot = {
            let mut jobs = JOBS.lock().unwrap();
            let Some(running) = jobs.get_or_insert_with(HashMap::new).get_mut(self.id) else {
                return;
            };
            let mut next = running.job.clone();
            change(&mut next);
            // Long album queues would emit every unchanged track twice
            // a second, waking the playlist store even when nothing moved.
            if next == running.job {
                return;
            }
            running.job = next.clone();
            next
        };
        if let Some(app) = self.app {
            let _ = app.emit("slsk-job", snapshot);
        }
    }
}

#[tauri::command]
pub fn slsk_jobs() -> Vec<Job> {
    JOBS.lock()
        .unwrap()
        .as_ref()
        .map(|j| j.values().map(|r| r.job.clone()).collect())
        .unwrap_or_default()
}

/// Album, folder and song downloads not finished yet (for the tray's status).
pub fn running_downloads() -> usize {
    JOBS.lock().unwrap().as_ref().map_or(0, |jobs| {
        jobs.values()
            .filter(|r| {
                matches!(
                    r.job.state.as_str(),
                    "searching" | "queued" | "downloading" | "checking"
                )
            })
            .count()
    })
}

#[tauri::command]
pub fn slsk_cancel(id: String) {
    if let Some(running) = JOBS.lock().unwrap().as_ref().and_then(|j| j.get(&id)) {
        running.cancel.store(true, Ordering::SeqCst);
    }
}

/// Forgets a finished, failed or cancelled job.
#[tauri::command]
pub fn slsk_dismiss(id: String) {
    let mut jobs = JOBS.lock().unwrap();
    if let Some(map) = jobs.as_mut() {
        if map
            .get(&id)
            .is_some_and(|r| matches!(r.job.state.as_str(), "done" | "failed" | "cancelled"))
        {
            map.remove(&id);
        }
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Only the first use of a music folder in this process reaps staging from an earlier run.
fn reap_abandoned_staging(destination: &Path) {
    static SWEPT: Mutex<Option<std::collections::HashSet<PathBuf>>> = Mutex::new(None);
    let Ok(root) = destination.canonicalize() else {
        return;
    };
    let mut swept = SWEPT.lock().unwrap_or_else(|e| e.into_inner());
    if !swept
        .get_or_insert_with(Default::default)
        .insert(root.clone())
    {
        return;
    }
    let stage = root.join(STAGING);
    if !stage
        .symlink_metadata()
        .is_ok_and(|meta| meta.file_type().is_dir())
    {
        return;
    }
    if let Ok(entries) = std::fs::read_dir(&stage) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_str().is_some_and(valid_id) && entry.file_type().is_ok_and(|ty| ty.is_dir())
            {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
    let _ = std::fs::remove_dir(stage);
}

pub(crate) fn init_staging_cleanup(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let roots = crate::backup::music_folders(&app).await;
        let _ = tauri::async_runtime::spawn_blocking(move || {
            for root in roots {
                reap_abandoned_staging(&root);
            }
        })
        .await;
    });
}

/// Registers a job and runs `work` on its own thread; its outcome becomes the job's final state.
fn spawn_job(
    app: AppHandle,
    job: Job,
    destination: String,
    work: impl FnOnce(&Reporter, &Arc<Client>, &AtomicBool, &Path) -> Result<PathBuf, Stop>
        + Send
        + 'static,
) -> Result<Job, String> {
    let staging = job.id.clone();
    let mut jobs = spawn_jobs(
        app,
        vec![job],
        destination,
        staging,
        None,
        move |reports, client, cancel, staging| {
            let outcome = work(&reports[0], client, cancel, staging);
            finish(&reports[0], outcome);
        },
    )?;
    Ok(jobs.remove(0))
}

fn settled(id: &str) -> bool {
    JOBS.lock()
        .unwrap()
        .as_ref()
        .and_then(|j| j.get(id))
        .is_none_or(|r| matches!(r.job.state.as_str(), "done" | "failed" | "cancelled"))
}

/// Registers jobs that one thread works on together (they share one cancel: cancelling any
/// cancels them all) and runs `work`, which ends each job. One it leaves unfinished (it panicked:
/// a malformed file can make the tag reader do that) fails with `leftover_code`, never stays
/// stuck and blocked as "already downloading". Files arrive in `<destination>/STAGING/<staging>`.
fn spawn_jobs(
    app: AppHandle,
    jobs: Vec<Job>,
    destination: String,
    staging: String,
    leftover_code: Option<&'static str>,
    work: impl FnOnce(&[Reporter], &Arc<Client>, &AtomicBool, &Path) + Send + 'static,
) -> Result<Vec<Job>, String> {
    let client = session()?;
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut running = JOBS.lock().unwrap();
        let map = running.get_or_insert_with(HashMap::new);
        for (i, job) in jobs.iter().enumerate() {
            let busy = map.values().any(|r| {
                r.job.release_id == job.release_id
                    && !matches!(r.job.state.as_str(), "done" | "failed" | "cancelled")
            });
            if busy || jobs[..i].iter().any(|j| j.release_id == job.release_id) {
                return Err(if job.kind == "song" {
                    "This song is already downloading."
                } else {
                    "This album is already downloading."
                }
                .into());
            }
        }
        for job in &jobs {
            map.insert(
                job.id.clone(),
                Running {
                    job: job.clone(),
                    cancel: cancel.clone(),
                },
            );
        }
    }
    for job in &jobs {
        let _ = app.emit("slsk-job", job.clone());
    }
    let ids: Vec<String> = jobs.iter().map(|j| j.id.clone()).collect();
    let progress = app.clone();
    std::thread::Builder::new()
        .name("slsk-album".into())
        .spawn(move || {
            reap_abandoned_staging(Path::new(&destination));
            let staging = Path::new(&destination).join(STAGING).join(&staging);
            let reports: Vec<Reporter> = ids
                .iter()
                .map(|id| Reporter {
                    app: Some(&app),
                    id,
                })
                .collect();
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                work(&reports, &client, &cancel, &staging)
            }));
            let _ = std::fs::remove_dir_all(&staging);
            // Leave no empty staging folder behind.
            let _ = std::fs::remove_dir(Path::new(&destination).join(STAGING));
            for report in reports.iter().filter(|r| !settled(r.id)) {
                if let Some(code) = leftover_code {
                    report.set(|j| j.code = Some(code.into()));
                }
                finish(
                    report,
                    Err(Stop::Failed(
                        "Something went wrong reading a downloaded file".into(),
                    )),
                );
            }
        })
        .map_err(|e| {
            // Registration and the first UI event precede thread creation.
            // Release every job in the batch if the system is out of workers.
            let message = format!("Couldn’t start the download worker: {e}");
            for job in &jobs {
                finish(
                    &Reporter {
                        app: Some(&progress),
                        id: &job.id,
                    },
                    Err(Stop::Failed(message.clone())),
                );
                if job.group.is_some() {
                    slsk_dismiss(job.id.clone());
                }
            }
            message
        })?;
    Ok(jobs)
}

fn finish(report: &Reporter, outcome: Result<PathBuf, Stop>) {
    match outcome {
        Ok(dir) => report.set(|j| {
            j.state = "done".into();
            j.message = String::new();
            j.files_done = j.files_total;
            j.path = Some(dir.to_string_lossy().into_owned());
        }),
        Err(Stop::Cancelled) => report.set(|j| {
            j.state = "cancelled".into();
            j.message = String::new();
        }),
        Err(Stop::Failed(message)) => report.set(|j| {
            j.state = "failed".into();
            j.message = message;
        }),
    }
}

/// Starts downloading an album; progress arrives as `slsk-job` events.
#[tauri::command]
pub fn slsk_download_album(app: AppHandle, request: AlbumRequest) -> Result<Job, String> {
    if !valid_id(&request.id) {
        return Err("Invalid download id".into());
    }
    if request.tracks.is_empty() || request.tracks.len() > 250 {
        return Err("This release has no tracklist to download.".into());
    }
    if !Path::new(&request.destination).is_dir() {
        return Err("Choose a music folder in Settings → Music first.".into());
    }
    let job = Job {
        id: request.id.clone(),
        kind: "album".into(),
        release_id: request.release_id.clone(),
        album: request.album.clone(),
        artist: request.album_artist.clone(),
        cover: request.cover_url.clone(),
        // A copy picked by hand needs no search.
        state: if request.copy.is_some() {
            "queued"
        } else {
            "searching"
        }
        .into(),
        files_total: request.tracks.len(),
        source: request.copy.as_ref().map(|c| Source {
            user: c.user.clone(),
            format: String::new(),
        }),
        ..Default::default()
    };
    let destination = request.destination.clone();
    spawn_job(
        app,
        job,
        destination,
        move |report, client, cancel, staging| run_job(report, client, &request, cancel, staging),
    )
}

/// A shared folder to download as it is, for music the catalogue doesn't describe.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderRequest {
    pub id: String,
    pub copy: PickedCopy,
    /// The music folder; the files go into its "Soulseek" folder, keeping their own names and tags.
    pub destination: String,
}

/// Downloads the audio files of a shared folder the user picked, keeping their names and tags.
#[tauri::command]
pub fn slsk_download_folder(app: AppHandle, request: FolderRequest) -> Result<Job, String> {
    if !valid_id(&request.id) {
        return Err("Invalid download id".into());
    }
    if !Path::new(&request.destination).is_dir() {
        return Err("Choose a music folder in Settings → Music first.".into());
    }
    picked_offers(&request.copy).map_err(|e| match e {
        Stop::Failed(m) => m,
        Stop::Cancelled => String::new(),
    })?;
    let job = Job {
        id: request.id.clone(),
        kind: "folder".into(),
        release_id: format!("folder:{}:{}", request.copy.user, request.copy.folder),
        album: basename(&request.copy.folder).to_string(),
        artist: request.copy.user.clone(),
        state: "queued".into(),
        files_total: request.copy.files.len(),
        source: Some(Source {
            user: request.copy.user.clone(),
            format: String::new(),
        }),
        ..Default::default()
    };
    let destination = request.destination.clone();
    spawn_job(
        app,
        job,
        destination,
        move |report, client, cancel, staging| {
            run_folder(report, client, &request, cancel, staging)
        },
    )
}

/// Starts downloading one song (from an imported playlist); progress arrives as `slsk-job` events.
#[tauri::command]
pub fn slsk_download_song(app: AppHandle, request: SongRequest) -> Result<Job, String> {
    check_song(&request)?;
    if !Path::new(&request.destination).is_dir() {
        return Err("Choose a music folder in Settings → Music first.".into());
    }
    let job = song_job(&request);
    let destination = request.destination.clone();
    spawn_job(
        app,
        job,
        destination,
        move |report, client, cancel, staging| run_song(report, client, &request, cancel, staging),
    )
}

fn check_song(request: &SongRequest) -> Result<(), String> {
    if !valid_id(&request.id) || request.group.as_ref().is_some_and(|g| !valid_id(g)) {
        return Err("Invalid download id".into());
    }
    if request.want.title.trim().is_empty()
        || request.want.title.len() > 300
        || request.want.artists.len() > 20
    {
        return Err("This song has no title to search for.".into());
    }
    Ok(())
}

fn song_job(request: &SongRequest) -> Job {
    Job {
        id: request.id.clone(),
        kind: "song".into(),
        group: request.group.clone(),
        release_id: format!(
            "song:{}:{}",
            request.artist.to_lowercase(),
            request.want.title.to_lowercase()
        ),
        album: request.want.title.clone(),
        artist: request.artist.clone(),
        cover: request.cover_url.clone(),
        state: if request.copy.is_some() {
            "queued"
        } else {
            "searching"
        }
        .into(),
        files_total: 1,
        source: request.copy.as_ref().map(|c| Source {
            user: c.user.clone(),
            format: extension(&c.file.path),
        }),
        ..Default::default()
    }
}

/// Why a song of an album download wasn't fetched with the others (see `slsk_download_album_songs`):
/// it's worth searching for on its own.
const ON_ITS_OWN: &str = "alone";

/// Starts downloading several songs of one album together (from an imported playlist): one search
/// for the album, the songs from one person's folder. Each song is its own job, with its own
/// `slsk-job` events; a song the album's copies don't give ends failed with the code "alone".
#[tauri::command]
pub fn slsk_download_album_songs(
    app: AppHandle,
    request: AlbumSongsRequest,
) -> Result<Vec<Job>, String> {
    if !valid_id(&request.id) || request.group.as_ref().is_some_and(|g| !valid_id(g)) {
        return Err("Invalid download id".into());
    }
    if request.songs.len() < 2 || request.songs.len() > 100 {
        return Err("An album download takes 2 to 100 songs.".into());
    }
    if request.album.trim().is_empty()
        || request.album.len() > 300
        || request.album_artist.len() > 300
    {
        return Err("This album has no name to search for.".into());
    }
    for (i, song) in request.songs.iter().enumerate() {
        check_song(song)?;
        if song.copy.is_some()
            || song.destination != request.destination
            || request.songs[..i].iter().any(|s| s.id == song.id)
            || song.id == request.id
        {
            return Err("Invalid download id".into());
        }
    }
    if !Path::new(&request.destination).is_dir() {
        return Err("Choose a music folder in Settings → Music first.".into());
    }
    let jobs = request.songs.iter().map(song_job).collect();
    let (destination, staging) = (request.destination.clone(), request.id.clone());
    spawn_jobs(
        app,
        jobs,
        destination,
        staging,
        Some(ON_ITS_OWN),
        move |reports, client, cancel, staging| {
            run_album_songs(reports, client, &request, cancel, staging)
        },
    )
}

enum Stop {
    Cancelled,
    Failed(String),
}

/// A shared file's name is safe to save as is: no drive ("C:x.flac" would escape the download
/// folder on Windows) and no control characters.
fn safe_file_name(path: &str) -> bool {
    let name = basename(path);
    !name.is_empty()
        && !name.contains(':')
        && !name.chars().any(char::is_control)
        && name != "."
        && name != ".."
}

fn offers_from(results: Vec<soulseek_rs::SearchResult>) -> Vec<Offer> {
    results
        .into_iter()
        .flat_map(|r| {
            let (free_slot, speed) = (r.slots > 0, r.speed);
            r.files
                .into_iter()
                .filter(|f| safe_file_name(&f.name))
                .map(move |f| Offer {
                    user: f.username,
                    path: f.name,
                    size: f.size,
                    bitrate: f.attribs.get(&0).copied(),
                    duration: f.attribs.get(&1).copied(),
                    bit_depth: f.attribs.get(&5).copied(),
                    free_slot,
                    speed,
                })
        })
        .collect()
}

/// The audio files of a picked folder, as offers. Only audio inside that folder is accepted.
fn picked_offers(copy: &PickedCopy) -> Result<Vec<Offer>, Stop> {
    if !valid_username(&copy.user) || copy.files.is_empty() || copy.files.len() > 300 {
        return Err(Stop::Failed("That folder can’t be downloaded.".into()));
    }
    let prefix = copy.folder.trim_end_matches(['\\', '/']);
    let mut seen = std::collections::HashSet::new();
    let mut offers = Vec::new();
    for f in &copy.files {
        let inside = prefix.is_empty()
            || (f.path.len() > prefix.len() + 1
                && f.path.starts_with(prefix)
                && matches!(f.path.as_bytes()[prefix.len()], b'\\' | b'/'));
        if !inside
            || !safe_file_name(&f.path)
            || !matching::AUDIO.contains(&extension(&f.path).as_str())
            || f.size == 0
        {
            return Err(Stop::Failed(format!(
                "{} isn’t an audio file in that folder.",
                basename(&f.path)
            )));
        }
        if seen.insert(f.path.clone()) {
            offers.push(Offer {
                user: copy.user.clone(),
                path: f.path.clone(),
                size: f.size,
                bitrate: f.bitrate,
                duration: f.duration,
                bit_depth: f.bit_depth,
                free_slot: true,
                speed: 0,
            });
        }
    }
    Ok(offers)
}

// ---------------------------------------------------------------------------
// Searching
// ---------------------------------------------------------------------------

/// Queries in flight. The library files results by query, so everything searching for the same
/// words shares one search, and its results are dropped once the last one is done with them.
static QUERIES: Mutex<Option<HashMap<String, Shared>>> = Mutex::new(None);

/// A search several jobs share: how many use it, and whether it has really gone out (a job waiting
/// for its turn to send it may be cancelled before it does: the next one then sends it).
struct Shared {
    users: usize,
    sent: bool,
}

struct Searching<'a> {
    client: &'a Client,
    queries: Vec<String>,
    started: Instant,
    cancel: Option<&'a AtomicBool>,
}

/// A query's key in `QUERIES`: per session, so a search on a new session after a reconnect is
/// always sent rather than reading an old session's results.
fn query_key(client: &Client, query: &str) -> String {
    format!("{:p}\u{1}{query}", client as *const Client)
}

/// How many people answered recent searches (the most of the last few), for pacing. It starts
/// cautious (a popular song is answered by about this many) until real answers come in.
static ANSWERED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(80);

/// The wait before the next search: longer after widely answered ones (see `NEW_PEERS_PER_SECOND`).
fn search_gap() -> Duration {
    let people = ANSWERED.load(Ordering::Relaxed) as f64;
    Duration::from_secs_f64(people / NEW_PEERS_PER_SECOND).clamp(SEARCH_GAP, SEARCH_GAP_MAX)
}

/// Book a place in line, not a future send time. Cancelled requests and
/// requests sharing someone else's search must leave no gaps. Recheck the
/// spacing at dispatch so waking from sleep never releases a burst.
#[derive(Default)]
struct SearchPacer {
    next: u64,
    waiting: VecDeque<u64>,
    sent: Option<Instant>,
}

impl SearchPacer {
    fn join(&mut self) -> u64 {
        self.next += 1;
        self.waiting.push_back(self.next);
        self.next
    }

    fn leave(&mut self, ticket: u64) {
        self.waiting.retain(|t| *t != ticket);
    }

    fn ready(&mut self, ticket: u64, now: Instant, gap: Duration) -> bool {
        if self.waiting.front() != Some(&ticket)
            || self.sent.is_some_and(|sent| now.duration_since(sent) < gap)
        {
            return false;
        }
        self.waiting.pop_front();
        self.sent = Some(now);
        true
    }
}

static PACER: std::sync::LazyLock<Mutex<SearchPacer>> = std::sync::LazyLock::new(Default::default);

fn send_search(
    client: &Client,
    query: &str,
    key: &str,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let ticket = PACER.lock().unwrap().join();
    loop {
        let cancelled = cancel.is_some_and(|c| c.load(Ordering::SeqCst));
        if cancelled || client.session_loss().is_some() {
            PACER.lock().unwrap().leave(ticket);
            return Err(if cancelled { CANCELLED } else { LOST_SESSION }.into());
        }
        {
            let mut queries = QUERIES.lock().unwrap();
            let shared = queries.as_mut().unwrap().get_mut(key).unwrap();
            if shared.sent {
                PACER.lock().unwrap().leave(ticket);
                return Ok(());
            }
            if PACER
                .lock()
                .unwrap()
                .ready(ticket, Instant::now(), search_gap())
            {
                // Duration::ZERO only queues the search. Publish 'sent' under
                // the same lock so concurrent subscribers join immediately.
                client.search(query, Duration::ZERO).map_err(|e| {
                    note(format!("Search “{query}” couldn’t be sent: {e}"));
                    format!("Soulseek search failed: {e}")
                })?;
                shared.sent = true;
                return Ok(());
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

impl<'a> Searching<'a> {
    fn start(
        client: &'a Client,
        queries: Vec<String>,
        cancel: Option<&'a AtomicBool>,
    ) -> Result<Self, String> {
        let mut searching = Searching {
            client,
            queries: Vec::new(),
            started: Instant::now(),
            cancel,
        };
        searching.add(queries)?;
        Ok(searching)
    }

    /// How many answers have come in so far (cheap: nothing is copied).
    fn answers(&self) -> usize {
        self.queries
            .iter()
            .map(|q| self.client.get_search_results_count(q))
            .sum()
    }

    /// Searches for more words, alongside the ones already searched.
    fn add(&mut self, queries: Vec<String>) -> Result<(), String> {
        for query in queries {
            if self.queries.contains(&query) {
                continue;
            }
            let key = query_key(self.client, &query);
            let sent = {
                let mut map = QUERIES.lock().unwrap();
                let shared = map
                    .get_or_insert_with(HashMap::new)
                    .entry(key.clone())
                    .or_insert(Shared {
                        users: 0,
                        sent: false,
                    });
                shared.users += 1;
                shared.sent
            };
            self.queries.push(query.clone());
            if !sent {
                send_search(self.client, &query, &key, self.cancel)?;
            }
        }
        Ok(())
    }

    /// Every file found so far, each once.
    fn offers(&self) -> Vec<Offer> {
        let mut seen = std::collections::HashSet::new();
        let mut people = 0;
        let offers = self
            .queries
            .iter()
            .flat_map(|q| {
                let results = self.client.get_search_results(q);
                people = people.max(results.len());
                offers_from(results)
            })
            .filter(|o| seen.insert((o.user.clone(), o.path.clone())))
            .collect();
        // A widely answered search slows the next ones down straight away.
        ANSWERED.fetch_max(people, Ordering::Relaxed);
        offers
    }
}

impl Drop for Searching<'_> {
    fn drop(&mut self) {
        // Do not clone thousands of remote file names and attribute maps
        // again just to log counts when closing a search.
        let mut most = 0;
        let mut counts = Vec::new();
        for query in &self.queries {
            let people = self.client.get_search_results_count(query);
            counts.push((query.clone(), people));
            most = most.max(people);
            note(format!(
                "Search “{query}”: {people} people answered in {:.0}s",
                self.started.elapsed().as_secs_f64()
            ));
        }
        // Words the server drops are learned from searches for the same thing (not when cancelled
        // early, when "no answers" means nothing).
        if !self.cancel.is_some_and(|c| c.load(Ordering::SeqCst))
            && self.client.session_loss().is_none()
            && self.started.elapsed() >= SONG_SEARCH_MIN
        {
            matching::learn_from(&counts);
            // Recent searches set the pace of the next ones (it eases back as answers get fewer).
            let _ = ANSWERED.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |before| {
                Some(most.max(before * 2 / 3))
            });
        }
        let mut map = QUERIES.lock().unwrap();
        let map = map.get_or_insert_with(HashMap::new);
        for query in &self.queries {
            let key = query_key(self.client, query);
            if let Some(shared) = map.get_mut(&key) {
                shared.users -= 1;
                if shared.users == 0 {
                    map.remove(&key);
                    let _ = self.client.forget_search(query);
                }
            }
        }
    }
}

/// The phrase Soulseek blocks that this text contains, if any. Users' clients leave files
/// matching these out of every search reply, so such music can't be found there at all.
fn blocked_phrase(client: &Client, text: &str) -> Option<String> {
    let text = text.to_lowercase();
    client.excluded_search_phrases().into_iter().find(|p| {
        let p = p.trim().to_lowercase();
        !p.is_empty() && text.contains(&p)
    })
}

/// What `Searching::add` fails with when its job was cancelled while waiting for its turn.
const CANCELLED: &str = "cancelled";
const LOST_SESSION: &str = "The connection to Soulseek dropped";

fn search_error(e: String) -> Stop {
    if e == CANCELLED {
        Stop::Cancelled
    } else {
        Stop::Failed(e)
    }
}

/// Sleeps `total`, waking early when cancelled.
fn wait(total: Duration, cancel: &AtomicBool) -> Result<(), Stop> {
    let until = Instant::now() + total;
    while Instant::now() < until {
        if cancel.load(Ordering::SeqCst) {
            return Err(Stop::Cancelled);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

#[derive(Debug, PartialEq)]
enum AlbumStep {
    Wait,
    Broaden,
    Finish,
}

/// An artist + album search often has all we need. Avoid spending another
/// globally paced search on the album alone when the first one succeeds.
fn album_step(elapsed: Duration, enough_ready: bool, any: bool, fallback: bool) -> AlbumStep {
    if enough_ready && elapsed >= READY_AFTER {
        AlbumStep::Finish
    } else if elapsed < SEARCH_MIN {
        AlbumStep::Wait
    } else if fallback {
        AlbumStep::Broaden
    } else if (elapsed >= SEARCH_TIME && any) || elapsed >= SEARCH_MAX {
        AlbumStep::Finish
    } else {
        AlbumStep::Wait
    }
}

/// Search until there are enough complete copies or we run out of time.
fn find_copies(
    client: &Client,
    req: &AlbumRequest,
    wants: &[WantTrack],
    cancel: &AtomicBool,
) -> Result<Vec<Candidate>, Stop> {
    if let Some(phrase) = blocked_phrase(client, &format!("{} {}", req.album_artist, req.album)) {
        return Err(Stop::Failed(format!(
            "Soulseek blocks searches for “{phrase}”, so this album can’t be found there."
        )));
    }
    let queries = matching::queries(&req.album_artist, &req.album);
    if queries.is_empty() {
        return Err(Stop::Failed(
            "This album’s name has nothing to search for.".into(),
        ));
    }
    let mut search =
        Searching::start(client, queries[..1].to_vec(), Some(cancel)).map_err(search_error)?;
    let mut started = Instant::now();
    let (mut seen, mut offers, mut candidates) = (usize::MAX, Vec::new(), Vec::new());
    loop {
        wait(Duration::from_secs(1), cancel)?;
        if client.session_loss().is_some() {
            return Err(Stop::Failed("The connection to Soulseek dropped".into()));
        }
        // Avoid a full ranking pass before the earliest possible decision.
        if started.elapsed() < READY_AFTER {
            continue;
        }
        // Results are only copied and ranked again when new answers have come in.
        let answers = search.answers();
        if answers != seen {
            seen = answers;
            offers = search.offers();
            candidates = matching::rank(wants, &req.album, &offers, req.quality);
        }
        let free = candidates
            .iter()
            .filter(|c| c.files.first().is_some_and(|f| f.free_slot))
            .map(|c| &c.user)
            .collect::<HashSet<_>>();
        match album_step(
            started.elapsed(),
            free.len() >= 3,
            !candidates.is_empty(),
            search.queries.len() < queries.len(),
        ) {
            AlbumStep::Wait => continue,
            AlbumStep::Broaden => {
                search.add(queries[1..].to_vec()).map_err(search_error)?;
                started = Instant::now();
                continue;
            }
            AlbumStep::Finish => {}
        }
        if !candidates.is_empty() {
            // Avoid a known dead end or a peer already serving another job.
            candidates.sort_by_cached_key(|c| {
                (
                    known(&CANT_REACH_US, &c.user),
                    kept_us_queued(&c.user),
                    load_of(&c.user) > 0,
                )
            });
            return Ok(std::mem::take(&mut candidates));
        }
        return Err(Stop::Failed(not_found(req, wants, &offers, &queries)));
    }
}

/// Why no copy was good enough, as specifically as the search results allow.
fn not_found(
    req: &AlbumRequest,
    wants: &[WantTrack],
    offers: &[Offer],
    queries: &[String],
) -> String {
    let audio: Vec<&Offer> = offers
        .iter()
        .filter(|o| matching::AUDIO.contains(&extension(&o.path).as_str()))
        .collect();
    if audio.is_empty() {
        let searched = queries
            .first()
            .map(|q| format!(" (searched for “{q}”)"))
            .unwrap_or_default();
        return format!("Nobody on Soulseek is sharing this album right now{searched}. Try again later, or search Soulseek yourself.");
    }
    if req.quality != matching::Quality::Any
        && !matching::rank(wants, &req.album, offers, matching::Quality::Any).is_empty()
    {
        let what = match req.quality {
            matching::Quality::Lossless => "lossless (FLAC)",
            _ => "MP3 (256 kbps or better)",
        };
        return format!("There are complete copies of this album, but none in {what}. Pick another quality, or choose a copy yourself.");
    }
    let mut folders: HashMap<(&str, &str), Vec<Offer>> = HashMap::new();
    for o in &audio {
        folders
            .entry((o.user.as_str(), matching::album_folder(&o.path)))
            .or_default()
            .push((*o).clone());
    }
    let matcher = matching::Coverage::new(wants, &req.album);
    let mut best = 0;
    let mut missing = Vec::new();
    let mut tied = false;
    for files in folders
        .values()
        .filter(|files| files.len() <= wants.len() * 2 + 4)
    {
        if files.len() < best {
            continue;
        }
        let gaps = matcher.missing(files);
        let matched = wants.len() - gaps.len();
        if matched > best {
            best = matched;
            missing = gaps;
            tied = false;
        } else if matched == best && gaps != missing {
            tied = true;
        }
    }
    if !tied && missing.len() == 1 {
        return format!("The closest copy matched {best} of {} songs. Couldn’t match “{}”. Choose a copy to review its files.", wants.len(), wants[missing[0]].title);
    }
    if best == wants.len() {
        return "No folder passed the album edition checks. Choose a copy to review its files."
            .into();
    }
    format!(
        "Found {} cop{} on Soulseek, but none with all {} songs of this edition (the closest had {best}). Choose a copy yourself to download one anyway.",
        folders.len(),
        if folders.len() == 1 { "y" } else { "ies" },
        wants.len()
    )
}

// ---------------------------------------------------------------------------
// Searching by hand
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HitFile {
    pub path: String,
    pub size: u64,
    pub bitrate: Option<u32>,
    pub duration: Option<u32>,
    pub bit_depth: Option<u32>,
}

/// One shared folder in a search by hand: its audio files, and (for an album) how many of the
/// album's songs it has.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderHit {
    pub user: String,
    pub folder: String,
    pub format: String,
    pub files: Vec<HitFile>,
    pub size: u64,
    pub free_slot: bool,
    pub speed: u32,
    pub matched: Option<usize>,
    pub unmatched: Vec<usize>,
}

/// One shared file in a search by hand for a song, and whether it is that song.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHit {
    pub user: String,
    pub path: String,
    pub size: u64,
    pub bitrate: Option<u32>,
    pub duration: Option<u32>,
    pub bit_depth: Option<u32>,
    pub free_slot: bool,
    pub speed: u32,
    pub matches: bool,
}

/// The audio files found for a song: the ones that are it first, then by quality and readiness.
fn file_hits(offers: &[Offer], song: &WantSong) -> Vec<FileHit> {
    let matcher = matching::SongMatcher::new(song);
    let mut hits: Vec<FileHit> = offers
        .iter()
        .filter(|o| matching::AUDIO.contains(&extension(&o.path).as_str()) && o.size > 0)
        .map(|o| FileHit {
            matches: matcher.matches(o),
            user: o.user.clone(),
            path: o.path.clone(),
            size: o.size,
            bitrate: o.bitrate,
            duration: o.duration,
            bit_depth: o.bit_depth,
            free_slot: o.free_slot,
            speed: o.speed,
        })
        .collect();
    hits.sort_by(|a, b| {
        b.matches
            .cmp(&a.matches)
            .then(b.free_slot.cmp(&a.free_slot))
            .then(format_rank(&extension(&b.path)).cmp(&format_rank(&extension(&a.path))))
            .then(b.speed.cmp(&a.speed))
            .then(a.path.cmp(&b.path))
    });
    hits.truncate(MANUAL_FILES);
    hits
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchUpdate {
    id: String,
    folders: Vec<FolderHit>,
    /// For a song: single files instead of folders.
    files: Vec<FileHit>,
    people: usize,
    done: bool,
    blocked: Option<String>,
}

static MANUAL: Mutex<Option<HashMap<String, Arc<AtomicBool>>>> = Mutex::new(None);
const MANUAL_TIME: Duration = Duration::from_secs(25);
const MANUAL_FOLDERS: usize = 150;
const MANUAL_FILES: usize = 200;

fn format_rank(ext: &str) -> u8 {
    match ext {
        "flac" => 4,
        "mp3" => 3,
        "m4a" => 2,
        _ => 1,
    }
}

/// Groups search results into folders of audio, best first: most of the album's songs, then
/// ready to send, then quality and speed.
fn folder_hits(offers: &[Offer], tracks: Option<&[WantTrack]>, album: &str) -> Vec<FolderHit> {
    let matcher = tracks.map(|t| matching::Coverage::new(t, album));
    let mut groups: HashMap<(String, String), Vec<Offer>> = HashMap::new();
    for o in offers {
        if matching::AUDIO.contains(&extension(&o.path).as_str()) && o.size > 0 {
            groups
                .entry((o.user.clone(), matching::album_folder(&o.path).to_string()))
                .or_default()
                .push(o.clone());
        }
    }
    let mut hits: Vec<FolderHit> = groups
        .into_iter()
        .filter(|(_, files)| files.len() <= 300)
        .map(|((user, folder), mut files)| {
            files.sort_by(|a, b| a.path.cmp(&b.path));
            let mut counts: HashMap<String, usize> = HashMap::new();
            for f in &files {
                *counts.entry(extension(&f.path)).or_default() += 1;
            }
            let format = counts
                .into_iter()
                .max_by_key(|(ext, n)| (*n, format_rank(ext)))
                .map(|(e, _)| e)
                .unwrap_or_default();
            let unmatched = matcher
                .as_ref()
                .map(|m| m.missing(&files))
                .unwrap_or_default();
            FolderHit {
                matched: tracks.map(|t| t.len() - unmatched.len()),
                unmatched,
                user,
                folder,
                format,
                size: files.iter().map(|f| f.size).sum(),
                free_slot: files[0].free_slot,
                speed: files[0].speed,
                files: files
                    .into_iter()
                    .map(|f| HitFile {
                        path: f.path,
                        size: f.size,
                        bitrate: f.bitrate,
                        duration: f.duration,
                        bit_depth: f.bit_depth,
                    })
                    .collect(),
            }
        })
        .collect();
    hits.sort_by(|a, b| {
        b.matched
            .cmp(&a.matched)
            .then(b.free_slot.cmp(&a.free_slot))
            .then(format_rank(&b.format).cmp(&format_rank(&a.format)))
            .then(b.speed.cmp(&a.speed))
            .then(a.user.cmp(&b.user))
    });
    hits.truncate(MANUAL_FOLDERS);
    hits
}

/// Searches Soulseek for `query`; folders arrive as `slsk-search` events for about 25 seconds.
/// With `tracks` (an album's tracklist), each folder says how many of its songs it has; with
/// `song`, single files come instead of folders, the ones that are that song first.
#[tauri::command]
pub fn slsk_search(
    app: AppHandle,
    id: String,
    query: String,
    tracks: Option<Vec<WantTrack>>,
    album: Option<String>,
    song: Option<WantSong>,
) -> Result<(), String> {
    let client = session()?;
    let query = query.split_whitespace().collect::<Vec<_>>().join(" ");
    if !valid_id(&id) || query.is_empty() || query.len() > 200 {
        return Err("Type what to search for.".into());
    }
    let stop = Arc::new(AtomicBool::new(false));
    if let Some(old) = MANUAL
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(id.clone(), stop.clone())
    {
        old.store(true, Ordering::SeqCst);
    }
    std::thread::Builder::new()
        .name("slsk-search".into())
        .spawn(move || {
            let send = |offers: &[Offer], people: usize, done: bool, blocked: Option<String>| {
                let (folders, files) = match &song {
                    Some(song) => (Vec::new(), file_hits(offers, song)),
                    None => (
                        folder_hits(
                            offers,
                            tracks.as_deref(),
                            album.as_deref().unwrap_or_default(),
                        ),
                        Vec::new(),
                    ),
                };
                let _ = app.emit(
                    "slsk-search",
                    SearchUpdate {
                        id: id.clone(),
                        folders,
                        files,
                        people,
                        done,
                        blocked,
                    },
                );
            };
            if let Some(phrase) = blocked_phrase(&client, &query) {
                send(&[], 0, true, Some(phrase));
            } else if let Ok(search) = Searching::start(&client, vec![query], Some(&stop)) {
                let started = Instant::now();
                let mut seen = usize::MAX;
                loop {
                    let stopped = wait(Duration::from_millis(1200), &stop).is_err()
                        || client.session_loss().is_some();
                    let done = stopped || started.elapsed() >= MANUAL_TIME;
                    let answers = search.answers();
                    if answers != seen || done {
                        seen = answers;
                        let offers = search.offers();
                        let people = offers
                            .iter()
                            .map(|o| o.user.as_str())
                            .collect::<std::collections::HashSet<_>>()
                            .len();
                        send(&offers, people, done, None);
                    }
                    if done {
                        break;
                    }
                }
            } else {
                send(&[], 0, true, None);
            }
            let mut manual = MANUAL.lock().unwrap();
            let map = manual.get_or_insert_with(HashMap::new);
            if map.get(&id).is_some_and(|s| Arc::ptr_eq(s, &stop)) {
                map.remove(&id);
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn slsk_search_stop(id: String) {
    if let Some(stop) = MANUAL.lock().unwrap().as_ref().and_then(|m| m.get(&id)) {
        stop.store(true, Ordering::SeqCst);
    }
}

// ---------------------------------------------------------------------------
// Downloading
// ---------------------------------------------------------------------------

fn run_job(
    report: &Reporter,
    client: &Client,
    req: &AlbumRequest,
    cancel: &AtomicBool,
    staging: &Path,
) -> Result<PathBuf, Stop> {
    let wants: Vec<WantTrack> = req.tracks.iter().map(|t| t.want.clone()).collect();
    let candidates = match &req.copy {
        // A copy the user chose: it must still be this album, in any format.
        Some(copy) => {
            let offers = picked_offers(copy)?;
            let found = matching::rank(&wants, &req.album, &offers, matching::Quality::Any);
            if found.is_empty() {
                return Err(Stop::Failed("That copy doesn’t have every song of this album, so it can’t be filed as this album. Download it as it is instead.".into()));
            }
            found.into_iter().take(1).collect()
        }
        None => find_copies(client, req, &wants, cancel)?,
    };
    let mut got: Vec<Option<(PathBuf, u64)>> = vec![None; wants.len()];
    let mut format: Option<String> = None;
    let mut last_error = String::new();
    let mut tried = 0;
    let peers = parallel::sources(&candidates);
    if peers.len() > 1 {
        parallel::download(report, client, &peers, &wants, cancel, staging, &mut got)?;
        if got.iter().any(Option::is_some) {
            format = Some(peers[0].format.clone());
        }
        last_error = "some sources stopped sending".into();
    }
    // Recover only missing tracks, preferring fresh sources to peers that
    // timed out. A hand-picked folder and a sole source take this path directly.
    let mut order: Vec<_> = candidates.iter().enumerate().collect();
    if peers.len() > 1 {
        order.sort_by_key(|(_, c)| peers.iter().any(|p| p.user == c.user));
    }
    for (attempt, &(k, candidate)) in order.iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            return Err(Stop::Cancelled);
        }
        let have = got.iter().flatten().count();
        if have == wants.len() {
            break;
        }
        // An album is never a mix of formats: once songs have arrived, only copies in the same
        // format can finish it.
        if tried == MAX_SOURCES {
            break;
        }
        if have > 0 && format.as_deref() != Some(candidate.format.as_str()) {
            continue;
        }
        tried += 1;
        let items: Vec<Item> = (0..wants.len())
            .filter(|&i| got[i].is_none())
            .map(|i| Item {
                index: i,
                offer: candidate.files[i].clone(),
                length_ms: wants[i].length_ms,
            })
            .collect();
        let base: u64 = got.iter().flatten().map(|(_, size)| size).sum();
        report.set(|j| {
            j.state = "queued".into();
            j.message = match (k, have) {
                (0, _) => String::new(),
                (_, 0) => format!("Trying another copy ({last_error})"),
                _ if items.len() == 1 => {
                    format!("Getting the last song from another copy ({last_error})")
                }
                _ => format!(
                    "Getting the other {} songs from another copy ({last_error})",
                    items.len()
                ),
            };
            j.bytes = base;
            j.total = base + items.iter().map(|i| i.offer.size).sum::<u64>();
            j.files_done = have;
            j.source = Some(Source {
                user: candidate.user.clone(),
                format: candidate.format.clone(),
            });
        });
        // Keep long waits for the user's choice or the last viable source.
        let alternatives = tried < MAX_SOURCES
            && order[attempt + 1..].iter().any(|(_, c)| {
                c.format == candidate.format && c.user != candidate.user && c.files[0].free_slot
            });
        let patience = if alternatives {
            Patience {
                queue: Duration::from_secs(20),
                stall: Duration::from_secs(30),
            }
        } else {
            ALBUM_PATIENCE
        };
        let result = fetch(
            report,
            client,
            &candidate.user,
            &items,
            &staging.join(k.to_string()),
            cancel,
            &mut got,
            base,
            patience,
            &mut |_| {},
        );
        if got.iter().any(Option::is_some) {
            format = Some(candidate.format.clone());
        }
        match result {
            Ok(()) => break,
            Err(Stop::Cancelled) => return Err(Stop::Cancelled),
            Err(Stop::Failed(e)) => last_error = e,
        }
    }
    let have = got.iter().flatten().count();
    let Some(paths) = got
        .into_iter()
        .map(|g| g.map(|(p, _)| p))
        .collect::<Option<Vec<_>>>()
    else {
        return Err(Stop::Failed(if have > 0 {
            format!("Got {have} of {} songs, but nobody could send the rest. Last problem: {last_error}", wants.len())
        } else {
            format!("No copy of this album could be downloaded. Last problem: {last_error}")
        }));
    };
    report.set(|j| j.state = "checking".into());
    file_album(req, format.as_deref().unwrap_or("flac"), &paths).map_err(Stop::Failed)
}

/// Copies of a song tried before giving up. Many fail at once ("the upload failed on the other
/// side": that person can't connect back to us), so it's worth trying plenty.
const SONG_SOURCES: usize = 12;

/// Searches for a song until a few ready-to-send copies have answered, or the search has run its
/// course. While nothing is found, backup searches go out one at a time (see
/// `matching::song_fallback_queries`), each only if the last found nothing.
fn find_song(
    report: &Reporter,
    client: &Client,
    req: &SongRequest,
    cancel: &AtomicBool,
) -> Result<Vec<Offer>, Stop> {
    let miss = |code: &str, message: String| {
        report.set(|j| j.code = Some(code.to_string()));
        Stop::Failed(message)
    };
    if let Some(phrase) = blocked_phrase(client, &format!("{} {}", req.artist, req.want.title)) {
        return Err(miss(
            "blocked",
            format!("Soulseek blocks searches for “{phrase}”, so this song can’t be found there."),
        ));
    }
    // A first search with a phrase the server drops would only spend a search: the backups go
    // first then.
    let mut queries: Vec<String> = matching::song_queries(&req.want)
        .into_iter()
        .filter(|q| !matching::dropped(q))
        .collect();
    let mut fallback = matching::song_fallback_queries(&req.want);
    if queries.is_empty() && !fallback.is_empty() {
        queries.push(fallback.remove(0));
    }
    if queries.is_empty() {
        return Err(miss(
            "no-match",
            "This song’s title has nothing to search for.".into(),
        ));
    }
    let search_failure = |e: String| {
        if e == LOST_SESSION || client.session_loss().is_some() && e != CANCELLED {
            miss("connection", e)
        } else {
            search_error(e)
        }
    };
    let mut search = Searching::start(client, queries, Some(cancel)).map_err(search_failure)?;
    let started = Instant::now();
    let mut backups = fallback.into_iter().peekable();
    // Each search gets its own time to be answered: the clock restarts when a backup goes out.
    let mut last_sent = Instant::now();
    let (mut seen, mut offers, mut found) = (usize::MAX, Vec::new(), Vec::new());
    loop {
        wait(Duration::from_secs(1), cancel)?;
        if client.session_loss().is_some() {
            return Err(miss(
                "connection",
                "The connection to Soulseek dropped".into(),
            ));
        }
        let answers = search.answers();
        if answers != seen {
            seen = answers;
            offers = search.offers();
            found = matching::rank_song(&req.want, &offers, req.quality);
        }
        let t = started.elapsed();
        let quiet = last_sent.elapsed();
        if found.is_empty() && quiet >= SONG_FALLBACK_AFTER {
            if let Some(query) = backups.next() {
                search.add(vec![query]).map_err(search_failure)?;
                last_sent = Instant::now();
                continue;
            }
        }
        let free = found
            .iter()
            .filter(|o| o.free_slot)
            .map(|o| &o.user)
            .collect::<HashSet<_>>()
            .len();
        let exhausted = backups.peek().is_none() && quiet >= SONG_SEARCH_TIME;
        // Two ready-to-send copies are plenty to start: the next ones are tried if the first stalls.
        let enough = (t >= SONG_SEARCH_MIN && free >= 2)
            || (quiet >= SONG_SEARCH_TIME && !found.is_empty())
            || exhausted
            || t >= SONG_SEARCH_LIMIT;
        if !enough {
            continue;
        }
        if !found.is_empty() {
            return Ok(std::mem::take(&mut found));
        }
        let (code, message) = song_not_found(req, &offers, &search.queries);
        note(format!("“{}”: {message}", req.want.title));
        return Err(miss(code, message));
    }
}

/// Why no copy of a song was good enough, and its code (see `Job::code`).
fn song_not_found(
    req: &SongRequest,
    offers: &[Offer],
    queries: &[String],
) -> (&'static str, String) {
    let searched = queries
        .first()
        .map(|q| format!(" (searched for “{q}”)"))
        .unwrap_or_default();
    if offers.is_empty() {
        return ("no-answer", format!("Nobody answered on Soulseek{searched}. It can drop searches when it’s busy, so it’s worth another try."));
    }
    let audio = offers
        .iter()
        .filter(|o| matching::AUDIO.contains(&extension(&o.path).as_str()))
        .count();
    if audio == 0 {
        return (
            "not-shared",
            format!("Nobody on Soulseek is sharing this song right now{searched}."),
        );
    }
    if req.quality != matching::Quality::Any
        && !matching::rank_song(&req.want, offers, matching::Quality::Any).is_empty()
    {
        let what = match req.quality {
            matching::Quality::Lossless => "lossless (FLAC)",
            _ => "MP3 (256 kbps or better)",
        };
        return (
            "quality",
            format!("There are copies of this song, but none in {what}."),
        );
    }
    ("no-match", format!("Found {audio} files, but none that is this recording (right artist, title and length)."))
}

/// Transfers in flight per person, so a playlist's songs spread across people instead of queueing
/// behind each other with one (most people send one or two files at a time).
static LOAD: Mutex<Option<HashMap<String, usize>>> = Mutex::new(None);

struct Busy(String);

impl Busy {
    fn new(user: &str) -> Self {
        *LOAD
            .lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .entry(user.to_string())
            .or_insert(0) += 1;
        Busy(user.to_string())
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        let mut load = LOAD.lock().unwrap();
        let map = load.get_or_insert_with(HashMap::new);
        if let Some(n) = map.get_mut(&self.0) {
            *n -= 1;
            if *n == 0 {
                map.remove(&self.0);
            }
        }
    }
}

/// People who've sent us a file this session, and people whose uploads failed because they can't
/// connect back to us. The first are tried first for the next songs; the second, last.
static SENT_US: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);
static CANT_REACH_US: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);

fn remember(set: &Mutex<Option<std::collections::HashSet<String>>>, user: &str) {
    set.lock()
        .unwrap()
        .get_or_insert_with(Default::default)
        .insert(user.to_string());
}

fn known(set: &Mutex<Option<std::collections::HashSet<String>>>, user: &str) -> bool {
    set.lock()
        .unwrap()
        .as_ref()
        .is_some_and(|s| s.contains(user))
}

fn load_of(user: &str) -> usize {
    LOAD.lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(user).copied())
        .unwrap_or(0)
}

/// Prefer independent sources. Multiple directories on one peer share an
/// upload queue and a connection, so keep their other copies as fallbacks.
fn prioritize_senders(found: &mut [Offer]) {
    let mut first = HashMap::new();
    for o in found.iter() {
        first
            .entry(o.user.clone())
            .or_insert_with(|| o.path.clone());
    }
    // Snapshot mutable peer state once per offer, never in a sort comparator.
    found.sort_by_cached_key(|o| {
        (
            known(&CANT_REACH_US, &o.user),
            load_of(&o.user) >= 2,
            kept_us_queued(&o.user),
            first[&o.user] != o.path,
            !known(&SENT_US, &o.user),
        )
    });
}

fn run_song(
    report: &Reporter,
    client: &Client,
    req: &SongRequest,
    cancel: &AtomicBool,
    staging: &Path,
) -> Result<PathBuf, Stop> {
    // A file the user picked is taken as it is (its length isn't held against it).
    let (candidates, length) = match &req.copy {
        Some(copy) => {
            let offers = picked_offers(&PickedCopy {
                user: copy.user.clone(),
                folder: String::new(),
                files: vec![copy.file.clone()],
            })?;
            (offers, None)
        }
        None => {
            let mut found = find_song(report, client, req, cancel)?;
            // People who've already sent us songs come first; people who can't connect back to us,
            // people already sending us two or more, and people who just kept us queued, come last.
            prioritize_senders(&mut found);
            (found, matching::trusted_length(&req.want))
        }
    };
    let candidates: Vec<Offer> = candidates.into_iter().take(SONG_SOURCES).collect();
    match race_song(
        report,
        client,
        &candidates,
        length,
        &staging.join("race"),
        cancel,
    ) {
        Ok((path, offer)) => {
            report.set(|j| j.state = "checking".into());
            file_song(req, &path, &extension(&offer.path)).map_err(Stop::Failed)
        }
        Err(Stop::Failed(e)) if client.session_loss().is_none() => {
            report.set(|j| j.code = Some("download".into()));
            Err(Stop::Failed(format!(
                "No copy of this song could be downloaded. Last problem: {e}"
            )))
        }
        Err(Stop::Failed(e)) => {
            report.set(|j| j.code = Some("connection".into()));
            Err(Stop::Failed(e))
        }
        Err(e) => Err(e),
    }
}

/// Copies of a song asked for at a time. Most people queue requests, so asking one at a time
/// meant waiting through queue after queue; whoever starts sending first is kept and the others
/// are cancelled.
const SONG_RACE: usize = 3;
/// How long the copies asked so far may all stay queued before more are asked too. The ones
/// asked already keep their place in their queues: whoever starts first still wins.
const SONG_RACE_PATIENCE: Duration = Duration::from_secs(25);
/// Once every copy has been asked, how long they may all stay queued before the song fails.
const SONG_QUEUE_PATIENCE: Duration = Duration::from_secs(90);
/// How long someone who kept us queued is tried after others (their queue moves on).
const QUEUED_US_FOR: Duration = Duration::from_secs(600);

/// People who kept a song of ours queued past the race's patience, and when.
static QUEUED_US: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

fn kept_us_queued(user: &str) -> bool {
    QUEUED_US
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(user))
        .is_some_and(|at| at.elapsed() < QUEUED_US_FOR)
}

fn remember_queued(user: &str) {
    let mut queued = QUEUED_US.lock().unwrap();
    let map = queued.get_or_insert_with(HashMap::new);
    map.retain(|_, at| at.elapsed() < QUEUED_US_FOR);
    map.insert(user.to_string(), Instant::now());
}

/// What a song's race does next, while nobody is sending yet.
#[derive(Debug, PartialEq)]
enum RaceStep {
    Wait,
    /// Ask the next copies too (keeping the ones still queued).
    AskMore,
    GiveUp,
}

/// `waiting`: copies asked and still queued; `asked` of `total` copies; `since_ask`: since copies
/// were last asked.
fn race_step(waiting: usize, asked: usize, total: usize, since_ask: Duration) -> RaceStep {
    if asked < total {
        if waiting == 0 || since_ask >= SONG_RACE_PATIENCE {
            RaceStep::AskMore
        } else {
            RaceStep::Wait
        }
    } else if waiting == 0 || since_ask >= SONG_QUEUE_PATIENCE {
        RaceStep::GiveUp
    } else {
        RaceStep::Wait
    }
}

fn has_payload(status: &DownloadStatus) -> bool {
    matches!(status, DownloadStatus::InProgress { bytes_downloaded, .. } if *bytes_downloaded > 0)
}

struct Racer<'a> {
    claim: Option<FileClaim<'a>>,
    item: Item,
    status: Receiver<DownloadStatus>,
    last: DownloadStatus,
    path: PathBuf,
    out: bool,
    /// Counts toward this person's load while they're still in the race.
    busy: Option<Busy>,
}

/// Asks for the song from `offers`, a few at a time, and keeps whoever starts sending first (the
/// others are cancelled); returns the checked file and whose copy it is. Copies that are queued
/// keep their place while more are asked.
fn race_song<'a>(
    report: &Reporter,
    client: &'a Client,
    offers: &[Offer],
    length: Option<u32>,
    dir: &Path,
    cancel: &AtomicBool,
) -> Result<(PathBuf, Offer), Stop> {
    let mut racers: Vec<Racer> = Vec::new();
    let mut problems: Vec<String> = Vec::new();
    let mut asked = 0usize;
    let ask = |asked: &mut usize, racers: &mut Vec<Racer<'a>>, problems: &mut Vec<String>| {
        let upto = (*asked + SONG_RACE).min(offers.len());
        for (index, offer) in offers.iter().enumerate().take(upto).skip(*asked) {
            let Some(claim) = FileClaim::take(client, offer) else {
                problems.push(COPY_IN_USE.into());
                continue;
            };
            let item = Item {
                index,
                offer: offer.clone(),
                length_ms: length,
            };
            match request_file(client, &item, dir, false) {
                Ok((status, path)) => {
                    note(format!(
                        "Asked {} for {}",
                        offer.user,
                        basename(&offer.path)
                    ));
                    racers.push(Racer {
                        claim: Some(claim),
                        busy: Some(Busy::new(&offer.user)),
                        item,
                        status,
                        last: DownloadStatus::Queued,
                        path,
                        out: false,
                    });
                }
                Err(e) => problems.push(e),
            }
        }
        *asked = upto;
    };
    ask(&mut asked, &mut racers, &mut problems);
    let cancel_rest = |racers: &mut [Racer], keep: Option<usize>| {
        for (i, r) in racers.iter_mut().enumerate() {
            if Some(i) != keep && !r.out {
                r.out = true;
                r.busy = None;
                r.claim = None;
            }
        }
    };
    let queued = |racers: &[Racer]| -> Vec<String> {
        racers
            .iter()
            .filter(|r| !r.out)
            .map(|r| r.item.offer.user.clone())
            .collect()
    };
    let mut last_ask = Instant::now();
    let mut winner: Option<usize> = None;
    let mut last_bytes = 0u64;
    let mut last_progress = Instant::now();
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(Stop::Cancelled);
        }
        if client.session_loss().is_some() {
            report.set(|j| j.code = Some("connection".into()));
            return Err(Stop::Failed("The connection to Soulseek dropped".into()));
        }
        for i in 0..racers.len() {
            let r = &mut racers[i];
            if r.out {
                continue;
            }
            loop {
                match r.status.try_recv() {
                    Ok(status) => r.last = status,
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        if !r.last.is_terminal() {
                            r.last = DownloadStatus::Failed(Some("the transfer stopped".into()));
                        }
                        break;
                    }
                }
            }
            let (user, name) = (
                r.item.offer.user.clone(),
                basename(&r.item.offer.path).to_string(),
            );
            let problem = match &r.last {
                DownloadStatus::Completed => match library::verify(
                    &r.path,
                    &extension(&r.item.offer.path),
                    r.item.offer.size,
                    r.item.length_ms,
                ) {
                    Ok(()) => {
                        note(format!("Got {name} from {user}"));
                        remember(&SENT_US, &user);
                        let found = (r.path.clone(), r.item.offer.clone());
                        return Ok(found);
                    }
                    Err(e) => e,
                },
                DownloadStatus::InProgress { .. } => {
                    // The handshake emits InProgress with zero bytes. Keep
                    // alternatives until the peer actually sends payload.
                    if winner.is_none() && has_payload(&r.last) {
                        winner = Some(i);
                        note(format!("{user} started sending {name}"));
                        last_progress = Instant::now();
                        cancel_rest(&mut racers, Some(i));
                    }
                    continue;
                }
                DownloadStatus::Failed(Some(reason)) => {
                    if reason.to_lowercase().contains("on the other side") {
                        remember(&CANT_REACH_US, &user);
                    }
                    format!("{user} couldn’t send {name}: {reason}")
                }
                DownloadStatus::Failed(None) | DownloadStatus::Cancelled => {
                    format!("{user} refused {name}")
                }
                DownloadStatus::TimedOut => format!("{user} couldn’t send {name}: timed out"),
                _ => continue,
            };
            note(problem.clone());
            racers[i].out = true;
            racers[i].busy = None;
            racers[i].claim = None;
            problems.push(problem);
            if winner == Some(i) {
                winner = None;
                last_bytes = 0;
            }
        }
        let bytes = winner
            .map(|i| &racers[i])
            .map(|r| match &r.last {
                DownloadStatus::InProgress {
                    bytes_downloaded, ..
                }
                | DownloadStatus::Paused {
                    bytes_downloaded, ..
                } => *bytes_downloaded,
                _ => 0,
            })
            .unwrap_or(0);
        if bytes > last_bytes {
            last_bytes = bytes;
            last_progress = Instant::now();
        }
        match winner {
            Some(i) if last_progress.elapsed() > SONG_STALL_PATIENCE => {
                // They stopped: let them go, and go on with copies not asked yet.
                let user = racers[i].item.offer.user.clone();
                cancel_rest(&mut racers, None);
                note(format!("{user} stopped sending; trying other copies"));
                problems.push(format!("{user} stopped sending"));
                winner = None;
                last_bytes = 0;
            }
            Some(_) => {}
            None => {
                let waiting = queued(&racers);
                match race_step(waiting.len(), asked, offers.len(), last_ask.elapsed()) {
                    RaceStep::Wait => {}
                    RaceStep::AskMore => {
                        if !waiting.is_empty() {
                            for user in &waiting {
                                remember_queued(user);
                            }
                            note(format!(
                                "{} kept it queued for {}s; asking other copies too",
                                waiting.join(", "),
                                last_ask.elapsed().as_secs()
                            ));
                        }
                        ask(&mut asked, &mut racers, &mut problems);
                        last_ask = Instant::now();
                    }
                    RaceStep::GiveUp => {
                        if !waiting.is_empty() {
                            for user in &waiting {
                                remember_queued(user);
                            }
                            note(format!(
                                "{} kept it queued; giving up on this song for now",
                                waiting.join(", ")
                            ));
                            problems.push(format!("{} kept it queued", waiting.join(", ")));
                        }
                        return Err(Stop::Failed(
                            problems
                                .pop()
                                .unwrap_or_else(|| "Nobody could send it".into()),
                        ));
                    }
                }
            }
        }
        if last_emit.elapsed() >= Duration::from_millis(400) {
            last_emit = Instant::now();
            let shown = winner
                .map(|i| &racers[i])
                .or_else(|| racers.iter().find(|r| !r.out));
            if let Some(r) = shown {
                let (user, format, size) = (
                    r.item.offer.user.clone(),
                    extension(&r.item.offer.path),
                    r.item.offer.size,
                );
                let waiting = winner.is_none();
                report.set(|j| {
                    j.state = if waiting { "queued" } else { "downloading" }.into();
                    j.bytes = bytes;
                    j.total = size;
                    j.source = Some(Source { user, format });
                });
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Tags and files the checked copy the user selected.
fn file_song(req: &SongRequest, path: &Path, ext: &str) -> Result<PathBuf, String> {
    let target = req.target(ext);
    let cover = req
        .cover_path
        .as_deref()
        .filter(|p| std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() < 8 * 1024 * 1024))
        .and_then(|p| std::fs::read(p).ok());
    library::tag_song(path, req, cover.as_deref())?;
    let dir = target.parent().ok_or("No folder for the song")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Couldn’t create {}: {e}", dir.display()))?;
    let target = library::move_to_available(path, &target)?;
    // An album folder gets its cover beside the songs (unless it has one).
    if let Some(data) = cover.filter(|_| req.want.album.is_some()) {
        let ext = if data.starts_with(&[0x89, b'P', b'N', b'G']) {
            "png"
        } else {
            "jpg"
        };
        let file = dir.join(format!("cover.{ext}"));
        if !dir.join("cover.jpg").exists() && !dir.join("cover.png").exists() {
            let _ = std::fs::write(file, data);
        }
    }
    Ok(target)
}

// ---------------------------------------------------------------------------
// Songs of one album, together (playlist imports)
// ---------------------------------------------------------------------------

/// Fewest of the wanted songs a folder must have to be fetched for them (fewer is no saving).
const ALBUM_SONGS_MIN: usize = 2;
/// Copies of the album tried for its songs; what they don't give is searched for song by song.
const ALBUM_SONGS_SOURCES: usize = 4;
/// A song's patience, not an album's: whatever this person doesn't send soon is found elsewhere.
const ALBUM_SONGS_PATIENCE: Patience = Patience {
    queue: SONG_QUEUE_PATIENCE,
    stall: SONG_STALL_PATIENCE,
};

/// The songs as tracks of their album, for matching folders against.
fn album_song_wants(req: &AlbumSongsRequest) -> Vec<WantTrack> {
    req.songs
        .iter()
        .map(|s| WantTrack {
            title: s.want.title.clone(),
            position: s.track.unwrap_or(0),
            disc: s.disc.unwrap_or(1),
            length_ms: matching::trusted_length(&s.want),
        })
        .collect()
}

/// The folders to fetch the songs from, in the order to try them: the most songs first, but
/// people who can't connect back to us, or who just kept us queued, last of all; among the rest,
/// people who've already sent us songs first, then the best copy.
fn album_song_sources(
    wants: &[WantTrack],
    album: &str,
    offers: &[Offer],
    quality: matching::Quality,
) -> Vec<PartialCandidate> {
    let mut found = matching::rank_some(
        wants,
        album,
        offers,
        quality,
        ALBUM_SONGS_MIN.min(wants.len()),
    );
    // `rank_some` puts the most songs and the best copy first: the sort keeps that order otherwise.
    found.sort_by_cached_key(|c| {
        (
            known(&CANT_REACH_US, &c.user),
            kept_us_queued(&c.user),
            std::cmp::Reverse(c.count()),
            load_of(&c.user) >= 2,
            !known(&SENT_US, &c.user),
        )
    });
    found
}

/// Searches for the album until a ready-to-send folder has every song, or the search has run its
/// course; the folders that have some of them, in the order to try them.
fn find_album_songs(
    client: &Client,
    req: &AlbumSongsRequest,
    wants: &[WantTrack],
    cancel: &AtomicBool,
) -> Result<Vec<PartialCandidate>, Stop> {
    let album = matching::unmask(&req.album);
    if let Some(phrase) = blocked_phrase(client, &format!("{} {album}", req.album_artist)) {
        return Err(Stop::Failed(format!(
            "Soulseek blocks searches for “{phrase}”."
        )));
    }
    let queries = matching::queries(&req.album_artist, &album);
    if queries.is_empty() {
        return Err(Stop::Failed(
            "This album’s name has nothing to search for.".into(),
        ));
    }
    let mut search =
        Searching::start(client, queries[..1].to_vec(), Some(cancel)).map_err(search_error)?;
    let mut started = Instant::now();
    let (mut seen, mut found) = (usize::MAX, Vec::new());
    loop {
        wait(Duration::from_secs(1), cancel)?;
        if client.session_loss().is_some() {
            return Err(Stop::Failed("The connection to Soulseek dropped".into()));
        }
        let answers = search.answers();
        if answers != seen {
            seen = answers;
            found = album_song_sources(wants, &album, &search.offers(), req.quality);
        }
        let whole = found.iter().any(|c| {
            c.count() == wants.len()
                && c.files.iter().flatten().any(|f| f.free_slot)
                && !known(&CANT_REACH_US, &c.user)
                && !kept_us_queued(&c.user)
        });
        match album_step(
            started.elapsed(),
            whole,
            !found.is_empty(),
            search.queries.len() < queries.len(),
        ) {
            AlbumStep::Wait => continue,
            AlbumStep::Broaden => {
                search.add(queries[1..].to_vec()).map_err(search_error)?;
                started = Instant::now();
                continue;
            }
            AlbumStep::Finish => {}
        }
        if found.is_empty() {
            return Err(Stop::Failed(format!(
                "No copy of the album on Soulseek has these songs (searched for “{}”)",
                queries[0]
            )));
        }
        return Ok(found);
    }
}

/// Ends every song not ended yet: cancelled, or failed with `code`.
fn end_songs(reports: &[Reporter], ended: &mut [bool], outcome: &Stop, code: Option<&str>) {
    for (report, ended) in reports.iter().zip(ended.iter_mut()) {
        if std::mem::replace(ended, true) {
            continue;
        }
        if let Some(code) = code {
            report.set(|j| j.code = Some(code.to_string()));
        }
        finish(
            report,
            Err(match outcome {
                Stop::Cancelled => Stop::Cancelled,
                Stop::Failed(e) => Stop::Failed(e.clone()),
            }),
        );
    }
}

/// Fetches songs of one album together: one search for the album, then the songs from the folder
/// that has the most of them (and from the next ones, in the same format, for what it lacks).
/// Each song is checked, tagged and filed as it arrives, like a song fetched on its own. Songs no
/// folder gives end with the code "alone" (they're searched for one by one instead).
fn run_album_songs(
    reports: &[Reporter],
    client: &Client,
    req: &AlbumSongsRequest,
    cancel: &AtomicBool,
    staging: &Path,
) {
    let mut ended = vec![false; req.songs.len()];
    let dropped = || client.session_loss().is_some();
    let wants = album_song_wants(req);
    let candidates = match find_album_songs(client, req, &wants, cancel) {
        Ok(found) => found,
        Err(Stop::Cancelled) => return end_songs(reports, &mut ended, &Stop::Cancelled, None),
        Err(stop) => {
            return end_songs(
                reports,
                &mut ended,
                &stop,
                Some(if dropped() { "connection" } else { ON_ITS_OWN }),
            )
        }
    };
    let mut format: Option<String> = None;
    let mut last_error = String::new();
    let mut tried = 0;
    for (k, candidate) in candidates.iter().enumerate() {
        // The songs of one album come in one format: once some have, only copies in it can add to them.
        if tried == ALBUM_SONGS_SOURCES || format.as_deref().is_some_and(|f| f != candidate.format)
        {
            continue;
        }
        let items: Vec<Item> = candidate
            .files
            .iter()
            .enumerate()
            .filter(|(i, _)| !ended[*i])
            .filter_map(|(index, offer)| {
                offer.clone().map(|offer| Item {
                    index,
                    offer,
                    length_ms: wants[index].length_ms,
                })
            })
            .collect();
        if items.is_empty() {
            continue;
        }
        tried += 1;
        note(format!(
            "Asking {} for {} songs of {} from {}",
            candidate.user,
            items.len(),
            req.album,
            candidate.folder
        ));
        let source = Source {
            user: candidate.user.clone(),
            format: candidate.format.clone(),
        };
        for item in &items {
            reports[item.index].set(|j| {
                j.state = "queued".into();
                j.message = String::new();
                j.bytes = 0;
                j.total = item.offer.size;
                j.source = Some(source.clone());
            });
        }
        let mut got = vec![None; req.songs.len()];
        // The album's own progress isn't shown anywhere: each song shows its own.
        let quiet = Reporter { app: None, id: "" };
        let result = fetch(
            &quiet,
            client,
            &candidate.user,
            &items,
            &staging.join(k.to_string()),
            cancel,
            &mut got,
            0,
            ALBUM_SONGS_PATIENCE,
            &mut |event| match event {
                FileEvent::Progress {
                    index,
                    sending,
                    bytes,
                } => reports[index].set(|j| {
                    j.state = if sending { "downloading" } else { "queued" }.into();
                    j.bytes = bytes;
                }),
                FileEvent::Got { index, path } => {
                    ended[index] = true;
                    format = Some(candidate.format.clone());
                    let report = &reports[index];
                    report.set(|j| {
                        j.state = "checking".into();
                        j.bytes = j.total;
                    });
                    let filed = file_song(&req.songs[index], path, &candidate.format);
                    if filed.is_err() {
                        report.set(|j| j.code = Some(ON_ITS_OWN.into()));
                    }
                    finish(report, filed.map_err(Stop::Failed));
                }
            },
        );
        match result {
            Ok(()) => {}
            Err(Stop::Cancelled) => return end_songs(reports, &mut ended, &Stop::Cancelled, None),
            Err(stop @ Stop::Failed(_)) if dropped() => {
                return end_songs(reports, &mut ended, &stop, Some("connection"))
            }
            Err(Stop::Failed(e)) => {
                if e.contains("kept the files queued") {
                    remember_queued(&candidate.user);
                }
                last_error = e;
            }
        }
        if ended.iter().all(|e| *e) {
            return;
        }
        // What this person didn't send waits for the next copy.
        for item in items.iter().filter(|i| !ended[i.index]) {
            reports[item.index].set(|j| {
                j.state = "searching".into();
                j.bytes = 0;
                j.source = None;
            });
        }
    }
    let why = if last_error.is_empty() {
        "The album’s copies on Soulseek don’t have it".to_string()
    } else {
        format!("The album’s copies couldn’t send it ({last_error})")
    };
    end_songs(reports, &mut ended, &Stop::Failed(why), Some(ON_ITS_OWN));
}

/// Downloads a picked folder as it is into `<music folder>/Soulseek/<folder>/`.
fn run_folder(
    report: &Reporter,
    client: &Client,
    req: &FolderRequest,
    cancel: &AtomicBool,
    staging: &Path,
) -> Result<PathBuf, Stop> {
    let items: Vec<Item> = picked_offers(&req.copy)?
        .into_iter()
        .enumerate()
        .map(|(index, offer)| Item {
            index,
            offer,
            length_ms: None,
        })
        .collect();
    let mut got = vec![None; items.len()];
    report.set(|j| {
        j.total = items.iter().map(|i| i.offer.size).sum();
        j.source = Some(Source {
            user: req.copy.user.clone(),
            format: items
                .first()
                .map(|i| extension(&i.offer.path))
                .unwrap_or_default(),
        });
    });
    fetch(
        report,
        client,
        &req.copy.user,
        &items,
        &staging.join("0"),
        cancel,
        &mut got,
        0,
        ALBUM_PATIENCE,
        &mut |_| {},
    )?;
    report.set(|j| j.state = "checking".into());
    let base = Path::new(&req.destination).join("Soulseek");
    let name = library::safe_name(basename(&req.copy.folder));
    let dir = library::reserve_folder(&base, &name).map_err(Stop::Failed)?;
    let prefix = req.copy.folder.trim_end_matches(['\\', '/']);
    for (item, got) in items.iter().zip(got) {
        let Some((from, _)) = got else { continue };
        let relative = item
            .offer
            .path
            .get(prefix.len()..)
            .unwrap_or(basename(&item.offer.path));
        let to = relative
            .split(['\\', '/'])
            .filter(|p| !p.is_empty())
            .fold(dir.clone(), |d, part| d.join(library::safe_name(part)));
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| Stop::Failed(format!("Couldn’t create {}: {e}", parent.display())))?;
        }
        library::move_to_available(&from, &to).map_err(Stop::Failed)?;
    }
    Ok(dir)
}

/// One file to fetch: which track (or file) it is, from whom, and how long it should play.
struct Item {
    index: usize,
    offer: Offer,
    length_ms: Option<u32>,
}

struct Transfer<'a> {
    _claim: FileClaim<'a>,
    item: &'a Item,
    status: Receiver<DownloadStatus>,
    last: DownloadStatus,
    path: PathBuf,
    tries: u32,
    done: bool,
    dead: Option<String>,
    /// It has started sending (noted once).
    started: bool,
    /// Bytes received so far (for telling whether this transfer is still moving).
    bytes: u64,
}

impl<'a> Transfer<'a> {
    fn start(client: &'a Client, item: &'a Item, dir: &Path) -> Result<Self, String> {
        let claim = FileClaim::take(client, &item.offer).ok_or(COPY_IN_USE)?;
        let (status, path) = request_file(client, item, dir, false)?;
        note(format!(
            "Asked {} for {}",
            item.offer.user,
            basename(&item.offer.path)
        ));
        Ok(Self {
            _claim: claim,
            item,
            status,
            last: DownloadStatus::Queued,
            path,
            tries: 1,
            done: false,
            dead: None,
            started: false,
            bytes: 0,
        })
    }

    fn poll(&mut self, client: &Client, dir: &Path, retry: bool) {
        let user = self.item.offer.user.as_str();
        loop {
            match self.status.try_recv() {
                Ok(status) => self.last = status,
                Err(TryRecvError::Empty) => break,
                // The library closes the channel after a final status.
                Err(TryRecvError::Disconnected) => {
                    if !self.last.is_terminal() {
                        self.last = DownloadStatus::Failed(Some("the transfer stopped".into()));
                    }
                    break;
                }
            }
        }
        let name = basename(&self.item.offer.path);
        if matches!(self.last, DownloadStatus::InProgress { .. }) && !self.started {
            self.started = true;
            note(format!("{user} started sending {name}"));
        }
        let problem = match &self.last {
            DownloadStatus::Completed => match library::verify(
                &self.path,
                &extension(&self.item.offer.path),
                self.item.offer.size,
                self.item.length_ms,
            ) {
                Ok(()) => {
                    self.done = true;
                    note(format!("Got {name} from {user}"));
                    remember(&SENT_US, user);
                    return;
                }
                Err(e) => e,
            },
            DownloadStatus::Failed(Some(reason)) => {
                format!("{user} couldn’t send {name}: {reason}")
            }
            DownloadStatus::Failed(None) | DownloadStatus::Cancelled => {
                format!("{user} refused {name}")
            }
            DownloadStatus::TimedOut => format!("{user} couldn’t send {name}: timed out"),
            _ => return,
        };
        // "The upload failed on the other side" means that person can't connect back to us:
        // asking them again fails the same way, so the next copy is tried instead. Other
        // failures often go through the second time.
        let hopeless = matches!(&self.last, DownloadStatus::Failed(Some(reason)) if reason.to_lowercase().contains("on the other side"));
        if hopeless {
            remember(&CANT_REACH_US, user);
        }
        let again = retry && self.tries < FILE_TRIES && !hopeless;
        note(format!(
            "{problem}{}",
            if again { " (asking again)" } else { "" }
        ));
        if again {
            match request_file(client, self.item, dir, true) {
                Ok((status, path)) => {
                    self.status = status;
                    self.path = path;
                    self.last = DownloadStatus::Queued;
                    self.tries += 1;
                    self.bytes = 0;
                }
                Err(e) => self.dead = Some(e),
            }
        } else {
            self.dead = Some(problem);
        }
    }

    fn received(&self) -> u64 {
        match &self.last {
            _ if self.done => self.item.offer.size,
            DownloadStatus::InProgress {
                bytes_downloaded, ..
            }
            | DownloadStatus::Paused {
                bytes_downloaded, ..
            } => *bytes_downloaded,
            _ => 0,
        }
    }
}

/// Asks for one file (`again`: after it failed) into its own folder.
fn request_file(
    client: &Client,
    item: &Item,
    dir: &Path,
    again: bool,
) -> Result<(Receiver<DownloadStatus>, PathBuf), String> {
    let target = dir.join(item.index.to_string());
    std::fs::create_dir_all(&target)
        .map_err(|_| "Couldn’t create the download folder".to_string())?;
    let path = target.join(basename(&item.offer.path));
    let _ = std::fs::remove_file(&path);
    // The caller keeps its exclusive claim across retries.
    if again {
        let _ = client.remove_download(&item.offer.user, &item.offer.path);
    }
    client
        .download(
            item.offer.path.clone(),
            item.offer.user.clone(),
            item.offer.size,
            target.to_string_lossy().into_owned(),
        )
        .map(|(_, status)| (status, path))
        .map_err(|e| format!("Couldn’t start the download: {e}"))
}

/// Downloads `items` from one person, checking each file as it arrives (into `got`). A file that
/// fails is asked for once more; the person's other files carry on regardless. Fails (keeping
/// what arrived) when a file can't be had, or when they don't send for too long.
/// How long to wait for a person: while queued, and once sending.
#[derive(Clone, Copy)]
struct Patience {
    queue: Duration,
    stall: Duration,
}

const ALBUM_PATIENCE: Patience = Patience {
    queue: QUEUE_PATIENCE,
    stall: STALL_PATIENCE,
};

/// The client cancels/removes by peer and path, even for requests with
/// different destinations. An album and a playlist can ask for the same
/// remote file concurrently. Only its owner may retry, cancel or forget it.
type FileKey = (usize, String, String);
static CLAIMS: std::sync::LazyLock<Mutex<HashSet<FileKey>>> =
    std::sync::LazyLock::new(Default::default);
const COPY_IN_USE: &str = "Another download is already using this copy.";

struct FileClaim<'a> {
    client: &'a Client,
    key: FileKey,
}

impl<'a> FileClaim<'a> {
    fn take(client: &'a Client, offer: &Offer) -> Option<Self> {
        let key = (
            client as *const Client as usize,
            offer.user.clone(),
            offer.path.clone(),
        );
        CLAIMS
            .lock()
            .unwrap()
            .insert(key.clone())
            .then(|| Self { client, key })
    }
}

impl Drop for FileClaim<'_> {
    fn drop(&mut self) {
        let (_, user, path) = &self.key;
        // Terminal transfers ignore cancellation. Still release their store
        // entries on every exit, including a panic or loss of the session.
        let _ = self.client.cancel_download(user, path);
        let _ = self.client.remove_download(user, path);
        CLAIMS.lock().unwrap().remove(&self.key);
    }
}

/// What `fetch` tells about each of its files as it goes.
enum FileEvent<'a> {
    /// Where a file stands, every few hundred milliseconds while it's on its way.
    Progress {
        index: usize,
        sending: bool,
        bytes: u64,
    },
    /// A file arrived and was checked (it's also in `got`).
    Got { index: usize, path: &'a Path },
}

#[allow(clippy::too_many_arguments)]
fn fetch(
    report: &Reporter,
    client: &Client,
    user: &str,
    items: &[Item],
    dir: &Path,
    cancel: &AtomicBool,
    got: &mut [Option<(PathBuf, u64)>],
    base: u64,
    patience: Patience,
    on_file: &mut dyn FnMut(FileEvent),
) -> Result<(), Stop> {
    let _busy = Busy::new(user);
    let mut transfers: Vec<Transfer> = Vec::new();
    let mut in_use = false;
    for item in items {
        if cancel.load(Ordering::SeqCst) {
            return Err(Stop::Cancelled);
        }
        match Transfer::start(client, item, dir) {
            Ok(t) => transfers.push(t),
            Err(e) if e == COPY_IN_USE => in_use = true,
            Err(e) => return Err(Stop::Failed(e)),
        }
    }
    let mut last_progress = Instant::now();
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let outcome = loop {
        if cancel.load(Ordering::SeqCst) {
            break Err(Stop::Cancelled);
        }
        if client.session_loss().is_some() {
            report.set(|j| j.code = Some("connection".into()));
            break Err(Stop::Failed("The connection to Soulseek dropped".into()));
        }
        for t in transfers.iter_mut().filter(|t| !t.done && t.dead.is_none()) {
            t.poll(client, dir, true);
            if t.done {
                got[t.item.index] = Some((t.path.clone(), t.item.offer.size));
                on_file(FileEvent::Got {
                    index: t.item.index,
                    path: &t.path,
                });
            }
        }
        // Progress is any one transfer moving on (a file that died doesn't count against the rest).
        for t in transfers.iter_mut().filter(|t| t.dead.is_none()) {
            let now = t.received();
            if now > t.bytes {
                t.bytes = now;
                last_progress = Instant::now();
            }
        }
        let sent: u64 = transfers
            .iter()
            .filter(|t| t.dead.is_none())
            .map(|t| t.bytes)
            .sum();
        if transfers.iter().all(|t| t.done || t.dead.is_some()) {
            break Ok(());
        }
        let waiting = sent == 0;
        let tail = transfers.iter().any(|t| t.done)
            && transfers
                .iter()
                .filter(|t| !t.done && t.dead.is_none())
                .all(|t| matches!(t.last, DownloadStatus::Queued));
        let patience = if waiting {
            patience.queue
        } else if tail {
            TAIL_PATIENCE.min(patience.stall)
        } else {
            patience.stall
        };
        if last_progress.elapsed() > patience {
            let why = if waiting {
                "kept the files queued"
            } else {
                "stopped sending"
            };
            note(format!(
                "{user} {why} for {}s; trying another copy",
                patience.as_secs()
            ));
            break Err(Stop::Failed(format!("{user} {why} for too long")));
        }
        if last_emit.elapsed() >= Duration::from_millis(400) {
            last_emit = Instant::now();
            let files_done = got.iter().flatten().count();
            report.set(|j| {
                j.state = if waiting { "queued" } else { "downloading" }.into();
                j.bytes = base + sent;
                j.files_done = files_done;
            });
            for t in transfers.iter().filter(|t| !t.done && t.dead.is_none()) {
                let sending = t.bytes > 0 || matches!(t.last, DownloadStatus::InProgress { .. });
                on_file(FileEvent::Progress {
                    index: t.item.index,
                    sending,
                    bytes: t.bytes,
                });
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    };
    outcome?;
    if in_use {
        return Err(Stop::Failed(COPY_IN_USE.into()));
    }
    if let Some(problem) = transfers.iter().find_map(|t| t.dead.clone()) {
        return Err(Stop::Failed(problem));
    }
    Ok(())
}

/// Tags each checked file and moves the album into the music folder; returns its folder.
fn file_album(req: &AlbumRequest, format: &str, paths: &[PathBuf]) -> Result<PathBuf, String> {
    let cover = req
        .cover_path
        .as_deref()
        .filter(|p| std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() < 8 * 1024 * 1024))
        .and_then(|p| std::fs::read(p).ok());
    for (i, path) in paths.iter().enumerate() {
        library::tag(path, req, i, cover.as_deref())?;
    }
    let dir = library::album_dir(req, format)?;
    for (i, path) in paths.iter().enumerate() {
        let name = library::track_file_name(req, i, format);
        library::move_into(path, &dir.join(name))?;
    }
    if let Some(data) = &cover {
        let ext = if data.starts_with(&[0x89, b'P', b'N', b'G']) {
            "png"
        } else {
            "jpg"
        };
        let _ = std::fs::write(dir.join(format!("cover.{ext}")), data);
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::library::{AlbumRequest, RequestTrack};
    use super::matching::{Quality, WantTrack};
    use super::*;
    use lofty::file::TaggedFileExt;
    use lofty::prelude::*;
    use std::net::{TcpListener, TcpStream};
    use std::process::{Command, Stdio};

    fn free_port() -> u16 {
        TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    fn login(server: u16, name: &str, share: Option<&str>) -> Client {
        let mut client = Client::with_settings(ClientSettings {
            username: name.into(),
            password: "pw".into(),
            server_address: PeerAddress::new("127.0.0.1".into(), server),
            enable_listen: true,
            listen_port: free_port(),
            shared_directories: share.map(|s| vec![s.to_string()]).unwrap_or_default(),
            accept_children: false,
            version: ClientVersion::default(),
        });
        client.connect().expect("connect");
        assert!(client.login().expect("login"));
        client
    }

    fn request(dest: &Path, cover: Option<String>, titles: &[(&str, u32)]) -> AlbumRequest {
        AlbumRequest {
            id: "e2e".into(),
            release_id: "itunes:e2e".into(),
            release_mbid: Some("11111111-2222-3333-4444-555555555555".into()),
            cover_url: None,
            release_group_mbid: None,
            album: "Test Album".into(),
            album_artist: "Test Artist".into(),
            album_artist_mbid: None,
            date: Some("2024-03-01".into()),
            genre: Some("Electronic".into()),
            tracks: titles
                .iter()
                .enumerate()
                .map(|(i, (title, secs))| RequestTrack {
                    want: WantTrack {
                        title: (*title).into(),
                        position: i as u32 + 1,
                        disc: 1,
                        length_ms: Some(secs * 1000),
                    },
                    artist: "Test Artist".into(),
                    recording_mbid: None,
                    track_mbid: None,
                })
                .collect(),
            quality: Quality::Lossless,
            destination: dest.to_string_lossy().into_owned(),
            cover_path: cover,
            copy: None,
        }
    }

    fn offer(user: &str, path: &str, secs: u32) -> Offer {
        Offer {
            user: user.into(),
            path: path.into(),
            size: 20_000_000,
            bitrate: None,
            duration: Some(secs),
            bit_depth: Some(16),
            free_slot: user != "busy",
            speed: 100,
        }
    }

    fn wants() -> Vec<WantTrack> {
        vec![
            WantTrack {
                title: "One".into(),
                position: 1,
                disc: 1,
                length_ms: Some(200_000),
            },
            WantTrack {
                title: "Two".into(),
                position: 2,
                disc: 1,
                length_ms: Some(180_000),
            },
        ]
    }

    #[test]
    fn cancelled_and_shared_searches_release_their_turn_without_bursting_on_wake() {
        let mut queue = SearchPacer::default();
        let now = Instant::now();
        let first = queue.join();
        assert!(queue.ready(first, now, SEARCH_GAP));
        let cancelled = queue.join();
        let shared = queue.join();
        let next = queue.join();
        let later = queue.join();
        queue.leave(cancelled);
        queue.leave(shared);
        assert!(!queue.ready(next, now, SEARCH_GAP));
        assert!(!queue.ready(later, now + SEARCH_GAP, SEARCH_GAP));
        assert!(queue.ready(next, now + SEARCH_GAP, SEARCH_GAP));
        let last = queue.join();
        let wake = now + Duration::from_secs(600);
        assert!(queue.ready(later, wake, SEARCH_GAP_MAX));
        assert!(!queue.ready(last, wake, SEARCH_GAP_MAX));
        assert!(queue.ready(last, wake + SEARCH_GAP_MAX, SEARCH_GAP_MAX));
    }

    #[test]
    fn skip_album_fallback_only_when_ready_copies_are_available() {
        assert_eq!(
            album_step(Duration::from_secs(2), true, true, true),
            AlbumStep::Finish
        );
        assert_eq!(
            album_step(Duration::from_secs(2), false, true, true),
            AlbumStep::Wait
        );
        assert_eq!(album_step(SEARCH_MIN, true, true, true), AlbumStep::Finish);
        assert_eq!(
            album_step(SEARCH_MIN, false, true, true),
            AlbumStep::Broaden
        );
        assert_eq!(
            album_step(SEARCH_MIN, false, false, true),
            AlbumStep::Broaden
        );
        assert_eq!(album_step(SEARCH_MIN, false, true, false), AlbumStep::Wait);
        assert_eq!(
            album_step(SEARCH_TIME, false, true, false),
            AlbumStep::Finish
        );
        assert_eq!(
            album_step(SEARCH_MAX, false, false, false),
            AlbumStep::Finish
        );
    }

    #[test]
    fn song_race_waits_for_payload_and_prefers_independent_queues() {
        let progress = |bytes| DownloadStatus::InProgress {
            bytes_downloaded: bytes,
            total_bytes: 900000,
            speed_bytes_per_sec: 0.0,
        };
        assert!(!has_payload(&progress(0)));
        assert!(has_payload(&progress(131072)));
        let mut found = [
            offer("peer_a", "best", 180),
            offer("peer_a", "alternate", 180),
            offer("peer_b", "second", 180),
            offer("peer_c", "third", 180),
        ];
        prioritize_senders(&mut found);
        assert_eq!(
            found.map(|o| o.path),
            ["best", "second", "third", "alternate"]
        );
    }

    #[test]
    fn an_album_and_playlist_cannot_cancel_each_others_transfer() {
        let client = Client::new("listener", "pw");
        let another_session = Client::new("listener", "pw");
        let file = offer("peer_a", "recording.flac", 180);
        let album = FileClaim::take(&client, &file).unwrap();
        assert!(FileClaim::take(&client, &file).is_none());
        assert!(FileClaim::take(&client, &offer("peer_b", &file.path, 180)).is_some());
        assert!(FileClaim::take(&another_session, &file).is_some());
        drop(album);
        assert!(FileClaim::take(&client, &file).is_some());
    }

    #[test]
    fn grouped_songs_use_the_same_duration_rules_as_singles() {
        let req: AlbumSongsRequest = serde_json::from_value(serde_json::json!({
            "id":"batch","album":"Mix","albumArtist":"Test","quality":"lossless","destination":".",
            "songs":[
                {"id":"mix","title":"Song [Mixed]","artists":["Test"],"artist":"Test","quality":"lossless","destination":".","lengthMs":60000},
                {"id":"other","title":"Song","artists":["Test"],"artist":"Test","quality":"lossless","destination":".","lengthMs":180000}
            ]
        })).unwrap();
        let wants = album_song_wants(&req);
        assert_eq!(wants[0].length_ms, None);
        assert_eq!(wants[1].length_ms, Some(180000));
    }

    #[test]
    fn queued_copies_keep_their_place_while_more_are_asked() {
        let s = Duration::from_secs;
        // Three asked, all queued: wait, then ask three more (the first stay queued).
        assert_eq!(race_step(3, 3, 12, s(10)), RaceStep::Wait);
        assert_eq!(race_step(3, 3, 12, s(25)), RaceStep::AskMore);
        // Everyone asked so far refused: the next are asked at once.
        assert_eq!(race_step(0, 3, 12, s(1)), RaceStep::AskMore);
        // Every copy asked: wait longer for any of the queues before giving up.
        assert_eq!(race_step(5, 12, 12, s(60)), RaceStep::Wait);
        assert_eq!(race_step(5, 12, 12, s(90)), RaceStep::GiveUp);
        assert_eq!(race_step(0, 12, 12, s(1)), RaceStep::GiveUp);
    }

    #[test]
    fn songs_of_an_album_come_from_the_one_folder_that_has_most_of_them() {
        let titles = [
            "Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta", "Theta", "Iota", "Kappa",
            "Lambda", "Mu", "Omega",
        ];
        let secs = |n: usize| 200 + n as u32 * 10;
        let want = |n: usize| WantTrack {
            title: titles[n].into(),
            position: n as u32 + 1,
            disc: 1,
            length_ms: Some(secs(n) * 1000),
        };
        // Four songs of the album in a playlist; the album has thirteen.
        let wants = vec![want(0), want(2), want(9), want(12)];
        let folder = |user: &str, root: &str, songs: &[usize]| -> Vec<Offer> {
            songs
                .iter()
                .map(|&n| {
                    offer(
                        user,
                        &format!("{root}/{:02} - {}.flac", n + 1, titles[n]),
                        secs(n),
                    )
                })
                .collect()
        };
        let mut offers = Vec::new();
        // Twelve of the album's songs: three of the four wanted.
        offers.extend(folder(
            "tf_most",
            r"Music\Test Artist\Test Album (2016)",
            &(0..12).collect::<Vec<_>>(),
        ));
        // Two of them.
        offers.extend(folder("tf_two", "share/Test Album", &[0, 2]));
        // Only one: no saving over searching for it on its own.
        offers.extend(folder("tf_one", "share/Test Album", &[9]));
        // All four, from someone who can't connect back to us: tried last.
        offers.extend(folder(
            "tf_unreachable",
            "Test Artist - Test Album",
            &(0..13).collect::<Vec<_>>(),
        ));
        remember(&CANT_REACH_US, "tf_unreachable");
        // Not the songs: another length, a live take, a track number alone.
        offers.push(offer("tf_wrong", "x/Test Album/01 - Alpha.flac", 260));
        offers.push(offer(
            "tf_wrong",
            "x/Test Album/03 - Gamma (Live).flac",
            secs(2),
        ));
        offers.push(offer(
            "tf_wrong",
            "x/Test Album/10 - Track 10.flac",
            secs(9),
        ));
        // Someone's whole collection in one folder.
        offers.extend((0..200).map(|n| {
            offer(
                "tf_dump",
                &format!("all/{n:03} - {}.flac", titles[n % 13]),
                secs(n % 13),
            )
        }));

        let found = album_song_sources(&wants, "Test Album", &offers, Quality::Lossless);
        let order: Vec<(&str, usize)> =
            found.iter().map(|c| (c.user.as_str(), c.count())).collect();
        assert_eq!(
            order,
            [("tf_most", 3), ("tf_two", 2), ("tf_unreachable", 4)]
        );
        // One folder, one file for each song it has.
        let files: Vec<Option<&str>> = found[0]
            .files
            .iter()
            .map(|f| f.as_ref().map(|f| basename(&f.path)))
            .collect();
        assert_eq!(
            files,
            [
                Some("01 - Alpha.flac"),
                Some("03 - Gamma.flac"),
                Some("10 - Kappa.flac"),
                None
            ]
        );
        assert_eq!(
            (found[0].folder.as_str(), found[0].format.as_str()),
            (r"Music\Test Artist\Test Album (2016)", "flac")
        );
        // Masked titles are read as the words they hide.
        let masked = vec![
            WantTrack {
                title: "Sh*t".into(),
                position: 1,
                disc: 1,
                length_ms: Some(200_000),
            },
            want(2),
        ];
        let shared = [
            offer("tf_masked", "m/Test Album/01 - Shit.flac", 200),
            offer("tf_masked", "m/Test Album/03 - Gamma.flac", secs(2)),
        ];
        assert_eq!(
            album_song_sources(&masked, "Test Album", &shared, Quality::Lossless)
                .first()
                .map(|c| c.count()),
            Some(2)
        );
        // Only the quality asked for.
        assert!(album_song_sources(&wants, "Test Album", &offers, Quality::Mp3).is_empty());
    }

    #[test]
    fn search_results_become_folders_of_audio_best_first() {
        let offers = vec![
            offer("busy", "m/Album/01 - One.flac", 200),
            offer("busy", "m/Album/02 - Two.flac", 180),
            offer("half", "x/Album/01 - One.mp3", 200),
            offer("half", "x/Album/cover.jpg", 0),
            offer("full", "y/Album/CD1/01 - One.flac", 200),
            offer("full", "y/Album/CD1/02 - Two.flac", 180),
            offer("full", "y/Album/setup.exe", 0),
        ];
        let hits = folder_hits(&offers, Some(&wants()), "Album");
        // Complete copies first, ready-to-send before queued; disc folders join their album; only audio is listed.
        let order: Vec<(&str, &str, Option<usize>, usize)> = hits
            .iter()
            .map(|h| (h.user.as_str(), h.folder.as_str(), h.matched, h.files.len()))
            .collect();
        assert_eq!(
            order,
            [
                ("full", "y/Album", Some(2), 2),
                ("busy", "m/Album", Some(2), 2),
                ("half", "x/Album", Some(1), 1)
            ]
        );
        assert_eq!(hits[2].format, "mp3");
        assert_eq!(hits[2].unmatched, [1]);
        assert!(folder_hits(&offers, None, "")
            .iter()
            .all(|h| h.matched.is_none()));
    }

    #[test]
    fn a_picked_folder_gives_only_its_own_audio() {
        let file = |path: &str| library::PickedFile {
            path: path.into(),
            size: 10,
            bitrate: None,
            duration: None,
            bit_depth: None,
        };
        let copy = |files: Vec<library::PickedFile>| PickedCopy {
            user: "someone".into(),
            folder: r"music\Album".into(),
            files,
        };
        assert_eq!(
            picked_offers(&copy(vec![
                file(r"music\Album\01 - One.flac"),
                file(r"music\Album\CD2\01 - One.flac")
            ]))
            .ok()
            .map(|o| o.len()),
            Some(2)
        );
        // Nothing outside the folder, nothing that isn't audio.
        for bad in [
            r"music\Other\01.flac",
            "music/Album/setup.exe",
            r"music\AlbumX\01.flac",
        ] {
            assert!(picked_offers(&copy(vec![file(bad)])).is_err(), "{bad}");
        }
        assert!(picked_offers(&copy(Vec::new())).is_err());
    }

    #[test]
    fn not_found_says_what_was_there() {
        let mut req = super::tests::request(Path::new("."), None, &[("One", 200), ("Two", 180)]);
        let queries = vec!["artist album".to_string()];
        assert!(not_found(&req, &wants(), &[], &queries).starts_with(
            "Nobody on Soulseek is sharing this album right now (searched for “artist album”)"
        ));
        let mp3 = vec![
            offer("a", "x/Album/01 - One.mp3", 200),
            offer("a", "x/Album/02 - Two.mp3", 180),
        ];
        assert!(not_found(&req, &wants(), &mp3, &queries).contains("none in lossless (FLAC)"));
        let half = vec![
            offer("a", "x/Album/01 - One.flac", 200),
            offer("b", "y/Album/02 - Two.flac", 180),
        ];
        assert_eq!(
            not_found(&req, &wants(), &half, &queries),
            "Found 2 copies on Soulseek, but none with all 2 songs of this edition (the closest had 1). Choose a copy yourself to download one anyway."
        );
        assert!(not_found(&req, &wants(), &half[..1], &queries).contains("Couldn’t match “Two”"));
        req.quality = Quality::Any;
        assert!(not_found(&req, &wants(), &half, &queries).starts_with("Found 2 copies"));
    }

    /// A whole album through a local Soulseek server: one client shares it, ours finds the folder,
    /// downloads only its audio, checks it, tags it and files it.
    /// `SOULFIND_BIN=…/soulfind TRUONGFLIX_SLSK_TEST_SHARE=…/share cargo test --lib -- --ignored real_album_download --nocapture`
    /// (the share holds `Test Artist/Test Album/0N - {Alpha,Beta,Gamma} Song.flac`, 31/47/62 s long).
    #[test]
    #[ignore]
    fn real_album_download_through_soulfind() {
        let bin = std::env::var("SOULFIND_BIN").expect("set SOULFIND_BIN");
        let share =
            std::env::var("TRUONGFLIX_SLSK_TEST_SHARE").expect("set TRUONGFLIX_SLSK_TEST_SHARE");
        let work = std::env::temp_dir().join(format!("tf-slsk-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let port = free_port();
        // The server goes when the test does, passed or not.
        struct Server(std::process::Child);
        impl Drop for Server {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let _server = Server(
            Command::new(bin)
                .args([
                    "-p",
                    &port.to_string(),
                    "-d",
                    &work.join("server.db").to_string_lossy(),
                ])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("start soulfind"),
        );
        let deadline = Instant::now() + Duration::from_secs(10);
        while TcpStream::connect(("127.0.0.1", port)).is_err() {
            assert!(Instant::now() < deadline, "soulfind didn't start");
            std::thread::sleep(Duration::from_millis(100));
        }
        let sharer = login(port, "tf_sharer", Some(&share));
        let ours = login(port, "tf_user", None);
        std::thread::sleep(Duration::from_secs(1));

        // A real 1×1 PNG as the cover.
        let png: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0x0D, 0x49, 0x48, 0x44, 0x52,
            0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1F, 0x15, 0xC4, 0x89, 0, 0, 0, 0x0D, 0x49,
            0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0xF0, 0x1F, 0, 0x05, 0, 0x01,
            0xFF, 0x89, 0x99, 0x3D, 0x1D, 0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60,
            0x82,
        ];
        let cover = work.join("cover-in.png");
        std::fs::write(&cover, png).unwrap();
        let dest = work.join("Music");
        std::fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let report = Reporter {
            app: None,
            id: "e2e",
        };

        let wanted = [("Alpha Song", 31), ("Beta Song", 47), ("Gamma Song", 62)];
        let req = request(&dest, Some(cover.to_string_lossy().into_owned()), &wanted);
        let t = Instant::now();
        let dir = match run_job(
            &report,
            &ours,
            &req,
            &cancel,
            &dest.join(STAGING).join("e2e"),
        ) {
            Ok(dir) => dir,
            Err(Stop::Failed(e)) => panic!("download failed: {e}"),
            Err(Stop::Cancelled) => panic!("cancelled"),
        };
        println!("album filed in {:?}: {}", t.elapsed(), dir.display());
        assert!(dir.ends_with(Path::new("Test Artist").join("Test Album (2024)")));
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        // Only the songs (and the cover we chose): never the program or the shared "cover.jpg".
        assert_eq!(
            names,
            [
                "01 - Alpha Song.flac",
                "02 - Beta Song.flac",
                "03 - Gamma Song.flac",
                "cover.png"
            ]
        );
        let tagged = lofty::read_from_path(dir.join("02 - Beta Song.flac")).unwrap();
        let tag = tagged.primary_tag().unwrap();
        assert_eq!(tag.title().as_deref(), Some("Beta Song"));
        assert_eq!(tag.album().as_deref(), Some("Test Album"));
        assert_eq!(tag.track(), Some(2));
        assert_eq!(tag.track_total(), Some(3));
        assert_eq!(
            tag.get_string(lofty::tag::ItemKey::MusicBrainzReleaseId),
            Some("11111111-2222-3333-4444-555555555555")
        );
        assert_eq!(tag.pictures().len(), 1);

        // A tracklist the shared folder can't complete is never downloaded.
        let more = [
            ("Alpha Song", 31),
            ("Beta Song", 47),
            ("Gamma Song", 62),
            ("Delta Song", 50),
        ];
        let req = request(&dest, None, &more);
        match run_job(
            &report,
            &ours,
            &req,
            &cancel,
            &dest.join(STAGING).join("e2e2"),
        ) {
            Err(Stop::Failed(e)) => assert!(
                e.contains("none with all 4 songs") && e.contains("the closest had 3"),
                "{e}"
            ),
            _ => panic!("an incomplete copy must not be downloaded"),
        }
        // Nor is a copy in another format than the one asked for.
        let mut mp3 = request(&dest, None, &wanted);
        mp3.quality = Quality::Mp3;
        match run_job(
            &report,
            &ours,
            &mp3,
            &cancel,
            &dest.join(STAGING).join("e2e3"),
        ) {
            Err(Stop::Failed(e)) => assert!(e.contains("none in MP3"), "{e}"),
            _ => panic!("a copy in another format must not be downloaded"),
        }

        // Someone whose copy can't send one of the songs: the other two come from them, and the
        // missing one from the next copy (someone else's, with a bonus song that ranks it second).
        drop(sharer);
        let album_dir = Path::new(&share).join("Test Artist").join("Test Album");
        let share_a = work.join("share-a").join("Test Artist").join("Test Album");
        let share_b = work
            .join("share-b")
            .join("Rips")
            .join("Test Artist - Test Album");
        for dir in [&share_a, &share_b] {
            std::fs::create_dir_all(dir).unwrap();
            for name in [
                "01 - Alpha Song.flac",
                "02 - Beta Song.flac",
                "03 - Gamma Song.flac",
            ] {
                std::fs::copy(album_dir.join(name), dir.join(name)).unwrap();
            }
        }
        std::fs::copy(
            album_dir.join("01 - Alpha Song.flac"),
            share_b.join("04 - Bonus Song.flac"),
        )
        .unwrap();
        let _a = login(port, "tf_a", Some(&work.join("share-a").to_string_lossy()));
        let _b = login(port, "tf_b", Some(&work.join("share-b").to_string_lossy()));
        std::thread::sleep(Duration::from_secs(1));
        std::fs::remove_file(share_a.join("03 - Gamma Song.flac")).unwrap();
        JOBS.lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .insert(
                "e2e-mix".into(),
                Running {
                    job: Job {
                        id: "e2e-mix".into(),
                        ..Default::default()
                    },
                    cancel: Arc::new(AtomicBool::new(false)),
                },
            );
        let mixed = Reporter {
            app: None,
            id: "e2e-mix",
        };
        let mut req = request(&dest, None, &wanted);
        req.release_mbid = None;
        let t = Instant::now();
        let dir = match run_job(
            &mixed,
            &ours,
            &req,
            &cancel,
            &dest.join(STAGING).join("e2e4"),
        ) {
            Ok(dir) => dir,
            Err(Stop::Failed(e)) => panic!("download with a fallback failed: {e}"),
            Err(Stop::Cancelled) => panic!("cancelled"),
        };
        let job = JOBS.lock().unwrap().as_ref().unwrap()["e2e-mix"]
            .job
            .clone();
        println!(
            "album with one song from another copy filed in {:?}: {} ({})",
            t.elapsed(),
            dir.display(),
            job.message
        );
        assert!(
            job.message
                .starts_with("Getting the last song from another copy"),
            "{}",
            job.message
        );
        assert_eq!(job.source.unwrap().user, "tf_b");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 3);

        // A folder picked by hand, downloaded as it is: only its audio, with its own names.
        let search = Searching::start(&ours, vec!["test album".into()], None).unwrap();
        std::thread::sleep(Duration::from_secs(3));
        let hits = folder_hits(
            &search.offers(),
            Some(
                &req.tracks
                    .iter()
                    .map(|t| t.want.clone())
                    .collect::<Vec<_>>(),
            ),
            &req.album,
        );
        drop(search);
        let hit = hits
            .iter()
            .find(|h| h.user == "tf_b")
            .expect("the second sharer's folder");
        assert_eq!(
            (hit.matched, hit.files.len(), hit.format.as_str()),
            (Some(3), 4, "flac")
        );
        assert_eq!(
            hits.iter()
                .find(|h| h.user == "tf_a")
                .and_then(|h| h.matched),
            Some(3)
        );
        let folder = FolderRequest {
            id: "e2e-folder".into(),
            copy: PickedCopy {
                user: hit.user.clone(),
                folder: hit.folder.clone(),
                files: hit
                    .files
                    .iter()
                    .map(|f| library::PickedFile {
                        path: f.path.clone(),
                        size: f.size,
                        bitrate: f.bitrate,
                        duration: f.duration,
                        bit_depth: f.bit_depth,
                    })
                    .collect(),
            },
            destination: dest.to_string_lossy().into_owned(),
        };
        let dir = match run_folder(
            &report,
            &ours,
            &folder,
            &cancel,
            &dest.join(STAGING).join("e2e5"),
        ) {
            Ok(dir) => dir,
            Err(Stop::Failed(e)) => panic!("folder download failed: {e}"),
            Err(Stop::Cancelled) => panic!("cancelled"),
        };
        assert_eq!(dir, dest.join("Soulseek").join("Test Artist - Test Album"));
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            [
                "01 - Alpha Song.flac",
                "02 - Beta Song.flac",
                "03 - Gamma Song.flac",
                "04 - Bonus Song.flac"
            ]
        );

        // One song from a playlist: found on its own, tagged with the playlist's details, filed
        // under its artist and album.
        let song = |title: &str, secs: u32, album: Option<&str>| SongRequest {
            id: "e2e-song".into(),
            group: Some("e2e-playlist".into()),
            want: WantSong {
                title: title.into(),
                artists: vec!["Test Artist".into()],
                album: album.map(Into::into),
                length_ms: Some(secs * 1000),
            },
            artist: "Test Artist feat. Guest".into(),
            album_artist: None,
            track: Some(2),
            disc: None,
            date: Some("2024-03-01".into()),
            genre: Some("Electronic".into()),
            quality: Quality::Lossless,
            destination: dest.to_string_lossy().into_owned(),
            cover_path: None,
            cover_url: None,
            copy: None,
        };
        let req = song(
            "Beta Song (feat. Guest) - 2024 Remaster",
            47,
            Some("Playlist Album"),
        );
        let file = match run_song(
            &report,
            &ours,
            &req,
            &cancel,
            &dest.join(STAGING).join("e2e6"),
        ) {
            Ok(file) => file,
            Err(Stop::Failed(e)) => panic!("song download failed: {e}"),
            Err(Stop::Cancelled) => panic!("cancelled"),
        };
        println!("song filed: {}", file.display());
        assert_eq!(
            file,
            dest.join("Test Artist")
                .join("Playlist Album (2024)")
                .join("02 - Beta Song (feat. Guest) - 2024 Remaster.flac")
        );
        let tagged = lofty::read_from_path(&file).unwrap();
        let tag = tagged.primary_tag().unwrap();
        assert_eq!(tag.artist().as_deref(), Some("Test Artist feat. Guest"));
        assert_eq!(tag.album().as_deref(), Some("Playlist Album"));
        // Asked for again, the song already there is kept.
        assert_eq!(
            run_song(
                &report,
                &ours,
                &req,
                &cancel,
                &dest.join(STAGING).join("e2e7")
            )
            .ok(),
            Some(file)
        );
        // A recording of another length isn't this song.
        match run_song(
            &report,
            &ours,
            &song("Beta Song", 90, None),
            &cancel,
            &dest.join(STAGING).join("e2e8"),
        ) {
            Err(Stop::Failed(e)) => assert!(e.contains("none that is this recording"), "{e}"),
            _ => panic!("a song of the wrong length must not be downloaded"),
        }
        // Manual search for a song lists single files, the ones that are it first.
        let search = Searching::start(&ours, vec!["beta song".into()], None).unwrap();
        std::thread::sleep(Duration::from_secs(3));
        let hits = file_hits(&search.offers(), &req.want);
        drop(search);
        assert!(
            hits.len() >= 2 && hits[0].matches && hits[0].path.ends_with("02 - Beta Song.flac"),
            "{hits:?}"
        );

        let _ = std::fs::remove_dir_all(&work);
    }
}
