//! Portable storage is explicit. A normal installation must never migrate to
//! removable media, nor should an extracted copy adopt the installed library.
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
};

#[cfg(any(windows, test))]
fn windows_root(exe: &Path) -> io::Result<Option<PathBuf>> {
    let Some(folder) = exe.parent() else {
        return Ok(None);
    };
    let marker = folder.join("TruongFlix.portable");
    if !marker.try_exists()? {
        return Ok(None);
    }
    if !marker.symlink_metadata()?.is_file() || fs::read_to_string(marker)?.trim() != "1" {
        return Err(io::Error::other(
            "Invalid portable marker. Extract the complete TruongFlix ZIP again.",
        ));
    }
    Ok(Some(folder.to_owned()))
}

#[cfg(any(target_os = "linux", test))]
fn image_root(image: &Path) -> io::Result<Option<PathBuf>> {
    if !image.is_absolute() {
        return Ok(None);
    }
    for suffix in [".home", ".config"] {
        let mut name = image.as_os_str().to_owned();
        name.push(suffix);
        let dir = PathBuf::from(name);
        if dir.try_exists()? {
            if !dir.is_dir() {
                return Err(io::Error::other(
                    "Portable AppImage storage must be a directory.",
                ));
            }
            return Ok(Some(dir.join("TruongFlix")));
        }
    }
    Ok(None)
}

fn detect() -> io::Result<Option<PathBuf>> {
    #[cfg(windows)]
    {
        windows_root(&std::env::current_exe()?)
    }
    #[cfg(target_os = "linux")]
    {
        match std::env::var_os("APPIMAGE") {
            Some(path) => image_root(Path::new(&path)),
            None => Ok(None),
        }
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        Ok(None)
    }
}

pub(crate) fn root() -> Option<&'static Path> {
    static ROOT: OnceLock<Option<PathBuf>> = OnceLock::new();
    ROOT.get_or_init(|| detect().expect("Cannot check portable storage. Check folder permissions."))
        .as_deref()
}

pub(crate) fn active() -> bool {
    root().is_some()
}

// A stable, separate credential-store namespace follows a portable library
// across drive-letter changes. The credentials themselves stay on the host.
fn identity(data: &Path) -> io::Result<String> {
    let path = data.join(".portable-id");
    if !path.try_exists()? {
        let mut file = tempfile::NamedTempFile::new_in(data)?;
        file.write_all(truongflix_server::random().as_bytes())?;
        file.as_file().sync_all()?;
        if let Err(e) = file.persist_noclobber(&path) {
            if e.error.kind() != io::ErrorKind::AlreadyExists {
                return Err(e.error);
            }
        }
    }
    let value = fs::read_to_string(path)?;
    if value.len() != 40 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(io::Error::other("Damaged portable library identifier."));
    }
    Ok(value)
}

static ID: OnceLock<String> = OnceLock::new();
pub(crate) fn initialize(data: &Path) -> io::Result<()> {
    let value = identity(data)?;
    let _ = ID.set(value);
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn keyring_service(service: &str) -> Result<String, String> {
    if !active() {
        return Ok(service.to_owned());
    }
    let key = ID.get().ok_or("Portable library is not open.")?;
    Ok(format!("{service}.portable.{key}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_storage_is_explicit_and_isolates_installed_copies() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let exe = root.join("TruongFlix.exe");
        let image = root.join("TruongFlix.AppImage");
        assert_eq!(windows_root(&exe).unwrap(), None);
        assert_eq!(image_root(&image).unwrap(), None);
        fs::write(root.join("TruongFlix.portable"), "1\r\n").unwrap();
        assert_eq!(windows_root(&exe).unwrap().unwrap(), root);
        fs::create_dir(root.join("TruongFlix.AppImage.home")).unwrap();
        assert_eq!(
            image_root(&image).unwrap().unwrap(),
            root.join("TruongFlix.AppImage.home/TruongFlix")
        );
        fs::write(root.join("TruongFlix.portable"), "2").unwrap();
        assert!(windows_root(&exe).is_err());
    }

    #[test]
    fn identity_is_private_to_this_copy_and_stable_after_relocation() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("from");
        let moved = tmp.path().join("to");
        fs::create_dir(&first).unwrap();
        let id = identity(&first).unwrap();
        fs::rename(&first, &moved).unwrap();
        assert_eq!(identity(&moved).unwrap(), id);
        fs::create_dir(&first).unwrap();
        assert_ne!(identity(&first).unwrap(), id);
    }
}
