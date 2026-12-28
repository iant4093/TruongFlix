//! Portable SQLite snapshots. Restore runs before the application's connection pool opens.
//!
//! What a backup carries is listed in `src/services/backupManifest.json` (shared with the UI and
//! its tests): every setting key by kind, every table, and the few browser-storage preferences.
//!
//! Format versions (`PRAGMA user_version` of the backup file):
//! - 1: the database tables, secrets left out.
//! - 2: adds `backup_meta` (whether passwords and keys are inside), `backup_local` (preferences kept
//!   in the window's storage) and `backup_files` (playlist covers). Version 1 backups still restore.
use libsqlite3_sys::{
    sqlite3, sqlite3_api_routines, sqlite3_auto_extension, sqlite3_backup_finish,
    sqlite3_backup_init, sqlite3_backup_step, sqlite3_set_authorizer, SQLITE_ATTACH, SQLITE_DENY,
    SQLITE_DETACH, SQLITE_DONE, SQLITE_FUNCTION, SQLITE_OK,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection, Row, SqliteConnection};
use std::ffi::{c_char, c_int, c_void, CStr};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tempfile::NamedTempFile;

const DB: &str = "truongflix.db";
const PENDING: &str = "restore-pending.db";
const RECOVERY: &str = "Before restore.truongflix-backup";
const RESTORE_RECEIPT: &str = "_restore_pending_preferences";
const RECOVERY_NEXT: &str = "restore-next-recovery.db";
const RECOVERY_PUBLISH: &str = "_restore_publish_recovery";
const APPLICATION_ID: i64 = 0x5452_4658; // TRFX
/// The format this version writes.
const VERSION: i64 = 2;
/// The oldest format this version restores.
const OLDEST: i64 = 1;
const MAX_BYTES: u64 = 512 * 1024 * 1024;
/// Largest picture or stored preference a backup carries.
const MAX_ITEM_BYTES: u64 = 20 * 1024 * 1024;
const ART_FOLDER: &str = "music-art";
const SUBTITLE_FOLDER: &str = "subtitles";
const ORIGINAL_SUFFIX: &str = ".tfx-orig";

/// Pictures in the music-art folder that can't be made again from the songs: a playlist's own
/// cover and the artwork of the playlist it was imported from. The columns may not exist yet.
const ART_COLUMNS: &[(&str, &str)] = &[
    ("music_playlists", "cover"),
    ("music_playlists", "import_cover"),
];

/// Columns holding paths to files or folders, relinked with the media folders.
const PATH_COLUMNS: &[(&str, &str)] = &[
    ("movies", "file_path"),
    ("episodes", "file_path"),
    ("tv_series", "folder_path"),
    ("video_libraries", "root"),
    ("subtitles", "file_path"),
    ("music_tracks", "file_path"),
    ("games_library", "installer_dir"),
    ("games_library", "install_dir"),
    ("games_library", "exe_path"),
];

#[derive(Deserialize)]
struct Manifest {
    settings: SettingKinds,
    tables: TableKinds,
    #[serde(rename = "localStorage")]
    local_storage: LocalKinds,
}

/// Every setting key, by how a backup treats it.
#[derive(Deserialize)]
struct SettingKinds {
    /// Carried as is.
    plain: Vec<String>,
    /// A file path: carried, relinked with the folders around it.
    file: Vec<String>,
    /// A JSON list of folders: carried, relinked, and checked on the new computer.
    folders: Vec<String>,
    /// One folder ('' = none): carried, relinked and checked.
    folder: Vec<String>,
    /// Network shares keyed by media folder.
    shares: Vec<String>,
    /// Kept in the keychain: only in a backup the user asked to include them in.
    secret: Vec<String>,
    /// Belongs with an account among the secrets: travels with them, else this computer's stays.
    account: Vec<String>,
}

#[derive(Deserialize)]
struct TableKinds {
    /// A backup without one of these is refused.
    required: Vec<String>,
    /// Tables a backup may not have (made before the feature existed) or this computer may not have
    /// yet (Music never opened): skipped instead of refusing the restore.
    optional: Vec<String>,
    /// File-operation history and transfer sessions stay with their installation.
    local: Vec<String>,
}

#[derive(Deserialize)]
struct LocalKinds {
    carry: Vec<String>,
}

fn manifest() -> &'static Manifest {
    static MANIFEST: OnceLock<Manifest> = OnceLock::new();
    MANIFEST.get_or_init(|| {
        serde_json::from_str(include_str!("../../src/services/backupManifest.json"))
            .expect("the backup manifest is valid")
    })
}

/// Tables a restore replaces, in order.
fn portable_tables() -> Vec<&'static str> {
    let tables = &manifest().tables;
    tables
        .required
        .iter()
        .chain(&tables.optional)
        .map(String::as_str)
        .collect()
}

fn is_optional(table: &str) -> bool {
    manifest().tables.optional.iter().any(|t| t == table)
}

/// Folder settings checked on the new computer and offered for relinking.
fn folder_keys() -> impl Iterator<Item = &'static str> {
    let s = &manifest().settings;
    s.folders.iter().chain(&s.folder).map(String::as_str)
}

/// Secret settings, and the settings that belong with them.
fn carried_with_secrets() -> Vec<&'static str> {
    let s = &manifest().settings;
    s.secret
        .iter()
        .chain(&s.account)
        .map(String::as_str)
        .collect()
}

fn sql_list<S: AsRef<str>>(keys: &[S]) -> String {
    if keys.is_empty() {
        return "NULL".into(); // `IN (NULL)` matches nothing
    }
    keys.iter()
        .map(|k| format!("'{}'", k.as_ref().replace('\'', "''")))
        .collect::<Vec<_>>()
        .join(", ")
}

fn secret_list() -> String {
    sql_list(crate::secrets::KEYS)
}

#[derive(Default)]
pub struct BackupState {
    operation: tokio::sync::Mutex<()>,
    restore_error: Mutex<Option<String>>,
    preview: tokio::sync::Mutex<Option<Preview>>,
}

impl BackupState {
    pub fn busy(&self) -> bool {
        self.operation.try_lock().is_err()
    }
}

/// A folder the backup's settings point to.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackupPath {
    path: String,
    /// The setting it comes from (the first one, when several share the folder).
    key: String,
    /// Found on this computer (only checked when a backup is reviewed).
    exists: bool,
    /// Behind a network share TruongFlix connects to itself.
    share: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    version: i64,
    /// Passwords and keys are inside.
    secrets: bool,
    paths: Vec<BackupPath>,
    profiles: i64,
    titles: i64,
}

struct Preview {
    token: String,
    file: NamedTempFile,
    recovery: bool,
}

#[derive(Serialize)]
pub struct BackupPreview {
    token: String,
    #[serde(flatten)]
    info: BackupInfo,
}

#[derive(Deserialize)]
pub struct FolderMapping {
    from: String,
    to: String,
}

/// What the UI finishes after a restore: preferences for the window's storage, and the folders
/// that aren't on this computer.
#[derive(Deserialize, Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Restored {
    local: BTreeMap<String, String>,
    missing: Vec<String>,
    clear_local: bool,
    receipt: String,
}

/// What goes into a backup besides the database.
#[derive(Default)]
struct Extras {
    scheduled: bool,
    /// Keychain values to put in (the user asked for passwords and keys). `None` leaves every
    /// secret out.
    secrets: Option<BTreeMap<String, String>>,
    /// Preferences from the window's storage.
    local: BTreeMap<String, String>,
    /// Where playlist covers are; `None` carries none.
    art_dir: Option<PathBuf>,
    subtitle_dir: Option<PathBuf>,
    recovery_generation: Option<String>,
    /// Windows Credential Manager data encrypted for the current user, in a local recovery only.
    #[cfg(windows)]
    recovery_credentials: Option<Vec<u8>>,
}

pub(crate) mod portable;
#[cfg(windows)]
mod recovery_credentials;

fn main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Backups are available in the main window only.".into())
    }
}

fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::storage::paths(app).config.clone())
}

pub(crate) async fn writable_library_db(app: &AppHandle) -> Result<SqliteConnection, String> {
    connect(&app_dir(app)?.join(DB), false, false)
        .await
        .map_err(sql_error)
}

unsafe extern "C" fn sql_guard(
    _: *mut c_void,
    action: c_int,
    _: *const c_char,
    arg2: *const c_char,
    _: *const c_char,
    _: *const c_char,
) -> c_int {
    match action {
        SQLITE_ATTACH | SQLITE_DETACH => SQLITE_DENY,
        SQLITE_FUNCTION
            if !arg2.is_null()
                && CStr::from_ptr(arg2)
                    .to_bytes()
                    .eq_ignore_ascii_case(b"load_extension") =>
        {
            SQLITE_DENY
        }
        _ => SQLITE_OK,
    }
}

unsafe extern "C" fn guard_connection(
    db: *mut sqlite3,
    _: *mut *mut c_char,
    _: *const sqlite3_api_routines,
) -> c_int {
    sqlite3_set_authorizer(db, Some(sql_guard), std::ptr::null_mut());
    SQLITE_OK
}

/// Every SQLite connection opened in this process (including the SQL plugin's pool, which the
/// web view can send arbitrary statements to) refuses ATTACH/DETACH — and with them `VACUUM INTO`
/// — and `load_extension()`, so SQL from the UI can't read or write other files. Backups, which
/// need ATTACH, lift the guard on their own connections.
pub fn install_sql_guard() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| unsafe {
        sqlite3_auto_extension(Some(guard_connection));
    });
}

async fn connect(
    path: &Path,
    read_only: bool,
    immutable: bool,
) -> Result<SqliteConnection, sqlx::Error> {
    let mut db = SqliteConnectOptions::new()
        .filename(path)
        .read_only(read_only)
        .immutable(immutable)
        .busy_timeout(Duration::from_secs(5))
        .pragma("trusted_schema", "OFF")
        .connect()
        .await?;
    {
        let mut handle = db.lock_handle().await?;
        unsafe {
            sqlite3_set_authorizer(handle.as_raw_handle().as_ptr(), None, std::ptr::null_mut())
        };
    }
    Ok(db)
}

/// Folders the library manages according to the app's database: media folders, torrent save
/// folders and roots of earlier renames. File operations from the UI must stay inside these.
pub(crate) async fn library_folders(app: &AppHandle) -> Vec<PathBuf> {
    let Ok(dir) = app_dir(app) else {
        return Vec::new();
    };
    let Ok(mut db) = connect(&dir.join(DB), true, false).await else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    let settings: Vec<(String, String)> = sqlx::query_as(
        "SELECT key, value FROM settings WHERE key IN ('media_directories', 'torrent_movies_dir', 'torrent_tv_dir')",
    )
    .fetch_all(&mut db)
    .await
    .unwrap_or_default();
    for (key, value) in settings {
        if key == "media_directories" {
            out.extend(serde_json::from_str::<Vec<String>>(&value).unwrap_or_default());
        } else {
            out.push(value);
        }
    }
    out.extend(
        sqlx::query_scalar::<_, String>("SELECT save_path FROM torrents")
            .fetch_all(&mut db)
            .await
            .unwrap_or_default(),
    );
    for roots in sqlx::query_scalar::<_, String>("SELECT roots FROM rename_batches")
        .fetch_all(&mut db)
        .await
        .unwrap_or_default()
    {
        out.extend(serde_json::from_str::<Vec<String>>(&roots).unwrap_or_default());
    }
    let _ = db.close().await;
    out.into_iter()
        .filter(|p| !p.trim().is_empty())
        .map(|p| crate::files::dir_path(&p))
        .filter(|p| p.is_absolute())
        .collect()
}

/// The music folders from Settings (songs can only be deleted from these).
pub(crate) async fn music_folders(app: &AppHandle) -> Vec<PathBuf> {
    let Ok(dir) = app_dir(app) else {
        return Vec::new();
    };
    let Ok(mut db) = connect(&dir.join(DB), true, false).await else {
        return Vec::new();
    };
    let value: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'music_directories'")
            .fetch_optional(&mut db)
            .await
            .ok()
            .flatten();
    let _ = db.close().await;
    serde_json::from_str::<Vec<String>>(&value.unwrap_or_default())
        .unwrap_or_default()
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .map(|p| crate::files::dir_path(&p))
        .filter(|p| p.is_absolute())
        .collect()
}

async fn copy_database(
    source: &mut SqliteConnection,
    dest: &mut SqliteConnection,
) -> Result<(), String> {
    let mut source = source
        .lock_handle()
        .await
        .map_err(|error| error.to_string())?;
    let mut dest = dest
        .lock_handle()
        .await
        .map_err(|error| error.to_string())?;
    // Both connections are exclusively locked while SQLite copies the snapshot in
    // one transaction. The engine handles concurrent writers and journal files.
    let (step, finish) = unsafe {
        let name = c"main".as_ptr();
        let handle = sqlite3_backup_init(
            dest.as_raw_handle().as_ptr(),
            name,
            source.as_raw_handle().as_ptr(),
            name,
        );
        if handle.is_null() {
            return Err("Could not start the SQLite backup.".into());
        }
        let step = sqlite3_backup_step(handle, -1);
        (step, sqlite3_backup_finish(handle))
    };
    if step == SQLITE_DONE && finish == SQLITE_OK {
        Ok(())
    } else {
        Err(format!(
            "Could not copy the database (SQLite error {step}/{finish})."
        ))
    }
}

fn sql_error(error: sqlx::Error) -> String {
    error.to_string()
}

/// `schema.table` exists (`schema` is `main` or `incoming`).
async fn has_table(
    db: &mut SqliteConnection,
    schema: &str,
    table: &str,
) -> Result<bool, sqlx::Error> {
    let found: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT name FROM {schema}.sqlite_master WHERE type = 'table' AND name = ?"
    )))
    .bind(table)
    .fetch_optional(db)
    .await?;
    Ok(found.is_some())
}

async fn has_column(
    db: &mut SqliteConnection,
    table: &str,
    column: &str,
) -> Result<bool, sqlx::Error> {
    Ok(columns(db, table).await?.iter().any(|c| c == column))
}

/// Playlist covers named in the database that are in `art_dir`.
async fn art_names(
    db: &mut SqliteConnection,
) -> Result<std::collections::BTreeSet<String>, sqlx::Error> {
    let mut names = std::collections::BTreeSet::new();
    for (table, column) in ART_COLUMNS {
        if !has_column(db, table, column).await? {
            continue;
        }
        let found: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT DISTINCT {column} FROM {table} WHERE {column} IS NOT NULL"
        )))
        .fetch_all(&mut *db)
        .await?;
        names.extend(
            found
                .into_iter()
                .filter(|name| crate::music::valid_art_name(name)),
        );
    }
    Ok(names)
}

fn caption_extension(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    matches!(ext.as_str(), "srt" | "ass" | "ssa" | "vtt" | "sub").then_some(ext)
}

fn caption_key(path: &str) -> String {
    format!("{:x}", Sha256::digest(path.as_bytes()))
}

fn caption_original(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(ORIGINAL_SUFFIX);
    PathBuf::from(name)
}

async fn save_captions(
    output: &mut SqliteConnection,
    database: &Path,
    subtitle_dir: &Path,
    recovery: bool,
) -> Result<usize, String> {
    let root = fs::canonicalize(subtitle_dir).ok();
    if !has_column(output, "subtitles", "file_path")
        .await
        .map_err(sql_error)?
    {
        return Ok(0);
    }
    let paths: Vec<String> = sqlx::query_scalar("SELECT DISTINCT file_path FROM subtitles")
        .fetch_all(&mut *output)
        .await
        .map_err(sql_error)?;
    let mut omitted = 0;
    for path in paths {
        let source = Path::new(&path);
        if caption_extension(source).is_none() || !source.starts_with(subtitle_dir) {
            continue;
        }
        let key = caption_key(&path);
        for (file, name, optional) in [
            (source.to_path_buf(), key.clone(), false),
            (
                caption_original(source),
                format!("{key}{ORIGINAL_SUFFIX}"),
                true,
            ),
        ] {
            let metadata = match fs::symlink_metadata(&file) {
                Ok(metadata) => metadata,
                Err(error) if optional && error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => {
                    omitted += 1;
                    continue;
                }
            };
            if !metadata.is_file()
                || metadata.len() > MAX_ITEM_BYTES
                || !root.as_ref().is_some_and(|root| {
                    fs::canonicalize(&file).is_ok_and(|resolved| resolved.starts_with(root))
                })
            {
                omitted += 1;
                continue;
            }
            let mut data = Vec::new();
            if fs::File::open(&file)
                .and_then(|file| file.take(MAX_ITEM_BYTES + 1).read_to_end(&mut data))
                .is_err()
            {
                omitted += 1;
                continue;
            }
            let size = data.len() as u64;
            let used = fs::metadata(database)
                .map_err(|error| error.to_string())?
                .len();
            if size > MAX_ITEM_BYTES
                || (!recovery && used.saturating_add(size + size / 64 + 16 * 1024) > MAX_BYTES)
            {
                omitted += 1;
                continue;
            }
            sqlx::query("INSERT INTO backup_files (folder, name, data) VALUES (?, ?, ?)")
                .bind(SUBTITLE_FOLDER)
                .bind(name)
                .bind(data)
                .execute(&mut *output)
                .await
                .map_err(sql_error)?;
        }
    }
    Ok(omitted)
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupOmissions {
    subtitle_files: usize,
    playlist_covers: usize,
}

async fn snapshot(
    source: &Path,
    destination: &Path,
    extras: &Extras,
) -> Result<BackupOmissions, String> {
    let recovery = extras.recovery_generation.is_some();
    let parent = destination.parent().ok_or("Choose a destination folder.")?;
    let temp = NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    let mut input = connect(source, true, false)
        .await
        .map_err(|error| error.to_string())?;
    let mut output = connect(temp.path(), false, false)
        .await
        .map_err(|error| error.to_string())?;
    copy_database(&mut input, &mut output).await?;
    input.close().await.map_err(sql_error)?;
    for pragma in [
        "PRAGMA journal_mode = DELETE".to_string(),
        format!("PRAGMA application_id = {APPLICATION_ID}"),
        format!("PRAGMA user_version = {VERSION}"),
        "PRAGMA secure_delete = ON".to_string(),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(pragma.as_str()))
            .execute(&mut output)
            .await
            .map_err(sql_error)?;
    }
    mark_transfer_paths(&mut output, true)
        .await
        .map_err(sql_error)?;
    for table in &manifest().tables.local {
        if has_table(&mut output, "main", table)
            .await
            .map_err(sql_error)?
        {
            sqlx::query(sqlx::AssertSqlSafe(format!("DELETE FROM \"{table}\"")))
                .execute(&mut output)
                .await
                .map_err(sql_error)?;
        }
    }
    sqlx::query("DELETE FROM settings WHERE key IN (?, ?)")
        .bind(RESTORE_RECEIPT)
        .bind(RECOVERY_PUBLISH)
        .execute(&mut output)
        .await
        .map_err(sql_error)?;
    match &extras.secrets {
        None => {
            // Playlist input and channel URLs can carry credentials in provider-specific formats.
            if has_column(&mut output, "live_data", "key")
                .await
                .map_err(sql_error)?
            {
                sqlx::query("DELETE FROM live_data WHERE key = 'playlists'")
                    .execute(&mut output)
                    .await
                    .map_err(sql_error)?;
            }
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "DELETE FROM settings WHERE key IN ({})",
                secret_list()
            )))
            .execute(&mut output)
            .await
            .map_err(sql_error)?;
        }
        // A settings row wins over the keychain in the app, so it wins here too.
        Some(values) => {
            let values: Vec<(&String, &String)> = values
                .iter()
                .filter(|(key, _)| crate::secrets::KEYS.contains(&key.as_str()))
                .collect();
            for (key, value) in values {
                sqlx::query("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)")
                    .bind(key)
                    .bind(value)
                    .execute(&mut output)
                    .await
                    .map_err(sql_error)?;
            }
        }
    }
    for table in [
        "CREATE TABLE backup_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        "CREATE TABLE backup_local (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        "CREATE TABLE backup_files (folder TEXT NOT NULL, name TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (folder, name))",
    ] {
        sqlx::query(table).execute(&mut output).await.map_err(sql_error)?;
    }
    let made = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    for (key, value) in [
        (
            "secrets",
            if extras.secrets.is_some() { "1" } else { "0" }.to_string(),
        ),
        ("app_version", env!("CARGO_PKG_VERSION").to_string()),
        ("made_at", made.to_string()),
        ("library_names", "1".to_string()),
    ] {
        sqlx::query("INSERT INTO backup_meta (key, value) VALUES (?, ?)")
            .bind(key)
            .bind(value)
            .execute(&mut output)
            .await
            .map_err(sql_error)?;
    }
    if let Some(generation) = &extras.recovery_generation {
        sqlx::query("INSERT INTO backup_meta (key, value) VALUES ('recovery_generation', ?)")
            .bind(generation)
            .execute(&mut output)
            .await
            .map_err(sql_error)?;
    }
    #[cfg(windows)]
    if let Some(credentials) = &extras.recovery_credentials {
        sqlx::query("INSERT INTO backup_meta (key, value) VALUES ('recovery_credentials', ?)")
            .bind(credentials)
            .execute(&mut output)
            .await
            .map_err(sql_error)?;
    }
    let local: Vec<(&String, &String)> = carried_local(&extras.local).collect();
    for (key, value) in local {
        sqlx::query("INSERT INTO backup_local (key, value) VALUES (?, ?)")
            .bind(key)
            .bind(value)
            .execute(&mut output)
            .await
            .map_err(sql_error)?;
    }
    // Omitted local history and old free pages don't use the artwork budget.
    let free_pages: i64 = sqlx::query_scalar("PRAGMA freelist_count")
        .fetch_one(&mut output)
        .await
        .map_err(sql_error)?;
    if free_pages > 0 {
        sqlx::query("VACUUM")
            .execute(&mut output)
            .await
            .map_err(sql_error)?;
    }
    let subtitles = extras
        .subtitle_dir
        .clone()
        .or_else(|| source.parent().map(|parent| parent.join(SUBTITLE_FOLDER)));
    let subtitle_files = match subtitles {
        Some(subtitles) => save_captions(&mut output, temp.path(), &subtitles, recovery).await?,
        None => 0,
    };
    let mut playlist_covers = 0;
    if let Some(art_dir) = &extras.art_dir {
        for name in art_names(&mut output).await.map_err(sql_error)? {
            let path = art_dir.join(&name);
            let Ok(file) = fs::File::open(&path) else {
                playlist_covers += 1;
                continue;
            };
            let Ok(meta) = file.metadata() else {
                playlist_covers += 1;
                continue;
            };
            if !meta.is_file() || meta.len() > MAX_ITEM_BYTES {
                playlist_covers += 1;
                continue;
            }
            let mut data = Vec::new();
            file.take(MAX_ITEM_BYTES + 1)
                .read_to_end(&mut data)
                .map_err(|error| error.to_string())?;
            let size = data.len() as u64;
            if size > MAX_ITEM_BYTES {
                playlist_covers += 1;
                continue;
            }
            let used = fs::metadata(temp.path())
                .map_err(|error| error.to_string())?
                .len();
            // Allow for overflow-page pointers and page splits when adding a BLOB.
            if !recovery && used.saturating_add(size + size / 64 + 16 * 1024) > MAX_BYTES {
                playlist_covers += 1;
                continue;
            }
            sqlx::query("INSERT INTO backup_files (folder, name, data) VALUES (?, ?, ?)")
                .bind(ART_FOLDER)
                .bind(name)
                .bind(data)
                .execute(&mut output)
                .await
                .map_err(sql_error)?;
        }
    }
    output.close().await.map_err(|error| error.to_string())?;
    if !recovery {
        check_file(temp.path())?;
    }
    temp.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    if extras.scheduled {
        let dir = source.parent().ok_or("Cannot locate app data.")?.to_owned();
        let path = destination.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            truongflix_server::retention::publish(
                &dir,
                &path,
                subtitle_files != 0 || playlist_covers != 0,
                temp,
            )
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("Scheduled backup or rotation failed: {e}"))?;
    } else {
        temp.persist(destination)
            .map_err(|error| error.to_string())?;
    }
    Ok(BackupOmissions {
        subtitle_files,
        playlist_covers,
    })
}

/// The window-storage preferences a backup carries (others, and oversized ones, are dropped).
fn carried_local(local: &BTreeMap<String, String>) -> impl Iterator<Item = (&String, &String)> {
    local.iter().filter(|(key, value)| {
        manifest().local_storage.carry.contains(key) && value.len() as u64 <= MAX_ITEM_BYTES
    })
}

/// Folders the settings point to (none for settings that are missing or damaged).
async fn settings_paths(db: &mut SqliteConnection) -> Result<Vec<BackupPath>, sqlx::Error> {
    let keys: Vec<&str> = folder_keys()
        .chain(manifest().settings.shares.iter().map(String::as_str))
        .collect();
    let rows: Vec<(String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT key, value FROM settings WHERE key IN ({})",
        sql_list(&keys)
    )))
    .fetch_all(db)
    .await?;
    let get = |key: &str| rows.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
    let shared: HashSet<String> = manifest()
        .settings
        .shares
        .iter()
        .filter_map(|key| get(key))
        .filter_map(|raw| serde_json::from_str::<serde_json::Map<String, Value>>(raw).ok())
        .flat_map(|shares| shares.into_iter().map(|(folder, _)| folder))
        .collect();
    let mut out: Vec<BackupPath> = Vec::new();
    for key in folder_keys() {
        let Some(raw) = get(key) else { continue };
        let paths = if manifest().settings.folders.iter().any(|k| k == key) {
            serde_json::from_str::<Vec<Value>>(raw)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        } else {
            vec![raw.to_owned()]
        };
        for path in paths.into_iter().filter(|p| !p.trim().is_empty()) {
            if !out.iter().any(|p| p.path == path) {
                out.push(BackupPath {
                    share: shared.contains(&path),
                    path,
                    key: key.to_owned(),
                    exists: false,
                });
            }
        }
    }
    Ok(out)
}

async fn inspect(db: &mut SqliteConnection) -> Result<BackupInfo, String> {
    let id: i64 = sqlx::query_scalar("PRAGMA application_id")
        .fetch_one(&mut *db)
        .await
        .map_err(|_| "This file is not a TruongFlix backup.")?;
    if id != APPLICATION_ID {
        return Err("This file is not a TruongFlix backup.".into());
    }
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *db)
        .await
        .map_err(|_| "Could not read the backup version.")?;
    if version > VERSION {
        return Err(
            "This backup is from a newer TruongFlix. Update TruongFlix, then restore it.".into(),
        );
    }
    if version < OLDEST {
        return Err("This backup requires a compatible version of TruongFlix.".into());
    }
    let result: Vec<String> = sqlx::query_scalar("PRAGMA quick_check(1)")
        .fetch_all(&mut *db)
        .await
        .map_err(|_| "The backup could not be verified.")?;
    if result.as_slice() != ["ok"] {
        return Err("The backup is damaged.".into());
    }
    let unsafe_schema: i64 =
        sqlx::query_scalar("SELECT count(*) FROM pragma_table_list WHERE type <> 'table'")
            .fetch_one(&mut *db)
            .await
            .map_err(|_| "Could not check the backup schema.")?;
    let triggers: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sqlite_schema WHERE type = 'trigger'")
            .fetch_one(&mut *db)
            .await
            .map_err(|_| "Could not check the backup schema.")?;
    if unsafe_schema != 0 || triggers != 0 {
        return Err("The backup contains an unsupported database schema.".into());
    }
    let paths = settings_paths(db)
        .await
        .map_err(|_| "The backup is missing its settings.")?;
    let secrets = if has_table(db, "main", "backup_meta")
        .await
        .map_err(sql_error)?
    {
        let flag: Option<String> =
            sqlx::query_scalar("SELECT value FROM backup_meta WHERE key = 'secrets'")
                .fetch_optional(&mut *db)
                .await
                .map_err(sql_error)?;
        flag.as_deref() == Some("1")
    } else {
        false
    };
    let (profiles, titles) = sqlx::query_as("SELECT (SELECT count(*) FROM profiles), (SELECT count(*) FROM movies) + (SELECT count(*) FROM tv_series)")
        .fetch_one(&mut *db).await.map_err(|_| "The backup is missing its library or profiles.")?;
    Ok(BackupInfo {
        version,
        secrets,
        paths,
        profiles,
        titles,
    })
}

fn check_file(path: &Path) -> Result<(), String> {
    let meta = fs::metadata(path).map_err(|error| error.to_string())?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err("Choose a TruongFlix backup file smaller than 512 MB.".into());
    }
    Ok(())
}

/// Match a whole folder prefix, including paths saved on the other desktop OS.
fn remap_path(path: &str, mappings: &[FolderMapping]) -> Option<String> {
    for mapping in mappings {
        let from = &mapping.from;
        let windows = from.as_bytes().get(1) == Some(&b':') || from.starts_with("\\\\");
        let normalize = |text: &str| {
            if windows {
                text.replace('\\', "/").to_ascii_lowercase()
            } else {
                text.to_owned()
            }
        };
        let old = normalize(from);
        let old = old.trim_end_matches('/');
        let normalized = normalize(path);
        let Some(rest) = normalized.strip_prefix(old) else {
            continue;
        };
        if !rest.is_empty() && !rest.starts_with('/') {
            continue;
        }
        // Normalization preserves byte length, so use the original casing for the suffix.
        let suffix = &path[old.len()..];
        let separator = |c| c == '/' || (windows && c == '\\');
        let mut new_path = PathBuf::from(&mapping.to);
        for part in suffix.split(separator).filter(|part| !part.is_empty()) {
            if part == "."
                || part == ".."
                || Path::new(part).components().count() != 1
                || !matches!(
                    Path::new(part).components().next(),
                    Some(std::path::Component::Normal(_))
                )
            {
                return None;
            }
            new_path.push(part);
        }
        return Some(new_path.to_string_lossy().into_owned());
    }
    None
}

fn remap_import_songs(import: &mut Value, mappings: &[FolderMapping]) -> bool {
    let Some(songs) = import.get_mut("songs").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    for song in songs {
        let Some(path) = song.get_mut("path") else {
            continue;
        };
        if let Some(next) = path
            .as_str()
            .and_then(|p| remap_path(p, mappings))
            .filter(|next| path.as_str() != Some(next))
        {
            *path = Value::String(next);
            changed = true;
        }
    }
    changed
}

async fn remap_folders(
    db: &mut SqliteConnection,
    mappings: &[FolderMapping],
) -> Result<(), sqlx::Error> {
    let mut tx = db.begin().await?;
    let nonce: String = sqlx::query_scalar("SELECT lower(hex(randomblob(16)))")
        .fetch_one(&mut *tx)
        .await?;
    for (table, column) in PATH_COLUMNS {
        // Music's and Games' tables only exist once they have been opened.
        if !has_column(&mut tx, table, column).await? {
            continue;
        }
        let read = format!("SELECT rowid, {column} FROM {table} WHERE {column} IS NOT NULL");
        let update = format!("UPDATE {table} SET {column} = ? WHERE rowid = ?");
        let rows: Vec<(i64, String)> = sqlx::query_as(sqlx::AssertSqlSafe(read.as_str()))
            .fetch_all(&mut *tx)
            .await?;
        let changes: Vec<_> = rows
            .into_iter()
            .filter_map(|(id, current)| {
                remap_path(&current, mappings)
                    .filter(|next| next != &current)
                    .map(|next| (id, next))
            })
            .collect();
        // Clear all original keys before writing destinations so a folder swap works with unique paths.
        for (id, _) in &changes {
            sqlx::query(sqlx::AssertSqlSafe(update.as_str()))
                .bind(format!("truongflix-relink:{nonce}:{id}"))
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        for (id, next) in changes {
            // Multiple folders may share a library name. Once the moving roots are
            // staged, the destination is either unchanged or already relinked.
            // Collapse only an identical mapping. Different names still conflict.
            if *table == "video_libraries" {
                let merged = sqlx::query(
                    "DELETE FROM video_libraries WHERE rowid = ? AND name = (SELECT name FROM video_libraries WHERE root = ?)",
                )
                .bind(id)
                .bind(&next)
                .execute(&mut *tx)
                .await?;
                if merged.rows_affected() != 0 {
                    continue;
                }
            }
            sqlx::query(sqlx::AssertSqlSafe(update.as_str()))
                .bind(next)
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
    }
    if has_table(&mut tx, "main", "backup_local").await? {
        let saved = sqlx::query_scalar::<_, String>(
            "SELECT value FROM backup_local WHERE key = 'truongflix:playlist-imports'",
        )
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(mut saved) =
            saved.and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok())
        {
            if let Some(imports) = saved
                .get_mut("imports")
                .and_then(serde_json::Value::as_object_mut)
            {
                imports.values_mut().for_each(|entry| {
                    remap_import_songs(entry, mappings);
                });
                sqlx::query(
                    "UPDATE backup_local SET value = ? WHERE key = 'truongflix:playlist-imports'",
                )
                .bind(saved.to_string())
                .execute(&mut *tx)
                .await?;
            }
        }
    }
    if has_column(&mut tx, "music_playlist_imports", "value").await? {
        // One import can hold ten thousand songs, so don't load the whole history at once.
        let mut last = 0;
        while let Some((rowid, value)) = sqlx::query_as::<_, (i64, String)>(
            "SELECT rowid, value FROM music_playlist_imports WHERE rowid > ? ORDER BY rowid LIMIT 1"
        ).bind(last).fetch_optional(&mut *tx).await? {
            last = rowid;
            if let Ok(mut import) = serde_json::from_str::<Value>(&value) {
                if remap_import_songs(&mut import, mappings) {
                    sqlx::query("UPDATE music_playlist_imports SET value = ? WHERE rowid = ?")
                        .bind(import.to_string()).bind(rowid).execute(&mut *tx).await?;
                }
            }
        }
    }
    let s = &manifest().settings;
    let keys: Vec<&String> = s
        .folders
        .iter()
        .chain(&s.folder)
        .chain(&s.file)
        .chain(&s.shares)
        .collect();
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT key, value FROM settings WHERE key IN ({})",
        sql_list(&keys)
    )))
    .fetch_all(&mut *tx)
    .await?;
    for row in rows {
        let key: String = row.get(0);
        let raw: String = row.get(1);
        let next = if s.folders.contains(&key) {
            serde_json::from_str::<Vec<String>>(&raw)
                .ok()
                .map(|folders| {
                    let mut seen = HashSet::new();
                    let folders: Vec<_> = folders
                        .into_iter()
                        .map(|folder| remap_path(&folder, mappings).unwrap_or(folder))
                        .filter(|folder| key != "media_directories" || seen.insert(folder.clone()))
                        .collect();
                    serde_json::to_string(&folders).expect("strings serialize")
                })
        } else if s.shares.contains(&key) {
            // A relinked folder is no longer behind the share it was on.
            serde_json::from_str::<serde_json::Map<String, Value>>(&raw)
                .ok()
                .map(|mut shares| {
                    shares.retain(|folder, _| remap_path(folder, mappings).is_none());
                    Value::Object(shares).to_string()
                })
        } else {
            remap_path(&raw, mappings)
        };
        if let Some(next) = next {
            sqlx::query("UPDATE settings SET value = ? WHERE key = ?")
                .bind(next)
                .bind(key)
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await
}

#[tauri::command]
pub async fn backup_export(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, BackupState>,
    path: PathBuf,
    include_secrets: Option<bool>,
    scheduled: Option<bool>,
    local: Option<BTreeMap<String, String>>,
) -> Result<BackupOmissions, String> {
    main_window(&window)?;
    let _lock = state.operation.lock().await;
    if path.extension().and_then(|e| e.to_str()) != Some("truongflix-backup") {
        return Err("Use the .truongflix-backup file extension.".into());
    }
    let dir = app_dir(&app)?;
    if path == dir.join(RECOVERY) {
        return Err("Choose a different location for this backup.".into());
    }
    let secrets = if include_secrets.unwrap_or(false) {
        // macOS keeps them in the database (no keychain there), which the snapshot already has.
        let values = tauri::async_runtime::spawn_blocking(crate::secrets::stored_values)
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| format!("Couldn't read the passwords and keys: {error}"))?;
        Some(values)
    } else {
        None
    };
    let subtitles = crate::storage::paths(&app).subtitles.clone();
    let extras = Extras {
        scheduled: scheduled.unwrap_or(false),
        secrets,
        local: local.unwrap_or_default(),
        art_dir: Some(crate::music::art_dir(&app)),
        subtitle_dir: Some(subtitles),
        ..Default::default()
    };
    snapshot(&dir.join(DB), &path, &extras).await
}

async fn columns(db: &mut SqliteConnection, table: &str) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT name FROM pragma_table_info(?) ORDER BY cid")
        .bind(table)
        .fetch_all(db)
        .await
}

/// Columns of a table here that must be given a value (NOT NULL, no default, not the row id).
async fn required_columns(
    db: &mut SqliteConnection,
    table: &str,
) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT name FROM pragma_table_info(?) WHERE \"notnull\" = 1 AND dflt_value IS NULL AND pk = 0")
        .bind(table)
        .fetch_all(db)
        .await
}

/// What a restore does with one portable table.
#[derive(Debug)]
enum TablePlan {
    /// An optional table the backup doesn't have: what's here stays.
    Keep,
    /// Replaced by the backup's rows, copying these columns.
    Copy(Vec<String>),
    /// An optional table the backup has and this computer doesn't yet (Music or Games never opened
    /// here, as on a fresh install): made as the backup has it (`sql`), then filled. The app adds
    /// its indexes and later columns when the feature opens.
    Create { sql: String, columns: Vec<String> },
}

impl TablePlan {
    fn columns(&self) -> Option<&[String]> {
        match self {
            TablePlan::Keep => None,
            TablePlan::Copy(columns) | TablePlan::Create { columns, .. } => Some(columns),
        }
    }
}

/// Settings that belong with an optional feature's data: (the table holding that data, the prefix
/// of its setting keys). A backup without that data leaves them as they are here: the music folders
/// gone with the songs still here would make the next scan remove every song.
const FEATURE_SETTINGS: &[(&str, &str)] =
    &[("music_tracks", "music_"), ("games_library", "games_")];

/// Setting keys a restore leaves as they are here, given what it does with each table.
fn kept_feature_settings(plans: &[TablePlan]) -> Vec<&'static str> {
    let tables = portable_tables();
    let mut out = Vec::new();
    for (table, prefix) in FEATURE_SETTINGS {
        let kept = tables
            .iter()
            .zip(plans)
            .any(|(t, plan)| t == table && matches!(plan, TablePlan::Keep));
        if kept {
            out.extend(every_setting_key().filter(|key| key.starts_with(prefix)));
        }
    }
    out
}

fn every_setting_key() -> impl Iterator<Item = &'static str> {
    let s = &manifest().settings;
    s.plain
        .iter()
        .chain(&s.file)
        .chain(&s.folders)
        .chain(&s.folder)
        .chain(&s.shares)
        .chain(&s.secret)
        .chain(&s.account)
        .map(String::as_str)
}

/// The backup's `CREATE TABLE` statement for `table`, if it is one this restore can run.
async fn table_sql(source: &mut SqliteConnection, table: &str) -> Result<String, String> {
    let sql: Option<String> =
        sqlx::query_scalar("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
            .bind(table)
            .fetch_optional(source)
            .await
            .map_err(sql_error)?
            .flatten();
    let sql = sql.unwrap_or_default();
    // One plain table definition (SQLite keeps it normalised, without a schema name).
    // Only restore the expected optional table from the bundled manifest.
    let plain = sql.split_once('(').is_some_and(|(prefix, body)| {
        let expected = format!("CREATE TABLE {table}");
        let quoted = format!("CREATE TABLE \"{table}\"");
        (prefix.trim().eq_ignore_ascii_case(&expected)
            || prefix.trim().eq_ignore_ascii_case(&quoted))
            && body.trim_end().ends_with(')')
            && !sql.contains(';')
    });
    if !plain {
        return Err(format!(
            "The backup has an unsupported definition of {table}."
        ));
    }
    Ok(sql)
}

/// For each portable table, the columns to copy: those both the backup and this computer have.
/// Columns added by a later update just take their defaults, and columns this version doesn't
/// know are left behind.
async fn check_schema(
    source: &mut SqliteConnection,
    destination: &mut SqliteConnection,
) -> Result<Vec<TablePlan>, String> {
    let mut tables = Vec::new();
    for table in portable_tables() {
        let source_cols = columns(source, table)
            .await
            .map_err(|error| error.to_string())?;
        let dest_cols = columns(destination, table)
            .await
            .map_err(|error| error.to_string())?;
        if is_optional(table) && source_cols.is_empty() {
            tables.push(TablePlan::Keep);
            continue;
        }
        // Older backups emptied this local table. A new backup can deliberately clear
        // all custom names, so only preserve existing names for the old placeholder.
        if table == "video_libraries"
            && !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM video_libraries)")
                .fetch_one(&mut *source)
                .await
                .map_err(sql_error)?
            && (!has_table(source, "main", "backup_meta")
                .await
                .map_err(sql_error)?
                || !sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT 1 FROM backup_meta WHERE key = 'library_names')",
                )
                .fetch_one(&mut *source)
                .await
                .map_err(sql_error)?)
        {
            tables.push(TablePlan::Keep);
            continue;
        }
        if is_optional(table) && dest_cols.is_empty() {
            let sql = table_sql(source, table).await?;
            tables.push(TablePlan::Create {
                sql,
                columns: source_cols,
            });
            continue;
        }
        if dest_cols.is_empty() || source_cols.is_empty() {
            return Err(format!("The backup is missing required data in {table}."));
        }
        let required = required_columns(destination, table)
            .await
            .map_err(|error| error.to_string())?;
        if required.iter().any(|column| !source_cols.contains(column)) {
            return Err(format!("The backup is missing required data in {table}."));
        }
        tables.push(TablePlan::Copy(
            dest_cols
                .into_iter()
                .filter(|column| source_cols.contains(column))
                .collect(),
        ));
    }
    Ok(tables)
}

fn copy_file(dir: &Path, path: &Path, recovery: bool) -> Result<NamedTempFile, String> {
    if !recovery {
        check_file(path)?;
    }
    let limit = if recovery { u64::MAX - 1 } else { MAX_BYTES };
    let mut input = fs::File::open(path)
        .map_err(|error| error.to_string())?
        .take(limit + 1);
    let mut temp = NamedTempFile::new_in(dir).map_err(|error| error.to_string())?;
    if std::io::copy(&mut input, &mut temp).map_err(|error| error.to_string())? > limit {
        return Err("The backup exceeds 512 MB.".into());
    }
    temp.flush().map_err(|error| error.to_string())?;
    Ok(temp)
}

#[tauri::command]
pub async fn backup_inspect(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, BackupState>,
    path: PathBuf,
) -> Result<BackupPreview, String> {
    main_window(&window)?;
    let _lock = state.operation.lock().await;
    let dir = app_dir(&app)?;
    let recovery = path
        .canonicalize()
        .ok()
        .zip(dir.join(RECOVERY).canonicalize().ok())
        .is_some_and(|(a, b)| a == b);
    let copy_dir = dir.clone();
    let file = tauri::async_runtime::spawn_blocking(move || copy_file(&copy_dir, &path, recovery))
        .await
        .map_err(|error| error.to_string())??;
    let mut source = connect(file.path(), true, true)
        .await
        .map_err(|_| "Could not open the backup file.")?;
    let mut info = inspect(&mut source).await?;
    let mut dest = connect(&dir.join(DB), true, false)
        .await
        .map_err(|error| error.to_string())?;
    check_schema(&mut source, &mut dest).await?;
    source.close().await.map_err(|error| error.to_string())?;
    let available = crate::scanner::check_directories(
        info.paths.iter().map(|path| path.path.clone()).collect(),
    )
    .await;
    for (path, exists) in info.paths.iter_mut().zip(available) {
        path.exists = exists;
    }
    let mut nonce = [0; 16];
    getrandom::getrandom(&mut nonce).map_err(|error| error.to_string())?;
    let token: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
    *state.preview.lock().await = Some(Preview {
        token: token.clone(),
        file,
        recovery,
    });
    Ok(BackupPreview { token, info })
}

#[derive(Default, Serialize, Deserialize)]
struct RestoreContext {
    recovery: bool,
    preferences: BTreeMap<String, String>,
}

#[cfg(test)]
async fn stage(dir: &Path, path: &Path, mappings: Vec<FolderMapping>) -> Result<(), String> {
    stage_with_context(dir, path, mappings, RestoreContext::default()).await
}

async fn stage_with_context(
    dir: &Path,
    path: &Path,
    mut mappings: Vec<FolderMapping>,
    context: RestoreContext,
) -> Result<(), String> {
    let copy_dir = dir.to_path_buf();
    let copy_path = path.to_path_buf();
    let recovery = context.recovery;
    let temp =
        tauri::async_runtime::spawn_blocking(move || copy_file(&copy_dir, &copy_path, recovery))
            .await
            .map_err(|error| error.to_string())??;
    let mut db = connect(temp.path(), false, false)
        .await
        .map_err(|_| "Could not open the backup file.")?;
    let info = inspect(&mut db).await?;
    let mut seen = HashSet::new();
    for mapping in &mappings {
        if !info.paths.iter().any(|p| p.path == mapping.from) || !seen.insert(&mapping.from) {
            return Err("The folder list in the backup changed. Select the backup again.".into());
        }
        let to = Path::new(&mapping.to);
        if !to.is_absolute() || !to.is_dir() {
            return Err(format!(
                "The replacement folder is unavailable: {}",
                mapping.to
            ));
        }
    }
    mappings.sort_by_key(|mapping| std::cmp::Reverse(mapping.from.len()));
    if !mappings.is_empty() {
        remap_folders(&mut db, &mappings).await.map_err(|_| {
            "Could not relink the backup. Choose separate folders for different library names or files with the same relative path."
        })?;
    }
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS backup_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    )
    .execute(&mut db)
    .await
    .map_err(sql_error)?;
    sqlx::query("INSERT OR REPLACE INTO backup_meta (key, value) VALUES ('restore_context', ?)")
        .bind(serde_json::to_string(&context).map_err(|error| error.to_string())?)
        .execute(&mut db)
        .await
        .map_err(sql_error)?;
    db.close().await.map_err(|error| error.to_string())?;
    temp.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temp.persist(dir.join(PENDING))
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn backup_stage_restore(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, BackupState>,
    token: String,
    mappings: Vec<FolderMapping>,
    local: Option<BTreeMap<String, String>>,
) -> Result<(), String> {
    main_window(&window)?;
    let _lock = state.operation.lock().await;
    let mut preview = state.preview.lock().await;
    let candidate = preview
        .as_ref()
        .filter(|candidate| candidate.token == token)
        .ok_or("Select the backup again before restoring.")?;
    let local = local.unwrap_or_default();
    let preferences = carried_local(&local)
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let context = RestoreContext {
        recovery: candidate.recovery,
        preferences,
    };
    stage_with_context(&app_dir(&app)?, candidate.file.path(), mappings, context).await?;
    preview.take();
    app.request_restart();
    Ok(())
}

/// Puts the backup's playlist covers in `art_dir` (names are made from the picture, so one
/// that's already there is the same picture).
async fn restore_art(db: &mut SqliteConnection, art_dir: &Path) -> Result<(), String> {
    if !has_table(db, "incoming", "backup_files")
        .await
        .map_err(sql_error)?
    {
        return Ok(());
    }
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM incoming.backup_files WHERE folder = ? AND length(data) <= ?",
    )
    .bind(ART_FOLDER)
    .bind(MAX_ITEM_BYTES as i64)
    .fetch_all(&mut *db)
    .await
    .map_err(sql_error)?;
    let names: Vec<_> = names
        .into_iter()
        .filter(|name| crate::music::valid_art_name(name) && !art_dir.join(name).is_file())
        .collect();
    if names.is_empty() {
        return Ok(());
    }
    fs::create_dir_all(art_dir)
        .map_err(|error| format!("Could not save the playlist covers: {error}"))?;
    for name in names {
        let data: Vec<u8> = sqlx::query_scalar(
            "SELECT data FROM incoming.backup_files WHERE folder = ? AND name = ?",
        )
        .bind(ART_FOLDER)
        .bind(&name)
        .fetch_one(&mut *db)
        .await
        .map_err(sql_error)?;
        let mut temp = NamedTempFile::new_in(art_dir).map_err(|error| error.to_string())?;
        temp.write_all(&data).map_err(|error| error.to_string())?;
        temp.persist(art_dir.join(name))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

async fn restore_captions(db: &mut SqliteConnection, directory: &Path) -> Result<(), String> {
    if !has_table(db, "incoming", "backup_files")
        .await
        .map_err(sql_error)?
        || !has_column(db, "subtitles", "file_path")
            .await
            .map_err(sql_error)?
    {
        return Ok(());
    }
    let names: HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT name FROM incoming.backup_files WHERE folder = ? AND length(data) <= ?",
    )
    .bind(SUBTITLE_FOLDER)
    .bind(MAX_ITEM_BYTES as i64)
    .fetch_all(&mut *db)
    .await
    .map_err(sql_error)?
    .into_iter()
    .collect();
    if names.is_empty() {
        return Ok(());
    }
    let paths: Vec<String> = sqlx::query_scalar("SELECT DISTINCT file_path FROM main.subtitles")
        .fetch_all(&mut *db)
        .await
        .map_err(sql_error)?;
    let mut output = None;
    for path in paths {
        let Some(ext) = caption_extension(Path::new(&path)) else {
            continue;
        };
        let key = caption_key(&path);
        if !names.contains(&key) {
            continue;
        }
        let mut files = Vec::new();
        for name in [key.clone(), format!("{key}{ORIGINAL_SUFFIX}")] {
            if !names.contains(&name) {
                continue;
            }
            let data: Vec<u8> = sqlx::query_scalar("SELECT data FROM incoming.backup_files WHERE folder = ? AND name = ? AND length(data) <= ?")
                .bind(SUBTITLE_FOLDER).bind(name).bind(MAX_ITEM_BYTES as i64).fetch_one(&mut *db).await.map_err(sql_error)?;
            files.push(data);
        }
        if output.is_none() {
            fs::create_dir_all(directory).map_err(|error| error.to_string())?;
            output = Some(
                tempfile::Builder::new()
                    .prefix("restored-")
                    .tempdir_in(directory)
                    .map_err(|error| error.to_string())?
                    .keep(),
            );
        }
        let dest = output.as_ref().unwrap();
        let target = dest.join(format!("{key}.{ext}"));
        for (index, data) in files.into_iter().enumerate() {
            let file = if index == 0 {
                target.clone()
            } else {
                caption_original(&target)
            };
            let mut temp = NamedTempFile::new_in(dest).map_err(|error| error.to_string())?;
            temp.write_all(&data).map_err(|error| error.to_string())?;
            temp.as_file()
                .sync_all()
                .map_err(|error| error.to_string())?;
            temp.persist_noclobber(file)
                .map_err(|error| error.to_string())?;
        }
        sqlx::query("UPDATE main.subtitles SET file_path = ? WHERE file_path = ?")
            .bind(target.to_string_lossy().as_ref())
            .bind(path)
            .execute(&mut *db)
            .await
            .map_err(sql_error)?;
    }
    Ok(())
}

/// Songs whose cover isn't in this computer's cover folder are read again at the next scan
/// (a cover is made when a song is read, and an unchanged song isn't read again).
async fn rescan_missing_art(db: &mut SqliteConnection, art_dir: &Path) -> Result<(), sqlx::Error> {
    if !has_column(db, "music_tracks", "art").await?
        || !has_column(db, "music_tracks", "file_mtime").await?
    {
        return Ok(());
    }
    let names: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT art FROM main.music_tracks WHERE art IS NOT NULL")
            .fetch_all(&mut *db)
            .await?;
    let missing: Vec<String> = names
        .into_iter()
        .filter(|name| !art_dir.join(name).is_file())
        .collect();
    for chunk in missing.chunks(400) {
        let marks = vec!["?"; chunk.len()].join(", ");
        let update = format!(
            "UPDATE main.music_tracks SET art = NULL, file_mtime = 0 WHERE art IN ({marks})"
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(update.as_str()));
        for name in chunk {
            query = query.bind(name);
        }
        query.execute(&mut *db).await?;
    }
    Ok(())
}

/// Publish a prepared undo snapshot only after the live restore committed. A restart between
/// commit and publication completes the same operation before it can accept another restore.
async fn publish_recovery(dir: &Path) -> Result<(), String> {
    let path = dir.join(DB);
    if !path.is_file() {
        return Ok(());
    }
    let mut db = connect(&path, false, false).await.map_err(sql_error)?;
    if !has_table(&mut db, "main", "settings")
        .await
        .map_err(sql_error)?
    {
        return Ok(());
    }
    let committed: i64 = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM settings WHERE key = ?)")
        .bind(RECOVERY_PUBLISH)
        .fetch_one(&mut db)
        .await
        .map_err(sql_error)?;
    let next = dir.join(RECOVERY_NEXT);
    match fs::symlink_metadata(&next) {
        Ok(_) if committed != 0 => fs::rename(&next, dir.join(RECOVERY)),
        Ok(_) => fs::remove_file(&next),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
    .map_err(|e| format!("Could not publish the previous data backup: {e}"))?;
    if committed != 0 {
        sqlx::query("DELETE FROM settings WHERE key = ?")
            .bind(RECOVERY_PUBLISH)
            .execute(&mut db)
            .await
            .map_err(sql_error)?;
    }
    Ok(())
}

// Transfer sessions stay local. Keep the title and each profile's progress in the snapshot, but
// hide an incomplete copy until a scan sees it ready, or a local transfer takes responsibility.
async fn mark_transfer_paths(
    db: &mut SqliteConnection,
    exporting: bool,
) -> Result<(), sqlx::Error> {
    if !has_column(db, "torrents", "file_paths").await?
        || !has_column(db, "torrents", "completed_at").await?
    {
        return Ok(());
    }
    let (value, filter) = if exporting {
        (1, "WHERE t.completed_at IS NULL")
    } else {
        (0, "")
    };
    for table in ["movies", "episodes"] {
        if has_column(db, table, "awaiting_download").await? {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE main.{table} SET awaiting_download = {value} WHERE file_path IN (
                    SELECT p.value FROM main.torrents t, json_each(CASE WHEN json_valid(t.file_paths) THEN t.file_paths ELSE '[]' END) p {filter}
                )"
            ))).execute(&mut *db).await?;
        }
    }
    Ok(())
}

async fn rebind_torrent_titles(db: &mut SqliteConnection) -> Result<(), sqlx::Error> {
    if !has_column(db, "torrents", "movie_id").await?
        || !has_column(db, "torrents", "series_id").await?
    {
        return Ok(());
    }
    sqlx::query("
        UPDATE main.torrents SET
          movie_id = CASE WHEN media_kind = 'movie' THEN (
            SELECT m.id FROM json_each(CASE WHEN json_valid(torrents.file_paths) THEN torrents.file_paths ELSE '[]' END) p
            JOIN main.movies m ON m.file_path = p.value
            WHERE torrents.tmdb_id IS NULL OR m.tmdb_id = torrents.tmdb_id
            LIMIT 1
          ) END,
          series_id = CASE WHEN media_kind = 'tv' THEN (
            SELECT MIN(e.series_id) FROM json_each(CASE WHEN json_valid(torrents.file_paths) THEN torrents.file_paths ELSE '[]' END) p
            JOIN main.episodes e ON e.file_path = p.value
            JOIN main.tv_series s ON s.id = e.series_id
            WHERE torrents.tmdb_id IS NULL OR s.tmdb_id = torrents.tmdb_id
            HAVING COUNT(DISTINCT e.series_id) = 1
          ) END
    ").execute(db).await?;
    Ok(())
}

/// Replaces the live data in one transaction and publishes the undo snapshot after commit.
/// `local_secrets` holds the keychain settings that a password-free backup must preserve.
async fn apply_restore(
    dir: &Path,
    pending: &Path,
    local_secrets: &[String],
    art_dir: Option<&Path>,
    subtitle_dir: Option<&Path>,
) -> Result<Restored, String> {
    publish_recovery(dir).await?;
    let mut source = connect(pending, true, true)
        .await
        .map_err(|error| error.to_string())?;
    let info = inspect(&mut source).await?;
    let context = if has_table(&mut source, "main", "backup_meta")
        .await
        .map_err(sql_error)?
    {
        let saved: Option<String> =
            sqlx::query_scalar("SELECT value FROM backup_meta WHERE key = 'restore_context'")
                .fetch_optional(&mut source)
                .await
                .map_err(sql_error)?;
        saved
            .and_then(|data| serde_json::from_str::<RestoreContext>(&data).ok())
            .unwrap_or_default()
    } else {
        RestoreContext::default()
    };
    // Only the explicit local undo can reactivate earlier local trash and missing-file state.
    let incoming_generation: Option<String> = if context.recovery
        && has_table(&mut source, "main", "backup_meta")
            .await
            .map_err(sql_error)?
    {
        sqlx::query_scalar("SELECT value FROM backup_meta WHERE key = 'recovery_generation'")
            .fetch_optional(&mut source)
            .await
            .map_err(sql_error)?
    } else {
        None
    };
    #[cfg(windows)]
    let (restore_credentials, previous_credentials) = {
        let restore = if context.recovery {
            let protected: Option<Vec<u8>> = sqlx::query_scalar(
                "SELECT value FROM backup_meta WHERE key = 'recovery_credentials'",
            )
            .fetch_optional(&mut source)
            .await
            .map_err(sql_error)?;
            protected.map(recovery_credentials::open).transpose()?
        } else {
            None
        };
        let previous = match crate::secrets::stored_values() {
            Ok(values) => Some(recovery_credentials::seal(&values)?),
            Err(error) if info.secrets || restore.is_some() => {
                return Err(format!(
                    "Could not save your current Windows credentials before restoring. {error}"
                ));
            }
            Err(_) => None,
        };
        (restore, previous)
    };
    let live = dir.join(DB);
    let mut dest = connect(&live, false, false)
        .await
        .map_err(|error| error.to_string())?;
    let plans = check_schema(&mut source, &mut dest).await?;
    source.close().await.map_err(|error| error.to_string())?;
    let previous_generation: String = if has_table(&mut dest, "main", "local_recovery_generation")
        .await
        .map_err(sql_error)?
    {
        sqlx::query_scalar("SELECT COALESCE((SELECT generation FROM local_recovery_generation WHERE slot = 1), lower(hex(randomblob(16))) )")
            .fetch_one(&mut dest).await.map_err(sql_error)?
    } else {
        sqlx::query_scalar("SELECT lower(hex(randomblob(16)))")
            .fetch_one(&mut dest)
            .await
            .map_err(sql_error)?
    };
    // Settings of a feature whose data the backup doesn't have stay with that data here (none:
    // `''`, since `key NOT IN (NULL)` would match no key at all).
    let feature_kept = kept_feature_settings(&plans);
    let feature_kept = if feature_kept.is_empty() {
        "''".to_string()
    } else {
        sql_list(&feature_kept)
    };
    // Keep database values and, on Windows, the protected per-user credential snapshot.
    snapshot(
        &live,
        &dir.join(RECOVERY_NEXT),
        &Extras {
            secrets: Some(BTreeMap::new()),
            scheduled: false,
            local: context.preferences,
            art_dir: art_dir.map(Path::to_path_buf),
            subtitle_dir: subtitle_dir.map(Path::to_path_buf),
            recovery_generation: Some(previous_generation.clone()),
            #[cfg(windows)]
            recovery_credentials: previous_credentials,
        },
    )
    .await
    .map_err(|error| format!("Could not save your current data before restoring. {error}"))?;
    let mut uri = tauri::Url::from_file_path(pending).map_err(|_| "Invalid backup file path.")?;
    uri.query_pairs_mut()
        .append_pair("mode", "ro")
        .append_pair("immutable", "1");
    sqlx::query("ATTACH DATABASE ? AS incoming")
        .bind(uri.as_str())
        .execute(&mut dest)
        .await
        .map_err(|error| error.to_string())?;

    // Files first: a restore that fails later leaves only spare covers in the cache.
    if let Some(art_dir) = art_dir {
        restore_art(&mut dest, art_dir).await?;
    }
    let mut local = BTreeMap::new();
    if has_table(&mut dest, "incoming", "backup_local")
        .await
        .map_err(sql_error)?
    {
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT key, value FROM incoming.backup_local")
                .fetch_all(&mut dest)
                .await
                .map_err(sql_error)?;
        let rows: BTreeMap<String, String> = rows.into_iter().collect();
        local = carried_local(&rows)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
    }

    let mut tx = dest.begin().await.map_err(|error| error.to_string())?;
    // Existing local snapshots belong to the pre-restore profile and playlist ID namespace.
    for (table, state) in [
        ("trash", "snapshot"),
        ("missing_media", "snapshot"),
        ("music_missing", "state"),
    ] {
        if has_column(&mut tx, table, state).await.map_err(sql_error)? {
            let update = format!(
                "UPDATE main.{table} SET {state} = json_set({state}, '$.recoveryGeneration', ?)
                WHERE CASE WHEN json_valid({state}) THEN json_type({state}) = 'object'
                    AND json_type({state}, '$.recoveryGeneration') IS NULL ELSE 0 END"
            );
            sqlx::query(sqlx::AssertSqlSafe(update.as_str()))
                .bind(&previous_generation)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
        }
    }
    sqlx::query("CREATE TABLE IF NOT EXISTS local_recovery_generation (slot INTEGER PRIMARY KEY, generation TEXT NOT NULL)")
        .execute(&mut *tx).await.map_err(sql_error)?;
    sqlx::query("INSERT OR REPLACE INTO main.local_recovery_generation (slot, generation) VALUES (1, COALESCE(?, lower(hex(randomblob(16)))))")
        .bind(incoming_generation).execute(&mut *tx).await.map_err(sql_error)?;
    if has_table(&mut tx, "main", "local_file_identity")
        .await
        .map_err(sql_error)?
    {
        sqlx::query("DELETE FROM main.local_file_identity")
            .execute(&mut *tx)
            .await
            .map_err(sql_error)?;
    }
    if has_table(&mut tx, "main", "local_removed_media_folders")
        .await
        .map_err(sql_error)?
    {
        sqlx::query("DELETE FROM main.local_removed_media_folders")
            .execute(&mut *tx)
            .await
            .map_err(sql_error)?;
    }
    let tables = portable_tables();
    // Shared data can remain when an older backup omits a feature. Personal rows still point at
    // the old profiles, which this restore replaces; the recovery backup retains those rows.
    let omitted = |table: &str| {
        tables
            .iter()
            .zip(&plans)
            .any(|(t, plan)| *t == table && matches!(plan, TablePlan::Keep))
    };
    for table in [
        "browse_feedback",
        "music_playlist_tracks",
        "music_playlists",
        "music_plays",
        "music_favourites",
        "music_pins",
        "music_playlist_imports",
    ] {
        if omitted(table) && has_table(&mut tx, "main", table).await.map_err(sql_error)? {
            sqlx::query(sqlx::AssertSqlSafe(format!("DELETE FROM main.{table}")))
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
        }
    }
    if omitted("games_play_sessions")
        && has_column(&mut tx, "games_play_sessions", "profile_id")
            .await
            .map_err(sql_error)?
    {
        sqlx::query("DELETE FROM main.games_play_sessions WHERE profile_id IS NOT NULL")
            .execute(&mut *tx)
            .await
            .map_err(sql_error)?;
    }
    let carried = sql_list(&carried_with_secrets());
    for (table, plan) in tables.iter().zip(&plans).rev() {
        if !matches!(plan, TablePlan::Copy(_)) {
            continue; // kept as it is here, or not here yet
        }
        let keep = match *table {
            // The backup's passwords and keys replace these; the ones it doesn't have stay.
            "settings" if context.recovery => format!(" WHERE key NOT IN ({feature_kept})"),
            "settings" if info.secrets => format!(" WHERE key NOT IN ({feature_kept}) AND (key NOT IN ({carried}) OR key IN (SELECT key FROM incoming.settings))"),
            // Passwords, keys and their account settings set on this computer stay.
            "settings" => format!(" WHERE key NOT IN ({feature_kept}) AND key NOT IN ({carried})"),
            "live_data" if !info.secrets && plan.columns().is_some_and(|cols| cols.iter().any(|column| column == "key")) => " WHERE key <> 'playlists'".to_string(),
            _ => String::new(),
        };
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM main.{table}{keep}"
        )))
        .execute(&mut *tx)
        .await
        .map_err(|error| error.to_string())?;
    }
    for (table, plan) in tables.iter().zip(&plans) {
        if let TablePlan::Create { sql, .. } = plan {
            // Unqualified, it is made in the live database (`main`).
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .execute(&mut *tx)
                .await
                .map_err(|error| format!("Could not restore {table}: {error}"))?;
            if !has_table(&mut tx, "main", table).await.map_err(sql_error)? {
                return Err(format!("Could not restore {table}."));
            }
        }
        let Some(columns) = plan.columns() else {
            continue;
        };
        if columns.is_empty() {
            continue; // nothing in common (every column here has a default): left empty
        }
        // Quote every identifier, including columns of a newly restored optional table.
        let filter_live =
            !info.secrets && *table == "live_data" && columns.iter().any(|column| column == "key");
        let columns = columns
            .iter()
            .map(|name| format!("\"{}\"", name.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(", ");
        let (insert, filter) = match *table {
            "settings" if info.secrets || context.recovery => (
                "INSERT OR REPLACE",
                format!(" WHERE key NOT IN ({feature_kept})"),
            ),
            // An older backup may still fill in secrets this computer doesn't have.
            "settings" => {
                let mut kept: Vec<&str> = local_secrets.iter().map(String::as_str).collect();
                kept.extend(manifest().settings.account.iter().map(String::as_str));
                (
                    "INSERT OR IGNORE",
                    format!(
                        " WHERE key NOT IN ({}) AND key NOT IN ({feature_kept})",
                        sql_list(&kept)
                    ),
                )
            }
            "live_data" if filter_live => ("INSERT", " WHERE key <> 'playlists'".to_string()),
            _ => ("INSERT", String::new()),
        };
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "{insert} INTO main.{table} ({columns}) SELECT {columns} FROM incoming.{table}{filter}"
        )))
        .execute(&mut *tx)
        .await
        .map_err(|error| format!("Could not restore {table}: {error}"))?;
    }
    #[cfg(windows)]
    if let Some(credentials) = restore_credentials {
        // The normal startup migration consumes these rows and verifies the vault write. Empty
        // rows clear credentials that were absent and that the now-reversed import introduced.
        for &key in crate::secrets::KEYS {
            sqlx::query("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)")
                .bind(key)
                .bind(credentials.get(key).map(String::as_str).unwrap_or_default())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
        }
    }
    let songs_restored = tables
        .iter()
        .zip(&plans)
        .any(|(table, plan)| *table == "music_tracks" && plan.columns().is_some());
    if tables
        .iter()
        .zip(&plans)
        .any(|(table, plan)| *table == "subtitles" && plan.columns().is_some())
    {
        let default = dir.join(SUBTITLE_FOLDER);
        restore_captions(&mut tx, subtitle_dir.unwrap_or(&default)).await?;
    }
    rebind_torrent_titles(&mut tx).await.map_err(sql_error)?;
    mark_transfer_paths(&mut tx, false)
        .await
        .map_err(sql_error)?;
    if let Some(art_dir) = art_dir.filter(|_| songs_restored) {
        rescan_missing_art(&mut tx, art_dir)
            .await
            .map_err(|error| format!("Could not restore music_tracks: {error}"))?;
    }
    let folders: Vec<_> = settings_paths(&mut tx)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.path)
        .collect();
    let available = crate::scanner::check_directories(folders.clone()).await;
    let missing = folders
        .into_iter()
        .zip(available)
        .filter_map(|(path, exists)| (!exists).then_some(path))
        .collect();
    let receipt = sqlx::query_scalar("SELECT lower(hex(randomblob(16)))")
        .fetch_one(&mut *tx)
        .await
        .map_err(sql_error)?;
    let restored = Restored {
        local,
        missing,
        clear_local: context.recovery,
        receipt,
    };
    // Apply the WebView's preferences on the next boot even if this startup is interrupted.
    sqlx::query("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)")
        .bind(RESTORE_RECEIPT)
        .bind(serde_json::to_string(&restored).map_err(|e| e.to_string())?)
        .execute(&mut *tx)
        .await
        .map_err(sql_error)?;
    sqlx::query("INSERT OR REPLACE INTO settings(key, value) VALUES (?, '1')")
        .bind(RECOVERY_PUBLISH)
        .execute(&mut *tx)
        .await
        .map_err(sql_error)?;
    tx.commit().await.map_err(sql_error)?;
    let _ = dest.close().await;
    // The database is already restored. Keep the marker and staged recovery if publication fails.
    if let Err(error) = publish_recovery(dir).await {
        eprintln!("[backup] {error}");
    }
    Ok(restored)
}

pub fn restore_at_startup(app: &AppHandle) {
    let Ok(dir) = app_dir(app) else { return };
    if let Err(error) = tauri::async_runtime::block_on(publish_recovery(&dir)) {
        eprintln!("[backup] {error}");
    }
    let pending = dir.join(PENDING);
    if !pending.is_file() {
        return;
    }
    // Claim the request before applying it. A crash cannot silently replay the restore.
    let claimed = dir.join("restore-in-progress.db");
    let result = match fs::rename(&pending, &claimed) {
        Ok(()) => {
            // If the keychain can't be read, keep every secret out of the restore to be safe.
            let local_secrets = crate::secrets::stored_keys()
                .unwrap_or_else(|_| crate::secrets::KEYS.iter().map(|k| k.to_string()).collect());
            let art_dir = crate::music::art_dir(app);
            let subtitles = Some(crate::storage::paths(app).subtitles.clone());
            let result = tauri::async_runtime::block_on(apply_restore(
                &dir,
                &claimed,
                &local_secrets,
                Some(&art_dir),
                subtitles.as_deref(),
            ));
            if result.is_ok() {
                let _ = fs::remove_file(claimed);
            }
            result
        }
        Err(error) => Err(error.to_string()),
    };
    *app.state::<BackupState>().restore_error.lock().unwrap() = result.err();
}

async fn read_restore_receipt(path: &Path) -> Result<Option<Restored>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let mut db = connect(path, true, false).await.map_err(sql_error)?;
    if !has_table(&mut db, "main", "settings")
        .await
        .map_err(sql_error)?
    {
        return Ok(None);
    }
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
        .bind(RESTORE_RECEIPT)
        .fetch_optional(&mut db)
        .await
        .map_err(sql_error)?;
    value
        .map(|value| serde_json::from_str(&value).map_err(|e| e.to_string()))
        .transpose()
}

async fn acknowledge_restore(path: &Path, receipt: &str) -> Result<(), String> {
    let mut db = connect(path, false, false).await.map_err(sql_error)?;
    sqlx::query("DELETE FROM settings WHERE key = ? AND json_extract(value, '$.receipt') = ?")
        .bind(RESTORE_RECEIPT)
        .bind(receipt)
        .execute(&mut db)
        .await
        .map_err(sql_error)?;
    Ok(())
}

/// After a restart that restored a backup: what the UI finishes (`None` when nothing was restored).
#[tauri::command]
pub async fn backup_restore_result(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, BackupState>,
) -> Result<Option<Restored>, String> {
    main_window(&window)?;
    if let Some(error) = state.restore_error.lock().unwrap().take() {
        return Err(error);
    }
    read_restore_receipt(&app_dir(&app)?.join(DB)).await
}

#[tauri::command]
pub async fn backup_ack_restore(
    window: WebviewWindow,
    app: AppHandle,
    receipt: String,
) -> Result<(), String> {
    main_window(&window)?;
    acknowledge_restore(&app_dir(&app)?.join(DB), &receipt).await
}

#[tauri::command]
pub fn backup_recovery_path(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Option<PathBuf>, String> {
    main_window(&window)?;
    let path = app_dir(&app)?.join(RECOVERY);
    Ok(path.is_file().then_some(path))
}

#[cfg(test)]
mod tests;
