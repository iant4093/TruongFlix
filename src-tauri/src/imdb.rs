//! IMDb ratings from IMDb's official non-commercial datasets (https://developer.imdb.com/non-commercial-datasets/).
//! The files are cached in the app cache dir and indexed in memory while the app is running.

use flate2::read::GzDecoder;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter};

const BASE_URL: &str = "https://datasets.imdbws.com";
const RATINGS_FILE: &str = "title.ratings.tsv.gz";
const EPISODES_FILE: &str = "title.episode.tsv.gz";
/// Ratings change daily; the episode → show mapping only matters for newly aired episodes.
const RATINGS_MAX_AGE: Duration = Duration::from_secs(20 * 3600);
const EPISODES_MAX_AGE: Duration = Duration::from_secs(6 * 24 * 3600);
const RETRY_DELAY: Duration = Duration::from_secs(10 * 60);
static RATINGS_DOWNLOAD: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);
static EPISODES_DOWNLOAD: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);

#[derive(Clone, Serialize)]
struct Progress {
    message: String,
}

fn emit(app: &AppHandle, message: impl Into<String>) {
    let _ = app.emit(
        "imdb-progress",
        Progress {
            message: message.into(),
        },
    );
}

fn age(path: &Path) -> Option<Duration> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    SystemTime::now().duration_since(modified).ok()
}

async fn download(app: &AppHandle, name: &str, label: &str, dest: &Path) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent(concat!("TruongFlix v", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())?;
    let mut res = client
        .get(format!("{BASE_URL}/{name}"))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("IMDb download failed: {e}"))?;
    let total = res.content_length().unwrap_or(0);
    let mut file =
        tempfile::NamedTempFile::new_in(dest.parent().unwrap()).map_err(|e| e.to_string())?;
    let (mut done, mut last_pct) = (0u64, u64::MAX);
    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|e| format!("IMDb download failed: {e}"))?
    {
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        done += chunk.len() as u64;
        let pct = if total > 0 { done * 100 / total } else { 0 };
        if pct != last_pct {
            last_pct = pct;
            emit(app, format!("Downloading IMDb {label}… {pct}%"));
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    let dest = dest.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        // A captive portal or truncated gzip must never replace a usable cache.
        let mut reader = open_tsv(file.path())?;
        let mut header = String::new();
        reader.read_line(&mut header).map_err(|e| e.to_string())?;
        if !header.starts_with("tconst\t")
            || std::io::copy(&mut reader, &mut std::io::sink()).map_err(|e| e.to_string())? == 0
        {
            return Err("IMDb returned an invalid dataset".to_owned());
        }
        drop(reader);
        file.persist(dest).map(|_| ()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Cached title lookups can render immediately. Library refreshes wait for the latest data on a
/// separate task, retaining the last good cache during outages.
async fn ensure_dataset(
    app: &AppHandle,
    name: &'static str,
    label: &'static str,
    max_age: Duration,
    force: bool,
    wait_for_refresh: bool,
) -> Result<PathBuf, String> {
    let dir = crate::storage::paths(app).cache.join("imdb");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(name);
    if !force && age(&path).is_some_and(|a| a < max_age) {
        return Ok(path);
    }
    let cached = path.try_exists().map_err(|error| error.to_string())?;
    let state = if name == RATINGS_FILE {
        &RATINGS_DOWNLOAD
    } else {
        &EPISODES_DOWNLOAD
    };
    let refresh =
        move |app: AppHandle,
              path: PathBuf,
              mut failed_at: tokio::sync::MutexGuard<'static, Option<Instant>>| async move {
            if !force && age(&path).is_some_and(|a| a < max_age) {
                return Ok(());
            }
            if !force && failed_at.is_some_and(|time| time.elapsed() < RETRY_DELAY) {
                return Err("IMDb is temporarily unavailable".to_owned());
            }
            let result = download(&app, name, label, &path).await;
            *failed_at = result.as_ref().err().map(|_| Instant::now());
            result
        };
    if cached && !force && !wait_for_refresh {
        if let Ok(guard) = state.try_lock() {
            tauri::async_runtime::spawn(refresh(app.clone(), path.clone(), guard));
        }
        return Ok(path);
    }
    match refresh(app.clone(), path.clone(), state.lock().await).await {
        Ok(()) => Ok(path),
        Err(error) if cached && !force => {
            eprintln!("[imdb] {error}; using cached {name}");
            Ok(path)
        }
        Err(error) => Err(error),
    }
}

fn open_tsv(path: &Path) -> Result<BufReader<GzDecoder<File>>, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    Ok(BufReader::with_capacity(1 << 20, GzDecoder::new(file)))
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct Rating {
    rating: f32,
    votes: u32,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Episode {
    tconst: String,
    parent: String,
    season: u32,
    episode: u32,
}

#[derive(Debug, Serialize)]
pub struct Lookup {
    ratings: HashMap<String, Rating>,
    /// Every episode of the requested shows (not only the ones in the library), for season averages.
    episodes: Vec<Episode>,
    /// Unix seconds when the ratings file was published/downloaded.
    updated: u64,
    fresh: bool,
}

/// tconst, parentTconst, seasonNumber, episodeNumber — keeps rows whose parent is a requested show.
fn read_episodes(reader: impl BufRead, shows: &HashSet<String>) -> std::io::Result<Vec<Episode>> {
    let mut out = Vec::new();
    for line in reader.lines().skip(1) {
        let line = line?;
        let mut cols = line.split('\t');
        let (Some(tconst), Some(parent), Some(season), Some(episode)) =
            (cols.next(), cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        if !shows.contains(parent) {
            continue;
        }
        if let (Ok(season), Ok(episode)) = (season.parse(), episode.parse()) {
            out.push(Episode {
                tconst: tconst.to_owned(),
                parent: parent.to_owned(),
                season,
                episode,
            });
        }
    }
    Ok(out)
}

struct RatingsIndex {
    path: PathBuf,
    modified: SystemTime,
    size: u64,
    rows: Vec<(u32, Rating)>,
}

static RATINGS_INDEX: Mutex<Option<Arc<RatingsIndex>>> = Mutex::new(None);

fn title_number(tconst: &str) -> Option<u32> {
    tconst.strip_prefix("tt")?.parse().ok()
}

fn read_ratings(reader: impl BufRead) -> Result<Vec<(u32, Rating)>, std::io::Error> {
    let mut out = Vec::new();
    for line in reader.lines().skip(1) {
        let line = line?;
        let mut cols = line.split('\t');
        let (Some(tconst), Some(rating), Some(votes)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        if let (Some(id), Ok(rating), Ok(votes)) =
            (title_number(tconst), rating.parse(), votes.parse())
        {
            out.push((id, Rating { rating, votes }));
        }
    }
    out.sort_unstable_by_key(|(id, _)| *id);
    Ok(out)
}

fn select_ratings(rows: &[(u32, Rating)], wanted: &HashSet<&str>) -> HashMap<String, Rating> {
    wanted
        .iter()
        .filter_map(|id| {
            let number = title_number(id)?;
            let slot = rows.binary_search_by_key(&number, |(id, _)| *id).ok()?;
            Some(((*id).to_owned(), rows[slot].1))
        })
        .collect()
}

fn ratings_index(path: &Path) -> std::io::Result<Arc<RatingsIndex>> {
    let mut cached = RATINGS_INDEX
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let file = File::open(path)?;
    let meta = file.metadata()?;
    let modified = meta.modified()?;
    let size = meta.len();
    if let Some(index) = cached
        .as_ref()
        .filter(|i| i.path == path && i.modified == modified && i.size == size)
    {
        return Ok(index.clone());
    }
    let reader = BufReader::with_capacity(1 << 20, GzDecoder::new(file));
    let index = Arc::new(RatingsIndex {
        path: path.to_path_buf(),
        modified,
        size,
        rows: read_ratings(reader)?,
    });
    *cached = Some(index.clone());
    Ok(index)
}

/// Looks up IMDb ratings for movies/shows (`title_ids`) and every episode of `show_ids`.
#[tauri::command]
pub async fn imdb_lookup(
    app: AppHandle,
    title_ids: Vec<String>,
    show_ids: Vec<String>,
    force: bool,
    wait_for_refresh: Option<bool>,
) -> Result<Lookup, String> {
    let wait = wait_for_refresh.unwrap_or(false);
    let ratings_path =
        ensure_dataset(&app, RATINGS_FILE, "ratings", RATINGS_MAX_AGE, force, wait).await?;
    let episodes_path = if show_ids.is_empty() {
        None
    } else {
        Some(
            ensure_dataset(
                &app,
                EPISODES_FILE,
                "episode list",
                EPISODES_MAX_AGE,
                force,
                wait,
            )
            .await?,
        )
    };
    emit(&app, "Reading IMDb ratings…");
    tauri::async_runtime::spawn_blocking(move || {
        let shows: HashSet<String> = show_ids.into_iter().collect();
        let episodes = match &episodes_path {
            Some(p) => read_episodes(open_tsv(p)?, &shows).map_err(|error| error.to_string())?,
            None => Vec::new(),
        };
        let wanted: HashSet<&str> = title_ids
            .iter()
            .map(String::as_str)
            .chain(episodes.iter().map(|e| e.tconst.as_str()))
            .collect();
        let index = ratings_index(&ratings_path).map_err(|e| e.to_string())?;
        let ratings = select_ratings(&index.rows, &wanted);
        let updated = index
            .modified
            .duration_since(SystemTime::UNIX_EPOCH)
            .ok()
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let fresh = age(&ratings_path).is_some_and(|a| a < RATINGS_MAX_AGE)
            && episodes_path
                .as_ref()
                .is_none_or(|path| age(path).is_some_and(|a| a < EPISODES_MAX_AGE));
        Ok(Lookup {
            ratings,
            episodes,
            updated,
            fresh,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_episodes_and_ratings() {
        let episodes_tsv = "tconst\tparentTconst\tseasonNumber\tepisodeNumber\n\
            tt1\ttt11280740\t1\t1\n\
            tt2\ttt11280740\t1\t2\n\
            tt3\ttt0903747\t1\t1\n\
            tt4\ttt11280740\t\\N\t\\N\n";
        let shows: HashSet<String> = ["tt11280740".to_owned()].into();
        let eps = read_episodes(episodes_tsv.as_bytes(), &shows).unwrap();
        assert_eq!(
            eps.iter()
                .map(|e| (e.tconst.as_str(), e.season, e.episode))
                .collect::<Vec<_>>(),
            [("tt1", 1, 1), ("tt2", 1, 2)]
        );

        let ratings_tsv = "tconst\taverageRating\tnumVotes\ntt1\t8.6\t20000\ntt3\t9.0\t50000\ntt0133093\t8.7\t2100000\n";
        let wanted: HashSet<&str> = ["tt1", "tt0133093"].into();
        let r = select_ratings(&read_ratings(ratings_tsv.as_bytes()).unwrap(), &wanted);
        assert_eq!(r.len(), 2);
        assert_eq!(
            r["tt0133093"],
            Rating {
                rating: 8.7,
                votes: 2_100_000
            }
        );
    }

    /// Network + real dataset: `cargo test --release -- --ignored real_imdb_dataset --nocapture`
    #[test]
    #[ignore]
    fn real_imdb_dataset() {
        let dir = std::env::temp_dir().join("truongflix-imdb-test");
        std::fs::create_dir_all(&dir).unwrap();
        let get = |name: &str| {
            let path = dir.join(name);
            if !path.exists() {
                let status = std::process::Command::new("curl")
                    .args(["-sSfo"])
                    .arg(&path)
                    .arg(format!("{BASE_URL}/{name}"))
                    .status()
                    .unwrap();
                assert!(status.success());
            }
            path
        };
        let t = std::time::Instant::now();
        // Severance (tt11280740), The Matrix (tt0133093)
        let shows: HashSet<String> = ["tt11280740".to_owned()].into();
        let eps = read_episodes(open_tsv(&get(EPISODES_FILE)).unwrap(), &shows).unwrap();
        let wanted: HashSet<&str> = eps
            .iter()
            .map(|e| e.tconst.as_str())
            .chain(["tt0133093", "tt11280740"])
            .collect();
        let ratings = select_ratings(&ratings_index(&get(RATINGS_FILE)).unwrap().rows, &wanted);
        println!(
            "{} Severance episodes, {} ratings in {:?}",
            eps.len(),
            ratings.len(),
            t.elapsed()
        );
        println!(
            "Matrix: {:?}  Severance: {:?}",
            ratings.get("tt0133093"),
            ratings.get("tt11280740")
        );
        let s1e1 = eps
            .iter()
            .find(|e| e.season == 1 && e.episode == 1)
            .unwrap();
        println!(
            "Severance S1E1 {} -> {:?}",
            s1e1.tconst,
            ratings.get(&s1e1.tconst)
        );
        assert!(eps.len() >= 19 && ratings.contains_key("tt0133093"));
    }
}
