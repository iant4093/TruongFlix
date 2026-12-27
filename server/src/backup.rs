//! Standalone library snapshots. Copy the live SQLite view, never the database
//! file without its WAL. Restores run under the same exclusive lease as hosting.
use crate::*;
use rusqlite::{params, Connection, OpenFlags};
use std::{
    collections::BTreeSet,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::Ordering,
};
use tempfile::NamedTempFile;

const TABLES: [&str; 8] = [
    "files",
    "media_identity",
    "media_editions",
    "progress",
    "preferences",
    "media_info",
    "state",
    "history",
];
const ID: i64 = 0x54465342; // TFSB
const MAX_FILE: u64 = 20 * 1024 * 1024;
const TRANSIENT: &str =
    "DELETE FROM state WHERE area IN ('devices','workspace','pendingImports','scheduledBackup')";
const INVALID: &str = "Choose a valid TruongFlix server backup.";

fn valid(folder: &str, name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty()
        && stem.len() <= 128
        && stem.bytes().all(|b| b.is_ascii_hexdigit())
        && match folder {
            "subtitles" => ext == "srt",
            "covers" => stem.len() == 40 && matches!(ext, "png" | "jpg" | "webp"),
            _ => false,
        }
}

fn sidecars(db: &Connection) -> Result<BTreeSet<(&'static str, String)>> {
    let mut names = BTreeSet::new();
    let mut query =
        db.prepare("SELECT area,value FROM state WHERE area IN ('playlist','subtitles')")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let v: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
        if row.get::<_, String>(0)? == "playlist" {
            if let Some(name) = v["cover"].as_str().filter(|s| valid("covers", s)) {
                names.insert(("covers", name.to_owned()));
            }
        } else {
            for s in v.as_array().into_iter().flatten() {
                if let Some(name) = s["name"].as_str().filter(|s| valid("subtitles", s)) {
                    names.insert(("subtitles", name.to_owned()));
                }
            }
        }
    }
    Ok(names)
}

fn space(folder: &Path, bytes: u64, options: &Value) -> Result<()> {
    let reserve = options["reserveBytes"]
        .as_u64()
        .unwrap_or(512 * 1024 * 1024);
    require(
        fs2::available_space(folder)?.saturating_sub(reserve) > bytes,
        409,
        "Not enough free space for a backup or restore.",
    )
}

fn read_local(data: &Path, folder: &str, name: &str) -> Result<Vec<u8>> {
    let dir = data.join(folder);
    let path = dir.join(name);
    require(
        dir.symlink_metadata()?.is_dir() && path.symlink_metadata()?.is_file(),
        400,
        INVALID,
    )?;
    let mut bytes = vec![];
    fs::File::open(path)?
        .take(MAX_FILE + 1)
        .read_to_end(&mut bytes)?;
    require(
        !bytes.is_empty() && bytes.len() as u64 <= MAX_FILE,
        400,
        INVALID,
    )?;
    Ok(bytes)
}

fn read_only(path: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000;")?;
    Ok(db)
}

fn snapshot(data: &Path, dest: &Path, options: &Value, scheduled: bool) -> Result<usize> {
    let folder = dest
        .parent()
        .ok_or_else(|| Error::bad("Choose a backup folder."))?;
    require(
        !dest.try_exists()?,
        409,
        "Choose a new file for this backup.",
    )?;
    let source = read_only(&data.join("server.sqlite"))?;
    let size: i64 = source.query_row(
        "SELECT page_count * page_size FROM pragma_page_count,pragma_page_size",
        [],
        |r| r.get(0),
    )?;
    space(folder, size as u64 + 1024 * 1024, options)?;
    let temp = NamedTempFile::new_in(folder)?;
    source.execute("VACUUM INTO ?1", [temp.path().to_string_lossy()])?;
    drop(source);
    let mut db = Connection::open(temp.path())?;
    db.execute_batch(
        "PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA user_version=1;",
    )?;
    db.pragma_update(None, "application_id", ID)?;
    let tx = db.transaction()?;
    tx.execute(TRANSIENT, [])?;
    tx.execute_batch(
        "CREATE TABLE backup_files(folder TEXT,name TEXT,data BLOB,PRIMARY KEY(folder,name));",
    )?;
    let mut omitted = 0;
    for (folder_name, name) in sidecars(&tx)? {
        let Ok(bytes) = read_local(data, folder_name, &name) else {
            omitted += 1;
            continue;
        };
        space(folder, bytes.len() as u64 + 64 * 1024, options)?;
        tx.execute(
            "INSERT INTO backup_files VALUES(?,?,?)",
            params![folder_name, name, bytes],
        )?;
    }
    tx.execute_batch("CREATE TABLE backup_info(omitted INTEGER NOT NULL)")?;
    tx.execute("INSERT INTO backup_info VALUES(?)", [omitted as i64])?;
    tx.commit()?;
    verify(&db)?;
    drop(db);
    temp.as_file().sync_all()?;
    if scheduled {
        retention::publish(data, dest, omitted > 0, temp)?;
    } else {
        temp.persist_noclobber(dest)
            .map_err(|e| Error::from(e.error))?;
    }
    Ok(omitted)
}

fn verify(db: &Connection) -> Result<usize> {
    let id: i64 = db.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    require(id == ID && version == 1, 400, INVALID)?;
    let check: String = db.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    require(check == "ok", 400, INVALID)?;
    for table in TABLES.into_iter().chain(["backup_files", "backup_info"]) {
        let real:bool = db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_list WHERE schema='main' AND name=? AND type='table')", [table],|r|r.get(0))?;
        require(real, 400, INVALID)?;
    }
    let mut names = sidecars(db)?;
    let mut stmt = db.prepare("SELECT folder,name,length(data) FROM backup_files")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let (folder, name, size): (String, String, i64) = (row.get(0)?, row.get(1)?, row.get(2)?);
        require(
            valid(&folder, &name)
                && names.remove(&(
                    if folder == "covers" {
                        "covers"
                    } else {
                        "subtitles"
                    },
                    name,
                ))
                && (1..=MAX_FILE as i64).contains(&size),
            400,
            INVALID,
        )?;
    }
    let expected: i64 = db.query_row("SELECT omitted FROM backup_info", [], |r| r.get(0))?;
    require(expected == names.len() as i64, 400, INVALID)?;
    Ok(names.len())
}

fn copy_tables(input: &Connection, target: &Store) -> Result<()> {
    // Only copy values into the known server schema. Never install SQL objects
    // from a backup or replace a SQLite file beneath its WAL.
    target.transaction(|out| {
        for table in TABLES {
            let columns = out
                .prepare(&format!("SELECT * FROM {table}"))?
                .column_names()
                .collect::<Vec<_>>()
                .join(",");
            let source = if table == "history"
                && !Store::has_column(input, table, "excluded_seconds")?
            {
                columns.replace(
                    "excluded_seconds",
                    "CASE WHEN hidden=1 THEN seconds ELSE 0 END",
                )
            } else if table == "media_identity" && !Store::has_column(input, table, "recording")? {
                columns.replace("recording", "NULL")
            } else {
                columns.clone()
            };
            let mut select = input.prepare(&format!(
                "SELECT rowid,{source} FROM {table} ORDER BY rowid"
            ))?;
            out.execute(&format!("DELETE FROM {table}"), [])?;
            let n = select.column_count();
            let placeholders = vec!["?"; n].join(",");
            let mut insert = out.prepare(&format!(
                "INSERT INTO {table}(rowid,{columns}) VALUES ({placeholders})"
            ))?;
            let mut rows = select.query([])?;
            while let Some(row) = rows.next()? {
                let values = (0..n)
                    .map(|i| row.get::<_, rusqlite::types::Value>(i))
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                insert.execute(rusqlite::params_from_iter(values))?;
            }
        }
        out.execute(TRANSIENT, [])?;
        Ok(())
    })
}

fn restore(data: &Path, input: &Connection, options: &Value) -> Result<Option<PathBuf>> {
    let live = data.join("server.sqlite");
    let recovery = if live.try_exists()? {
        let dir = data.join("recovery");
        fs::create_dir_all(&dir)?;
        let file = dir.join(format!(
            "Before restore {}-{}.truongflix-server",
            now(),
            uuid::Uuid::new_v4()
        ));
        snapshot(data, &file, options, false)?;
        Some(file)
    } else {
        for suffix in ["-wal", "-shm", "-journal"] {
            require(
                !data.join(format!("server.sqlite{suffix}")).try_exists()?,
                409,
                "Found leftover SQLite files. Restore into a new data folder to keep them safe.",
            )?;
        }
        None
    };
    let mut created = Vec::new();
    let result = (|| {
        let mut files = input.prepare("SELECT folder,name,data FROM backup_files")?;
        let mut rows = files.query([])?;
        while let Some(row) = rows.next()? {
            let (folder, name, bytes): (String, String, Vec<u8>) =
                (row.get(0)?, row.get(1)?, row.get(2)?);
            let dir = data.join(&folder);
            fs::create_dir_all(&dir)?;
            require(
                dir.symlink_metadata()?.is_dir(),
                400,
                "Choose a regular server data directory.",
            )?;
            let path = dir.join(&name);
            if path.try_exists()? {
                require(
                    read_local(data, &folder, &name)? == bytes,
                    409,
                    "Restore to a new data folder to keep both versions of a subtitle or cover.",
                )?;
                continue;
            }
            let mut temp = NamedTempFile::new_in(&dir)?;
            temp.write_all(&bytes)?;
            temp.as_file().sync_all()?;
            temp.persist_noclobber(&path)
                .map_err(|e| Error::from(e.error))?;
            created.push(path);
        }
        if recovery.is_none() {
            let dir = tempfile::tempdir_in(data)?;
            let new = dir.path().join("server.sqlite");
            // Checkpoint the staging WAL explicitly. Only the main database
            // will be moved, and a failed checkpoint must abort the restore.
            {
                let staged = Store::open(&new)?;
                copy_tables(input, &staged)?;
                let db = staged.conn();
                let mode: String = db.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))?;
                let check: String = db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
                require(
                    mode == "delete" && check == "ok",
                    500,
                    "Could not verify the restored database.",
                )?;
            }
            tempfile::TempPath::try_from_path(new)?
                .persist_noclobber(&live)
                .map_err(|e| Error::from(e.error))?;
        } else {
            copy_tables(input, &Store::open(&live)?)?;
        }
        Ok(recovery)
    })();
    if result.is_err() {
        for path in created {
            let _ = fs::remove_file(path);
        }
    }
    result
}

pub fn server_backup(
    config: Option<&Path>,
    file: &Path,
    restore_mode: bool,
    preview: bool,
) -> Result<String> {
    let options = api::env_options(config)?;
    let data = std::path::absolute(options["data"].as_str().unwrap_or("/data"))?;
    let file = std::path::absolute(file)?;
    if !restore_mode {
        require(!preview, 400, "Use --dry-run with a restore.")?;
        let _lease = Host::lease(&data)?;
        let missing = snapshot(&data, &file, &options, false)?;
        return Ok(format!(
            "Backup saved. {missing} missing subtitle or artwork files."
        ));
    }
    let input = read_only(&file)?;
    input.execute_batch("BEGIN")?;
    let missing = verify(&input)?;
    let count: i64 = input.query_row("SELECT count(*) FROM files", [], |r| r.get(0))?;
    let mut report = format!("{count} library files, {missing} missing subtitle or artwork files.");
    if !preview {
        fs::create_dir_all(&data)?;
        let data = data.canonicalize()?;
        if let Ok(root) = Path::new(options["media"].as_str().unwrap_or("/media")).canonicalize() {
            require(
                !data.starts_with(root),
                400,
                "Keep the data directory outside media.",
            )?;
        }
        let _lease = Host::lease(&data)?;
        space(&data, file.metadata()?.len().saturating_mul(2), &options)?;
        if let Some(path) = restore(&data, &input, &options)? {
            report.push_str(&format!(" Recovery copy saved at {}", path.display()));
        }
        report.push_str(" Server library restored.");
    }
    Ok(report)
}

pub(crate) fn scheduled(host: &Host) -> Result<()> {
    let Some(path) = host.options["backupDir"].as_str() else {
        return Ok(());
    };
    let hours = host.options["backupHours"].as_i64().unwrap_or(24);
    if hours == 0 || host.stopped() || host.scanning.load(Ordering::Acquire) {
        return Ok(());
    }
    let last = host.db.read("scheduledBackup", 0, "");
    let elapsed = now().saturating_sub(id(&last["time"]));
    if last["folder"] == path && (0..hours * 3_600_000).contains(&elapsed) {
        return Ok(());
    }
    let folder = Path::new(path)
        .canonicalize()
        .map_err(|_| Error::bad("Make the configured backup folder available."))?;
    require(
        !folder.starts_with(&host.root),
        400,
        "Keep backups outside media.",
    )?;
    let file = folder.join(format!(
        "TruongFlix Auto {}-{}.truongflix-server",
        chrono::Utc::now().format("%Y-%m-%dT%H-%M-%SZ"),
        uuid::Uuid::new_v4()
    ));
    let omitted = snapshot(&host.storage, &file, &host.options, true)?;
    if omitted > 0 {
        eprintln!("Backup saved without {omitted} subtitle or artwork files.");
    }
    host.db.put(
        "scheduledBackup",
        0,
        "",
        &json!({"folder":path,"time":now()}),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_hidden_time_stays_excluded_on_restore_and_in_place_upgrade() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("legacy.sqlite");
        let old = Store::open(&path)?;
        old.conn().execute_batch(
            "
            ALTER TABLE history DROP COLUMN excluded_seconds;
            ALTER TABLE media_identity DROP COLUMN recording;
            INSERT INTO history VALUES(1,1,'2026-12-01',1800,'{}',1),(1,2,'2026-12-01',70,'{}',0);",
        )?;
        let restored = Store::open(&root.path().join("restored.sqlite"))?;
        copy_tables(&old.conn(), &restored)?;
        drop(old);
        for store in [restored, Store::open(&path)?] {
            let times: (f64, f64) = store.conn().query_row(
                "SELECT SUM(seconds), SUM(seconds - excluded_seconds) FROM history",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(times, (1870., 70.));
        }
        Ok(())
    }

    #[test]
    fn scheduled_snapshot_retries_offline_drive_and_restores_durable_state_only() -> Result<()> {
        let root = tempfile::tempdir()?;
        let media = root.path().join("media");
        let data = root.path().join("data");
        let folder = root.path().join("backups");
        fs::create_dir(&media)?;
        let settings = json!({"media":media,"data":data,"code":"123456","profiles":[{"name":"Home"}],
            "reserveBytes":0,"backupDir":folder,"backupHours":168});
        let h = Host::prepare(settings.clone(), 0)?;
        assert!(scheduled(&h).is_err());
        assert!(h.db.read("scheduledBackup", 0, "").is_null());
        fs::create_dir(&folder)?;
        // A broken manifest must not publish untracked copies or mark the
        // weekly task complete. The next call should retry after repair.
        let manifest = data.join("scheduled-backups.json");
        fs::write(&manifest, "[")?;
        for _ in 0..2 {
            assert!(scheduled(&h).is_err());
            assert!(h.db.read("scheduledBackup", 0, "").is_null());
            assert_eq!(fs::read_dir(&folder)?.count(), 0);
        }
        fs::remove_file(manifest)?;
        let cover = format!("{}.jpg", "a".repeat(40));
        h.db.put("subtitles", 0, "8", &json!([{"name":"aabb.srt"}]))?;
        h.db.put("playlist", 1, "x", &json!({"cover":cover}))?;
        h.db.put("devices", 0, "old", &json!({}))?;
        h.db.put("workspace", 0, "old", &json!({}))?;
        for (dir, name) in [("subtitles", "aabb.srt"), ("covers", &cover)] {
            fs::create_dir(data.join(dir))?;
            fs::write(data.join(dir).join(name), name)?;
        }
        scheduled(&h)?;
        scheduled(&h)?;
        let mut list = fs::read_dir(&folder)?;
        let file = list.next().unwrap()?.path();
        assert!(list.next().is_none());
        let archive = read_only(&file)?;
        assert_eq!(verify(&archive)?, 0);
        let dest = root.path().join("restore");
        fs::create_dir(&dest)?;
        let orphan = dest.join("server.sqlite-wal");
        fs::write(&orphan, "saved database changes")?;
        assert!(restore(&dest, &archive, &settings).is_err());
        assert!(!dest.join("server.sqlite").exists());
        assert_eq!(fs::read_to_string(&orphan)?, "saved database changes");
        fs::remove_file(&orphan)?;
        restore(&dest, &archive, &settings)?;
        assert!(!dest.join("server.sqlite-wal").exists());
        assert_eq!(
            fs::read_to_string(dest.join("subtitles/aabb.srt"))?,
            "aabb.srt"
        );
        assert_eq!(fs::read_to_string(dest.join("covers").join(&cover))?, cover);
        let db = Store::open(&dest.join("server.sqlite"))?;
        assert_eq!(db.generation, h.db.generation);
        assert_eq!(db.read("playlist", 1, "x")["cover"], cover);
        for area in ["devices", "workspace", "scheduledBackup"] {
            assert!(db.try_rows(area, 0)?.is_empty());
        }
        drop(db);
        fs::write(dest.join("subtitles/aabb.srt"), "a personal copy")?;
        assert!(restore(&dest, &archive, &settings).is_err());
        assert_eq!(
            fs::read_to_string(dest.join("subtitles/aabb.srt"))?,
            "a personal copy"
        );
        let partial = folder.join("partial");
        fs::remove_file(data.join("subtitles/aabb.srt"))?;
        assert_eq!(snapshot(&data, &partial, &settings, false)?, 1);
        assert_eq!(verify(&read_only(&partial)?)?, 1);
        assert!(snapshot(&data, &partial, &settings, false).is_err());
        Ok(())
    }
}
