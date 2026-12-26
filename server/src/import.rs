//! One-way transfer from a portable desktop export into a new standalone
//! library. Never run the desktop schema as a server or modify the source.
use crate::{
    api, auth, desktop::rows, id, index, json, library::text, require, Error, Host, Result, Store,
    Value,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

mod mapping;
mod records;

const FRESH: &str =
    "Import needs a new, empty TF_DATA folder. The existing server was left untouched.";
const EXPORT: &str = "Choose a TruongFlix desktop backup exported from Settings (format 1 or 2).";

struct Backup {
    db: Connection,
    tables: HashSet<String>,
}

impl Backup {
    fn read(path: &Path) -> Result<Self> {
        let meta = path.metadata().map_err(|_| Error::bad(EXPORT))?;
        require(
            meta.is_file() && (1..=512 * 1024 * 1024).contains(&meta.len()),
            400,
            EXPORT,
        )?;
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN;")?;
        let number = |sql| db.query_row(sql, [], |r| r.get::<_, i64>(0));
        require(
            number("PRAGMA application_id").ok() == Some(0x5452_4658)
                && matches!(number("PRAGMA user_version"), Ok(1 | 2)),
            400,
            EXPORT,
        )?;
        let integrity: String = db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
        require(integrity == "ok", 400, "The desktop backup is damaged.")?;
        let tables = db
            .prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table'")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<HashSet<String>>>()?;
        for name in [
            "profiles",
            "settings",
            "movies",
            "episodes",
            "tv_series",
            "profile_state",
            "watch_log",
        ] {
            require(tables.contains(name), 400, EXPORT)?;
        }
        Ok(Self { db, tables })
    }
    fn roots(&self, setting: &str) -> Result<Vec<String>> {
        let value: Option<String> = self
            .db
            .query_row("SELECT value FROM settings WHERE key=?", [setting], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(serde_json::from_str(value.as_deref().unwrap_or("[]"))?)
    }
}

#[derive(Default)]
struct Report {
    profiles: usize,
    matched: usize,
    skipped: usize,
    positions: usize,
    saved: usize,
    history: usize,
    collections: usize,
    playlists: usize,
    favourites: usize,
    plays: usize,
}

impl std::fmt::Display for Report {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = |n, singular, plural| format!("{n} {}", if n == 1 { singular } else { plural });
        let items = [
            count(self.profiles, "profile", "profiles"),
            count(self.matched, "matched file", "matched files"),
            count(self.skipped, "skipped file", "skipped files"),
            count(self.positions, "playback record", "playback records"),
            count(self.saved, "My List entry", "My List entries"),
            count(self.history, "history entry", "history entries"),
            count(self.collections, "collection", "collections"),
            count(self.playlists, "playlist", "playlists"),
            count(self.favourites, "favourite song", "favourite songs"),
            count(self.plays, "song play", "song plays"),
        ];
        write!(f, "{}.", items.join(", "))
    }
}

fn profiles(h: &Host, src: &Backup, map: &mapping::Files) -> Result<HashMap<i64, Value>> {
    let config = h.profiles();
    require(
        config.len() == 1 && config[0]["role"] == "admin" && config[0]["folders"].is_null(),
        400,
        "Start with one unrestricted owner profile. The import creates the other profiles.",
    )?;
    let mut people = rows(&src.db, "SELECT * FROM profiles ORDER BY id LIMIT 7", [])?;
    require(
        (1..=6).contains(&people.len()),
        400,
        "A desktop backup must have one to six profiles.",
    )?;
    let owner = people
        .iter()
        .position(|p| p["role"] == "admin" && p["maturity"] == "all")
        .or_else(|| {
            people.iter().position(|p| {
                p["role"].is_null() && p["maturity"] == "all" && !text(&p["pin"]).is_empty()
            })
        })
        .or_else(|| {
            people
                .iter()
                .position(|p| p["role"].is_null() && p["maturity"] == "all")
        })
        .ok_or_else(|| {
            Error::bad("Set an unrestricted owner in the desktop app before exporting.")
        })?;
    people.swap(0, owner);
    let mut mapped = HashMap::new();
    for (position, person) in people.iter().enumerate() {
        let old = id(&person["id"]);
        let admin = position == 0;
        let mut target = if admin {
            config[0].clone()
        } else {
            json!({"id":1000+position, "role":"user", "daily_limit":0, "bedtime":"", "wake_time":"07:00","download_mask":7})
        };
        require(
            old > 0
                && !mapped.contains_key(&old)
                && !text(&person["name"]).trim().is_empty()
                && matches!(text(&person["maturity"]), "all" | "kids" | "teen")
                && (person["pin"].is_null() || person["pin"].is_string())
                && (person["video_access"].is_null() || person["video_access"].is_string()),
            400,
            EXPORT,
        )?;
        for field in [
            "name",
            "color",
            "maturity",
            "created_at",
            "daily_limit",
            "bedtime",
            "wake_time",
            "download_mask",
        ] {
            if !person[field].is_null() {
                target[field] = person[field].clone();
            }
        }
        if !admin || text(&target["pin"]).is_empty() {
            target["pin"] = json!(auth::imported_pin(text(&person["pin"]))?);
        }
        if !admin && !text(&person["video_access"]).is_empty() {
            let roots: Vec<String> = serde_json::from_str(text(&person["video_access"]))?;
            target["folders"] = json!(map.allowed_folders(&roots)?);
        }
        mapped.insert(old, target);
    }
    Ok(mapped)
}

fn convert(src: &Backup, options: Value, dir: &Path) -> Result<Report> {
    let mut options = options;
    options["data"] = json!(dir);
    let h = Host::prepare(options, 0)?;
    let inventory = index::inventory(&h)?;
    let files = mapping::Files::match_all(src, &inventory)?;
    let people = profiles(&h, src, &files)?;
    let mut report = Report {
        profiles: people.len(),
        matched: files.count,
        skipped: files.skipped,
        ..Report::default()
    };
    h.db.transaction(|db| {
        for (old, p) in people {
            let pid = id(&p["id"]);
            if pid == 1 {
                Store::put_at(db, "profile", pid, "", &p)?
            } else {
                Store::put_at(db, "viewer", 0, pid, &p)?
            }
            records::transfer(db, src, &files, old, &p, &mut report)?;
        }
        Ok(())
    })?;
    // Move one complete database, never live WAL sidecars.
    let db = h.db.conn();
    let mode: String = db.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))?;
    let integrity: String = db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
    require(
        mode == "delete" && integrity == "ok",
        500,
        "Could not verify the imported server data.",
    )?;
    Ok(report)
}

/// Use a private staging directory on the same volume. No listener or
/// background task starts, even during a real import. A preview never opens
/// or creates the target folder.
pub fn import_desktop(config: Option<&Path>, path: &Path, preview: bool) -> Result<String> {
    let src = Backup::read(path)?;
    let options = api::env_options(config)?;
    let media = Path::new(options["media"].as_str().unwrap_or("/media"))
        .canonicalize()
        .map_err(|_| Error::bad("Choose an accessible TF_MEDIA first."))?;
    if preview {
        let dir = tempfile::tempdir()?;
        let report = convert(&src, options, dir.path())?;
        return Ok(format!(
            "Preview only. {report} No server data was changed."
        ));
    }
    let data = Path::new(options["data"].as_str().unwrap_or("/data"));
    fs::create_dir_all(data)?;
    let data = data.canonicalize()?;
    require(
        !data.starts_with(&media),
        400,
        "Keep the data directory outside media.",
    )?;
    let _lease = Host::lease(&data)?;
    for entry in fs::read_dir(&data)? {
        let name = entry?.file_name();
        require(name == "server.lock" || name == ".DS_Store", 409, FRESH)?;
    }
    let dir = tempfile::tempdir_in(&data)?;
    let report = convert(&src, options, dir.path())?;
    require(
        report.matched > 0,
        400,
        "No media matched. Check TF_MEDIA and the folder names, then try --dry-run.",
    )?;
    tempfile::TempPath::try_from_path(dir.path().join("server.sqlite"))?
        .persist_noclobber(data.join("server.sqlite"))
        .map_err(|_| Error::bad(FRESH))?;
    Ok(format!(
        "Imported {report} Start TruongFlix Server with the same settings."
    ))
}
