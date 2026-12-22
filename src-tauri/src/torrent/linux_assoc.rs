//! Explicit opt-in associations. Debian installs its own .desktop file.
//! An AppImage needs a per-user launcher pointing at the outer file.
use gtk::gio::{self, prelude::*};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tauri::{AppHandle, Manager};

const PORTABLE: &str = "com.iantruong.truongflix.AppImage.desktop";
const DEB: &str = "TruongFlix.desktop";
const TYPES: [&str; 2] = ["x-scheme-handler/magnet", "application/x-bittorrent"];
const HEADER: &str =
    "[Desktop Entry]\nType=Application\nName=TruongFlix\nX-TruongFlix-AppImage=true\n";

fn desktop_file() -> Option<PathBuf> {
    Some(dirs::data_dir()?.join("applications").join(PORTABLE))
}

fn contents(path: &Path) -> Result<String, String> {
    let exe = path
        .to_str()
        .filter(|s| !s.contains(['\n', '\r', '\0']) && path.is_absolute())
        .ok_or("Invalid AppImage path")?;
    // Desktop Entry uses two passes of escaping, then expands field codes.
    let quoted = exe
        .replace('\\', r"\\\\")
        .replace('"', r#"\\""#)
        .replace('\x60', "\\\\\x60")
        .replace('$', r"\\$")
        .replace('%', "%%");
    Ok(format!(
        "{HEADER}NoDisplay=true\nTerminal=false\nExec=\"{quoted}\" %U\nMimeType={};\n",
        TYPES.join(";")
    ))
}

fn owned(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() < 32_768)
        && fs::read_to_string(path).is_ok_and(|s| s.starts_with(HEADER))
}

fn install_launcher(file: &Path, path: &Path) -> Result<(), String> {
    let text = contents(path)?;
    if file.symlink_metadata().is_ok() && !owned(file) {
        return Err("A different desktop entry already exists".into());
    }
    let parent = file.parent().ok_or("No applications directory")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    fs::write(tmp.path(), text).map_err(|e| e.to_string())?;
    tmp.persist(file).map_err(|e| e.to_string())?;
    Ok(())
}

fn default_id(kind: &str) -> Option<String> {
    gio::AppInfo::default_for_type(kind, false)?
        .id()
        .map(|id| id.to_string())
}

pub(super) fn check(app: &AppHandle) -> (bool, bool) {
    let id = if let Some(exe) = app.env().appimage.as_deref() {
        let current = desktop_file().and_then(|p| fs::read_to_string(p).ok());
        if current.is_none() || current != contents(Path::new(exe)).ok() {
            return (false, false);
        }
        PORTABLE
    } else {
        DEB
    };
    let [magnet, torrent] = TYPES.map(|kind| default_id(kind).as_deref() == Some(id));
    (magnet, torrent)
}

pub(super) fn register(app: &AppHandle) -> Result<(), String> {
    let id = if let Some(exe) = app.env().appimage.as_deref() {
        install_launcher(
            &desktop_file().ok_or("No user applications directory")?,
            Path::new(exe),
        )?;
        PORTABLE
    } else {
        DEB
    };
    for kind in TYPES {
        let mut cmd = Command::new("xdg-mime");
        cmd.args(["default", id, kind])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let (mut child, _guard) = crate::process::spawn(&mut cmd)
            .map_err(|e| format!("Install xdg-utils to register links: {e}"))?;
        if !child.wait().map_err(|e| e.to_string())?.success() {
            return Err(format!("Could not set the default for {kind}"));
        }
    }
    Ok(())
}

pub(crate) fn unregister() {
    for app in gio::AppInfo::all()
        .into_iter()
        .filter(|a| matches!(a.id().as_deref(), Some(PORTABLE | DEB)))
    {
        for kind in TYPES {
            let _ = app.remove_supports_type(kind);
        }
    }
    if let Some(path) = desktop_file().filter(|p| owned(p)) {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_launcher_quotes_paths_and_preserves_other_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join(PORTABLE);
        let image = tmp.path().join("My 100% Player.AppImage");
        install_launcher(&file, &image).unwrap();
        assert!(owned(&file));
        assert!(fs::read_to_string(&file)
            .unwrap()
            .contains("My 100%% Player.AppImage\" %U"));
        assert!(contents(Path::new("/tmp/bad\nExec=another")).is_err());
        fs::write(&file, "Other app").unwrap();
        assert!(install_launcher(&file, &image).is_err());
        assert_eq!(fs::read_to_string(file).unwrap(), "Other app");
    }
}
