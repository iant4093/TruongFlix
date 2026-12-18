//! Text subtitle fonts are private to the player. Only the native picker can
//! supply an input path. Preview and removal accept a family name, never a path.
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use ttf_parser::{name_id, Face};

const LIMIT: u64 = 12 * 1024 * 1024;
static WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("subtitle-fonts"))
        .map_err(|e| e.to_string())
}

fn path_for(dir: &Path, family: &str) -> PathBuf {
    dir.join(format!("{:x}.ttf", Sha256::digest(family.as_bytes())))
}

fn family(bytes: &[u8]) -> Result<String, String> {
    if !bytes.starts_with(b"\0\x01\0\0") && !bytes.starts_with(b"OTTO") {
        return Err("Choose a TrueType (.ttf) or OpenType (.otf) font.".into());
    }
    let face = Face::parse(bytes, 0).map_err(|_| "This font is unreadable.")?;
    let name = face
        .names()
        .into_iter()
        .filter(|n| n.name_id == name_id::FAMILY && n.is_unicode())
        .filter_map(|n| Some((n.language_id == 0x409, n.to_string()?)))
        .filter(|(_, text)| crate::stream::sub_style_allowed("sub-font", text.trim()))
        .max_by_key(|(english, _)| *english)
        .ok_or("This font has no supported family name.")?;
    Ok(name.1.trim().to_string())
}

fn read(path: &Path) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    if !file
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= LIMIT)
    {
        return Err("Choose a font up to 12 MB.".into());
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err("This font is too large.".into());
    }
    Ok(bytes)
}

fn list(dir: &Path) -> Result<Vec<String>, String> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut fonts = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|s| s == "ttf") {
            if let Ok(name) = read(&path).and_then(|b| family(&b)) {
                if path_for(dir, &name) == path {
                    fonts.push(name);
                }
            }
        }
    }
    fonts.sort();
    Ok(fonts)
}

#[tauri::command]
pub async fn subtitle_fonts(app: AppHandle) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || list(&directory(&app)?))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn import_subtitle_font(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("Subtitle font", &["ttf", "otf"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let bytes = read(&selected.into_path().map_err(|e| e.to_string())?)?;
        let name = family(&bytes)?;
        let dir = directory(&app)?;
        let _guard = WRITES.lock().map_err(|e| e.to_string())?;
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let dest = path_for(&dir, &name);
        if !dest.exists() && list(&dir)?.len() >= 8 {
            return Err("Remove a font before adding another (8 maximum).".to_string());
        }
        let mut temp = tempfile::NamedTempFile::new_in(&dir).map_err(|e| e.to_string())?;
        temp.write_all(&bytes).map_err(|e| e.to_string())?;
        temp.persist(dest).map_err(|e| e.to_string())?;
        Ok(Some(name))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn preview_subtitle_font(
    app: AppHandle,
    name: String,
) -> Result<tauri::ipc::Response, String> {
    let path = path_for(&directory(&app)?, &name);
    let bytes = tauri::async_runtime::spawn_blocking(move || read(&path))
        .await
        .map_err(|e| e.to_string())??;
    if family(&bytes)? != name {
        return Err("This font is no longer available.".into());
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn remove_subtitle_font(app: AppHandle, name: String) -> Result<(), String> {
    let _guard = WRITES.lock().map_err(|e| e.to_string())?;
    fs::remove_file(path_for(&directory(&app)?, &name)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_malformed_fonts_and_keeps_names_inside_font_directory() {
        assert!(family(b"OTTO").is_err());
        assert!(family(b"ttcf").is_err());
        let base = Path::new("private");
        assert_eq!(path_for(base, "../escape").parent(), Some(base));
        assert_ne!(path_for(base, "First"), path_for(base, "Second"));
    }
}
