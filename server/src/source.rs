//! Catalog imports only ever address a server-side archive by a validated asset key.
//! Finished files live outside the media tree and keep their existing SQLite IDs.
use crate::*;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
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
mod staging;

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
    reserved: Arc<Mutex<u64>>,
}

#[derive(Default)]
struct Imports {
    entries: HashMap<String, Value>,
    viewed: HashMap<(i64, String), Viewed>,
    locks: HashSet<String>,
    active: HashMap<String, Arc<Transfer>>,
}

// Match desktop's viewing session: one recent series per profile and signed-in
// device. A newly downloaded copy at the same archive key is a different file.
#[derive(Default)]
struct Viewed {
    series: String,
    files: HashMap<String, String>,
    last: i64,
}

impl Imports {
    fn expire_viewers(&mut self) {
        let cutoff = now() - 4 * HOUR;
        self.viewed.retain(|_, v| v.last >= cutoff);
    }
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

    pub fn library(&self) -> Result<Arc<library::Library>> {
        match self.context {
            Some(c) => c.library(),
            None => library::build(self.h, self.p),
        }
    }

    // Check again after a slow source lookup. An already running copy can
    // finish and publish normally, even when the next job is paused.
    pub fn check_start(&self) -> Result<()> {
        require(
            self.rule.is_none() || !self.h.settings().paused,
            409,
            "Downloads paused",
        )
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

fn download_path(key: &str, ext: &str) -> PathBuf {
    let mut relative = PathBuf::from("Downloads");
    relative.extend(key.split('/'));
    relative.set_extension(ext);
    relative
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
    // Recreate the virtual folder for this OS. Saved copies still refer to
    // the original path on the server that issued their receipt.
    let relative = json!(download_path(key, ext));
    if f["relative"] != relative {
        if f["editionPath"].is_null() {
            f["editionPath"] = f["relative"].clone();
        }
        f["relative"] = relative;
    }
    f["full"] = json!(folder.join(name));
    f["importKey"] = json!(key);
    Some(f)
}

// Filesystem timestamps are a cheap change detector while serving a file, but
// copying TF_DATA changes ctime even when every byte and mtime were preserved.
// Only rebind the fingerprint after checking the contents of the registered file.
fn checksum(h: &Host, path: &Path, stamp: &str) -> Option<String> {
    if !index::current_file(path, Some(stamp)) {
        return None;
    }
    let mut reader = File::open(path).ok()?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 256 * 1024];
    while !h.stopped() {
        let n = reader.read(&mut buffer).ok()?;
        if n == 0 {
            return index::current_file(path, Some(stamp)).then(|| hex::encode(digest.finalize()));
        }
        digest.update(&buffer[..n]);
    }
    None
}

fn verify_restore(h: &Host, row: &Value, path: &Path) -> Option<(String, String)> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || row["file"]["bytes"].as_u64()? != meta.len() {
        return None;
    }
    let stamp = index::fingerprint(&meta);
    let expected = match row.get("sha256") {
        Some(hash) => hash.as_str()?.to_owned(),
        None => {
            // A backup made before checksums were introduced still has an
            // independent reference when the original disk archive is mounted.
            let Archive::Disk(base) = h.source.archive.get()? else {
                return None;
            };
            let source = base.join(format!(
                "{}.{}",
                row["key"].as_str()?,
                path.extension()?.to_str()?
            ));
            let original = fs::symlink_metadata(&source).ok()?;
            if original.len() != meta.len() {
                return None;
            }
            checksum(h, &source, &index::fingerprint(&original))?
        }
    };
    (checksum(h, path, &stamp)? == expected).then_some((stamp, expected))
}

// Upgrade existing libraries once, serially, without delaying startup or
// holding the database while reading videos. Never resurrect an expired copy.
fn backfill(h: &Host, files: Vec<(String, PathBuf, String)>) {
    if files.is_empty() {
        return;
    }
    let h = h.clone();
    if let Err(err) = std::thread::Builder::new()
        .name("import-checksums".into())
        .spawn(move || {
            for (key, path, stamp) in files {
                if h.stopped() {
                    break;
                }
                let Some(hash) = checksum(&h, &path, &stamp) else {
                    continue;
                };
                let saved = h.db.transaction(|db| {
                    let mut row = Store::read_at(db, "imports", 0, &key)?;
                    if row["file"]["fingerprint"] == stamp
                        && row.get("sha256").is_none()
                        && row["name"].as_str() == path.file_name().and_then(|s| s.to_str())
                    {
                        row["sha256"] = json!(hash);
                        save_record(db, &row)?;
                    }
                    Ok(())
                });
                if let Err(e) = saved {
                    eprintln!("Could not upgrade download {key}: {e}");
                }
            }
        })
    {
        eprintln!("Could not start download verification: {err}");
    }
}

pub(crate) fn connect(h: &Host) -> Result<()> {
    if h.source.archive.get().is_some() {
        return Ok(());
    }
    if let Some(value) = h.options["source"].as_str().filter(|v| !v.is_empty()) {
        match archive(value, &h.root, &h.storage, token(h).is_some()) {
            Ok(origin) => {
                let _ = h.source.archive.set(origin);
            }
            Err(e) if e.status != 400 => {
                // Retry on the next scan. Invalid source URLs and overlapping
                // directories are configuration errors and remain disallowed.
                eprintln!("Download archive is unavailable ({e}). Retrying on the next scan.");
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

pub fn init(h: &Host) -> Result<()> {
    connect(h)?;
    staging::recover(h)?;
    // Existing downloads remain available even if the archive is disconnected.
    let folder = h.storage.join("downloads");
    let mut restored = HashMap::new();
    let mut legacy = Vec::new();
    for (key, mut row) in h.db.try_rows("imports", 0)? {
        if h.stopped() {
            break;
        }
        let Some(mut f) = registered(&folder, &row) else {
            continue;
        };
        let Some(fp) = f["fingerprint"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if f["importKey"] != key {
            continue;
        }
        let path = folder.join(catalog::text(&row["name"]));
        if !index::current_file(&path, Some(fp)) {
            let Some((stamp, hash)) = verify_restore(h, &row, &path) else {
                eprintln!("Skipping missing or unverified download {key}");
                continue;
            };
            // A verified backup is still the same cut. Keep its original
            // stamp for saved copies and edits across subsequent restores.
            let edition = json!(index::edition(&f));
            f["edition"] = edition.clone();
            row["file"]["edition"] = edition;
            f["fingerprint"] = json!(stamp);
            row["file"]["fingerprint"] = json!(stamp);
            row["sha256"] = json!(hash);
            h.db.transaction(|db| save_record(db, &row))?;
        } else if row.get("sha256").is_none() {
            legacy.push((key.clone(), path, fp.to_owned()));
        }
        restored.insert(key, f);
    }
    h.source.state.lock().entries = restored;
    supplement(h);
    backfill(h, legacy);
    Ok(())
}

pub fn enabled(h: &Host) -> bool {
    h.settings().downloads && h.source.archive.get().is_some()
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
    let grant = approved && h.settings().approvals && permitted(p);
    require(
        h.profile(id(&p["id"])).as_ref() == Some(p) && (grant || allowed(p, kind)),
        403,
        "Server downloads are off for this profile.",
    )
}

pub fn revoke(h: &Host, session: Option<&str>, profile: Option<i64>) {
    let mut state = h.source.state.lock();
    state
        .viewed
        .retain(|(p, s), _| profile != Some(*p) && session != Some(s.as_str()));
    for job in state.active.values() {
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

pub(crate) fn remember_episode(c: &Context, f: &Value, title: &Value) -> bool {
    let mut state = c.h.source.state.lock();
    state.expire_viewers();
    let Imports {
        entries, viewed, ..
    } = &mut *state;
    let recent = viewed.entry((c.profile(), c.session.clone())).or_default();
    let series = library::identity(&title["item"]);
    if recent.series != series {
        recent.series = series;
        recent.files.clear();
    }
    recent.last = now();
    if let (Some(key), Some(fp)) = (f["importKey"].as_str(), f["fingerprint"].as_str()) {
        recent.files.insert(key.into(), fp.into());
    }
    recent.files.retain(|key, fp| {
        entries.get(key).is_some_and(|entry| {
            entry["expires"].is_i64() && entry["fingerprint"].as_str() == Some(fp.as_str())
        })
    });
    !recent.files.is_empty()
}

pub(crate) fn keep_episodes(c: &Context, title: &Value) -> Result<()> {
    const EMPTY: &str = "No recent streams to keep.";
    let mut state = c.h.source.state.lock();
    state.expire_viewers();
    let key = (c.profile(), c.session.clone());
    let recent = state
        .viewed
        .get(&key)
        .filter(|v| v.series == library::identity(&title["item"]))
        .ok_or_else(|| Error::new(409, EMPTY))?;
    let files: Vec<_> = catalog::list(&title["files"])
        .iter()
        .filter(|f| {
            f["type"] == "episode"
                && f["expires"].is_i64()
                && recent
                    .files
                    .get(catalog::text(&f["importKey"]))
                    .is_some_and(|fp| f["fingerprint"] == *fp)
        })
        .collect();
    require(!files.is_empty(), 409, EMPTY)?;
    persist(&c.h, &mut state, &[], files, None)?;
    state.viewed.remove(&key);
    Ok(())
}

fn set_expiry(db: &rusqlite::Connection, entry: &Value, expires: Value) -> Result<()> {
    let key = catalog::text(&entry["importKey"]);
    let mut record = Store::read_at(db, "imports", 0, key)?;
    require(
        record["key"] == key
            && record["file"]["id"] == entry["id"]
            && record["file"]["fingerprint"] == entry["fingerprint"]
            && record["file"]["expires"] == entry["expires"]
            && Path::new(catalog::text(&entry["full"]))
                .file_name()
                .and_then(|s| s.to_str())
                == record["name"].as_str(),
        409,
        CHANGED,
    )?;
    record["file"]["expires"] = expires;
    save_record(db, &record)
}

fn save_record(db: &rusqlite::Connection, record: &Value) -> Result<()> {
    let key = catalog::text(&record["key"]);
    Store::put_at(db, "imports", 0, key, record)?;
    let saved = Store::read_at(db, "imports", 0, key)?;
    require(
        saved["name"] == record["name"]
            && saved["file"]["fingerprint"] == record["file"]["fingerprint"]
            && saved["file"].get("expires") == record["file"].get("expires")
            && saved.get("sha256") == record.get("sha256"),
        500,
        "Could not save this download.",
    )
}

// An ordinary read may extend the cache lifetime, but never makes it permanent.
pub fn touch(h: &Host, f: &Value) {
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
    if entry["fingerprint"] != f["fingerprint"] || expiry > now() + 42 * HOUR {
        return;
    }
    let expires = json!(now() + 48 * HOUR);
    if h.db
        .transaction(|db| set_expiry(db, entry, expires.clone()))
        .is_ok()
    {
        entry["expires"] = expires;
        h.index
            .files
            .write()
            .insert(id(&entry["id"]), entry.clone());
        h.index.views.invalidate();
    }
}

// Commit a season's new copies and any existing temporary copies together.
// Neither the in-memory index nor cleanup may see a partially saved selection.
fn persist<'a>(
    h: &Host,
    state: &mut Imports,
    records: &[Value],
    keep: impl IntoIterator<Item = &'a Value>,
    batch: Option<&staging::Batch<'_>>,
) -> Result<()> {
    let mut keys = vec![];
    for copy in keep {
        let key = catalog::text(&copy["importKey"]);
        let entry = state
            .entries
            .get(key)
            .ok_or_else(|| Error::new(409, CHANGED))?;
        require(
            entry["id"] == copy["id"]
                && entry["fingerprint"] == copy["fingerprint"]
                && index::current_file(
                    catalog::text(&entry["full"]),
                    entry["fingerprint"].as_str(),
                ),
            409,
            CHANGED,
        )?;
        if !entry["expires"].is_null() {
            keys.push(key);
        }
    }
    h.db.transaction(|db| {
        for record in records {
            save_record(db, record)?;
        }
        for key in &keys {
            set_expiry(db, &state.entries[*key], Value::Null)?;
        }
        if let Some(batch) = batch {
            batch.commit(db)?;
        }
        Ok(())
    })?;
    if !keys.is_empty() {
        let mut index = h.index.files.write();
        for key in keys {
            let entry = state.entries.get_mut(key).unwrap();
            entry["expires"] = Value::Null;
            index.insert(id(&entry["id"]), entry.clone());
        }
        h.changed();
    }
    Ok(())
}

pub(crate) fn retain(h: &Host, keep: &[Value]) -> Result<()> {
    if !keep.is_empty() {
        persist(h, &mut h.source.state.lock(), &[], keep, None)?;
    }
    Ok(())
}

pub fn sweep(h: &Host) {
    let mut state = h.source.state.lock();
    state.expire_viewers();
    let expired: Vec<_> = state
        .entries
        .iter()
        .filter(|(_, f)| f["expires"].as_i64().is_some_and(|t| t <= now()))
        .map(|(key, f)| (key.clone(), f.clone()))
        .collect();
    drop(state);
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
    output: Option<(&mut Download, u64)>,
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

struct Download {
    file: File,
    hash: Sha256,
}

fn append(
    job: &Transfer,
    out: &mut Download,
    received: &mut u64,
    expected: u64,
    bytes: &[u8],
) -> Result<()> {
    *received += bytes.len() as u64;
    require(*received <= expected, 409, CHANGED)?;
    out.file.write_all(bytes)?;
    out.hash.update(bytes);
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

fn copy(h: &Host, job: &Transfer, asset: &Asset, out: &mut Download) -> Result<()> {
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

/// One budget for imports and conversions. Encoders live in the host's
/// registry, so retaining a Host here would keep the entire server alive.
pub(crate) struct DiskReservation {
    storage: PathBuf,
    reserved: Arc<Mutex<u64>>,
    bytes: u64,
    minimum: u64,
}
impl Drop for DiskReservation {
    fn drop(&mut self) {
        *self.reserved.lock() -= self.bytes;
    }
}
impl DiskReservation {
    pub(crate) fn has_room(&self) -> bool {
        fs2::available_space(&self.storage).is_ok_and(|n| n > self.minimum)
    }
}
pub(crate) fn reserve(h: &Host, bytes: u64) -> Result<DiskReservation> {
    let minimum = h.options["reserveBytes"]
        .as_u64()
        .unwrap_or(512 * 1024 * 1024);
    let space = fs2::available_space(&h.storage)?;
    let mut reserved = h.source.reserved.lock();
    require(
        space.saturating_sub(minimum).saturating_sub(*reserved) > bytes,
        409,
        "Not enough free space on the server.",
    )?;
    *reserved += bytes;
    Ok(DiskReservation {
        reserved: Arc::clone(&h.source.reserved),
        storage: h.storage.clone(),
        bytes,
        minimum,
    })
}

struct Reservation<'a> {
    h: &'a Host,
    transfer: &'a Transfer,
    keys: HashSet<String>,
}
impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        let mut state = self.h.source.state.lock();
        state.active.remove(&self.transfer.id);
        for key in &self.keys {
            state.locks.remove(key);
        }
    }
}

fn prepare(
    h: &Host,
    job: &Transfer,
    selection: &Selection,
    name: &str,
    temporary: bool,
) -> Result<Value> {
    let Selection { asset, fields } = selection;
    let temp = h.work.join(name);
    let output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)?;
    let mut out = Download {
        file: output,
        hash: Sha256::new(),
    };
    copy(h, job, asset, &mut out)?;
    out.file.sync_data()?;
    drop(out.file);
    let hash = hex::encode(out.hash.finalize());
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
    file["relative"] = json!(download_path(&asset.key, &asset.ext));
    file["info"] = info;
    file["subs"] = json!([]);
    file["expires"] = if temporary {
        json!(now() + 48 * HOUR)
    } else {
        Value::Null
    };
    job.check(h)?;
    job.progress.lock().files += 1;
    Ok(json!({"key":asset.key, "name":name, "file":file, "sha256":hash}))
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
    let total = files
        .iter()
        .fold(0u64, |n, s| n.saturating_add(s.asset.size));
    let _space = reserve(h, total)?;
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
    };
    let folder = h.storage.join("downloads");
    fs::create_dir_all(&folder)?;
    require(
        !fs::symlink_metadata(&folder)?.is_symlink(),
        409,
        "Invalid downloads directory.",
    )?;
    let mut batch = staging::Batch::begin(h, files)?;
    let mut records = Vec::with_capacity(files.len());
    let mut imported = Vec::with_capacity(files.len());
    for (i, file) in files.iter().enumerate() {
        job.check(h)?;
        owner.authorize(kind)?;
        owner.check_start()?;
        records.push(prepare(h, job, file, batch.name(i), temporary)?);
    }
    job.check(h)?;
    owner.authorize(kind)?;
    batch.publish(&mut records)?;
    for record in &records {
        imported.push(registered(&folder, record).ok_or_else(|| Error::status(409))?);
    }
    job.check(h)?;
    owner.authorize(kind)?;
    {
        let mut state = h.source.state.lock();
        persist(h, &mut state, &records, retain, Some(&batch))?;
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

    fn episode_fixture() -> Result<(tempfile::TempDir, Context, Value)> {
        let dir = tempfile::tempdir()?;
        let media = dir.path().join("media");
        fs::create_dir(&media)?;
        let h = Host::open(
            json!({"media":media,"data":dir.path().join("data"),"code":"123456"}),
            0,
        )?;
        let folder = h.storage.join("downloads");
        fs::create_dir_all(&folder)?;
        for n in 1..=3 {
            let key = format!("tv/55/1/{n}/1080p");
            let name = format!("{}.mp4", random());
            let path = folder.join(&name);
            fs::write(&path, [n])?;
            let fingerprint = index::fingerprint(&fs::metadata(path)?);
            let record = json!({"name":name, "key":key, "sha256":digest([n]), "file":{
                "id":n, "type":"episode", "key":"tv-42", "fingerprint":fingerprint,
                "expires": now() + HOUR
            }});
            h.db.put("imports", 0, &key, &record)?;
        }
        // Exercise an existing server's cached copies, including their original IDs.
        init(&h)?;
        let files = h.index.files.read();
        let title = json!({"item":{"key":"tv-42"},"files":[files[&1],files[&2],files[&3]]});
        drop(files);
        let c = Context {
            p: h.profile(1).unwrap(),
            h,
            session: "phone".into(),
            device: "Phone".into(),
            method: "POST".into(),
            path: "/play".into(),
            input: Value::Null,
            query: Value::Null,
            body: Value::Null,
        };
        Ok((dir, c, title))
    }

    #[test]
    fn viewing_runs_end_on_series_change_inactivity_or_revocation() -> Result<()> {
        let (_dir, c, title) = episode_fixture()?;
        let first = &title["files"][0];
        let other = json!({"item":{"key":"tv-55"}});
        assert!(remember_episode(&c, first, &title));
        assert!(!remember_episode(&c, &Value::Null, &other));
        assert_eq!(keep_episodes(&c, &title).unwrap_err().status, 409);
        assert!(remember_episode(&c, first, &title));
        let viewer = (c.profile(), c.session.clone());
        let mut state = c.h.source.state.lock();
        state.viewed.get_mut(&viewer).unwrap().last -= 4 * HOUR + 1;
        drop(state);
        assert_eq!(keep_episodes(&c, &title).unwrap_err().status, 409);
        assert!(remember_episode(&c, first, &title));
        revoke(&c.h, Some(&c.session), None);
        assert_eq!(keep_episodes(&c, &title).unwrap_err().status, 409);
        touch(&c.h, first);
        let key = catalog::text(&first["importKey"]);
        assert!(id(&c.h.db.read("imports", 0, key)["file"]["expires"]) > now() + 47 * HOUR);
        c.h.close();
        Ok(())
    }

    #[test]
    fn restored_downloads_use_native_folder_rules_and_original_receipts() -> Result<()> {
        let (_dir, c, _) = episode_fixture()?;
        let key = "tv/55/1/1/1080p";
        let mut row = c.h.db.read("imports", 0, key);
        let original = if cfg!(windows) {
            "Downloads/tv/55/1/1/1080p.mp4"
        } else {
            r"Downloads\tv\55\1\1\1080p.mp4"
        };
        row["file"]["relative"] = json!(original);
        let file = registered(&c.h.storage, &row).unwrap();
        assert_eq!(file["editionPath"], original);
        assert!(index::allowed(
            &file,
            &json!({"folders":["Downloads"],"maturity":"all"})
        ));
        assert!(!index::allowed(
            &file,
            &json!({"folders":["Kids"],"maturity":"all"})
        ));
        c.h.close();
        Ok(())
    }

    #[test]
    fn upgrades_existing_downloads_and_verifies_older_backups_against_the_archive() -> Result<()> {
        let (_dir, c, title) = episode_fixture()?;
        let h = &c.h;
        let archive = h.storage.parent().unwrap().join("archive");
        let key = "tv/55/1/1/1080p";
        let source = archive.join(format!("{key}.mp4"));
        fs::create_dir_all(source.parent().unwrap())?;
        fs::write(&source, [1])?;
        assert!(h.source.archive.set(Archive::Disk(archive)).is_ok());
        let mut row = h.db.read("imports", 0, key);
        row.as_object_mut().unwrap().remove("sha256");
        row["file"]["bytes"] = json!(1);
        h.db.put("imports", 0, key, &row)?;
        init(h)?;
        for _ in 0..100 {
            if !h.db.read("imports", 0, key)["sha256"].is_null() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(h.db.read("imports", 0, key)["sha256"], digest([1]));
        row["file"]["fingerprint"] = json!("1:0:0");
        h.db.put("imports", 0, key, &row)?;
        fs::write(&source, [2])?;
        init(h)?;
        assert!(!stored(h, key));
        fs::write(&source, [1])?;
        init(h)?;
        assert!(stored(h, key));
        assert_eq!(
            h.db.read("imports", 0, key)["file"]["fingerprint"],
            title["files"][0]["fingerprint"]
        );
        assert_eq!(h.db.read("imports", 0, key)["sha256"], digest([1]));
        h.close();
        Ok(())
    }

    #[test]
    fn expired_or_replaced_copies_cannot_be_promoted() -> Result<()> {
        let (_dir, c, title) = episode_fixture()?;
        let first = &title["files"][0];
        let second = &title["files"][1];
        let key = catalog::text(&first["importKey"]);
        assert!(remember_episode(&c, first, &title));
        // Simulate cleanup at the next scan, without altering the process clock.
        let mut old = c.h.db.read("imports", 0, key);
        old["file"]["expires"] = json!(now() - 1);
        c.h.db.put("imports", 0, key, &old)?;
        init(&c.h)?;
        sweep(&c.h);
        assert!(!stored(&c.h, key));
        assert!(!Path::new(catalog::text(&first["full"])).exists());
        assert_eq!(keep_episodes(&c, &title).unwrap_err().status, 409);
        assert!(remember_episode(&c, second, &title));
        let replacement = catalog::text(&second["full"]);
        fs::write(replacement, "replacement")?;
        assert_eq!(keep_episodes(&c, &title).unwrap_err().status, 409);
        let key = catalog::text(&second["importKey"]);
        let mut state = c.h.source.state.lock();
        state.entries.get_mut(key).unwrap()["expires"] = json!(now() - 1);
        drop(state);
        sweep(&c.h);
        assert!(!stored(&c.h, key));
        assert_eq!(fs::read_to_string(replacement)?, "replacement");
        c.h.close();
        Ok(())
    }

    #[test]
    fn keeping_episodes_rolls_back_ignored_writes_and_allows_retry() -> Result<()> {
        let (_dir, c, title) = episode_fixture()?;
        let files = &title["files"];
        let mut other = c.clone();
        other.p["id"] = json!(2);
        assert!(remember_episode(&c, &files[0], &title));
        assert!(remember_episode(&other, &files[2], &title));
        assert!(remember_episode(&c, &files[1], &title));
        c.h.db.conn().execute_batch(
            "CREATE TRIGGER ignore_second BEFORE INSERT ON state
            WHEN NEW.area='imports' AND NEW.key='tv/55/1/2/1080p'
            BEGIN SELECT RAISE(IGNORE); END;",
        )?;
        assert_eq!(keep_episodes(&c, &title).unwrap_err().status, 500);
        let expiry = |n: i64| {
            let key = format!("tv/55/1/{n}/1080p");
            let value = c.h.db.read("imports", 0, &key)["file"]["expires"].clone();
            assert_eq!(value, c.h.source.state.lock().entries[&key]["expires"]);
            assert_eq!(value, c.h.index.files.read()[&n]["expires"]);
            value
        };
        assert!(expiry(1).is_i64() && expiry(2).is_i64());
        c.h.db.conn().execute_batch("DROP TRIGGER ignore_second;")?;
        keep_episodes(&c, &title)?;
        assert!(expiry(1).is_null() && expiry(2).is_null());
        assert!(expiry(3).is_i64());
        assert!(!remember_episode(&c, &files[0], &title));
        keep_episodes(&other, &title)?;
        assert!(expiry(3).is_null());
        c.h.close();
        Ok(())
    }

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
