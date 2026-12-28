//! OpenSubtitles.com integration: file hashing, search, download, and sidecar discovery.
//! HTTP runs here (not in the webview) because the API requires an app User-Agent header.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, State};

const API: &str = "https://api.opensubtitles.com/api/v1";
const USER_AGENT: &str = concat!("TruongFlix v", env!("CARGO_PKG_VERSION"));
const SUB_EXTENSIONS: &[&str] = &["srt", "ass", "ssa", "vtt", "sub"];
pub(super) fn subtitle_folder(dir: &Path) -> bool {
    dir.file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("subs") || s.eq_ignore_ascii_case("subtitles"))
}

#[derive(Default)]
pub struct SubtitleState {
    /// (username, JWT token, API base URL) from the last successful login.
    session: Mutex<Option<(String, String, String)>>,
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())
}

/// Extracts OpenSubtitles' human-readable `message` from an error body when present.
fn api_error(status: reqwest::StatusCode, body: &str) -> String {
    let msg = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            v.get("message")
                .or_else(|| v.get("errors").and_then(|e| e.get(0)))
                .and_then(|m| m.as_str().map(str::to_owned))
        })
        .unwrap_or_else(|| body.chars().take(200).collect());
    match status.as_u16() {
        403 if msg.is_empty() || msg.contains("cannot consume") => {
            "OpenSubtitles rejected this API key.".into()
        }
        401 if msg.is_empty() => "OpenSubtitles rejected the username or password.".into(),
        _ if msg.is_empty() => format!("OpenSubtitles error ({status})"),
        _ => msg,
    }
}

// ---------------------------------------------------------------------------
// Moviehash: file size + 64-bit sums of the first and last 64 KiB.
// ---------------------------------------------------------------------------

const HASH_CHUNK: u64 = 64 * 1024;

fn moviehash(path: &Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    if size < HASH_CHUNK * 2 {
        return Err(std::io::Error::other("file too small to hash"));
    }
    let mut hash = size;
    let mut buf = vec![0u8; HASH_CHUNK as usize];
    for offset in [0, size - HASH_CHUNK] {
        file.seek(SeekFrom::Start(offset))?;
        file.read_exact(&mut buf)?;
        for chunk in buf.chunks_exact(8) {
            hash = hash.wrapping_add(u64::from_le_bytes(chunk.try_into().unwrap()));
        }
    }
    Ok(format!("{hash:016x}"))
}

#[tauri::command]
pub async fn subtitle_hash(video_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        moviehash(Path::new(&video_path)).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

async fn login(api_key: &str, username: &str, password: &str) -> Result<(String, String), String> {
    let res = client()?
        .post(format!("{API}/login"))
        .header("Api-Key", api_key)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .body(serde_json::json!({ "username": username, "password": password }).to_string())
        .send()
        .await
        .map_err(|e| format!("Could not reach OpenSubtitles: {e}"))?;
    let status = res.status();
    let body = res.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(api_error(status, &body));
    }
    let v: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let token = v["token"]
        .as_str()
        .ok_or("Login response had no token")?
        .to_owned();
    let base = v["base_url"]
        .as_str()
        .map(|h| {
            format!(
                "https://{}/api/v1",
                h.trim_start_matches("https://").trim_end_matches('/')
            )
        })
        .unwrap_or_else(|| API.to_owned());
    Ok((token, base))
}

/// Returns (base_url, optional bearer token), logging in once per session when credentials exist.
async fn session(
    state: &SubtitleState,
    api_key: &str,
    username: Option<&str>,
    password: Option<&str>,
) -> Result<(String, Option<String>), String> {
    let (Some(user), Some(pass)) = (
        username.filter(|u| !u.is_empty()),
        password.filter(|p| !p.is_empty()),
    ) else {
        return Ok((API.to_owned(), None));
    };
    if let Some((u, token, base)) = state.session.lock().map_err(|e| e.to_string())?.clone() {
        if u == user {
            return Ok((base, Some(token)));
        }
    }
    let (token, base) = login(api_key, user, pass).await?;
    *state.session.lock().map_err(|e| e.to_string())? =
        Some((user.to_owned(), token.clone(), base.clone()));
    Ok((base, Some(token)))
}

#[derive(Serialize)]
pub struct VerifyResult {
    logged_in: bool,
    allowed_downloads: Option<i64>,
}

/// Validates the API key (and the optional account credentials).
#[tauri::command]
pub async fn opensubtitles_verify(
    state: State<'_, SubtitleState>,
    api_key: String,
    username: Option<String>,
    password: Option<String>,
) -> Result<VerifyResult, String> {
    if let (Some(u), Some(p)) = (
        username.as_deref().filter(|s| !s.is_empty()),
        password.as_deref().filter(|s| !s.is_empty()),
    ) {
        *state.session.lock().map_err(|e| e.to_string())? = None;
        let (token, base) = login(&api_key, u, p).await?;
        let res = client()?
            .get(format!("{base}/infos/user"))
            .header("Api-Key", &api_key)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let allowed = res
            .text()
            .await
            .ok()
            .and_then(|b| serde_json::from_str::<serde_json::Value>(&b).ok())
            .and_then(|v| v["data"]["allowed_downloads"].as_i64());
        *state.session.lock().map_err(|e| e.to_string())? = Some((u.to_owned(), token, base));
        return Ok(VerifyResult {
            logged_in: true,
            allowed_downloads: allowed,
        });
    }
    check_api_key(&api_key).await?;
    Ok(VerifyResult {
        logged_in: false,
        allowed_downloads: Some(5),
    })
}

/// `/infos/*` endpoints answer without checking the key, so validate with a tiny (cached) search.
async fn check_api_key(api_key: &str) -> Result<(), String> {
    let res = client()?
        .get(format!("{API}/subtitles?languages=en&tmdb_id=603"))
        .header("Api-Key", api_key)
        .send()
        .await
        .map_err(|e| format!("Could not reach OpenSubtitles: {e}"))?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(api_error(status, &body));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Search & download
// ---------------------------------------------------------------------------

/// Proxies GET /subtitles. Params are sent sorted and lower-cased, as the API recommends
/// (otherwise it answers with a redirect).
#[tauri::command]
pub async fn opensubtitles_search(
    api_key: String,
    params: BTreeMap<String, String>,
) -> Result<serde_json::Value, String> {
    let query: Vec<(String, String)> = params
        .into_iter()
        .map(|(k, v)| (k.to_lowercase(), v.to_lowercase()))
        .collect();
    let url = reqwest::Url::parse_with_params(&format!("{API}/subtitles"), &query)
        .map_err(|e| e.to_string())?;
    let res = client()?
        .get(url)
        .header("Api-Key", &api_key)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Could not reach OpenSubtitles: {e}"))?;
    let status = res.status();
    let body = res.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(api_error(status, &body));
    }
    serde_json::from_str(&body).map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct DownloadResult {
    path: String,
    download_hash: String,
    remaining: Option<i64>,
    message: Option<String>,
}

fn sanitize_lang(lang: &str) -> String {
    lang.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(8)
        .collect::<String>()
        .to_lowercase()
}

/// Picks `<video stem>.<lang>.<ext>` beside the video, avoiding overwriting existing files.
fn sidecar_path(video: &Path, lang: &str, ext: &str, file_id: i64) -> Option<PathBuf> {
    let dir = video.parent()?;
    let stem = video.file_stem()?.to_string_lossy();
    let primary = dir.join(format!("{stem}.{lang}.{ext}"));
    if !primary.exists() && !crate::subsync::backup_path(&primary).exists() {
        return Some(primary);
    }
    Some(dir.join(format!("{stem}.{lang}.os{file_id}.{ext}")))
}

fn save_download(dest: &Path, bytes: &[u8]) -> std::io::Result<PathBuf> {
    use std::io::Write;
    let dir = dest.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    let _write = crate::subsync::CAPTION_WRITE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut path = dest.to_path_buf();
    for i in 1..=1000 {
        if !path.try_exists()? && !crate::subsync::backup_path(&path).try_exists()? {
            tmp.persist_noclobber(&path).map_err(|e| e.error)?;
            return Ok(path);
        }
        path = dest.with_extension(format!(
            "{i}.{}",
            dest.extension().unwrap_or_default().to_string_lossy()
        ));
    }
    Err(std::io::ErrorKind::AlreadyExists.into())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn opensubtitles_download(
    app: AppHandle,
    state: State<'_, SubtitleState>,
    api_key: String,
    username: Option<String>,
    password: Option<String>,
    file_id: i64,
    video_path: String,
    language: String,
) -> Result<DownloadResult, String> {
    let (base, token) = session(&state, &api_key, username.as_deref(), password.as_deref()).await?;
    let mut req = client()?
        .post(format!("{base}/download"))
        .header("Api-Key", &api_key)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .body(serde_json::json!({ "file_id": file_id }).to_string());
    if let Some(t) = &token {
        req = req.header("Authorization", format!("Bearer {t}"));
    }
    let res = req
        .send()
        .await
        .map_err(|e| format!("Could not reach OpenSubtitles: {e}"))?;
    let status = res.status();
    let body = res.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        if status.as_u16() == 401 {
            if let Ok(mut s) = state.session.lock() {
                *s = None;
            }
        }
        return Err(api_error(status, &body));
    }
    let v: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let link = v["link"].as_str().ok_or_else(|| api_error(status, &body))?;
    let remote_name = v["file_name"].as_str().unwrap_or("subtitle.srt");
    let ext = Path::new(remote_name)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .filter(|e| SUB_EXTENSIONS.contains(&e.as_str()))
        .unwrap_or_else(|| "srt".into());

    let bytes = client()?
        .get(link)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Subtitle download failed: {e}"))?
        .bytes()
        .await
        .map_err(|e| e.to_string())?;

    let video = PathBuf::from(&video_path);
    let lang = sanitize_lang(&language);
    let mut written = None;
    if let Some(dest) = sidecar_path(&video, &lang, &ext, file_id) {
        if let Ok(path) = save_download(&dest, &bytes) {
            written = Some(path);
        }
    }
    // Read-only media folder (e.g. a NAS share): keep the file in the app's data directory instead.
    if written.is_none() {
        let dir = crate::storage::paths(&app).subtitles.clone();
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let identity = Sha256::digest(video.as_os_str().as_encoded_bytes());
        let dest = dir.join(format!("{identity:x}.{lang}.os{file_id}.{ext}"));
        written = Some(
            save_download(&dest, &bytes).map_err(|e| format!("Could not save subtitle: {e}"))?,
        );
    }

    Ok(DownloadResult {
        path: written.unwrap().to_string_lossy().into_owned(),
        download_hash: format!("{:x}", Sha256::digest(&bytes)),
        remaining: v["remaining"].as_i64(),
        message: v["message"].as_str().map(str::to_owned),
    })
}

// ---------------------------------------------------------------------------
// Local sidecar files
// ---------------------------------------------------------------------------

#[derive(Serialize)]
pub struct LocalSubtitle {
    path: String,
    file_name: String,
    language: Option<String>,
}

/// Language tag between the video stem and the extension, e.g. `Movie.en.srt` / `Movie.eng.forced.srt`.
fn language_hint(stem_rest: &str) -> Option<String> {
    stem_rest
        .split(['.', '_', '-', ' ', '[', ']', '(', ')'])
        .find(|t| (2..=3).contains(&t.len()) && t.chars().all(|c| c.is_ascii_alphabetic()))
        .map(str::to_lowercase)
}

pub(super) fn is_subtitle(path: &Path) -> bool {
    path.extension()
        .map(|e| SUB_EXTENSIONS.contains(&e.to_string_lossy().to_lowercase().as_str()))
        .unwrap_or(false)
}

/// Finds subtitle files next to a video (matching its name) or in a Subs/Subtitles folder beside it.
// Runs off the UI thread: a sleeping NAS can take a minute to answer, and a plain command
// would freeze the whole window meanwhile.
#[tauri::command]
pub async fn list_local_subtitles(video_path: String) -> Vec<LocalSubtitle> {
    tauri::async_runtime::spawn_blocking(move || local_subtitles(video_path))
        .await
        .unwrap_or_default()
}

fn local_subtitles(video_path: String) -> Vec<LocalSubtitle> {
    let video = Path::new(&video_path);
    let (Some(dir), Some(stem)) = (video.parent(), video.file_stem()) else {
        return Vec::new();
    };
    subtitle_index(dir)
        .remove(&stem.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

/// Reads each directory once and assigns a sidecar to its longest matching video stem. Generic
/// names in Subs belong to the video only when there is exactly one video beside that folder.
fn subtitle_index(dir: &Path) -> HashMap<String, Vec<LocalSubtitle>> {
    let mut stems = HashSet::new();
    let mut subtitles = Vec::new();
    let mut folders = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let p = e.path();
            if crate::scanner::has_video_extension(&p) && p.is_file() {
                if let Some(stem) = p.file_stem() {
                    stems.insert(stem.to_string_lossy().to_lowercase());
                }
            } else if is_subtitle(&p) && p.is_file() {
                subtitles.push((p, false));
            } else if subtitle_folder(&p) && p.is_dir() {
                folders.push(p);
            }
        }
    }
    // "Subs" and "subs" are the same folder on case-insensitive filesystems (macOS, Windows).
    let mut seen_dirs = HashSet::new();
    for sub_dir in folders {
        let Ok(canonical) = std::fs::canonicalize(&sub_dir) else {
            continue;
        };
        if !seen_dirs.insert(canonical) {
            continue;
        }
        if let Ok(entries) = std::fs::read_dir(&sub_dir) {
            for e in entries.flatten() {
                let p = e.path();
                if is_subtitle(&p) && p.is_file() {
                    subtitles.push((p, true));
                }
            }
        }
    }
    let only_video = (stems.len() == 1).then(|| stems.iter().next().unwrap());
    let mut out: HashMap<String, Vec<LocalSubtitle>> = HashMap::new();
    for (path, in_subfolder) in subtitles {
        let Some(file_name) = path.file_name() else {
            continue;
        };
        let file_name = file_name.to_string_lossy().into_owned();
        let lower = path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase();
        let matching = stems.get(&lower).or_else(|| {
            lower.char_indices().rev().find_map(|(index, c)| {
                matches!(c, '.' | '-' | '_' | ' ' | '[' | '(')
                    .then(|| stems.get(&lower[..index]))
                    .flatten()
            })
        });
        let Some(owner) = matching.or(if in_subfolder { only_video } else { None }) else {
            continue;
        };
        let hint = matching
            .and_then(|stem| lower.strip_prefix(stem))
            .unwrap_or(&lower);
        out.entry(owner.clone()).or_default().push(LocalSubtitle {
            path: path.to_string_lossy().into_owned(),
            file_name,
            language: language_hint(hint),
        });
    }
    for entries in out.values_mut() {
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        entries.dedup_by(|a, b| a.path == b.path);
    }
    out
}

/// Languages of the subtitle files next to each video ("" when a file has no language tag).
#[tauri::command]
pub async fn sidecar_subtitle_languages(video_paths: Vec<String>) -> Vec<Option<Vec<String>>> {
    let mut folders = HashMap::<String, Vec<(usize, String)>>::new();
    let mut result = vec![None; video_paths.len()];
    for (index, video) in video_paths.iter().enumerate() {
        let path = Path::new(video);
        if let (Some(parent), Some(stem)) = (path.parent(), path.file_stem()) {
            folders
                .entry(parent.to_string_lossy().into_owned())
                .or_default()
                .push((index, stem.to_string_lossy().to_lowercase()));
        }
    }
    let (paths, groups): (Vec<_>, Vec<_>) = folders.into_iter().unzip();
    let indexes = crate::scanner::check_files(
        paths,
        || None,
        |folder| {
            std::fs::read_dir(folder).ok()?;
            Some(subtitle_index(folder))
        },
    )
    .await;
    for (group, entries) in groups.into_iter().zip(indexes) {
        let Some(entries) = entries else { continue };
        for (index, stem) in group {
            result[index] = Some(
                entries
                    .get(&stem)
                    .into_iter()
                    .flatten()
                    .map(|subtitle| subtitle.language.clone().unwrap_or_default())
                    .collect(),
            );
        }
    }
    result
}

/// Recheck app ownership when a video reappears or leaves Recently deleted.
#[tauri::command]
pub async fn subtitle_download_hashes(paths: Vec<String>) -> Vec<Option<String>> {
    crate::scanner::check_files(
        paths,
        || None,
        |path| {
            if !is_subtitle(path) {
                return None;
            }
            crate::subsync::download_hash(path)
        },
    )
    .await
}

/// Deletes a subtitle file TruongFlix downloaded. Refuses anything that isn't a subtitle file.
// Runs off the UI thread: a sleeping NAS can take a minute to answer, and a plain command
// would freeze the whole window meanwhile.
#[tauri::command]
pub async fn delete_subtitle_file(
    path: String,
    download_hash: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_subtitle_blocking(path, download_hash))
        .await
        .map_err(|e| e.to_string())?
}

fn delete_subtitle_blocking(path: String, download_hash: Option<String>) -> Result<(), String> {
    let p = Path::new(&path);
    if !is_subtitle(p) {
        return Err("Not a subtitle file".into());
    }
    match crate::subsync::delete_download(p, download_hash.as_deref()) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moviehash_matches_reference_algorithm() {
        let dir = std::env::temp_dir().join(format!("truongflix-hash-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("v.mkv");
        // 256 KiB of a repeating byte pattern: hash = size + sum of 16384 LE u64 words.
        let data: Vec<u8> = (0..256 * 1024).map(|i| (i % 251) as u8).collect();
        std::fs::write(&path, &data).unwrap();
        let mut expected = data.len() as u64;
        for range in [0..65536, data.len() - 65536..data.len()] {
            for c in data[range].chunks_exact(8) {
                expected = expected.wrapping_add(u64::from_le_bytes(c.try_into().unwrap()));
            }
        }
        assert_eq!(moviehash(&path).unwrap(), format!("{expected:016x}"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Network test: `cargo test -- --ignored rejects_bad_api_key`
    #[test]
    #[ignore]
    fn rejects_bad_api_key() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let err = rt
            .block_on(check_api_key("definitely-not-a-key"))
            .unwrap_err();
        assert_eq!(err, "OpenSubtitles rejected this API key.");
    }

    #[test]
    fn a_new_download_avoids_both_existing_captions_and_orphaned_sync_backups() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("Film.mp4");
        let first = sidecar_path(&video, "en", "srt", 91).unwrap();
        std::fs::write(crate::subsync::backup_path(&first), b"old backup").unwrap();
        let candidate = sidecar_path(&video, "en", "srt", 91).unwrap();
        assert_ne!(candidate, first);
        let second = save_download(&candidate, b"current").unwrap();
        let third = save_download(&candidate, b"download").unwrap();
        assert_ne!(third, second);
        assert_eq!(std::fs::read(second).unwrap(), b"current");
        assert_eq!(std::fs::read(third).unwrap(), b"download");
        assert_eq!(
            std::fs::read(crate::subsync::backup_path(&first)).unwrap(),
            b"old backup"
        );
    }

    #[test]
    fn finds_sidecars_and_language_tags() {
        let dir = std::env::temp_dir().join(format!("truongflix-subs-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("Subs")).unwrap();
        for f in [
            "Show.S01E01.mkv",
            "Show.S01E01.en.srt",
            "Show.S01E01.eng.forced.srt",
            "Other.S01E02.en.srt",
            "Subs/English.srt",
        ] {
            std::fs::write(dir.join(f), b"1").unwrap();
        }
        let found = local_subtitles(dir.join("Show.S01E01.mkv").to_string_lossy().into_owned());
        let names: Vec<_> = found
            .iter()
            .map(|s| (s.file_name.as_str(), s.language.as_deref()))
            .collect();
        assert_eq!(
            names,
            [
                ("Show.S01E01.en.srt", Some("en")),
                ("Show.S01E01.eng.forced.srt", Some("eng")),
                ("English.srt", None)
            ]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn assigns_shared_subs_to_the_named_episode_only() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("Subs")).unwrap();
        for file in [
            "Episode 1.mkv",
            "Episode 10.mkv",
            "Subs/Episode 10.en.srt",
            "Subs/English.srt",
        ] {
            std::fs::write(dir.path().join(file), b"1").unwrap();
        }
        let index = subtitle_index(dir.path());
        assert!(!index.contains_key("episode 1"));
        assert_eq!(index["episode 10"].len(), 1);
        assert_eq!(index["episode 10"][0].language.as_deref(), Some("en"));
        std::fs::write(dir.path().join("Episode 1[es].srt"), b"1").unwrap();
        assert_eq!(
            subtitle_index(dir.path())["episode 1"][0]
                .language
                .as_deref(),
            Some("es")
        );
    }
}
