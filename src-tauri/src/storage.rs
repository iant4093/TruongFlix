//! Resolve the data layout once, before backup recovery, SQL and the torrent engine start.
//! Downloads and user-selected libraries are never part of the app-owned data tree.
use crate::data_home::{self, Home, Item};
use std::{io, path::PathBuf};
use tauri::{AppHandle, Manager, State};

pub(crate) const DATABASE: &str = "truongflix.db";

pub(crate) struct Legacy {
    pub config: PathBuf,
    pub data: PathBuf,
    pub local: PathBuf,
    pub cache: PathBuf,
    pub logs: PathBuf,
}

pub(crate) struct Paths {
    pub config: PathBuf,
    pub data: PathBuf,
    pub cache: PathBuf,
    pub logs: PathBuf,
    pub art: PathBuf,
    pub fonts: PathBuf,
    pub subtitles: PathBuf,
    pub optimized: PathBuf,
    pub downloads: PathBuf,
    pub stream_cache: PathBuf,
}

pub(crate) fn paths(app: &AppHandle) -> State<'_, Paths> {
    app.state::<Paths>()
}

// Standalone WebView probes have no library and shouldn't run a migration.
pub(crate) fn cache(app: &AppHandle) -> tauri::Result<PathBuf> {
    match app.try_state::<Paths>() {
        Some(paths) => Ok(paths.cache.clone()),
        None => app.path().app_cache_dir(),
    }
}

impl Legacy {
    pub(crate) fn items(&self) -> Vec<Item> {
        let mut items = Vec::new();
        macro_rules! copy {
            ($dir:ident, $($file:literal),+) => {
                $(items.push(Item::copy($file, self.$dir.join($file), concat!("data/", $file)));)+
            };
        }
        macro_rules! rename {
            ($dir:ident, $new:literal, $($file:literal),+) => {
                $(items.push(Item::rename($file, self.$dir.join($file), concat!($new, "/", $file)));)+
            };
        }
        copy!(
            config,
            "truongflix.db",
            "restore-pending.db",
            "restore-in-progress.db",
            "Before restore.truongflix-backup",
            "restore-next-recovery.db",
            "tailscale-serve-port"
        );
        copy!(data, "router-off.json", "soulseek-dropped.json");
        rename!(
            data,
            "data",
            "torrent-session",
            "torrent-dht",
            "torrent-download-folders",
            "torrent-file-deletes",
            "file-move-receipts"
        );
        rename!(local, "data", "subtitle-fonts");
        rename!(cache, "data", "music-art", "optimized");
        rename!(
            cache,
            "cache",
            "frames",
            "imdb",
            "game-images",
            "live-artwork",
            "music-catalog",
            "source-filters.txt",
            "source-browser"
        );
        rename!(logs, "logs", "soulseek.log");
        items
    }
}

fn existing_or(legacy: PathBuf, new: PathBuf) -> PathBuf {
    if legacy.exists() {
        legacy
    } else {
        new
    }
}

fn resolve(home: &Home, old: Legacy) -> io::Result<Paths> {
    home.ensure_dirs()?;
    let outcome = data_home::migrate(home, &old.items());
    if let Some(err) = outcome.error.as_ref() {
        // A failed rollback may leave the library in the backup folder. Never open a new,
        // empty database over such a library. Leave the journal available for recovery.
        if home.root.join("move-journal.json").exists() {
            return Err(io::Error::other(err.clone()));
        }
        eprintln!("Using the previous TruongFlix data folders: {err}");
    }
    if outcome.current {
        data_home::prune_backups(home);
    }
    // These paths may already be stored as absolute names in a library or an active session.
    // Keep those files in place. New downloads live next to, never inside, data/ or cache/.
    Ok(Paths {
        config: if outcome.current {
            home.data()
        } else {
            old.config
        },
        subtitles: existing_or(old.data.join("subtitles"), home.data().join("subtitles")),
        downloads: existing_or(old.data.join("downloads"), home.root.join("downloads")),
        stream_cache: existing_or(
            old.data.join("stream-cache"),
            home.cache().join("stream-cache"),
        ),
        data: if outcome.current {
            home.data()
        } else {
            old.data
        },
        cache: if outcome.current {
            home.cache()
        } else {
            old.cache
        },
        logs: if outcome.current {
            home.logs()
        } else {
            old.logs
        },
        art: outcome.path("music-art"),
        fonts: outcome.path("subtitle-fonts"),
        optimized: outcome.path("optimized"),
    })
}

fn portable_paths(home: &Home) -> io::Result<Paths> {
    home.ensure_dirs()?;
    Ok(Paths {
        config: home.data(),
        data: home.data(),
        cache: home.cache(),
        logs: home.logs(),
        art: home.data().join("music-art"),
        fonts: home.data().join("subtitle-fonts"),
        subtitles: home.data().join("subtitles"),
        optimized: home.data().join("optimized"),
        downloads: home.root.join("downloads"),
        stream_cache: home.cache().join("stream-cache"),
    })
}

pub(crate) fn initialize(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let (home, paths) = if let Some(root) = crate::portable::root() {
        let home = Home {
            root: root.to_owned(),
        };
        let paths = portable_paths(&home)?;
        crate::portable::initialize(&paths.data)?;
        (home, paths)
    } else {
        let home = Home::for_app("TruongFlix");
        let paths = resolve(
            &home,
            Legacy {
                config: app.path().app_config_dir()?,
                data: app.path().app_data_dir()?,
                local: app.path().app_local_data_dir()?,
                cache: app.path().app_cache_dir()?,
                logs: app.path().app_log_dir()?,
            },
        )?;
        (home, paths)
    };
    let scope = app.asset_protocol_scope();
    for dir in [
        paths.art.clone(),
        paths.cache.join("frames"),
        paths.cache.join("game-images"),
        paths.cache.join("live-artwork"),
    ] {
        scope.allow_directory(dir, true)?;
    }
    let disposable = paths.cache.clone();
    tauri::async_runtime::spawn(async move {
        use std::time::Duration;
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            let root = disposable.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                trim_cache(&root.join("music-catalog"), 128 * 1024 * 1024, 4096);
                trim_cache(&root.join("game-images"), 256 * 1024 * 1024, 4096);
            })
            .await;
            tokio::time::sleep(Duration::from_secs(60 * 60)).await;
        }
    });
    app.manage(paths);
    app.manage(home);
    Ok(())
}

// Both caches use a sixteen-digit hexadecimal key. Ignore directories,
// symbolic links, incomplete downloads and files outside that naming scheme.
fn trim_cache(dir: &std::path::Path, budget: u64, limit: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut total = 0u64;
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if stem.len() != 16
            || !stem.bytes().all(|b| b.is_ascii_hexdigit())
            || !matches!(
                path.extension().and_then(|s| s.to_str()),
                Some("json" | "img" | "png" | "jpg" | "jpeg" | "gif" | "webp")
            )
        {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        total = total.saturating_add(meta.len());
        files.push((modified, path, meta.len()));
    }
    if total <= budget && files.len() <= limit {
        return;
    }
    files.sort_unstable();
    let mut count = files.len();
    for (stamp, path, size) in files {
        if total <= budget && count <= limit {
            break;
        }
        if std::fs::symlink_metadata(&path)
            .is_ok_and(|m| m.is_file() && m.modified().ok() == Some(stamp))
            && std::fs::remove_file(path).is_ok()
        {
            total = total.saturating_sub(size);
            count -= 1;
        }
    }
}

#[tauri::command]
pub fn library_db_url(app: AppHandle) -> Result<String, String> {
    let file = paths(&app).config.join(DATABASE);
    let name = file.to_str().ok_or("The library path isn't valid UTF-8.")?;
    // SQLx percent-decodes SQLite file names and splits options at '?'.
    Ok(format!(
        "sqlite:{}",
        name.replace('%', "%25").replace('?', "%3F")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::Path};

    #[test]
    fn portable_never_migrates_installed_storage() {
        let temp = tempfile::tempdir().unwrap();
        let home = Home::at(temp.path().join("Portable"));
        let p = portable_paths(&home).unwrap();
        for path in [
            p.config,
            p.data,
            p.cache,
            p.logs,
            p.art,
            p.fonts,
            p.subtitles,
            p.optimized,
            p.downloads,
            p.stream_cache,
        ] {
            assert!(path.starts_with(&home.root));
        }
        assert!(!home.root.join("move-journal.json").exists());
    }

    fn old(root: &Path) -> Legacy {
        Legacy {
            config: root.join("config"),
            data: root.join("roaming"),
            local: root.join("local"),
            cache: root.join("cache"),
            logs: root.join("logs"),
        }
    }

    #[test]
    fn cache_budgets_leave_unrecognized_and_partial_files_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for name in [
            "0000000000000001.json",
            "0000000000000002.json",
            "0000000000000003.json",
            "personal.jpg",
            "0000000000000000.part",
        ] {
            fs::write(root.join(name), b"123").unwrap();
        }
        trim_cache(root, 100, 2);
        assert_eq!(fs::read_dir(root).unwrap().count(), 4);
        trim_cache(root, 3, 10);
        assert_eq!(fs::read_dir(root).unwrap().count(), 3);
        assert!(root.join("personal.jpg").exists() && root.join("0000000000000000.part").exists());
    }

    #[tokio::test]
    async fn upgrades_a_library_without_moving_absolute_media_or_exposing_it_to_uninstall() {
        use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection};
        let temp = tempfile::tempdir().unwrap();
        let home = Home::at(temp.path().join("TruongFlix"));
        let legacy = old(temp.path());
        fs::create_dir_all(&legacy.config).unwrap();
        let db = legacy.config.join(DATABASE);
        let mut conn = SqliteConnectOptions::new()
            .filename(&db)
            .create_if_missing(true)
            .connect()
            .await
            .unwrap();
        sqlx::query("CREATE TABLE settings (value TEXT)")
            .execute(&mut conn)
            .await
            .unwrap();
        sqlx::query("INSERT INTO settings VALUES ('my-library')")
            .execute(&mut conn)
            .await
            .unwrap();
        conn.close().await.unwrap();
        for folder in [
            legacy.data.join("downloads"),
            legacy.data.join("stream-cache"),
            legacy.data.join("subtitles"),
            legacy.cache.join("music-art"),
            legacy.data.join("torrent-session"),
        ] {
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join("file"), b"mine").unwrap();
        }
        fs::write(legacy.config.join("restore-pending.db"), b"restore").unwrap();
        let paths = resolve(&home, legacy).unwrap();
        assert_eq!(paths.config, home.data());
        let mut conn = SqliteConnectOptions::new()
            .filename(paths.config.join(DATABASE))
            .connect()
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, String>("SELECT value FROM settings")
                .fetch_one(&mut conn)
                .await
                .unwrap(),
            "my-library"
        );
        conn.close().await.unwrap();
        assert!(paths.config.join("restore-pending.db").exists());
        assert!(paths.data.join("torrent-session/file").exists());
        assert!(paths.art.join("file").exists());
        assert!(paths.stream_cache.join("file").exists());
        assert!(paths.subtitles.join("file").exists());
        assert_eq!(
            resolve(&home, old(temp.path())).unwrap().downloads,
            paths.downloads
        );
        crate::uninstall::clean(&home, &old(temp.path()), true);
        assert_eq!(fs::read(paths.downloads.join("file")).unwrap(), b"mine");
    }

    #[test]
    fn new_downloads_survive_full_cleanup_and_migration_conflicts_keep_the_original_database() {
        let temp = tempfile::tempdir().unwrap();
        let home = Home::at(temp.path().join("TruongFlix"));
        let paths = resolve(&home, old(temp.path())).unwrap();
        fs::create_dir_all(&paths.downloads).unwrap();
        fs::write(paths.downloads.join("movie.mkv"), b"saved").unwrap();
        crate::uninstall::clean(&home, &old(temp.path()), true);
        assert!(paths.downloads.join("movie.mkv").is_file());

        let legacy = old(temp.path());
        fs::create_dir_all(&legacy.config).unwrap();
        fs::create_dir_all(home.data()).unwrap();
        fs::write(legacy.config.join(DATABASE), b"original").unwrap();
        fs::write(home.data().join(DATABASE), b"conflict").unwrap();
        let paths = resolve(&home, legacy).unwrap();
        assert_eq!(fs::read(paths.config.join(DATABASE)).unwrap(), b"original");
        assert_eq!(fs::read(home.data().join(DATABASE)).unwrap(), b"conflict");
    }
}
