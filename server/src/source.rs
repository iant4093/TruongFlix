//! Catalog imports only ever address a server-side archive by a validated asset key.
//! Finished files live outside the media tree and keep their existing SQLite IDs.
use crate::*;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
    time::Duration,
};
use url::Url;

const HOUR: i64 = 3_600_000;
const CHANGED: &str = "Source changed. Try again.";
const UNREACHABLE: &str = "The server could not reach the configured source.";
const EXTENSIONS: &[&str] = &["mp4", "mkv", "webm", "m4a", "mp3", "flac", "opus"];

enum Archive {
    Disk(PathBuf),
    Http(Url),
}

#[derive(Default)]
pub struct Source {
    archive: OnceLock<Archive>,
    state: Mutex<Imports>,
}

#[derive(Default)]
struct Imports {
    entries: HashMap<String, Value>,
    locks: HashSet<String>,
    active: HashMap<String, Arc<Transfer>>,
    reserved: u64,
}

#[derive(Clone)]
enum Location {
    Local(PathBuf, String),
    Remote(Url),
}

#[derive(Clone)]
pub struct Asset {
    key: String,
    ext: String,
    pub size: u64,
    location: Location,
}

pub struct Selection {
    pub asset: Asset,
    pub fields: Value,
}

#[derive(Clone, Copy, Default)]
pub struct Progress {
    pub total: u64,
    pub bytes: u64,
    pub files: usize,
    pub started: i64,
}

pub struct Transfer {
    pub id: String,
    pub session: String,
    pub profile: i64,
    cancelled: AtomicBool,
    progress: Mutex<Progress>,
}

/// Automatic downloads use a specific rule revision, never an administrator's
/// credentials. User-initiated downloads recheck the viewer's current grant.
pub struct Owner<'a> {
    pub h: &'a Host,
    pub p: &'a Value,
    pub context: Option<&'a Context>,
    rule: Option<&'a Value>,
}

impl<'a> Owner<'a> {
    pub fn viewer(c: &'a Context) -> Self {
        Self {
            h: &c.h,
            p: &c.p,
            context: Some(c),
            rule: None,
        }
    }

    pub fn following(h: &'a Host, p: &'a Value, rule: &'a Value) -> Self {
        Self {
            h,
            p,
            context: None,
            rule: Some(rule),
        }
    }

    pub fn check(&self) -> Result<()> {
        require(!self.h.stopped(), 409, "Cancelled")?;
        if let Some(c) = self.context {
            return c.authorize();
        }
        let p = id(&self.p["id"]);
        if let Some(r) = self.rule {
            require(
                self.h.profile(p).as_ref() == Some(self.p)
                    && self.h.db.read("following", p, catalog::key(r))["revision"] == r["revision"],
                409,
                "Following changed.",
            )?;
        }
        Ok(())
    }

    pub fn library(&self) -> Result<library::Library> {
        match self.context {
            Some(c) => c.library(),
            None => library::build(self.h, self.p),
        }
    }

    pub fn authorize(&self, kind: &str) -> Result<()> {
        self.check()?;
        let approved = self
            .rule
            .is_some_and(|r| r["approved"] == true && r["kind"] == kind && r["mode"] == "download");
        authorize(self.h, self.p, kind, approved)
    }
}

impl Transfer {
    pub fn new(owner: &Owner<'_>) -> Arc<Self> {
        Arc::new(Self {
            id: random(),
            session: owner
                .context
                .map_or_else(String::new, |c| c.session.clone()),
            profile: id(&owner.p["id"]),
            cancelled: AtomicBool::new(false),
            progress: Mutex::default(),
        })
    }
    pub fn matches(&self, session: Option<&str>, profile: Option<i64>) -> bool {
        session == Some(&self.session) || profile == Some(self.profile)
    }
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }
    pub fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
    pub fn progress(&self) -> Progress {
        *self.progress.lock()
    }
    fn check(&self, h: &Host) -> Result<()> {
        let started = self.progress.lock().started;
        require(
            !h.stopped() && !self.cancelled() && (started == 0 || now() < started + 2 * HOUR),
            409,
            "Cancelled",
        )
    }
}

fn archive(value: &str, root: &Path, storage: &Path, token: bool) -> Result<Archive> {
    if ["https://", "http://"].iter().any(|scheme| {
        value
            .get(..scheme.len())
            .is_some_and(|s| s.eq_ignore_ascii_case(scheme))
    }) {
        let message = "Set TF_SOURCE to a directory URL without credentials or query parameters.";
        let mut url = Url::parse(value).map_err(|_| Error::bad(message))?;
        require(
            url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            400,
            message,
        )?;
        require(
            !token
                || url.scheme() == "https"
                || matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")),
            400,
            "Use HTTPS for a source with a token.",
        )?;
        if !url.path().ends_with('/') {
            url.path_segments_mut()
                .map_err(|_| Error::bad(message))?
                .push("");
        }
        Ok(Archive::Http(url))
    } else {
        let base = fs::canonicalize(value)?;
        require(base.is_dir(), 400, "Set TF_SOURCE to a directory.")?;
        for other in [root, storage] {
            require(
                !base.starts_with(other) && !other.starts_with(&base),
                400,
                "Keep TF_SOURCE separate from media and data.",
            )?;
        }
        Ok(Archive::Disk(base))
    }
}

fn valid_path(path: &str) -> bool {
    let Some((key, ext)) = path.rsplit_once('.') else {
        return false;
    };
    let mut components = key.split('/');
    matches!(components.next(), Some("movie" | "tv" | "music"))
        && key.contains('/')
        && components.all(|part| {
            !part.is_empty() && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        && EXTENSIONS.contains(&ext)
}

fn registered(folder: &Path, record: &Value) -> Option<Value> {
    let name = record["name"].as_str()?;
    let (stem, ext) = name.rsplit_once('.')?;
    let key = record["key"].as_str()?;
    if stem.len() != 40
        || !stem.bytes().all(|c| c.is_ascii_hexdigit())
        || !valid_path(&format!("{key}.{ext}"))
        || id(&record["file"]["id"]) == 0
    {
        return None;
    }
    let mut f = record["file"].clone();
    f["full"] = json!(folder.join(name));
    f["importKey"] = json!(key);
    Some(f)
}

pub fn init(h: &Host) -> Result<()> {
    if let Some(value) = h.options["source"].as_str().filter(|v| !v.is_empty()) {
        let origin = archive(value, &h.root, &h.storage, token(h).is_some())?;
        let _ = h.source.archive.set(origin);
    }
    // Existing downloads remain available even if the archive is disconnected.
    let folder = h.storage.join("downloads");
    let mut restored = HashMap::new();
    for (key, row) in h.db.rows("imports", 0) {
        if h.stopped() {
            break;
        }
        if let Some(f) = registered(&folder, &row) {
            if f["importKey"] == key
                && f["fingerprint"].as_str().is_some_and(|fp| {
                    index::current_file(f["full"].as_str().unwrap_or_default(), Some(fp))
                })
            {
                restored.insert(key, f);
            }
        }
    }
    h.source.state.lock().entries = restored;
    supplement(h);
    Ok(())
}

pub fn enabled(h: &Host) -> bool {
    h.source.archive.get().is_some()
}

pub fn permitted(p: &Value) -> bool {
    p["maturity"] == "all"
        && (p["folders"].is_null()
            || p["folders"]
                .as_array()
                .is_some_and(|folders| folders.iter().any(|v| v == "Downloads")))
}

pub fn allowed(p: &Value, kind: &str) -> bool {
    let flag = match kind {
        "movie" => 1,
        "tv" => 2,
        "music" => 4,
        _ => return false,
    };
    permitted(p) && (p["role"] == "admin" || p["download_mask"].as_i64().unwrap_or(7) & flag != 0)
}

pub fn authorize(h: &Host, p: &Value, kind: &str, approved: bool) -> Result<()> {
    require(enabled(h), 409, "No source is configured on this server.")?;
    let grant = approved && h.options["approvals"] == true && permitted(p);
    require(
        h.profile(id(&p["id"])).as_ref() == Some(p) && (grant || allowed(p, kind)),
        403,
        "Server downloads are off for this profile.",
    )
}

pub fn revoke(h: &Host, session: Option<&str>, profile: Option<i64>) {
    for job in h.source.state.lock().active.values() {
        if job.matches(session, profile) {
            job.cancel();
        }
    }
}

pub fn supplement(h: &Host) {
    let state = h.source.state.lock();
    let mut index = h.index.files.write();
    for f in state.entries.values() {
        index.insert(id(&f["id"]), f.clone());
    }
}

pub fn stored(h: &Host, key: &str) -> bool {
    h.source.state.lock().entries.contains_key(key)
}

pub fn touch(h: &Host, f: &Value, keep: bool) {
    let Some(key) = f["importKey"].as_str() else {
        return;
    };
    let mut state = h.source.state.lock();
    let Some(entry) = state.entries.get_mut(key) else {
        return;
    };
    let Some(expiry) = entry["expires"].as_i64() else {
        return;
    };
    if entry["fingerprint"] != f["fingerprint"] || (!keep && expiry > now() + 42 * HOUR) {
        return;
    }
    let mut record = h.db.read("imports", 0, key);
    if record["file"]["fingerprint"] != entry["fingerprint"] {
        return;
    }
    let expires = if keep {
        Value::Null
    } else {
        json!(now() + 48 * HOUR)
    };
    record["file"]["expires"] = expires.clone();
    if h.db.put("imports", 0, key, &record).is_ok() {
        entry["expires"] = expires;
        h.index
            .files
            .write()
            .insert(id(&entry["id"]), entry.clone());
    }
}

pub fn sweep(h: &Host) {
    let expired: Vec<_> = h
        .source
        .state
        .lock()
        .entries
        .iter()
        .filter(|(_, f)| f["expires"].as_i64().is_some_and(|t| t <= now()))
        .map(|(key, f)| (key.clone(), f.clone()))
        .collect();
    for (key, f) in expired {
        if h.stopped() {
            return;
        }
        let path = Path::new(f["full"].as_str().unwrap_or_default());
        let owned = index::current_file(path, f["fingerprint"].as_str());
        let mut state = h.source.state.lock();
        if h.stopped()
            || state.entries.get(&key) != Some(&f)
            || h.db.put("imports", 0, &key, &Value::Null).is_err()
        {
            continue;
        }
        state.entries.remove(&key);
        h.index.files.write().remove(&id(&f["id"]));
        drop(state);
        if owned {
            let _ = fs::remove_file(path);
        }
        h.changed();
    }
}

fn token(h: &Host) -> Option<&str> {
    h.options["sourceToken"].as_str().filter(|s| !s.is_empty())
}

// A response may stop arriving midway through a file. Interrupt the HTTP
// operation itself on cancellation rather than waiting for a read timeout.
fn remote(
    h: &Host,
    job: &Transfer,
    method: &str,
    url: &Url,
    output: Option<(&mut File, u64)>,
) -> Result<Option<u64>> {
    let timeout = if method == "HEAD" { 10 } else { 7200 };
    let mut request = h
        .async_request(method, url.as_str())
        .timeout(Duration::from_secs(timeout));
    if let Some(key) = token(h) {
        request = request.bearer_auth(key);
    }
    let fetch = async {
        let mut response = request
            .send()
            .await
            .map_err(|_| Error::new(503, UNREACHABLE))?;
        if response.status().as_u16() == 404 && method == "HEAD" {
            return Ok(None);
        }
        let length = response
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|n| n.parse::<u64>().ok());
        if let Some((out, expected)) = output {
            require(
                response.status().is_success() && length == Some(expected),
                409,
                CHANGED,
            )?;
            let mut received = 0;
            while let Some(bytes) = response.chunk().await.map_err(|_| {
                Error::new(409, "The connection ended before the file was complete.")
            })? {
                append(job, out, &mut received, expected, &bytes)?;
            }
            complete(received, expected)?;
        } else {
            require(response.status().is_success(), 503, UNREACHABLE)?;
        }
        Ok(Some(length.unwrap_or(0)))
    };
    let race = async {
        tokio::pin!(fetch);
        loop {
            tokio::select! {
                result = &mut fetch => return result,
                _ = tokio::time::sleep(Duration::from_millis(75)) => job.check(h)?,
            }
        }
    };
    // Background jobs also run on regular threads, outside Tokio's context.
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => handle.block_on(race),
        Err(_) => tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(race),
    }
}

pub fn lookup(h: &Host, job: &Transfer, paths: impl IntoIterator<Item = String>) -> Result<Asset> {
    let origin = h
        .source
        .archive
        .get()
        .ok_or_else(|| Error::new(409, "No source is configured on this server."))?;
    for path in paths {
        job.check(h)?;
        check(valid_path(&path))?;
        let (key, ext) = path.rsplit_once('.').unwrap();
        let (size, location) = match origin {
            Archive::Http(base) => {
                let url = base.join(&path).map_err(|_| Error::bad("Invalid source"))?;
                let Some(size) = remote(h, job, "HEAD", &url, None)? else {
                    continue;
                };
                (size, Location::Remote(url))
            }
            Archive::Disk(base) => {
                let full = base.join(&path);
                if !index::current_file(&full, None) {
                    continue;
                }
                let meta = fs::metadata(&full)?;
                (meta.len(), Location::Local(full, index::fingerprint(&meta)))
            }
        };
        require(
            (1..=9_007_199_254_740_991).contains(&size),
            409,
            "No file size was provided by the source.",
        )?;
        return Ok(Asset {
            key: key.into(),
            ext: ext.into(),
            size,
            location,
        });
    }
    Err(Error::new(
        404,
        "No matching copy was found at the configured source.",
    ))
}

fn append(
    job: &Transfer,
    out: &mut File,
    received: &mut u64,
    expected: u64,
    bytes: &[u8],
) -> Result<()> {
    *received += bytes.len() as u64;
    require(*received <= expected, 409, CHANGED)?;
    out.write_all(bytes)?;
    job.progress.lock().bytes += bytes.len() as u64;
    Ok(())
}

fn complete(received: u64, expected: u64) -> Result<()> {
    require(
        received == expected,
        409,
        "The connection ended before the file was complete.",
    )
}

fn copy(h: &Host, job: &Transfer, asset: &Asset, out: &mut File) -> Result<()> {
    match &asset.location {
        Location::Local(path, fp) => {
            require(index::current_file(path, Some(fp)), 409, CHANGED)?;
            let mut reader = File::open(path)?;
            require(index::fingerprint(&reader.metadata()?) == *fp, 409, CHANGED)?;
            let mut received = 0;
            let mut buffer = vec![0; 128 * 1024];
            loop {
                job.check(h)?;
                let n = reader.read(&mut buffer)?;
                if n == 0 {
                    break;
                }
                append(job, out, &mut received, asset.size, &buffer[..n])?;
            }
            complete(received, asset.size)?;
            require(index::fingerprint(&reader.metadata()?) == *fp, 409, CHANGED)?;
        }
        Location::Remote(url) => {
            remote(h, job, "GET", url, Some((out, asset.size)))?;
        }
    }
    Ok(())
}

struct Reservation<'a> {
    h: &'a Host,
    transfer: &'a Transfer,
    keys: HashSet<String>,
    total: u64,
}
impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        let mut state = self.h.source.state.lock();
        state.reserved -= self.total;
        state.active.remove(&self.transfer.id);
        for key in &self.keys {
            state.locks.remove(key);
        }
    }
}

// Only remove paths created by this job if any part of the batch fails.
#[derive(Default)]
struct Staging(Vec<PathBuf>);
impl Drop for Staging {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

fn prepare(
    h: &Host,
    job: &Transfer,
    selection: &Selection,
    staged: &mut Staging,
    temporary: bool,
) -> Result<Value> {
    let Selection { asset, fields } = selection;
    let temp = h.work.join(format!("{}.{}", random(), asset.ext));
    let mut out = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)?;
    staged.0.push(temp.clone());
    copy(h, job, asset, &mut out)?;
    drop(out);
    job.check(h)?;
    let mut info = index::probe(&json!({"full":temp, "type":fields["type"], "importing":true}))
        .unwrap_or_default();
    require(
        info["duration"].as_f64().is_some_and(|d| d > 0.),
        422,
        "This copy could not be played. Try another quality.",
    )?;
    if let Some(tags) = fields["trackTags"].as_object() {
        for (k, v) in tags {
            if info["tags"].get(k).is_none() && !v.is_null() {
                info["tags"][k] = v.clone();
            }
        }
    }
    let name = format!("{}.{}", random(), asset.ext);
    let file_id = index::file_id(h, &format!("/import/{}", asset.key))?;
    let mut file = fields.clone();
    match fields["type"].as_str() {
        Some("movie") => file["key"] = json!(format!("movie-{file_id}")),
        Some("episode") => {
            let series = index::file_id(h, &format!("/import/tv/{}", fields["local"]["tmdbId"]))?;
            file["key"] = json!(format!("tv-{series}"));
        }
        _ => {}
    }
    file["id"] = json!(file_id);
    file["added"] = json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    file["bytes"] = json!(asset.size);
    let mut relative = PathBuf::from("Downloads");
    relative.extend(asset.key.split('/'));
    relative.set_extension(&asset.ext);
    file["relative"] = json!(relative);
    file["info"] = info;
    file["subs"] = json!([]);
    file["expires"] = if temporary {
        json!(now() + 48 * HOUR)
    } else {
        Value::Null
    };
    job.check(h)?;
    let dest = h.storage.join("downloads").join(&name);
    fs::rename(&temp, &dest)?;
    *staged.0.last_mut().unwrap() = dest.clone();
    file["fingerprint"] = json!(index::fingerprint(&fs::metadata(&dest)?));
    job.progress.lock().files += 1;
    Ok(json!({"key":asset.key, "name":name, "file":file}))
}

pub fn start(
    owner: &Owner<'_>,
    job: &Arc<Transfer>,
    kind: &str,
    files: &[Selection],
    retain: &[Value],
    temporary: bool,
) -> Result<Vec<Value>> {
    let h = owner.h;
    owner.authorize(kind)?;
    check((1..=200).contains(&files.len()))?;
    let keys: HashSet<_> = files.iter().map(|s| s.asset.key.clone()).collect();
    let total = files.iter().map(|s| s.asset.size).sum::<u64>();
    let minimum = h.options["reserveBytes"]
        .as_u64()
        .unwrap_or(512 * 1024 * 1024);
    let space = fs2::available_space(&h.storage)?;
    {
        let mut state = h.source.state.lock();
        require(
            state.active.len() < 3,
            429,
            "The server is busy. Try again when a transfer finishes.",
        )?;
        require(
            keys.len() == files.len()
                && !keys
                    .iter()
                    .any(|k| state.locks.contains(k) || state.entries.contains_key(k)),
            409,
            "A copy is already in the library or downloading.",
        )?;
        require(
            space.saturating_sub(minimum).saturating_sub(state.reserved) > total,
            409,
            "Not enough free space on the server.",
        )?;
        state.reserved += total;
        state.locks.extend(keys.iter().cloned());
        state.active.insert(job.id.clone(), job.clone());
        *job.progress.lock() = Progress {
            started: now(),
            total,
            ..Progress::default()
        };
    }
    let _reservation = Reservation {
        h,
        transfer: job,
        keys,
        total,
    };
    let folder = h.storage.join("downloads");
    fs::create_dir_all(&folder)?;
    require(
        !fs::symlink_metadata(&folder)?.is_symlink(),
        409,
        "Invalid downloads directory.",
    )?;
    let mut staged = Staging::default();
    let mut records = Vec::with_capacity(files.len());
    let mut imported = Vec::with_capacity(files.len());
    for file in files {
        job.check(h)?;
        owner.authorize(kind)?;
        let record = prepare(h, job, file, &mut staged, temporary)?;
        imported.push(registered(&folder, &record).ok_or_else(|| Error::status(409))?);
        records.push(record);
    }
    job.check(h)?;
    owner.authorize(kind)?;
    h.db.transaction(|db| {
        for record in &records {
            Store::put_at(db, "imports", 0, record["key"].as_str().unwrap(), record)?;
        }
        Ok(())
    })?;
    staged.0.clear();
    for copy in retain {
        touch(h, copy, true);
    }
    {
        let mut state = h.source.state.lock();
        let mut index = h.index.files.write();
        for f in &imported {
            state
                .entries
                .insert(f["importKey"].as_str().unwrap().into(), f.clone());
            index.insert(id(&f["id"]), f.clone());
        }
    }
    h.changed();
    Ok(imported)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn source_addresses_never_escape_the_archive() {
        for key in ["movie/42/1080p.mp4", "tv/1/2/3/4K.mkv", "music/5/6.flac"] {
            assert!(valid_path(key));
        }
        for key in [
            "movie/../a.mp4",
            "tv//a.mp4",
            "movie/%2e%2e/x.mp4",
            "music/a.m3u8",
            "https://host/x.mp4",
        ] {
            assert!(!valid_path(key));
        }
        let make = |base| archive(base, Path::new("/media"), Path::new("/data"), true);
        assert!(make("http://example.com/archive").is_err());
        assert!(make("https://user:pass@example.com/").is_err());
        assert!(make("https://example.com/?token=oops").is_err());
        let Archive::Http(url) = make("https://example.com/archive").unwrap() else {
            panic!()
        };
        assert_eq!(
            url.join("movie/42/4K.mp4").unwrap().as_str(),
            "https://example.com/archive/movie/42/4K.mp4"
        );
    }
}
