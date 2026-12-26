//! Filesystem discovery and local metadata. Build snapshots away from the
//! request path, then publish them together. Probing and online matches never
//! hold an index or SQLite lock while waiting on an external process.
use crate::{digest, id, intros, json, metadata, Host, Result, Value};
use chrono::{DateTime, SecondsFormat, SubsecRound, Utc};
use parking_lot::{Mutex, RwLock};
use rusqlite::{params, OptionalExtension};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, Metadata},
    io::Read,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::SystemTime,
};

macro_rules! re {
    ($pattern:literal) => {{
        static RE: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($pattern).expect("valid media pattern"));
        &*RE
    }};
}
mod identity;
pub use identity::content_sample;

/// Comparison only. Keep native paths for disk access and folder permissions.
pub(crate) fn portable_path(path: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    path.replace('\\', "/").nfc().collect()
}

#[cfg(windows)]
pub use identity::windows_file_identity;
mod nfo;
mod parser;
mod probe;
pub use probe::probe;

#[derive(Default)]
pub struct Index {
    pub files: RwLock<BTreeMap<i64, Value>>,
    pub images: RwLock<HashMap<String, PathBuf>>,
    pub extras: RwLock<HashMap<PathBuf, Vec<Value>>>,
    pub legacy_keys: RwLock<HashMap<String, Vec<String>>>,
    pub(crate) generation: AtomicU64,
    scan_warnings: AtomicU64,
    missing_videos: RwLock<HashSet<i64>>,
    pub(crate) metadata: metadata::Cache,
    pub(crate) views: crate::library::Cache,
    pub(crate) shelf_lock: Mutex<()>,
    pub(crate) shelf_version: AtomicU64,
    scan_lock: Mutex<()>,
    analysis: Mutex<AnalysisQueue>,
    probing: [Mutex<()>; 16],
}

#[derive(Default)]
struct AnalysisQueue {
    running: bool,
    probing: bool,
    pending: Option<Analysis>,
}

struct Analysis {
    generation: u64,
    probes: Vec<i64>,
    restore_intros: bool,
}

impl Index {
    pub(crate) fn analyzing(&self) -> bool {
        let work = self.analysis.lock();
        work.probing || work.pending.as_ref().is_some_and(|p| !p.probes.is_empty())
    }
    pub(crate) fn warnings(&self) -> u64 {
        self.scan_warnings.load(Ordering::Acquire)
    }
    pub(crate) fn unavailable(&self, id: i64) -> bool {
        self.missing_videos.read().contains(&id)
    }
    pub(crate) fn incomplete(&self) -> bool {
        !self.missing_videos.read().is_empty()
    }
    pub fn get(&self, file_id: i64) -> Option<Value> {
        self.files.read().get(&file_id).cloned()
    }
    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }
}

pub fn file_id(h: &Host, path: &str) -> Result<i64> {
    file_id_at(&h.db.conn(), path)
}

pub(crate) fn file_id_at(db: &rusqlite::Connection, path: &str) -> Result<i64> {
    if let Some(id) = db
        .query_row("SELECT id FROM files WHERE path=?1", [path], |row| {
            row.get(0)
        })
        .optional()?
    {
        return Ok(id);
    }
    db.execute("INSERT OR IGNORE INTO files(path) VALUES(?1)", [path])?;
    Ok(
        db.query_row("SELECT id FROM files WHERE path=?1", [path], |row| {
            row.get(0)
        })?,
    )
}

// Preserve the original Stats.size:mtimeMs:ctimeMs key including fractional
// milliseconds. Rounding to whole milliseconds invalidates every old probe.
pub fn fingerprint(meta: &Metadata) -> String {
    #[cfg(unix)]
    let (modified, changed) = {
        use std::os::unix::fs::MetadataExt;
        let ms = |s: i64, ns: i64| s as f64 * 1000. + ns as f64 / 1_000_000.;
        (
            ms(meta.mtime(), meta.mtime_nsec()),
            ms(meta.ctime(), meta.ctime_nsec()),
        )
    };
    #[cfg(not(unix))]
    let (modified, changed) = {
        let ms = |t: std::io::Result<SystemTime>| {
            t.ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as f64 * 1000. + d.subsec_nanos() as f64 / 1_000_000.)
                .unwrap_or(0.)
        };
        (ms(meta.modified()), ms(meta.created()))
    };
    format!("{}:{modified}:{changed}", meta.len())
}

pub fn current_file(path: impl AsRef<Path>, expected: Option<&str>) -> bool {
    let path = path.as_ref();
    let Ok(real) = path.canonicalize() else {
        return false;
    };
    if real != path {
        return false;
    }
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    meta.is_file() && expected.is_none_or(|s| s.is_empty() || s == fingerprint(&meta))
}

// User edits and saved copies belong to the bytes that were indexed. Keep the
// original stamp for them, never for opening a file or validating a live stream.
pub(crate) fn edition(file: &Value) -> &str {
    file["edition"]
        .as_str()
        .unwrap_or_else(|| text(&file["fingerprint"]))
}

pub fn local_text(path: impl AsRef<Path>, max: u64) -> Option<String> {
    let path = path.as_ref();
    if !current_file(path, None) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() > max {
        return None;
    }
    let mut data = Vec::new();
    file.take(max.saturating_add(1))
        .read_to_end(&mut data)
        .ok()?;
    (data.len() as u64 <= max).then(|| String::from_utf8_lossy(&data).into_owned())
}

pub fn allowed(f: &Value, p: &Value) -> bool {
    if f.is_null() {
        return false;
    }
    if let Some(folders) = p["folders"].as_array() {
        let Some((dir, _)) = f["relative"]
            .as_str()
            .and_then(|s| s.split_once(std::path::MAIN_SEPARATOR))
        else {
            return false;
        };
        if !folders.iter().any(|s| s == dir) {
            return false;
        }
    }
    if f["type"] == "track" || p["maturity"] == "all" {
        return true;
    }
    match f["local"]["certification"]
        .as_str()
        .or_else(|| f["certification"].as_str())
    {
        Some("G" | "TV-Y" | "TV-Y7" | "TV-Y7-FV" | "TV-G" | "PG" | "TV-PG") => true,
        Some("PG-13" | "TV-14") => p["maturity"] == "teen",
        _ => false,
    }
}

pub fn load_info(h: &Host, f: &mut Value) -> Result<()> {
    if !f["info"].is_null() || h.stopped() {
        return Ok(());
    }
    let file_id = id(&f["id"]);
    let _guard = h.index.probing[file_id as usize % h.index.probing.len()].lock();
    let generation = h.index.generation();
    if let Some(current) = h.index.get(file_id) {
        if current["fingerprint"] != f["fingerprint"] {
            return Ok(());
        }
        if !current["info"].is_null() {
            f["info"] = current["info"].clone();
            return Ok(());
        }
    }
    let stopped = || h.stopped() || h.index.generation() != generation;
    let Ok(info) = probe::probe_until(f, stopped) else {
        return Ok(());
    };
    if info.is_null() || stopped() {
        return Ok(());
    }
    let Some(stamp) = f["fingerprint"].as_str() else {
        f["info"] = info;
        return Ok(());
    };
    if !current_file(f["full"].as_str().unwrap_or(""), Some(stamp)) {
        return Ok(());
    }
    let key = format!("v2:{stamp}");
    if h.index
        .get(file_id)
        .is_some_and(|file| file["fingerprint"] == f["fingerprint"])
    {
        h.db.conn().execute(
            "INSERT OR REPLACE INTO media_info(id,fingerprint,value) VALUES(?1,?2,?3)",
            params![file_id, key, info.to_string()],
        )?;
        if let Some(file) = h
            .index
            .files
            .write()
            .get_mut(&file_id)
            .filter(|file| file["fingerprint"] == f["fingerprint"])
        {
            file["info"] = info.clone();
            h.index.views.invalidate();
        }
    }
    f["info"] = info;
    Ok(())
}

fn video(name: &str) -> bool {
    re!(r"(?i)\.(mp4|m4v|mkv|avi|mov|webm|ts|mpg|mpeg|m2ts|wmv|flv|ogv)$").is_match(name)
}
fn music(name: &str) -> bool {
    re!(r"(?i)\.(mp3|flac|aac|m4a|m4b|alac|wav|ogg|opus|aiff?|wma|oga)$").is_match(name)
}
fn bonus(name: &str) -> bool {
    re!(r"(?i)^(extras|featurettes|deleted scenes|bonus|trailers|shorts|behind the scenes|interviews)$").is_match(name)
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
#[derive(Default)]
struct Unavailable {
    paths: HashSet<PathBuf>,
    videos: HashSet<i64>,
}

impl Unavailable {
    fn skip(&mut self, path: &Path) {
        if self.paths.insert(path.to_path_buf()) && self.paths.len() <= 10 {
            eprintln!("Skipping inaccessible media path: {}", path.display());
        }
    }
    fn contains(&self, path: &Path) -> bool {
        !self.paths.is_empty() && path.ancestors().any(|p| self.paths.contains(p))
    }
}

fn files_in(dir: &Path, unavailable: &mut Unavailable) -> Vec<(String, PathBuf, bool)> {
    let mut files = vec![];
    if dir.canonicalize().as_deref().ok() != Some(dir) {
        unavailable.skip(dir);
        return files;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        unavailable.skip(dir);
        return files;
    };
    for entry in entries {
        let Ok(e) = entry else {
            unavailable.skip(dir);
            continue;
        };
        let Ok(ty) = e.file_type() else {
            unavailable.skip(&e.path());
            continue;
        };
        let Ok(name) = e.file_name().into_string() else {
            continue;
        };
        if name.starts_with('.') || !(ty.is_file() || ty.is_dir()) {
            continue;
        }
        files.push((name, e.path(), ty.is_dir()))
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    files
}
type Names = BTreeMap<String, PathBuf>;
fn find<'a>(names: &'a Names, stem: &str, ext: &str) -> Option<&'a PathBuf> {
    names.get(&format!("{stem}{ext}").to_lowercase())
}

#[derive(Default)]
struct Snapshot {
    unavailable: Unavailable,
    pending: Vec<Value>,
    files: BTreeMap<i64, Value>,
    extras: HashMap<PathBuf, Vec<Value>>,
    images: HashMap<String, PathBuf>,
    legacy: HashMap<String, Vec<String>>,
    parsed: HashMap<PathBuf, Value>,
    legacy_max: i64,
    art_key: String,
}

impl Snapshot {
    fn art(&mut self, names: &Names, stems: &[&str]) -> Option<Value> {
        for s in stems {
            for ext in [".jpg", ".jpeg", ".png", ".webp"] {
                if let Some(path) = find(names, s, ext) {
                    let name = digest(format!("{}{}", self.art_key, path.display())) + ext;
                    self.images.insert(name.clone(), path.clone());
                    return Some(json!(format!("/art/{name}")));
                }
            }
        }
        None
    }
    fn parse(&mut self, path: Option<&PathBuf>) -> Value {
        let Some(path) = path else { return json!({}) };
        self.parsed
            .entry(path.clone())
            .or_insert_with(|| {
                local_text(path, 1024 * 1024)
                    .and_then(|s| nfo::parse(&s))
                    .unwrap_or_else(|| json!({}))
            })
            .clone()
    }

    fn remember_legacy(&mut self, h: &Host, f: &Value) -> Result<()> {
        let file = id(&f["id"]);
        let relative = Path::new(text(&f["relative"]));
        let stem = relative.file_stem().unwrap_or_default().to_string_lossy();
        let root = relative
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .and_then(|_| relative.iter().next())
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let group = identity::series_path(f).unwrap();
        let key = text(&f["key"]);
        let parent = relative
            .parent()
            .and_then(Path::file_name)
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        let title = parser::legacy_title(&stem, parent);
        let old = title.as_ref().map_or_else(
            || format!("movie:{file}"),
            |name| format!("tv:{root}:{name}"),
        );
        if format!("/{old}") != group {
            let prior: Option<i64> =
                h.db.conn()
                    .query_row(
                        "SELECT id FROM files WHERE path=?1",
                        [format!("/{old}")],
                        |r| r.get(0),
                    )
                    .optional()?;
            if let Some(previous) = prior.filter(|id| *id <= self.legacy_max) {
                let (before, after) = if title.is_some() {
                    (format!("tv-{previous}"), key.to_owned())
                } else {
                    (format!("movie-{file}"), format!("episode-{file}"))
                };
                let aliases = self.legacy.entry(before).or_default();
                if !aliases.contains(&after) {
                    aliases.push(after)
                }
            }
        }
        Ok(())
    }

    fn walk(&mut self, h: &Host, dir: &Path, inherited: Option<&Value>) -> Result<()> {
        if h.stopped() {
            return Ok(());
        }
        let listing = files_in(dir, &mut self.unavailable);
        let names: Names = listing
            .iter()
            .filter(|(_, _, is_dir)| !*is_dir)
            .map(|(n, p, _)| (n.to_lowercase(), p.clone()))
            .collect();
        let mut series = inherited.cloned().unwrap_or_else(|| json!({}));
        let show = self.parse(find(&names, "tvshow", ".nfo"));
        if let Some(fields) = show.as_object() {
            series.as_object_mut().unwrap().extend(fields.clone());
        }
        let mut defaults = json!({});
        for (field, keys) in [
            ("poster", ["poster", "folder"]),
            ("backdrop", ["fanart", "backdrop"]),
            ("logo", ["clearlogo", "logo"]),
        ] {
            if let Some(url) = self.art(&names, &keys) {
                series[field] = url.clone();
                defaults[field] = url;
            }
        }
        for (name, path, is_dir) in listing {
            if h.stopped() {
                return Ok(());
            }
            if is_dir {
                if bonus(&name) {
                    let extras = self.extras.entry(dir.into()).or_default();
                    for (n, p, is_dir) in files_in(&path, &mut self.unavailable) {
                        if !is_dir && video(&n) {
                            let label = p
                                .file_stem()
                                .unwrap_or_default()
                                .to_string_lossy()
                                .replace(['.', '_'], " ");
                            extras.push(json!({"full":p,"id":digest(p.to_string_lossy().as_bytes()),"label":label,"optimized":false}));
                        }
                    }
                } else {
                    let season = re!(r"(?i)^(?:season[ ._-]*\d+|s\d+|specials)$").is_match(&name);
                    self.walk(h, &path, season.then_some(&series))?;
                }
                continue;
            }
            if !(music(&name) || video(&name)) {
                continue;
            }
            let Ok(stats) = path.symlink_metadata() else {
                self.unavailable.skip(&path);
                continue;
            };
            if !stats.is_file() || stats.len() == 0 {
                continue;
            }
            let Ok(relative) = path.strip_prefix(&h.root) else {
                continue;
            };
            let stamp = fingerprint(&stats);
            // Node's fs.Stats.mtime rounds sub-millisecond values to the nearest millisecond.
            let added = DateTime::<Utc>::from(stats.modified().unwrap_or(SystemTime::UNIX_EPOCH))
                .round_subsecs(3)
                .to_rfc3339_opts(SecondsFormat::Millis, true);
            let mut f = json!({"full":path,"relative":relative,"fingerprint":stamp,"info":null,"bytes":stats.len(),"added":added});
            let stem = path.file_stem().unwrap_or_default().to_string_lossy();
            if music(&name) {
                f["type"] = json!("track");
                if let Some(cover) = self.art(&names, &[&stem, "cover", "folder", "front", "album"])
                {
                    f["cover"] = cover
                }
                if let Some(lyrics) =
                    find(&names, &stem, ".lrc").or_else(|| find(&names, &stem, ".txt"))
                {
                    f["lyrics"] = json!(lyrics)
                }
                self.pending.push(f);
                continue;
            }
            let mut parsed = parser::parse(relative);
            let ep = parsed.season.is_some();
            if parsed.title.is_empty() {
                parsed.title = series["title"].as_str().unwrap_or(&stem).to_owned()
            }
            let nfo = self.parse(find(&names, &stem, ".nfo").or_else(|| {
                if ep {
                    None
                } else {
                    find(&names, "movie", ".nfo")
                }
            }));
            let mut local = if ep { series.clone() } else { nfo.clone() };
            let prefix = if ep { &parsed.title } else { &*stem };
            let mut posters = vec![format!("{prefix}-poster")];
            if !ep {
                posters.push(stem.to_string())
            }
            for (field, keys) in [
                ("poster", posters),
                (
                    "backdrop",
                    vec![format!("{prefix}-fanart"), format!("{prefix}-backdrop")],
                ),
                (
                    "logo",
                    vec![format!("{prefix}-clearlogo"), format!("{prefix}-logo")],
                ),
            ] {
                if let Some(url) =
                    self.art(&names, &keys.iter().map(String::as_str).collect::<Vec<_>>())
                {
                    local[field] = url
                } else if !ep && !defaults[field].is_null() {
                    local[field] = defaults[field].clone()
                }
            }
            let mut label = parsed.title.clone();
            f["title"] = json!(parsed.title);
            f["year"] = json!(parsed.year);
            f["season"] = json!(parsed.season);
            f["episode"] = json!(parsed.episodes.first());
            f["type"] = json!(if ep { "episode" } else { "movie" });
            if let Some(n) = parsed.season {
                let name = nfo["title"].as_str().unwrap_or(&parsed.suffix);
                let mut data = nfo.clone();
                if let Some(still) = self.art(
                    &names,
                    &[&format!("{stem}-thumb"), &format!("{stem}-still"), &stem],
                ) {
                    data["still"] = still
                }
                label += &format!(" · S{n} E{}", parsed.episodes[0]);
                if !name.is_empty() {
                    label += " · ";
                    label += name
                }
                f["episodeName"] = json!(name);
                f["episodeData"] = data;
                if parsed.episodes.len() > 1 {
                    f["combined"] = json!(parsed.episodes)
                }
                if let Some(date) = parsed.date {
                    f["airDate"] = json!(date)
                }
            }
            f["local"] = local;
            f["label"] = json!(label);
            f["subs"] = Value::Array(sidecars(&names, &stem));
            self.pending.push(f);
        }
        Ok(())
    }
}

fn sidecars(names: &Names, stem: &str) -> Vec<Value> {
    let prefix = stem.to_lowercase() + ".";
    let mut subs = Vec::new();
    for (key, path) in names
        .range(prefix.clone()..)
        .take_while(|(k, _)| k.starts_with(&prefix))
    {
        if !re!(r"\.(srt|ass|ssa|vtt|sub)$").is_match(key) {
            continue;
        }
        let parts = key[prefix.len()..].rsplit_once('.').map_or("", |(p, _)| p);
        let lang = parts
            .split('.')
            .find(|s| *s != "sdh" && re!(r"^[a-z]{2,3}(-[a-z]{2})?$").is_match(s))
            .unwrap_or("und");
        subs.push(
            json!({"file":path,"lang":lang,"forced":parts.split('.').any(|p|p=="forced"),
            "codec":path.extension().unwrap_or_default().to_string_lossy().to_ascii_lowercase()}),
        );
    }
    subs
}

/// Index an offline import with the same parser and ID assignment used by
/// a normal scan, without starting network lookups, probes or other workers.
pub(crate) fn inventory(h: &Host) -> Result<Vec<Value>> {
    let mut snap = Snapshot::default();
    snap.walk(h, &h.root, None)?;
    identity::assign(h, &mut snap.pending, &mut snap.unavailable)?;
    if !snap.unavailable.paths.is_empty() {
        return Err(crate::Error::bad(
            "Some media paths are unavailable. Reconnect them before importing.",
        ));
    }
    h.db.put("oldFileIds", 0, "", &json!(0))?;
    Ok(snap.pending)
}

pub fn scan(h: &Host) -> Result<()> {
    let _scan = h.index.scan_lock.lock();
    let mut legacy_max = h.db.read("oldFileIds", 0, "").as_i64();
    if legacy_max.is_none() {
        let last: i64 =
            h.db.conn()
                .query_row("SELECT COALESCE(MAX(id),0) FROM files", [], |r| r.get(0))?;
        h.db.put("oldFileIds", 0, "", &json!(last))?;
        legacy_max = Some(last);
    }
    let mut snap = Snapshot {
        legacy_max: legacy_max.unwrap_or_default(),
        art_key: text(&h.db.read("key", 0, "")).to_string(),
        ..Snapshot::default()
    };
    snap.walk(h, &h.root, None)?;
    if h.stopped() {
        return Ok(());
    }
    // On Unix an unmounted share can leave an accessible but empty mount
    // point behind. Distinguish it from deleting the contents of the same
    // directory. Never create a marker on someone's media drive.
    #[cfg(unix)]
    if let Ok(meta) = fs::metadata(&h.root) {
        use std::os::unix::fs::MetadataExt;
        let root = json!([h.root, meta.dev(), meta.ino()]);
        let previous = h.db.read("mountedRoot", 0, "");
        if previous != root {
            if !snap.pending.is_empty() {
                h.db.put("mountedRoot", 0, "", &root)?;
            } else if previous[0] == json!(h.root) {
                snap.unavailable.skip(&h.root);
            }
        }
    }
    identity::assign(h, &mut snap.pending, &mut snap.unavailable)?;
    for mut f in std::mem::take(&mut snap.pending) {
        let file = id(&f["id"]);
        if file == 0 {
            continue;
        }
        if f["type"] == "episode" && file <= snap.legacy_max {
            snap.remember_legacy(h, &f)?;
        }
        if let Some(cert) = metadata::snapshot(h).get(&f).get("certification") {
            f["certification"] = cert.clone();
        }
        snap.files.insert(file, f);
    }
    if h.stopped() {
        return Ok(());
    }
    let generation = h.index.generation.fetch_add(1, Ordering::AcqRel) + 1;
    intros::reset(h, &mut snap.files)?;
    // Do not invalidate cached probes when part of a mount disappeared. A
    // later complete scan can safely prune genuinely deleted files.
    let warnings = snap.unavailable.paths.len() as u64;
    if warnings == 0 {
        let db = h.db.conn();
        let mut query = db.prepare("SELECT id FROM media_info")?;
        let missing = query
            .query_map([], |row| row.get::<_, i64>(0))?
            .filter_map(|r| r.ok())
            .filter(|id| !snap.files.contains_key(id))
            .collect::<Vec<_>>();
        for id in missing {
            db.execute("DELETE FROM media_info WHERE id=?1", [id])?;
        }
    }
    let todo: Vec<i64> = snap
        .files
        .iter()
        .filter_map(|(&id, f)| f["info"].is_null().then_some(id))
        .collect();
    {
        let mut files = h.index.files.write();
        *h.index.extras.write() = snap.extras;
        *h.index.images.write() = snap.images;
        *h.index.legacy_keys.write() = snap.legacy;
        *h.index.missing_videos.write() = snap.unavailable.videos;
        h.index.scan_warnings.store(warnings, Ordering::Release);
        *files = snap.files;
        h.index.views.invalidate();
    }
    queue_analysis(h, generation, Some(todo))?;
    metadata::scan(h, generation);
    Ok(())
}

/// Enabling detection reuses the published snapshot. It never walks media
/// folders, refreshes online metadata or probes unrelated files.
pub(crate) fn enable_intros(h: &Host) -> Result<()> {
    queue_analysis(h, h.index.generation(), None)
}

fn queue_analysis(h: &Host, generation: u64, probes: Option<Vec<i64>>) -> Result<()> {
    let mut queue = h.index.analysis.lock();
    if h.stopped() || generation != h.index.generation() {
        return Ok(());
    }
    if queue
        .pending
        .as_ref()
        .is_some_and(|p| p.generation != generation)
    {
        queue.pending = None;
    }
    let pending = queue.pending.get_or_insert_with(|| Analysis {
        generation,
        probes: Vec::new(),
        restore_intros: false,
    });
    if let Some(ids) = probes {
        pending.probes = ids;
    } else {
        pending.restore_intros = true;
    }
    if !queue.running {
        let host = h.clone();
        std::thread::Builder::new()
            .name("media-analysis".into())
            .spawn(move || run_analysis(&host))?;
        queue.running = true;
    }
    Ok(())
}

fn run_analysis(h: &Host) {
    loop {
        // A setting may change between generation rollover and publication.
        // Only the worker waits for that snapshot, never the owner's request.
        let snapshot = h.index.scan_lock.lock();
        let mut queue = h.index.analysis.lock();
        let Some(work) = queue.pending.take() else {
            queue.running = false;
            return;
        };
        let probing = !work.probes.is_empty();
        queue.probing = probing;
        drop(queue);
        drop(snapshot);
        let current = || !h.stopped() && work.generation == h.index.generation();
        for id in work.probes {
            if !current() {
                break;
            }
            if let Some(mut f) = h.index.get(id) {
                let _ = load_info(h, &mut f);
            }
        }
        if probing {
            // Browsers poll with a revision. Publish once per completed
            // batch, before the (potentially lengthy) intro analysis.
            if current() {
                h.changed();
            }
            h.index.analysis.lock().probing = false;
        }
        if current() {
            let _ = intros::analyze(h, work.generation, work.restore_intros);
        }
    }
}
