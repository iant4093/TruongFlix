use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::UNIX_EPOCH;
use tokio::sync::Semaphore;
use truongflix_server::index::content_sample as fingerprint;
#[cfg(windows)]
use truongflix_server::index::windows_file_identity;
use walkdir::{DirEntry, WalkDir};

#[tauri::command]
pub async fn rematch_series(
    app: tauri::AppHandle,
    series_id: i64,
    prior_tmdb_id: Option<i64>,
    series: serde_json::Value,
    episodes: Vec<serde_json::Value>,
) -> Result<i64, String> {
    let mut conn = crate::backup::writable_library_db(&app).await?;
    apply_series_match(&mut conn, series_id, prior_tmdb_id, series, episodes)
        .await
        .map_err(|error| error.to_string())
}

async fn apply_series_match(
    conn: &mut sqlx::SqliteConnection,
    series_id: i64,
    prior_tmdb_id: Option<i64>,
    series: serde_json::Value,
    episodes: Vec<serde_json::Value>,
) -> Result<i64, sqlx::Error> {
    use sqlx::Connection;
    let changed = || {
        sqlx::Error::Protocol(
            "The library entry changed. Reopen its details to match it again.".into(),
        )
    };
    let tmdb_id = series["tmdb_id"]
        .as_i64()
        .filter(|id| *id > 0)
        .ok_or_else(changed)?;
    let count = episodes.len() as i64;
    let episodes = serde_json::Value::Array(episodes).to_string();
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    let current: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM episodes e JOIN tv_series s ON e.series_id=s.id
         WHERE s.id=? AND (CASE WHEN s.tmdb_id>0 THEN s.tmdb_id END) IS ?",
    )
    .bind(series_id)
    .bind(prior_tmdb_id)
    .fetch_one(&mut *tx)
    .await?;
    if count == 0 || current != count {
        return Err(changed());
    }
    let target: i64 = sqlx::query_scalar("SELECT id FROM tv_series WHERE tmdb_id=?")
        .bind(tmdb_id)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(series_id);
    let updated = sqlx::query(
        "UPDATE episodes SET pending_match=0, series_id=?1, tmdb_episode_id=value->>'tmdb_episode_id',
            title=value->>'title', overview=value->>'overview', still_path=value->>'still_path',
            air_date=value->>'air_date', runtime=value->>'runtime',
            imdb_id=NULL, imdb_rating=NULL, imdb_votes=NULL,
            subs_auto_at=NULL, subs_auto_result=NULL, subs_auto_language=NULL
         FROM json_each(?2)
         WHERE episodes.series_id=?3 AND episodes.id=value->>'id'
           AND season_number=value->>'season_number' AND episode_number=value->>'episode_number'",
    ).bind(target).bind(episodes).bind(series_id).execute(&mut *tx).await?;
    if updated.rows_affected() != count as u64 {
        return Err(changed());
    }
    sqlx::query(
        "UPDATE tv_series SET tmdb_id=?1, title=?2->>'title', year=?2->>'year',
            overview=?2->>'overview', vote_average=?2->>'vote_average', genres=?2->>'genres',
            cast_crew=?2->>'cast_crew', poster_path=?2->>'poster_path', backdrop_path=?2->>'backdrop_path',
            logo_path=?2->>'logo_path', number_of_seasons=?2->>'number_of_seasons',
            imdb_id=?2->>'imdb_id',
            imdb_rating=CASE WHEN ?4 AND imdb_id IS (?2->>'imdb_id') THEN imdb_rating END,
            imdb_votes=CASE WHEN ?4 AND imdb_id IS (?2->>'imdb_id') THEN imdb_votes END,
            imdb_season_ratings=CASE WHEN ?4 AND imdb_id IS (?2->>'imdb_id') THEN imdb_season_ratings END,
            rt_score=CASE WHEN imdb_id IS (?2->>'imdb_id') THEN rt_score END,
            metacritic=CASE WHEN imdb_id IS (?2->>'imdb_id') THEN metacritic END,
            omdb_at=CASE WHEN imdb_id IS (?2->>'imdb_id') THEN omdb_at END,
            certification=COALESCE(?2->>'$.extras.certification', CASE WHEN ?4 THEN certification END),
            trailer_key=COALESCE(?2->>'$.extras.trailer_key', CASE WHEN ?4 THEN trailer_key END),
            tmdb_status=COALESCE(?2->>'$.extras.tmdb_status', CASE WHEN ?4 THEN tmdb_status END),
            next_episode=CASE WHEN ?4 AND (?2->>'$.extras.certification') IS NULL THEN next_episode ELSE ?2->>'$.extras.next_episode' END,
            enriched_at=CASE WHEN (?2->>'$.extras.certification') IS NOT NULL THEN CURRENT_TIMESTAMP WHEN ?4 THEN enriched_at END
         WHERE id=?3",
    ).bind(tmdb_id).bind(series.to_string()).bind(target).bind(target != series_id).execute(&mut *tx).await?;
    sqlx::query("UPDATE torrents SET series_id=?, tmdb_id=? WHERE series_id=?")
        .bind(target)
        .bind(tmdb_id)
        .bind(series_id)
        .execute(&mut *tx)
        .await?;
    if target != series_id {
        sqlx::query(
            "INSERT INTO profile_state (profile_id, media_type, media_id, progress_seconds, duration_seconds,
                                        watched, my_list, last_watched_at, watch_changed_at)
             SELECT profile_id, 'tv', ?, progress_seconds, duration_seconds, watched, my_list, last_watched_at, watch_changed_at
             FROM profile_state WHERE media_type='tv' AND media_id=?
             ON CONFLICT(profile_id, media_type, media_id) DO UPDATE SET
                progress_seconds=MAX(profile_state.progress_seconds, excluded.progress_seconds),
                duration_seconds=MAX(profile_state.duration_seconds, excluded.duration_seconds),
                watched=MAX(profile_state.watched, excluded.watched), my_list=MAX(profile_state.my_list, excluded.my_list),
                last_watched_at=NULLIF(MAX(COALESCE(profile_state.last_watched_at,''), COALESCE(excluded.last_watched_at,'')), ''),
                watch_changed_at=NULLIF(MAX(COALESCE(profile_state.watch_changed_at,''), COALESCE(excluded.watch_changed_at,'')), '')",
        ).bind(target).bind(series_id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM profile_state WHERE media_type='tv' AND media_id=?")
            .bind(series_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM tv_series WHERE id=?")
            .bind(series_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(target)
}

/// Older libraries kept only one recovery record per path. Replace the primary key atomically,
/// including checkpoints being replayed after an interrupted scan.
#[tauri::command]
pub async fn migrate_recovery_checkpoints(
    app: tauri::AppHandle,
    music: bool,
) -> Result<(), String> {
    let mut conn = crate::backup::writable_library_db(&app).await?;
    migrate_checkpoint_table(&mut conn, music)
        .await
        .map_err(|error| error.to_string())
}

async fn migrate_checkpoint_table(
    conn: &mut sqlx::SqliteConnection,
    music: bool,
) -> Result<(), sqlx::Error> {
    use sqlx::Connection;
    let (table, value) = if music {
        ("music_missing", "state")
    } else {
        ("missing_media", "snapshot")
    };
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    let updated: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = 'fingerprint' AND pk > 0",
    )
    .bind(table)
    .fetch_one(&mut *tx)
    .await?;
    if updated == 0 {
        sqlx::query(sqlx::AssertSqlSafe(format!("CREATE TABLE {table}_upgrade (
            file_path TEXT NOT NULL, file_size INTEGER, removed_at INTEGER NOT NULL, {value} TEXT NOT NULL,
            restore_path TEXT, restore_size INTEGER, restore_mtime INTEGER, fingerprint TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (file_path, fingerprint))"))).execute(&mut *tx).await?;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO {table}_upgrade SELECT file_path, file_size, removed_at, {value},
            restore_path, restore_size, restore_mtime, COALESCE(fingerprint, '') FROM {table}"
        )))
        .execute(&mut *tx)
        .await?;
        sqlx::query(sqlx::AssertSqlSafe(format!("DROP TABLE {table}")))
            .execute(&mut *tx)
            .await?;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "ALTER TABLE {table}_upgrade RENAME TO {table}"
        )))
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

const VIDEO_EXTENSIONS: &[&str] = &["mkv", "mp4", "m4v", "avi", "mov", "webm", "ts"];
const EXTRA_KEYWORDS: &[&str] = &["sample", "trailer", "featurette"];
const EXTRA_MAX_BYTES: u64 = 60 * 1024 * 1024;
/// Plex/Jellyfin folders for bonus material: never titles of their own, whatever their size (a
/// featurette used to become a "movie" matched to some random title). These names only ever mean
/// bonus material.
const EXTRAS_FOLDERS: &[&str] = &["featurettes", "behind the scenes", "deleted scenes"];
/// These also name real things ("Shorts" of short films, the show "Extras"): bonus material only
/// inside a title's own folder, "Inception (2010)/Extras".
const EXTRAS_FOLDERS_IN_TITLE: &[&str] = &[
    "extras",
    "extra",
    "interviews",
    "scenes",
    "shorts",
    "trailers",
    "bonus",
];
/// Plex's file-name form of the same: "Inception (2010)-deleted.mkv" ("-short" or "-interview"
/// would also catch "The-Big-Short.mkv" and "The-Interview.mkv").
const EXTRAS_SUFFIXES: &[&str] = &["-behindthescenes", "-deleted", "-featurette", "-trailer"];
/// Plex's other suffixes, which also end real names: bonus material only inside a title's folder.
const EXTRAS_SUFFIXES_IN_TITLE: &[&str] = &["-interview", "-scene", "-short", "-other", "-extra"];

/// "Inception (2010)", "Severance [2022]".
fn has_year(name: &str) -> bool {
    name.as_bytes().windows(6).any(|w| {
        (w[0] == b'(' || w[0] == b'[')
            && w[1..5].iter().all(u8::is_ascii_digit)
            && (w[5] == b')' || w[5] == b']')
    })
}

/// "Season 1", "Series 02", "Staffel 3", "Season 2024", "S01", "Specials": exactly, so a movie
/// folder like "Season of the Witch (2011)" or a library named "Series" doesn't count.
fn is_season_folder(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase();
    if n == "specials" || n == "special" {
        return true;
    }
    let digits = |s: &str| !s.is_empty() && s.len() <= 4 && s.bytes().all(|b| b.is_ascii_digit());
    if n.len() <= 3 && n.starts_with('s') && digits(&n[1..]) {
        return true;
    }
    ["season", "series", "staffel", "saison", "temporada"]
        .iter()
        .any(|p| {
            n.strip_prefix(p)
                .is_some_and(|rest| digits(rest.trim_start_matches([' ', '.', '_', '-'])))
        })
}

/// A movie's or show's own folder: it has a year, is a season folder, or holds season folders.
fn is_title_folder(dir: &Path) -> bool {
    let name = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    has_year(&name)
        || is_season_folder(&name)
        || std::fs::read_dir(dir).is_ok_and(|entries| {
            entries.flatten().any(|e| {
                e.file_type().is_ok_and(|t| t.is_dir())
                    && is_season_folder(&e.file_name().to_string_lossy())
            })
        })
}
/// `.ts` is also TypeScript; real MPEG transport streams are never this small.
const MIN_TS_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Serialize, Clone)]
pub struct RawVideoFile {
    pub file_path: String,
    pub filename: String,
    pub parent_folder_name: String,
    pub grandparent_folder_name: String,
    pub file_size: u64,
    pub mtime: i64,
}

pub(crate) fn is_hidden_name(name: &str) -> bool {
    name.starts_with('.')
        || name.starts_with('$')
        || name.eq_ignore_ascii_case("System Volume Information")
        || name.eq_ignore_ascii_case("@eaDir")
}

pub(crate) fn is_hidden_or_system(entry: &DirEntry) -> bool {
    entry.depth() > 0 && is_hidden_name(&entry.file_name().to_string_lossy())
}

pub(crate) fn has_video_extension(path: &Path) -> bool {
    path.extension()
        .map(|e| VIDEO_EXTENSIONS.contains(&e.to_string_lossy().to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// The single definition of "a playable library video" shared by scanning, organizing and deleting.
pub(crate) fn is_library_video(path: &Path, size: u64) -> bool {
    if size == 0 {
        return false;
    }
    let Some(name) = path.file_name().map(|n| n.to_string_lossy()) else {
        return false;
    };
    if name.starts_with("._") {
        return false;
    }
    let Some(ext) = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
    else {
        return false;
    };
    if !VIDEO_EXTENSIONS.contains(&ext.as_str()) || (ext == "ts" && size < MIN_TS_BYTES) {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    let stem = lower.strip_suffix(&format!(".{ext}")).unwrap_or(&lower);
    if EXTRAS_SUFFIXES.iter().any(|s| stem.ends_with(s)) {
        return false;
    }
    // Plex's "Title (Year)-interview" form only: "The Big Short (2015)/The-Big-Short.mkv" is the film.
    if EXTRAS_SUFFIXES_IN_TITLE
        .iter()
        .any(|s| stem.strip_suffix(s).is_some_and(has_year))
    {
        return false;
    }
    let parent = path
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if EXTRAS_FOLDERS.contains(&parent.as_str()) {
        return false;
    }
    // "Breaking Bad/Extras", "Show (2008)/Season 01/Extras", "Inception (2010)/Trailers"; not
    // "Movies/Shorts" (short films) or the show "Extras".
    if EXTRAS_FOLDERS_IN_TITLE.contains(&parent.as_str())
        && path
            .parent()
            .and_then(|p| p.parent())
            .is_some_and(is_title_folder)
    {
        return false;
    }
    !(size < EXTRA_MAX_BYTES && EXTRA_KEYWORDS.iter().any(|k| lower.contains(k)))
}

fn folder_name(path: Option<&Path>) -> String {
    path.and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Walks one media folder. Folders (or files) that couldn't be read are added to `unreadable`: the
/// app must not take their videos for deleted (a network share dropping out mid-scan used to erase
/// the watch history of everything it hadn't reached yet).
fn walk_root(
    root: &str,
    seen: &mut HashSet<String>,
    out: &mut Vec<RawVideoFile>,
    unreadable: &mut Vec<String>,
) {
    let mut markers = crate::torrent::markers::ScanMarkers::default();
    let walker = WalkDir::new(root)
        .follow_links(true)
        .into_iter()
        .filter_entry(|e| markers.visible(e));

    for entry in walker {
        let entry = match entry {
            Ok(e) => e,
            Err(err) => {
                unreadable.push(
                    err.path()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_else(|| root.to_string()),
                );
                continue;
            }
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if !has_video_extension(path) {
            continue;
        }
        let filename = entry.file_name().to_string_lossy().into_owned();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => {
                unreadable.push(path.to_string_lossy().into_owned());
                continue;
            }
        };
        let size = meta.len();
        if !is_library_video(path, size) {
            continue;
        }
        let file_path = path.to_string_lossy().into_owned();
        if !seen.insert(file_path.clone()) {
            continue;
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let parent = path.parent();
        out.push(RawVideoFile {
            file_path,
            filename,
            parent_folder_name: folder_name(parent),
            grandparent_folder_name: folder_name(parent.and_then(|p| p.parent())),
            file_size: size,
            mtime,
        });
    }
    out.retain(|f| {
        if !markers.blocked(Path::new(&f.file_path)) {
            return true;
        }
        unreadable.push(f.file_path.clone());
        false
    });
}

#[derive(Serialize)]
pub struct ScanResult {
    pub files: Vec<RawVideoFile>,
    /// Folders and files that couldn't be read this time: nothing under them counts as deleted.
    pub unreadable: Vec<String>,
}

/// Recursively walks every media directory and returns all playable video files.
/// Runs on a blocking worker so large libraries never stall the UI thread.
#[tauri::command]
pub async fn scan_media_folders(paths: Vec<String>) -> Result<ScanResult, String> {
    let partial = match crate::torrent::running_manager() {
        Some(torrents) => torrents.unfinished_paths(false).await,
        None => HashSet::new(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut seen = HashSet::new();
        let mut files = Vec::new();
        let mut unreadable = Vec::new();
        for root in &paths {
            walk_root(root, &mut seen, &mut files, &mut unreadable);
        }
        if !partial.is_empty() {
            files.retain(|file| {
                if !partial.contains(&crate::music::audio_path_key(Path::new(&file.file_path))) {
                    return true;
                }
                unreadable.push(file.file_path.clone());
                false
            });
        }
        ScanResult { files, unreadable }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn series_match_rolls_back_failed_merges_and_rejects_stale_episodes() {
        use serde_json::json;
        use sqlx::Connection;
        let mut db = sqlx::SqliteConnection::connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE tv_series(id INTEGER PRIMARY KEY, tmdb_id INTEGER UNIQUE, title, year, overview, vote_average,
                genres, cast_crew, poster_path, backdrop_path, logo_path, number_of_seasons, imdb_id, imdb_rating,
                imdb_votes, imdb_season_ratings, rt_score, metacritic, omdb_at, certification, trailer_key, tmdb_status,
                next_episode, enriched_at);
             CREATE TABLE episodes(id INTEGER PRIMARY KEY, series_id, season_number, episode_number, tmdb_episode_id,
                title, overview, still_path, air_date, runtime, imdb_id, imdb_rating, imdb_votes,
                subs_auto_at, subs_auto_result, subs_auto_language, pending_match INTEGER DEFAULT 1);
             CREATE TABLE profile_state(profile_id, media_type, media_id, progress_seconds, duration_seconds, watched,
                my_list, last_watched_at, watch_changed_at, PRIMARY KEY(profile_id, media_type, media_id));
             CREATE TABLE torrents(series_id, tmdb_id);
             INSERT INTO tv_series(id, tmdb_id, title) VALUES(1, 10, 'Old'), (2, 20, 'Other');
             INSERT INTO episodes(id, series_id, season_number, episode_number, title)
                VALUES(3, 1, 1, 1, 'Pilot'), (4, 1, 1, 2, 'Old episode'), (5, 2, 1, 3, 'Existing');
             INSERT INTO torrents VALUES(1, 10);
             INSERT INTO profile_state VALUES(1, 'tv', 1, 0, 0, 0, 1, '2025', NULL), (1, 'tv', 2, 0, 0, 0, 0, '2026', NULL);
             CREATE TRIGGER interrupt BEFORE DELETE ON tv_series BEGIN SELECT RAISE(ABORT, 'interrupted'); END;",
        ).execute(&mut db).await.unwrap();
        let series = json!({"tmdb_id": 20, "title": "Correct", "genres": ["Drama"]});
        let episodes = vec![
            json!({"id":3, "season_number":1, "episode_number":1, "title":"First"}),
            json!({"id":4, "season_number":1, "episode_number":2, "title":"Second"}),
        ];
        let error = apply_series_match(&mut db, 1, Some(10), series.clone(), episodes.clone())
            .await
            .unwrap_err();
        assert!(error.to_string().contains("interrupted"), "{error}");
        let original: (String, String, i64, i64) = sqlx::query_as(
            "SELECT s.title, e.title, t.tmdb_id, p.my_list FROM tv_series s, episodes e, torrents t, profile_state p
             WHERE s.id=2 AND e.id=3 AND e.series_id=1 AND p.media_id=1",
        ).fetch_one(&mut db).await.unwrap();
        assert_eq!(original, ("Other".into(), "Pilot".into(), 10, 1));
        sqlx::query("DROP TRIGGER interrupt")
            .execute(&mut db)
            .await
            .unwrap();
        let mut stale = episodes.clone();
        stale[1]["id"] = json!(9);
        assert!(
            apply_series_match(&mut db, 1, Some(10), series.clone(), stale)
                .await
                .is_err()
        );
        assert_eq!(
            apply_series_match(&mut db, 1, Some(10), series, episodes)
                .await
                .unwrap(),
            2
        );
        let merged: (String, String, i64, String, String) = sqlx::query_as(
            "SELECT s.title, s.genres, p.my_list, p.last_watched_at, (SELECT group_concat(title) FROM
                (SELECT title FROM episodes WHERE series_id=2 ORDER BY id))
             FROM tv_series s JOIN profile_state p ON p.media_id=s.id JOIN torrents t ON t.series_id=s.id AND t.tmdb_id=s.tmdb_id",
        ).fetch_one(&mut db).await.unwrap();
        assert_eq!(
            merged,
            (
                "Correct".into(),
                r#"["Drama"]"#.into(),
                1,
                "2026".into(),
                "First,Second,Existing".into()
            )
        );
        let retry: i64 =
            sqlx::query_scalar("SELECT SUM(pending_match) FROM episodes WHERE id IN (3,4)")
                .fetch_one(&mut db)
                .await
                .unwrap();
        assert_eq!(retry, 0);
        let new_series = json!({"tmdb_id":30,"title":"In place","extras":{"certification":"TV-G"}});
        let new_episodes = (1..=3).map(|number| json!({
            "id":number + 2, "season_number":1, "episode_number":number, "title":format!("Episode {number}")
        })).collect();
        assert_eq!(
            apply_series_match(&mut db, 2, Some(20), new_series, new_episodes)
                .await
                .unwrap(),
            2
        );
        let updated: (i64, String, String) = sqlx::query_as(
            "SELECT s.tmdb_id, s.certification, e.title FROM tv_series s JOIN episodes e ON s.id=e.series_id WHERE e.id=5",
        ).fetch_one(&mut db).await.unwrap();
        assert_eq!(updated, (30, "TV-G".into(), "Episode 3".into()));
    }

    #[tokio::test]
    async fn checkpoint_upgrade_keeps_pending_restores_and_allows_replacements() {
        use sqlx::Connection;
        let mut connection = sqlx::SqliteConnection::connect("sqlite::memory:")
            .await
            .unwrap();
        for (table, column, music) in [
            ("music_missing", "state", true),
            ("missing_media", "snapshot", false),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "CREATE TABLE {table} (file_path TEXT PRIMARY KEY, file_size INTEGER,
                removed_at INTEGER, {column} TEXT, restore_path TEXT, restore_size INTEGER,
                restore_mtime INTEGER, fingerprint TEXT)"
            )))
            .execute(&mut connection)
            .await
            .unwrap();
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "INSERT INTO {table} VALUES ('a',1,2,'old','b',1,3,'first')"
            )))
            .execute(&mut connection)
            .await
            .unwrap();
            migrate_checkpoint_table(&mut connection, music)
                .await
                .unwrap();
            migrate_checkpoint_table(&mut connection, music)
                .await
                .unwrap();
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "INSERT INTO {table} VALUES ('a',1,4,'new',NULL,NULL,NULL,'second')"
            )))
            .execute(&mut connection)
            .await
            .unwrap();
            let restored: String = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "SELECT {column} FROM {table} WHERE restore_path='b'"
            )))
            .fetch_one(&mut connection)
            .await
            .unwrap();
            assert_eq!(restored, "old");
        }
    }

    #[test]
    fn empty_video_files_are_not_playable_library_entries() {
        assert!(!is_library_video(Path::new("episode.mkv"), 0));
        assert!(is_library_video(Path::new("episode.mkv"), 1));
    }
    use std::fs;

    #[test]
    fn a_content_fingerprint_matches_copies_and_distinguishes_equal_length_files() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original");
        let copy = dir.path().join("copy");
        fs::write(&original, vec![1; 128 * 1024]).unwrap();
        fs::copy(&original, &copy).unwrap();
        let observed = observe_file(&original).unwrap();
        assert!(observed.fingerprint.is_some());
        assert_eq!(
            observed.fingerprint,
            observe_file(&copy).unwrap().fingerprint
        );
        fs::write(&copy, vec![2; 128 * 1024]).unwrap();
        let replacement = observe_file(&copy).unwrap();
        assert_eq!(observed.size, replacement.size);
        assert_ne!(observed.fingerprint, replacement.fingerprint);
    }

    fn touch(path: &Path, size: u64) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::File::create(path).unwrap().set_len(size).unwrap();
    }

    #[test]
    fn walks_and_filters_video_files() {
        let root = std::env::temp_dir().join(format!("truongflix-scan-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let big = 100 * 1024 * 1024;
        touch(
            &root.join("Movies/Dune Part Two (2024)/d-dune2-2160p.mkv"),
            big,
        );
        touch(
            &root.join("Shows/Severance (2022)/Season 01/S01E01.mkv"),
            big,
        );
        touch(&root.join("Movies/The.Matrix.1999.sample.mkv"), 1024);
        touch(&root.join("Movies/Big.Trailer.Cut.2020.mkv"), big); // large "trailer" files are kept
        touch(&root.join("Movies/._The.Matrix.mkv"), 4096);
        touch(&root.join("Movies/.hidden/secret.mkv"), big);
        touch(&root.join("Movies/notes.txt"), 10);
        touch(&root.join("Movies/code.ts"), 500);
        // Bonus material, whatever its size.
        touch(
            &root.join("Movies/Inception (2010)/Featurettes/Making Of.mkv"),
            big,
        );
        touch(
            &root.join("Movies/Inception (2010)/Inception (2010)-deleted.mkv"),
            big,
        );
        touch(
            &root.join("Movies/Inception (2010)/Extras/Interview.mkv"),
            big,
        );
        touch(
            &root.join("Shows/Breaking Bad/Season 1/Breaking.Bad.S01E01.mkv"),
            big,
        );
        touch(&root.join("Shows/Breaking Bad/Extras/Making Of.mkv"), big);
        touch(
            &root.join("Movies/Inception (2010)/Inception (2010)-interview.mkv"),
            big,
        );
        touch(
            &root.join("Movies/The Big Short (2015)/The-Big-Short.mkv"),
            big,
        );
        touch(
            &root.join("Movies/Season of the Witch (2011)/Season of the Witch.mkv"),
            big,
        );
        // ...but real titles in folders with those names stay.
        touch(&root.join("Movies/Shorts/Piper (2016).mkv"), big);
        touch(&root.join("Shows/Extras/Extras.S01E01.mkv"), big);
        touch(&root.join("Movies/The-Interview.mkv"), big);

        let mut seen = HashSet::new();
        let mut out = Vec::new();
        let mut unreadable = Vec::new();
        walk_root(root.to_str().unwrap(), &mut seen, &mut out, &mut unreadable);
        assert!(unreadable.is_empty());
        let mut names: Vec<_> = out.iter().map(|f| f.filename.as_str()).collect();
        names.sort();
        assert_eq!(
            names,
            [
                "Big.Trailer.Cut.2020.mkv",
                "Breaking.Bad.S01E01.mkv",
                "Extras.S01E01.mkv",
                "Piper (2016).mkv",
                "S01E01.mkv",
                "Season of the Witch.mkv",
                "The-Big-Short.mkv",
                "The-Interview.mkv",
                "d-dune2-2160p.mkv"
            ]
        );

        let ep = out.iter().find(|f| f.filename == "S01E01.mkv").unwrap();
        assert_eq!(ep.parent_folder_name, "Season 01");
        assert_eq!(ep.grandparent_folder_name, "Severance (2022)");
        assert!(ep.mtime > 0);
        fs::remove_dir_all(&root).unwrap();
    }
}

/// Reports which media roots (or files) are currently reachable (e.g. external drives mounted),
/// so the frontend never prunes a library just because a disk is unplugged.
/// An offline network share can block a folder check for a long time; it counts as unreachable.
const PATH_CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);
static PATH_CHECK_SLOTS: Semaphore = Semaphore::const_new(16);
static PATH_MOUNTS: LazyLock<Mutex<HashMap<String, Weak<Semaphore>>>> =
    LazyLock::new(Mutex::default);

fn mount_slots(path: &str) -> Option<Arc<Semaphore>> {
    let normalized = path.replace('\\', "/");
    let key = if let Some(network) = normalized.strip_prefix("//") {
        network.split('/').next()?.to_lowercase()
    } else if normalized.as_bytes().get(1) == Some(&b':') {
        normalized[..2].to_ascii_lowercase()
    } else {
        let mut parts = normalized.split('/').filter(|part| !part.is_empty());
        let root = parts.next()?;
        if !matches!(root, "Volumes" | "mnt" | "media") {
            return None;
        }
        format!("{root}/{}", parts.next()?.to_lowercase())
    };
    let mut mounts = PATH_MOUNTS.lock().unwrap();
    mounts.retain(|_, slots| slots.strong_count() != 0);
    if let Some(slots) = mounts.get(&key).and_then(Weak::upgrade) {
        return Some(slots);
    }
    let slots = Arc::new(Semaphore::new(4));
    mounts.insert(key, Arc::downgrade(&slots));
    Some(slots)
}

pub(crate) async fn check_files<T>(
    paths: Vec<String>,
    fallback: impl Fn() -> T,
    probe: impl Fn(&Path) -> T + Copy + Send + 'static,
) -> Vec<T>
where
    T: Send + 'static,
{
    let deadline = tokio::time::Instant::now() + PATH_CHECK_TIMEOUT;
    let mut out: Vec<T> = (0..paths.len()).map(|_| fallback()).collect();
    let mut checks = tokio::task::JoinSet::new();
    for (index, path) in paths.into_iter().enumerate() {
        checks.spawn(async move {
            let mount = match mount_slots(&path) {
                Some(slots) => Some(
                    tokio::time::timeout_at(deadline, slots.acquire_owned())
                        .await
                        .ok()?
                        .ok()?,
                ),
                None => None,
            };
            let slot = tokio::time::timeout_at(deadline, PATH_CHECK_SLOTS.acquire())
                .await
                .ok()?
                .ok()?;
            if tokio::time::Instant::now() >= deadline {
                return None;
            }
            // A filesystem call can outlast the request. The worker retains both permits until
            // it actually returns so a stalled share cannot queue hundreds of blocking workers.
            tokio::task::spawn_blocking(move || {
                let _permits = (mount, slot);
                (index, probe(Path::new(&path)))
            })
            .await
            .ok()
        });
    }
    while let Ok(Some(result)) = tokio::time::timeout_at(deadline, checks.join_next()).await {
        if let Ok(Some((index, value))) = result {
            out[index] = value;
        }
    }
    out
}

#[tauri::command]
pub async fn check_paths(paths: Vec<String>) -> Vec<bool> {
    check_files(paths, || false, Path::exists).await
}

#[tauri::command]
pub async fn completed_file_stats(paths: Vec<String>) -> Vec<Option<(u64, u64)>> {
    check_files(
        paths,
        || None,
        |path| {
            let metadata = path.metadata().ok()?;
            let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
            metadata
                .is_file()
                .then_some((metadata.len(), modified.as_secs()))
        },
    )
    .await
}

#[tauri::command]
pub async fn check_path_status(paths: Vec<String>) -> Vec<Option<bool>> {
    check_files(
        paths,
        || None,
        |path| match path.metadata() {
            Ok(_) => Some(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(false),
            Err(_) => None,
        },
    )
    .await
}

pub(crate) async fn check_directories(paths: Vec<String>) -> Vec<bool> {
    check_files(paths, || false, Path::is_dir).await
}

/// Who a library folder is: the disk it is on and the folder's own number on that disk.
#[derive(Serialize, Debug, PartialEq)]
pub struct FolderId {
    /// None when the folder is missing, unreachable, or its disk gives no stable numbers.
    pub id: Option<String>,
    /// On the same disk as TruongFlix's own data (the system disk, as a rule), which can't be
    /// unplugged or swapped while the app runs.
    pub home: bool,
}

/// The disk and the folder's number on it, from the file system.
#[cfg(unix)]
pub(crate) fn filesystem_identity(path: &Path) -> Option<(u64, u128)> {
    Some(unix_file_identity(&std::fs::metadata(path).ok()?))
}

#[cfg(unix)]
pub(crate) fn open_file_identity(file: &std::fs::File) -> Option<(u64, u128)> {
    Some(unix_file_identity(&file.metadata().ok()?))
}

#[cfg(unix)]
fn unix_file_identity(metadata: &std::fs::Metadata) -> (u64, u128) {
    use std::os::unix::fs::MetadataExt;
    (metadata.dev(), metadata.ino() as u128)
}

#[cfg(windows)]
pub(crate) fn filesystem_identity(path: &Path) -> Option<(u64, u128)> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES,
    };
    // Folders open only with backup semantics; reading attributes is all that's needed.
    let file = std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .ok()?;
    windows_file_identity(&file)
}

#[cfg(windows)]
pub(crate) fn open_file_identity(file: &std::fs::File) -> Option<(u64, u128)> {
    windows_file_identity(file)
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn filesystem_identity(_path: &Path) -> Option<(u64, u128)> {
    None
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn open_file_identity(_file: &std::fs::File) -> Option<(u64, u128)> {
    None
}

pub(crate) fn folder_identity(path: &Path) -> Option<(u64, u128)> {
    path.is_dir().then(|| filesystem_identity(path)).flatten()
}

#[derive(Serialize)]
pub struct FileIdentity {
    identity: Option<String>,
    fingerprint: Option<String>,
    recording: Option<String>,
    size: u64,
    mtime: u64,
}

fn observe_file(path: &Path) -> Option<FileIdentity> {
    if !path.is_file() {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified = meta.modified().ok()?;
    let mtime = modified.duration_since(UNIX_EPOCH).ok()?.as_secs();
    let size = meta.len();
    #[cfg(unix)]
    let number = Some(unix_file_identity(&meta));
    #[cfg(windows)]
    let number = windows_file_identity(&file);
    #[cfg(not(any(unix, windows)))]
    let number = filesystem_identity(path);
    let identity = meta
        .created()
        .ok()
        .and_then(|birth| birth.duration_since(UNIX_EPOCH).ok())
        .zip(number)
        .filter(|(_, (_, file))| *file != 0)
        .map(|(birth, (volume, file))| format!("{volume:x}-{file:x}-{:x}", birth.as_nanos()));
    let fingerprint = fingerprint(&mut file, size).ok();
    let recording = truongflix_server::index::recording_sample(&mut file, path, size);
    let checked = file.metadata().ok()?;
    (size == checked.len() && checked.modified().ok() == Some(modified)).then_some(FileIdentity {
        identity,
        fingerprint,
        recording,
        size,
        mtime,
    })
}

/// Observes a file's local identity and a bounded content fingerprint for recovery after deletion.
#[tauri::command]
pub async fn scan_file_identities(paths: Vec<String>) -> Result<Vec<Option<FileIdentity>>, String> {
    if paths.len() > 400 {
        return Err("Too many files in one identity lookup".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::scope(|scope| {
            let stripes = paths.chunks(paths.len().div_ceil(4).max(1));
            let workers: Vec<_> = stripes
                .map(|stripe| {
                    scope.spawn(move || {
                        stripe
                            .iter()
                            .map(|path| observe_file(Path::new(path)))
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            workers
                .into_iter()
                .flat_map(|worker| worker.join().unwrap())
                .collect()
        })
    })
    .await
    .map_err(|error| error.to_string())
}

fn folder_id(path: &Path, home_volume: Option<u64>) -> FolderId {
    match folder_identity(path) {
        Some((volume, file)) => FolderId {
            id: Some(format!("{volume:x}-{file:x}")),
            home: Some(volume) == home_volume,
        },
        None => FolderId {
            id: None,
            home: false,
        },
    }
}

/// Identifies each library folder, so a scan can tell a folder whose files were deleted (the same
/// folder as before) from an empty mount point or another disk on the same letter (a different
/// one). Like `check_paths`, an offline share that doesn't answer counts as unknown.
#[tauri::command]
pub async fn folder_ids(app: tauri::AppHandle, paths: Vec<String>) -> Vec<FolderId> {
    let data = Some(crate::storage::paths(&app).data.clone());
    let home = tauri::async_runtime::spawn_blocking(move || {
        data.and_then(|d| folder_identity(&d)).map(|(v, _)| v)
    })
    .await
    .ok()
    .flatten();
    check_files(
        paths,
        || FolderId {
            id: None,
            home: false,
        },
        move |path| folder_id(path, home),
    )
    .await
}

#[cfg(test)]
mod folder_id_tests {
    use super::*;
    use std::fs;

    #[test]
    fn same_folder_keeps_its_id_and_a_new_one_gets_another() {
        let root = std::env::temp_dir().join(format!("tf-folder-id-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("Music")).unwrap();
        let music = root.join("Music");
        let first = folder_id(&music, None);
        assert!(first.id.is_some());
        assert!(!first.home);
        // Emptying the folder keeps it the same folder.
        fs::write(music.join("a.mp3"), b"x").unwrap();
        fs::remove_file(music.join("a.mp3")).unwrap();
        assert_eq!(folder_id(&music, None), first);
        // The same disk as the app's data counts as home.
        let volume = folder_identity(&music).unwrap().0;
        assert!(folder_id(&music, Some(volume)).home);
        // A folder made again at the same path is a different folder.
        fs::remove_dir_all(&music).unwrap();
        assert_eq!(
            folder_id(&music, None),
            FolderId {
                id: None,
                home: false
            }
        );
        fs::create_dir_all(&music).unwrap();
        let again = folder_id(&music, None);
        assert!(again.id.is_some());
        // (NTFS and APFS never hand out the same number again; ext4 may.)
        #[cfg(any(windows, target_os = "macos"))]
        assert_ne!(again.id, first.id);
        // A file is not a folder.
        fs::write(root.join("f.txt"), b"x").unwrap();
        assert_eq!(folder_id(&root.join("f.txt"), None).id, None);
        fs::remove_dir_all(&root).unwrap();
    }
}
