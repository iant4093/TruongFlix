use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex, OnceLock,
};

static SENT: AtomicU64 = AtomicU64::new(0);
pub fn count_bytes(n: usize) {
    SENT.fetch_add(n as u64, Ordering::Relaxed);
}

#[tauri::command]
pub fn server_usage() -> (f32, u64, u64, u64) {
    static HOST: OnceLock<Mutex<sysinfo::System>> = OnceLock::new();
    let mut host = HOST
        .get_or_init(|| Mutex::new(sysinfo::System::new()))
        .lock()
        .unwrap();
    host.refresh_memory();
    host.refresh_cpu_usage();
    (
        host.global_cpu_usage(),
        host.used_memory(),
        host.total_memory(),
        SENT.load(Ordering::Relaxed),
    )
}

use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fs,
    hash::{Hash, Hasher},
    io::{Cursor, Read},
    path::{Path, PathBuf},
};
use tauri::AppHandle;

fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}
fn identifier(path: &Path) -> String {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut h);
    if let Ok(m) = fs::metadata(path) {
        m.len().hash(&mut h);
        m.modified().ok().hash(&mut h)
    }
    format!("{:016x}", h.finish())
}
pub fn optimized_dir(app: &AppHandle, source: &Path, height: u32) -> Result<PathBuf, String> {
    if ![480, 720].contains(&height)
        || !source.is_file()
        || !crate::scanner::has_video_extension(source)
    {
        return Err("Video unavailable".into());
    }
    Ok(crate::storage::paths(app)
        .optimized
        .join(format!("{}-{height}", identifier(source))))
}
#[derive(serde::Serialize)]
pub struct Companion {
    id: String,
    label: String,
    path: PathBuf,
    optimized: bool,
}
fn add_extra(out: &mut Vec<Companion>, file: PathBuf, category: &str) {
    if regular(&file) && crate::scanner::has_video_extension(&file) {
        let name = file.file_stem().unwrap_or_default().to_string_lossy();
        out.push(Companion {
            id: identifier(&file),
            label: format!("{category} · {name}"),
            path: file,
            optimized: false,
        })
    }
}
fn extras(source: &Path) -> Vec<Companion> {
    let mut result = vec![];
    let Some(parent) = source.parent() else {
        return result;
    };
    let stem = source
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let mut dirs = vec![];
    let mut singles = 0;
    for f in fs::read_dir(parent).into_iter().flatten().flatten() {
        let Ok(kind) = f.file_type() else { continue };
        let name = f.file_name().to_string_lossy().to_string();
        let lower = name.to_lowercase();
        if kind.is_dir()
            && [
                "extras",
                "bonus",
                "deleted scenes",
                "featurettes",
                "behind the scenes",
                "trailers",
                "interviews",
                "scenes",
                "shorts",
            ]
            .contains(&lower.as_str())
        {
            dirs.push((name, f.path()));
        } else if kind.is_file() && crate::scanner::has_video_extension(&f.path()) {
            let base = f
                .path()
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            if base.strip_prefix(&stem).is_some_and(|s| {
                [
                    "-deleted",
                    "-extra",
                    "-featurette",
                    "-behindthescenes",
                    "-trailer",
                    "-interview",
                    "-scene",
                    "-short",
                ]
                .contains(&s)
            }) {
                add_extra(&mut result, f.path(), "Extra");
            } else {
                singles += 1
            }
        }
    }
    // Do not associate an entire bonus folder with every title in a shared directory.
    if singles <= 1 {
        for (category, dir) in dirs {
            for f in fs::read_dir(dir).into_iter().flatten().flatten().take(300) {
                add_extra(&mut result, f.path(), &category)
            }
        }
    }
    result.sort_by(|a, b| a.label.cmp(&b.label));
    result
}

#[tauri::command]
pub async fn companions(app: AppHandle, source: PathBuf) -> Result<Vec<Companion>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = extras(&source);
        for h in [480, 720] {
            let path = optimized_dir(&app, &source, h)?.join("download.mp4");
            if regular(&path) {
                out.push(Companion {
                    id: identifier(&path),
                    path,
                    label: format!("Optimized · {h}p"),
                    optimized: true,
                })
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn thumbnail(file: &Path, width: u32) -> Option<String> {
    if !regular(file) || fs::metadata(file).ok()?.len() > 16_000_000 {
        return None;
    }
    let mut r = image::ImageReader::open(file)
        .ok()?
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(120_000_000);
    limits.max_image_width = Some(10000);
    limits.max_image_height = Some(10000);
    r.limits(limits);
    let img = r.decode().ok()?.thumbnail(width, width * 2);
    let mut data = Cursor::new(vec![]);
    img.write_to(&mut data, image::ImageFormat::Jpeg).ok()?;
    Some(format!(
        "data:image/jpeg;base64,{}",
        STANDARD.encode(data.into_inner())
    ))
}
fn read_metadata(source: &Path, series: bool) -> Result<serde_json::Value, String> {
    let parent = source.parent().ok_or("Missing folder")?;
    let folder = parent.file_name().unwrap_or_default().to_string_lossy();
    let base = if series && truongflix_server::index::folder_season(&folder).is_some() {
        parent.parent().unwrap_or(parent)
    } else {
        parent
    };
    let stem = source.file_stem().unwrap_or_default().to_string_lossy();
    let art = |name: &str, width| {
        [format!("{stem}-{name}"), name.to_owned()]
            .iter()
            .find_map(|s| {
                ["jpg", "png", "jpeg", "webp"]
                    .iter()
                    .find_map(|ext| thumbnail(&base.join(format!("{s}.{ext}")), width))
            })
    };
    let candidates = if series {
        vec![base.join("tvshow.nfo")]
    } else {
        vec![source.with_extension("nfo"), parent.join("movie.nfo")]
    };
    let nfo = candidates.iter().find_map(|file| {
        if !regular(file) {
            return None;
        }
        let mut text = String::new();
        fs::File::open(file)
            .ok()?
            .take(1_000_000)
            .read_to_string(&mut text)
            .ok()?;
        Some(text)
    });
    let poster = art("poster", 360);
    let backdrop = art("fanart", 720).or_else(|| art("backdrop", 720));
    Ok(serde_json::json!({"nfo":nfo,"poster":poster,"backdrop":backdrop}))
}

#[tauri::command]
pub async fn local_metadata(source: PathBuf, series: bool) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || read_metadata(&source, series))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn notify_hook(url: String, payload: String) -> Result<(), String> {
    let target = reqwest::Url::parse(&url).map_err(|_| "Invalid webhook URL")?;
    if target.scheme() != "https"
        || !target.username().is_empty()
        || target.password().is_some()
        || payload.len() > 8192
    {
        return Err("Use a valid HTTPS webhook URL".into());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|_| "Cannot start webhook")?;
    let res = client
        .post(target)
        .header("Content-Type", "application/json")
        .body(payload)
        .send()
        .await
        .map_err(|_| "Webhook delivery failed")?;
    if !res.status().is_success() {
        return Err("Webhook refused notification".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn series_import_uses_show_metadata_not_an_episode_plot() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("tvshow.nfo"), "show").unwrap();
        image::RgbImage::new(4, 6)
            .save(dir.path().join("poster.png"))
            .unwrap();
        for name in [
            "Season 01",
            "S01",
            "Season.01",
            "Saison 1",
            "Staffel_01",
            "Temporada-1",
            "Specials",
        ] {
            let season = dir.path().join(name);
            fs::create_dir(&season).unwrap();
            fs::write(season.join("S01E01.nfo"), "episode").unwrap();
            let metadata = read_metadata(&season.join("S01E01.mp4"), true).unwrap();
            assert_eq!(metadata["nfo"], "show", "{name}");
            assert!(metadata["poster"]
                .as_str()
                .unwrap()
                .starts_with("data:image/jpeg;base64,"));
        }
        let titled = dir.path().join("Season of the Witch");
        fs::create_dir(&titled).unwrap();
        fs::write(titled.join("tvshow.nfo"), "other show").unwrap();
        assert_eq!(
            read_metadata(&titled.join("S01E01.mp4"), true).unwrap()["nfo"],
            "other show"
        );
    }

    #[test]
    fn extra_files_require_association() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let movie = root.join("Film.mp4");
        fs::write(&movie, b"video").unwrap();
        let bonus = root.join("Deleted Scenes");
        fs::create_dir(&bonus).unwrap();
        fs::write(bonus.join("Clip.mkv"), b"video").unwrap();
        fs::write(bonus.join("notes.txt"), b"private").unwrap();
        assert_eq!(extras(&movie).len(), 1);
        fs::write(root.join("Other.mp4"), b"video").unwrap();
        assert!(extras(&movie).is_empty());
        fs::write(root.join("Film-extra.mp4"), b"video").unwrap();
        assert_eq!(extras(&movie).len(), 1);
    }
}

#[tauri::command]
pub async fn clean_optimized(app: AppHandle) -> Result<usize, String> {
    let dir = crate::storage::paths(&app).optimized.clone();
    let mut count = 0;
    if !dir.exists() {
        return Ok(0);
    }
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        for name in ["download.mp4", "download.part.mp4"] {
            let file = entry.path().join(name);
            if regular(&file)
                && fs::metadata(&file)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|d| d.elapsed().ok())
                    .is_some_and(|age| age.as_secs() > 86400 * 30)
            {
                fs::remove_file(&file).map_err(|e| e.to_string())?;
                count += 1;
            }
        }
        let _ = fs::remove_dir(entry.path());
    }
    Ok(count)
}
