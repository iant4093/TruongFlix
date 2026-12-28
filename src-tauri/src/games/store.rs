//! Reads the games library and settings from the app database, so commands act on the folders
//! recorded there rather than on paths the page hands over.

use std::time::Duration;

use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{ConnectOptions, Connection, SqliteConnection};
use tauri::AppHandle;

pub struct GameRecord {
    pub installer_dir: Option<String>,
    pub installer_file: Option<String>,
    pub installer_digest: Option<String>,
    pub install_dir: Option<String>,
    pub exe_path: Option<String>,
    pub info_hash: Option<String>,
    pub status: String,
}

async fn connect(app: &AppHandle, read_only: bool) -> Result<SqliteConnection, String> {
    let path = crate::storage::paths(app)
        .config
        .join(crate::storage::DATABASE);
    SqliteConnectOptions::new()
        .filename(path)
        .read_only(read_only)
        .busy_timeout(Duration::from_secs(5))
        .pragma("trusted_schema", "OFF")
        .connect()
        .await
        .map_err(|e| format!("Couldn't read the library: {e}"))
}

fn text(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub async fn game(app: &AppHandle, id: i64) -> Result<GameRecord, String> {
    type GameRow = (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
    );
    let mut db = connect(app, true).await?;
    let row: Option<GameRow> =
        sqlx::query_as("SELECT installer_dir, installer_file, installer_digest, install_dir, exe_path, info_hash, status FROM games_library WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut db)
            .await
            .map_err(|e| e.to_string())?;
    let _ = db.close().await;
    let (installer_dir, installer_file, installer_digest, install_dir, exe_path, info_hash, status) =
        row.ok_or("This game is no longer in the library.")?;
    Ok(GameRecord {
        installer_dir: text(installer_dir),
        installer_file: text(installer_file),
        installer_digest: text(installer_digest),
        install_dir: text(install_dir),
        exe_path: text(exe_path),
        info_hash: text(info_hash),
        status,
    })
}

pub async fn pinned_installer_dir(app: &AppHandle, hash: &str) -> Result<Option<String>, String> {
    let mut db = connect(app, true).await?;
    sqlx::query_scalar("SELECT installer_dir FROM games_library WHERE info_hash = ? AND installer_dir IS NOT NULL AND installer_file IS NOT NULL AND installer_digest IS NOT NULL LIMIT 1")
        .bind(hash).fetch_optional(&mut db).await.map_err(|e| e.to_string())
}

pub async fn pin_installer(
    app: &AppHandle,
    hash: &str,
    dir: &str,
    file: &str,
    digest: &str,
) -> Result<(), String> {
    let mut db = connect(app, false).await?;
    let result = sqlx::query("UPDATE games_library SET installer_dir = ?, installer_file = ?, installer_digest = ? WHERE info_hash = ? AND installer_digest IS NULL")
        .bind(dir).bind(file).bind(digest).bind(hash).execute(&mut db).await.map_err(|e| e.to_string())?;
    if result.rows_affected() == 0 && pinned_installer_dir(app, hash).await?.is_none() {
        return Err("This game download is no longer in the library.".into());
    }
    Ok(())
}

pub async fn setting(app: &AppHandle, key: &str) -> Result<Option<String>, String> {
    let mut db = connect(app, true).await?;
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
        .bind(key)
        .fetch_optional(&mut db)
        .await
        .map_err(|e| e.to_string())?;
    let _ = db.close().await;
    Ok(text(value))
}

/// Where a torrent was saved, when it is still recorded.
pub async fn torrent_save_path(app: &AppHandle, info_hash: &str) -> Result<Option<String>, String> {
    let mut db = connect(app, true).await?;
    let value: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE(
        (SELECT save_path FROM torrents WHERE info_hash = ?1),
        (SELECT path FROM games_installer_locations WHERE info_hash = ?1)
    )",
    )
    .bind(info_hash.to_ascii_lowercase())
    .fetch_one(&mut db)
    .await
    .map_err(|e| e.to_string())?;
    let _ = db.close().await;
    Ok(text(value))
}

pub async fn retain_installer_location(app: &AppHandle, hash: &str) -> Result<(), String> {
    let mut db = connect(app, false).await?;
    sqlx::query(
        "INSERT INTO games_installer_locations (info_hash, path)
        SELECT info_hash, save_path FROM torrents WHERE info_hash = ? AND purpose = 'game'
        ON CONFLICT(info_hash) DO UPDATE SET path = excluded.path",
    )
    .bind(hash)
    .execute(&mut db)
    .await
    .map_err(|error| error.to_string())?;
    Ok(())
}

/// Recorded installation folders keep installer and uninstall cleanup scoped to the right files.
pub async fn install_dirs(app: &AppHandle, except: Option<i64>) -> Result<Vec<String>, String> {
    let mut db = connect(app, true).await?;
    let dirs: Vec<String> = sqlx::query_scalar(
        "SELECT install_dir FROM games_library WHERE install_dir IS NOT NULL AND (? IS NULL OR id <> ?)"
    ).bind(except).bind(except).fetch_all(&mut db).await.map_err(|e| e.to_string())?;
    Ok(dirs
        .into_iter()
        .filter(|dir| !dir.trim().is_empty())
        .collect())
}
