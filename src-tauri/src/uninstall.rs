//! Runs before Tauri's single-instance check. The NSIS hook and TruongLauncher
//! close the app first, and skip this mode during upgrades.
use crate::{data_home::Home, storage::Legacy};
use std::{fs, path::Path};

const ID: &str = "com.iantruong.truongflix";
const NAME: &str = "TruongFlix";

fn parse(args: &[String]) -> Option<bool> {
    match args {
        [flag] if flag == "--uninstall-cleanup" => Some(false),
        [flag, delete] if flag == "--uninstall-cleanup" && delete == "--delete-data" => Some(true),
        _ => None,
    }
}

pub(crate) fn requested() -> bool {
    let Some(delete) = parse(&std::env::args().skip(1).collect::<Vec<_>>()) else {
        return false;
    };
    if crate::portable::active() {
        return true;
    }
    #[cfg(windows)]
    unregister();
    #[cfg(target_os = "macos")]
    remove_launch_agent(NAME);
    #[cfg(target_os = "linux")]
    crate::torrent::linux_assoc::unregister();
    #[cfg(target_os = "linux")]
    if let Some(config) = dirs::config_dir() {
        remove(&config, "autostart/TruongFlix.desktop");
    }
    let home = Home::for_app(NAME);
    if let (Some(config), Some(data), Some(local), Some(cache)) = (
        dirs::config_dir(),
        dirs::data_dir(),
        dirs::data_local_dir(),
        dirs::cache_dir(),
    ) {
        #[cfg(target_os = "macos")]
        let logs = dirs::home_dir()
            .unwrap_or_else(|| local.clone())
            .join("Library/Logs")
            .join(ID);
        #[cfg(not(target_os = "macos"))]
        let logs = local.join(ID).join("logs");
        let old = Legacy {
            config: config.join(ID),
            data: data.join(ID),
            local: local.join(ID),
            cache: cache.join(ID),
            logs,
        };
        for root in [home.data(), old.config.clone()] {
            if real_dir(&root) {
                crate::tailscale::uninstall(&root.join("tailscale-serve-port"));
            }
        }
        clean(&home, &old, delete);
    }
    if delete {
        crate::secrets::remove_on_uninstall();
    }
    true
}

fn real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if m.file_attributes()
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                != 0
            {
                return false;
            }
        }
        m.is_dir()
    })
}

// Names are fixed by this module. Do not follow a symlink or Windows junction
// at any intermediate component of an app-owned path.
fn remove(root: &Path, relative: &str) {
    let mut path = root.to_owned();
    for part in relative.split('/') {
        if !real_dir(&path) || part.is_empty() || part == "." || part == ".." {
            return;
        }
        path.push(part);
    }
    if real_dir(&path) {
        let _ = fs::remove_dir_all(path);
    } else if fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
        let _ = fs::remove_file(path);
    }
}

pub(crate) fn clean(home: &Home, old: &Legacy, delete: bool) {
    // On Windows the old app cache, WebView storage and private data can be siblings.
    // Never clear a whole identifier directory or follow a custom media/cache path.
    for entry in ["cache", "logs", "post_update_relaunch"] {
        remove(&home.root, entry);
    }
    for entry in [
        "frames",
        "imdb",
        "intro-analysis",
        "game-images",
        "game-jobs",
        "live-artwork",
        "music-catalog",
        "source-filters.txt",
        "source-filters.pending",
        "source-filters.previous",
        "streams",
        "playlist-reader",
        "playlist-reader-2",
        "source-browser",
    ] {
        remove(&old.cache, entry);
    }
    remove(&old.logs, "soulseek.log");
    remove(&old.logs, "errors.log");
    remove(&old.data, "stream-cache");
    for entry in [
        "GrShaderCache",
        "ShaderCache",
        "GraphiteDawnCache",
        "Default/Cache",
        "Default/Code Cache",
        "Default/GPUCache",
        "Default/DawnGraphiteCache",
        "Default/DawnWebGPUCache",
    ] {
        remove(&old.local, &format!("EBWebView/{entry}"));
    }
    if !delete {
        return;
    }
    for item in old.items() {
        if let (Some(parent), Some(file)) = (
            item.old.parent(),
            item.old.file_name().and_then(|s| s.to_str()),
        ) {
            remove(parent, file);
            if file.ends_with(".db") {
                for sidecar in ["-wal", "-shm", "-journal"] {
                    remove(parent, &format!("{file}{sidecar}"));
                }
            }
        }
    }
    for entry in ["EBWebView", ".window-state.json", ".window-state.json.tmp"] {
        remove(&old.local, entry);
    }
    remove(&old.config, ".window-state.json");
    remove(&old.data, "subtitles");
    for name in crate::data_home::APP_DATA_ENTRIES {
        if name == "data" || name == "backups" {
            continue;
        }
        remove(&home.root, name);
    }
    for item in old
        .items()
        .into_iter()
        .filter(|item| item.new.starts_with("data/"))
    {
        remove(&home.root, item.new);
        for sidecar in ["-wal", "-shm", "-journal"] {
            remove(&home.root, &format!("{}{sidecar}", item.new));
        }
    }
    for entry in [
        "data/subtitles",
        "backups/before-move",
        "move-journal.json.tmp",
        "auto_update.json.tmp",
    ] {
        remove(&home.root, entry);
    }
    if real_dir(&home.root) {
        for dir in [home.data(), home.root.join("backups"), home.root.clone()] {
            if real_dir(&dir) {
                let _ = fs::remove_dir(dir);
            }
        }
    }
}

#[cfg(windows)]
fn unregister() {
    use winreg::{
        enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE},
        RegKey,
    };
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    for path in [
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
    ] {
        if let Ok(key) = hkcu.open_subkey_with_flags(path, KEY_WRITE) {
            let _ = key.delete_value(NAME);
        }
    }
    let Ok(classes) = hkcu.open_subkey_with_flags(r"Software\Classes", KEY_READ | KEY_WRITE) else {
        return;
    };
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    for class in ["TruongFlix.torrent", "magnet"] {
        let Ok(key) = classes.open_subkey(format!(r"{class}\shell\open\command")) else {
            continue;
        };
        let Ok(command) = key.get_value::<String, _>("") else {
            continue;
        };
        let prefix = format!("\"{}\"", exe.display());
        if !command
            .get(..prefix.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(&prefix))
        {
            continue;
        }
        if class == "TruongFlix.torrent" {
            if let Ok(ext) = classes.open_subkey_with_flags(".torrent", KEY_READ | KEY_WRITE) {
                if ext
                    .get_value::<String, _>("")
                    .is_ok_and(|v| v.eq_ignore_ascii_case(class))
                {
                    let _ = ext.delete_value("");
                }
            }
        }
        let _ = classes.delete_subkey_all(class);
    }
}

#[cfg(target_os = "macos")]
fn remove_launch_agent(name: &str) {
    let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
        return;
    };
    let plist = home
        .join("Library/LaunchAgents")
        .join(format!("{name}.plist"));
    if std::fs::symlink_metadata(&plist).is_err() {
        return;
    }
    let uid = {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(&home).map(|m| m.uid()).unwrap_or(0)
    };
    let _ = std::process::Command::new("/bin/launchctl")
        .arg("bootout")
        .arg(format!("gui/{uid}"))
        .arg(&plist)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    let _ = std::fs::remove_file(&plist);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn require_explicit_cleanup_mode() {
        for args in [
            vec!["--delete-data"],
            vec!["magnet:?xt=1", "--uninstall-cleanup"],
            vec!["--uninstall-cleanup", "other"],
        ] {
            assert_eq!(
                parse(&args.into_iter().map(String::from).collect::<Vec<_>>()),
                None
            );
        }
        assert_eq!(parse(&["--uninstall-cleanup".into()]), Some(false));
        assert_eq!(
            parse(&["--uninstall-cleanup".into(), "--delete-data".into()]),
            Some(true)
        );
    }

    #[test]
    fn cleanup_preserves_media_and_only_removes_preferences_when_asked() {
        let tmp = tempfile::tempdir().unwrap();
        let home = Home::at(tmp.path().join(NAME));
        let shared = tmp.path().join(ID);
        let old = Legacy {
            config: shared.clone(),
            data: shared.clone(),
            local: shared.clone(),
            cache: shared.clone(),
            logs: shared.join("logs"),
        };
        let personal = [
            home.root.join("downloads/film.mkv"),
            home.data().join("my-files/personal.txt"),
            home.root.join("TruongFlix.exe"),
            shared.join("downloads/saved.mkv"),
            shared.join("export.truongflix-backup"),
        ];
        let data = [
            home.root.join("auto_update.json"),
            home.data().join("truongflix.db"),
            shared.join("truongflix.db-wal"),
            shared.join("EBWebView/Default/Local Storage/db"),
        ];
        let cache = [
            home.logs().join("errors.log"),
            home.cache().join("frames/thumb.jpg"),
            shared.join("logs/soulseek.log"),
            shared.join("EBWebView/Default/Cache/asset"),
        ];
        for file in personal.iter().chain(&data).chain(&cache) {
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, b"keep").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(shared.join("downloads"), home.root.join("backups")).unwrap();
        clean(&home, &old, false);
        assert!(cache.iter().all(|p| !p.exists()));
        assert!(data.iter().chain(&personal).all(|p| p.exists()));
        clean(&home, &old, true);
        assert!(data.iter().all(|p| !p.exists()));
        assert!(personal.iter().all(|p| p.exists()));
    }
}
