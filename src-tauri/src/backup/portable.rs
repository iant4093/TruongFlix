//! Run before the library pool and torrent engine open. Only rewrite known
//! filesystem fields. A path in a title, tracker URL or note is just text.
use super::{
    connect, has_column, manifest, remap_path, FolderMapping, DB, PATH_COLUMNS, RESTORE_RECEIPT,
};
use serde_json::Value;
use sqlx::{Connection, SqliteConnection};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tempfile::{NamedTempFile, TempPath};

const LOCATION: &str = ".portable-location.json";
type ResultOf<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(1) == Some(&b':')
        && matches!(bytes.get(2), Some(b'/' | b'\\'))
}

fn local(path: &str) -> &str {
    path.strip_prefix(r"\\?\")
        .filter(|p| drive_path(p))
        .unwrap_or(path)
}

struct Move {
    mapping: FolderMapping,
    // library_folders uses case-folded keys with normalized separators.
    keys: FolderMapping,
}

impl Move {
    fn between(previous: &str, current: &str) -> Option<Self> {
        let (old, new) = (local(previous), local(current));
        let (from, to) = if drive_path(old) && drive_path(new) {
            let clean = |s: &str| {
                s.replace('\\', "/")
                    .trim_end_matches('/')
                    .to_ascii_lowercase()
            };
            let (a, b) = (clean(old), clean(new));
            if a == b {
                return None;
            }
            // Same directory, different drive letter: sibling media on this
            // disk moved too. A renamed app folder never moves its siblings.
            if a[1..] == b[1..] {
                (&old[..3], &new[..3])
            } else {
                if a.len() == 2 || b.len() == 2 {
                    return None;
                }
                (old, new)
            }
        } else if [old, new]
            .iter()
            .all(|s| s.starts_with('/') && !s.starts_with("//") && s.len() > 1)
        {
            (old, new)
        } else {
            // In particular, never turn a UNC share into a local folder.
            return None;
        };
        let key = |s: &str| s.replace('\\', "/").trim_end_matches('/').to_lowercase();
        Some(Self {
            mapping: FolderMapping {
                from: from.into(),
                to: to.into(),
            },
            keys: FolderMapping {
                from: key(from),
                to: key(to),
            },
        })
    }

    fn path(&self, path: &str) -> Option<String> {
        Self::mapped(&self.mapping, path)
    }

    fn mapped(map: &FolderMapping, path: &str) -> Option<String> {
        let plain = local(path);
        let windows = map.from.as_bytes().get(1) == Some(&b':');
        // A drive root in library_folders is normalized to just "x:".
        if windows && !drive_path(plain) && plain != map.from {
            return None;
        }
        let mut next = remap_path(plain, std::slice::from_ref(map))?;
        // A move can be retried after a failed file replacement or power
        // loss. Don't add the new subfolder twice if it's below the old one.
        if map.to.len() > map.from.len() {
            let current = FolderMapping {
                from: map.to.clone(),
                to: map.to.clone(),
            };
            if remap_path(plain, &[current]).is_some() {
                return None;
            }
        }
        if windows {
            // Preserve the spelling used by the original Windows path,
            // including verbatim paths returned by canonicalize().
            let slash = if plain.as_bytes().get(2) == Some(&b'/') {
                "/"
            } else {
                "\\"
            };
            let suffix = &plain[map.from.trim_end_matches(['/', '\\']).len()..];
            let root = map.to.trim_end_matches(['/', '\\']);
            next = format!("{}{}{}", &path[..path.len() - plain.len()], root, suffix);
            next = next.replace(['/', '\\'], slash);
        }
        (path != next).then_some(next)
    }

    fn source(&self, raw: &str) -> Option<String> {
        if !raw.starts_with("file://") {
            return self.path(raw);
        }
        let url = tauri::Url::parse(raw).ok()?;
        let path = url.to_file_path().ok()?;
        let next = self.path(path.to_str()?)?;
        Some(tauri::Url::from_file_path(next).ok()?.to_string())
    }

    fn field(&self, value: &mut Value, key: &str) -> bool {
        let Some(field) = value.get_mut(key) else {
            return false;
        };
        let Some(next) = field.as_str().and_then(|s| {
            if key == "source" {
                self.source(s)
            } else {
                self.path(s)
            }
        }) else {
            return false;
        };
        *field = Value::String(next);
        true
    }

    fn paths(&self, value: &mut Value) -> bool {
        let mut changed = false;
        for item in value.as_array_mut().into_iter().flatten() {
            if let Some(next) = item.as_str().and_then(|s| self.path(s)) {
                *item = Value::String(next);
                changed = true;
            }
        }
        changed
    }

    fn snapshot(&self, v: &mut Value) -> bool {
        let mut changed = false;
        for key in ["movies", "episodes", "subtitles"] {
            for row in v
                .get_mut(key)
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                changed |= self.field(row, "file_path");
            }
        }
        if let Some(series) = v.get_mut("series") {
            changed |= self.field(series, "folder_path");
        }
        for song in v
            .get_mut("songs")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if let Some(row) = song.get_mut("row") {
                changed |= self.field(row, "file_path");
            }
        }
        changed
    }

    fn rewrite(&self, table: &str, key: &str, raw: &str) -> ResultOf<Option<String>> {
        let settings = &manifest().settings;
        let has = |keys: &[String]| keys.iter().any(|k| k == key);
        match (table, key) {
            ("settings", _) if has(&settings.folder) || has(&settings.file) => {
                return Ok(self.path(raw))
            }
            ("settings", _)
                if key != RESTORE_RECEIPT && !has(&settings.folders) && !has(&settings.shares) =>
            {
                return Ok(None)
            }
            ("library_folders", _) => {
                return Ok(Self::mapped(&self.keys, raw));
            }
            ("torrents", "source") => return Ok(self.source(raw)),
            (
                _,
                "video_access" | "file_paths" | "pending_add" | "roots" | "items" | "moves"
                | "snapshot",
            )
            | ("server_tasks", "config")
            | ("music_playlist_imports", "value")
            | ("settings", _) => {}
            ("server_tasks", _) => return Ok(None),
            _ => return Ok(self.path(raw)),
        }
        let Ok(mut v) = serde_json::from_str::<Value>(raw) else {
            return Ok(None);
        };
        let mut changed = false;
        match (table, key) {
            ("settings", RESTORE_RECEIPT) => {
                if let Some(missing) = v.get_mut("missing") {
                    changed = self.paths(missing);
                }
                // A restored pre-SQL playlist import is still serialized
                // inside the WebView preference receipt on this first launch.
                if let Some(saved) = v.pointer_mut("/local/truongflix:playlist-imports") {
                    if let Some(mut imports) = saved
                        .as_str()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    {
                        let mut edited = false;
                        if let Some(entries) =
                            imports.get_mut("imports").and_then(Value::as_object_mut)
                        {
                            for entry in entries.values_mut() {
                                edited |= self.import(entry);
                            }
                        }
                        if edited {
                            *saved = Value::String(imports.to_string());
                            changed = true;
                        }
                    }
                }
            }
            ("settings", _) if has(&settings.shares) => {
                if let Some(shares) = v.as_object_mut() {
                    for (name, mut value) in std::mem::take(shares) {
                        let next = self.path(&name);
                        changed |= next.is_some();
                        changed |= self.field(&mut value, "mount_point");
                        if shares.insert(next.unwrap_or(name), value).is_some() {
                            return Err("Two network shares would use the same folder.".into());
                        }
                    }
                }
            }
            ("server_tasks", "config") => changed = self.field(&mut v, "folder"),
            ("torrents", "pending_add") => {
                changed = self.field(&mut v, "output_folder") | self.field(&mut v, "source")
            }
            ("music_playlist_imports", _) => changed = self.import(&mut v),
            (_, "snapshot") => changed = self.snapshot(&mut v),
            (_, "items" | "moves") => {
                for item in v.as_array_mut().into_iter().flatten() {
                    changed |= self.field(item, "from") | self.field(item, "to");
                }
            }
            _ => changed = self.paths(&mut v),
        }
        Ok(changed.then(|| v.to_string()))
    }

    fn import(&self, v: &mut Value) -> bool {
        let mut changed = false;
        for song in v
            .get_mut("songs")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            changed |= self.field(song, "path");
        }
        changed
    }

    async fn library(&self, db: &mut SqliteConnection) -> ResultOf<()> {
        const LOCAL: &[(&str, &str)] = &[
            ("settings", "value"),
            ("profiles", "video_access"),
            ("library_folders", "path"),
            ("local_file_identity", "path"),
            ("local_removed_media_folders", "path"),
            ("torrents", "source"),
            ("torrents", "save_path"),
            ("torrents", "file_paths"),
            ("torrents", "pending_add"),
            ("games_installer_locations", "path"),
            ("games_library", "installer_file"),
            ("server_tasks", "data"),
            ("music_playlist_imports", "value"),
            ("trash", "entry_dir"),
            ("trash", "items"),
            ("trash", "snapshot"),
            ("rename_batches", "moves"),
            ("rename_batches", "roots"),
            ("missing_media", "file_path"),
            ("missing_media", "restore_path"),
            ("missing_media", "snapshot"),
            ("music_missing", "file_path"),
            ("music_missing", "restore_path"),
        ];
        for &(table, column) in PATH_COLUMNS.iter().chain(LOCAL) {
            if !has_column(db, table, column).await? {
                continue;
            }
            let key = match table {
                "settings" => "key",
                "server_tasks" => "task",
                _ => "NULL",
            };
            // Page by row ID so even a large library or trash stays bounded.
            let read = format!("SELECT rowid, {key}, {column} FROM {table} WHERE rowid > ? AND {column} IS NOT NULL ORDER BY rowid LIMIT 128");
            let update = format!("UPDATE {table} SET {column} = ? WHERE rowid = ?");
            let mut last = i64::MIN;
            loop {
                let rows: Vec<(i64, Option<String>, String)> =
                    sqlx::query_as(sqlx::AssertSqlSafe(read.as_str()))
                        .bind(last)
                        .fetch_all(&mut *db)
                        .await?;
                if rows.is_empty() {
                    break;
                }
                for (rowid, kind, raw) in rows {
                    last = rowid;
                    if let Some(next) =
                        self.rewrite(table, kind.as_deref().unwrap_or(column), &raw)?
                    {
                        sqlx::query(sqlx::AssertSqlSafe(update.as_str()))
                            .bind(next)
                            .bind(rowid)
                            .execute(&mut *db)
                            .await?;
                    }
                }
            }
        }
        Ok(())
    }

    fn transfers(&self, data: &Path) -> ResultOf<Vec<Replacement>> {
        let mut writes = vec![];
        for dir in [
            "torrent-session",
            "torrent-download-folders",
            "torrent-file-deletes",
        ] {
            let folder = data.join(dir);
            if !folder.try_exists()? {
                continue;
            }
            if !folder.symlink_metadata()?.is_dir() {
                return Err("Unexpected portable transfer directory.".into());
            }
            for entry in fs::read_dir(folder)? {
                let entry = entry?;
                let path = entry.path();
                let is_record = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .is_some_and(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()));
                if dir == "torrent-session" {
                    if entry.file_name() != "session.json" {
                        continue;
                    }
                } else if !is_record || path.extension().is_none_or(|ext| ext != "json") {
                    continue;
                }
                if !entry.file_type()?.is_file() {
                    return Err("Unexpected portable transfer file.".into());
                }
                let mut record: Value = serde_json::from_reader(fs::File::open(&path)?)?;
                let changed = match dir {
                    "torrent-session" => {
                        let mut changed = false;
                        if let Some(items) =
                            record.get_mut("torrents").and_then(Value::as_object_mut)
                        {
                            for torrent in items.values_mut() {
                                changed |= self.field(torrent, "output_folder");
                            }
                        }
                        changed
                    }
                    "torrent-download-folders" => self.field(&mut record, "path"),
                    // A saved removal plan also checks the original volume and
                    // file identities. Never replace these with new identities.
                    _ => record
                        .get_mut("Download")
                        .is_some_and(|item| self.field(item, "folder")),
                };
                if changed {
                    writes.push(stage(path, &record)?);
                }
            }
        }
        Ok(writes)
    }
}

type Replacement = (TempPath, PathBuf);

fn stage(path: PathBuf, value: &Value) -> ResultOf<Replacement> {
    let temp = NamedTempFile::new_in(path.parent().unwrap())?;
    serde_json::to_writer(temp.as_file(), value)?;
    temp.as_file().sync_all()?;
    Ok((temp.into_temp_path(), path))
}

async fn relocate_inner(root: &Path) -> ResultOf<()> {
    let data = root.join("data");
    fs::create_dir_all(&data)?;
    let location = data.join(LOCATION);
    let current = root.to_str().ok_or("Invalid portable folder name.")?;
    let old = if location.try_exists()? {
        if !location.symlink_metadata()?.is_file() {
            return Err("Unexpected portable location file.".into());
        }
        Some(serde_json::from_reader::<_, String>(fs::File::open(
            &location,
        )?)?)
    } else {
        None
    };
    if old.as_deref() == Some(current) {
        return Ok(());
    }
    let (marker, path) = stage(location, &Value::String(current.into()))?;
    if let Some(change) = old.as_deref().and_then(|old| Move::between(old, current)) {
        let transfers = change.transfers(&data)?;
        let database = data.join(DB);
        if database.try_exists()? {
            if !database.symlink_metadata()?.is_file() {
                return Err("Unexpected portable database file.".into());
            }
            let mut db = connect(&database, false, false).await?;
            let mut tx = db.begin().await?;
            change.library(&mut tx).await?;
            tx.commit().await?;
            db.close().await?;
        }
        for (file, destination) in transfers {
            file.persist(destination)?;
        }
    }
    marker.persist(path)?;
    Ok(())
}

pub(crate) async fn relocate(root: &Path) -> Result<(), String> {
    relocate_inner(root)
        .await
        .map_err(|e| format!("Could not relocate the portable library: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_drive_changes_relocate_siblings() {
        let disk = Move::between(r"X:\Tools\TruongFlix", r"\\?\H:\tools\TruongFlix").unwrap();
        assert_eq!(
            disk.path(r"x:\Shows\Title.mkv").as_deref(),
            Some(r"H:\Shows\Title.mkv")
        );
        assert_eq!(
            disk.path(r"\\?\X:\Shows\Title.mkv").as_deref(),
            Some(r"\\?\H:\Shows\Title.mkv")
        );
        assert_eq!(disk.path("X:/Music").as_deref(), Some("H:/Music"));
        assert_eq!(
            disk.rewrite("library_folders", "path", "x:/music")
                .unwrap()
                .as_deref(),
            Some("h:/music")
        );
        assert_eq!(
            disk.rewrite("library_folders", "path", "x:")
                .unwrap()
                .as_deref(),
            Some("h:")
        );
        for path in [
            r"C:\Other",
            r"\\nas\share",
            r"\\?\UNC\nas\share",
            r"X:relative",
            r"X:\..\invalid",
            "magnet:?xt=X:/folder",
        ] {
            assert_eq!(disk.path(path), None);
        }
        let moved = Move::between(r"D:\Tools", r"H:\Apps").unwrap();
        assert_eq!(
            moved.path(r"d:\tools\library").as_deref(),
            Some(r"H:\Apps\library")
        );
        assert_eq!(moved.path(r"D:\Tools2\movie"), None);
        assert_eq!(moved.path(r"D:\Music"), None);
        assert!(Move::between(r"\\nas\app", r"D:\Tools").is_none());
    }

    #[tokio::test]
    async fn moving_the_folder_updates_the_library_and_active_transfers_only() {
        let temp = tempfile::tempdir().unwrap();
        let old = temp.path().join("Old home");
        let new = temp.path().join("New home");
        relocate(&old).await.unwrap();
        let data = old.join("data");
        let dbfile = data.join(DB);
        fs::File::create(&dbfile).unwrap();
        let mut db = connect(&dbfile, false, false).await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE movies(file_path TEXT UNIQUE, title TEXT);
            CREATE TABLE torrents(save_path TEXT, file_paths TEXT, source TEXT, pending_add TEXT);
            CREATE TABLE profiles(video_access TEXT);
            CREATE TABLE video_libraries(root TEXT, name TEXT);
            CREATE TABLE trash(snapshot TEXT);",
        )
        .execute(&mut db)
        .await
        .unwrap();
        let old_film = old.join("Movies").join("Title.mkv");
        let new_film = new.join("Movies").join("Title.mkv");
        let raw = old_film.to_str().unwrap();
        let dirs = json!([old.join("Movies"), "//nas/share"]).to_string();
        sqlx::query("INSERT INTO settings VALUES('media_directories', ?), ('tmdb_api_key', ?)")
            .bind(&dirs)
            .bind(raw)
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO movies VALUES (?, ?)")
            .bind(raw)
            .bind(raw)
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO profiles VALUES (?)")
            .bind(&dirs)
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO video_libraries VALUES (?, 'Kids')")
            .bind(old.join("Movies").to_str().unwrap())
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO torrents VALUES (?, ?, 'magnet:?xt=fixture', ?)")
            .bind(old.to_str().unwrap())
            .bind(json!([old_film]).to_string())
            .bind(json!({"output_folder":old,"paused":true}).to_string())
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO trash VALUES(?)")
            .bind(json!({"movies":[{"file_path":old_film,"title":raw}]}).to_string())
            .execute(&mut db)
            .await
            .unwrap();
        db.close().await.unwrap();
        fs::create_dir(data.join("torrent-session")).unwrap();
        let session =
            json!({"torrents":{"0":{"output_folder":old,"is_paused":true,"trackers":[raw]}}});
        fs::write(
            data.join("torrent-session/session.json"),
            session.to_string(),
        )
        .unwrap();
        fs::rename(&old, &new).unwrap();
        relocate(&new).await.unwrap();
        relocate(&new).await.unwrap();
        let data = new.join("data");
        let mut db = connect(&data.join(DB), true, false).await.unwrap();
        let values: (String, String, String, String, String, String) = sqlx::query_as(
            "SELECT file_path, title, video_access, root, (SELECT value FROM settings WHERE key='tmdb_api_key'),
             (SELECT value FROM settings WHERE key='media_directories') FROM movies,profiles,video_libraries",
        )
        .fetch_one(&mut db)
        .await
        .unwrap();
        let new_dirs = json!([new.join("Movies"), "//nas/share"]).to_string();
        assert_eq!(
            values,
            (
                new_film.to_str().unwrap().into(),
                raw.into(),
                new_dirs.clone(),
                new.join("Movies").to_str().unwrap().into(),
                raw.into(),
                new_dirs
            )
        );
        let (dest, files, add, trash): (String, String, String, String) = sqlx::query_as(
            "SELECT save_path, file_paths, pending_add, snapshot FROM torrents,trash",
        )
        .fetch_one(&mut db)
        .await
        .unwrap();
        assert_eq!(dest, new.to_str().unwrap());
        assert_eq!(files, json!([new_film]).to_string());
        assert_eq!(add, json!({"output_folder":new,"paused":true}).to_string());
        assert_eq!(
            trash,
            json!({"movies":[{"file_path":new_film,"title":raw}]}).to_string()
        );
        db.close().await.unwrap();
        let saved: Value = serde_json::from_reader(
            fs::File::open(data.join("torrent-session/session.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            saved,
            json!({"torrents":{"0":{"output_folder":new,"is_paused":true,"trackers":[raw]}}})
        );
    }

    #[test]
    fn updates_only_path_fields_and_is_repeatable_after_an_interrupted_move() {
        let moved = Move::between(r"X:\Kit", r"X:\Kit\Flix").unwrap();
        assert_eq!(moved.path(r"X:\Kit\Flix\downloads"), None);
        let rewrite = |table, key, value: Value| {
            let updated = moved
                .rewrite(table, key, &value.to_string())
                .unwrap()
                .unwrap();
            assert!(moved.rewrite(table, key, &updated).unwrap().is_none());
            serde_json::from_str::<Value>(&updated).unwrap()
        };
        let old = r"X:\Kit\Films";
        let new = r"X:\Kit\Flix\Films";
        let share = rewrite(
            "settings",
            "network_shares",
            json!({old:{"mount_point":old,"url":"smb://nas/films","mac":"keep"}}),
        );
        assert_eq!(
            share,
            json!({new:{"mount_point":new,"url":"smb://nas/films","mac":"keep"}})
        );
        let imports =
            |path: &str| json!({"imports":{"1":{"songs":[{"path":path,"title":old}]}}}).to_string();
        let receipt = |path: &str| json!({"missing":[path],"local":{"truongflix:playlist-imports":imports(path)}});
        assert_eq!(
            rewrite("settings", RESTORE_RECEIPT, receipt(old)),
            receipt(new)
        );
        assert_eq!(
            rewrite("server_tasks", "config", json!({"folder":old,"url":old})),
            json!({"folder":new,"url":old})
        );
    }

    #[tokio::test]
    async fn path_conflicts_roll_back_without_advancing_the_marker() {
        let tmp = tempfile::tempdir().unwrap();
        let old = tmp.path().join("original");
        let new = tmp.path().join("renamed");
        relocate(&old).await.unwrap();
        fs::rename(&old, &new).unwrap();
        let path = new.join("data").join(DB);
        fs::File::create(&path).unwrap();
        let mut db = connect(&path, false, false).await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE movies(file_path TEXT); CREATE TABLE episodes(file_path TEXT UNIQUE);",
        )
        .execute(&mut db)
        .await
        .unwrap();
        sqlx::query("INSERT INTO movies VALUES (?)")
            .bind(old.to_str().unwrap())
            .execute(&mut db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO episodes VALUES (?), (?)")
            .bind(old.to_str().unwrap())
            .bind(new.to_str().unwrap())
            .execute(&mut db)
            .await
            .unwrap();
        db.close().await.unwrap();
        assert!(relocate(&new).await.is_err());
        assert_eq!(
            fs::read_to_string(new.join("data").join(LOCATION)).unwrap(),
            json!(old).to_string()
        );
        let mut db = connect(&path, false, false).await.unwrap();
        let path: String = sqlx::query_scalar("SELECT file_path FROM movies")
            .fetch_one(&mut db)
            .await
            .unwrap();
        assert_eq!(path, old.to_str().unwrap());
    }
}
