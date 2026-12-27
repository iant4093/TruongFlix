//! Rotate only backups created by this installation, never files found
//! by globbing a user-selected folder. Keep one incomplete snapshot separately.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

#[derive(Serialize, Deserialize)]
struct Copy {
    name: String,
    digest: String,
    partial: bool,
}

fn digest(path: &Path) -> io::Result<String> {
    if !path.symlink_metadata()?.is_file() {
        return Err(io::Error::other("Not a regular backup"));
    }
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hash)?;
    Ok(hex::encode(hash.finalize()))
}

pub fn record(data: &Path, saved: &Path, partial: bool) -> io::Result<()> {
    let folder = saved
        .parent()
        .ok_or(io::ErrorKind::InvalidInput)?
        .canonicalize()?;
    let name = saved
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(io::ErrorKind::InvalidInput)?;
    let manifest = data.join("scheduled-backups.json");
    let mut entries: Vec<Copy> = match fs::read(&manifest) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => vec![],
        Err(error) => return Err(error),
    };
    // Changing the configured backup destination leaves the old folder alone.
    // Use only file names, and require an unchanged content digest before pruning.
    let prefix = format!(
        "{}|",
        hex::encode(Sha256::digest(folder.to_string_lossy().as_bytes()))
    );
    let key = format!("{prefix}{name}");
    entries.retain(|entry| entry.name.starts_with(&prefix) && entry.name != key);
    entries.push(Copy {
        name: key,
        digest: digest(saved)?,
        partial,
    });
    entries.reverse();
    let (mut full, mut incomplete) = (0, 0);
    let mut error = None;
    entries.retain(|entry| {
        let file = &entry.name[prefix.len()..];
        if !file.starts_with("TruongFlix Auto ")
            || file.contains(['/', '\\', ':'])
            || !(file.ends_with(".truongflix-backup") || file.ends_with(".truongflix-server"))
        {
            return false;
        }
        let path = folder.join(file);
        if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return false;
        }
        let keep = if entry.partial {
            incomplete += 1;
            incomplete <= 1
        } else {
            full += 1;
            full <= 7
        };
        if keep {
            return true;
        }
        match digest(&path) {
            Ok(actual) if actual != entry.digest => return false,
            Ok(_) => {
                if let Err(e) = fs::remove_file(&path) {
                    error = Some(e);
                    return true;
                }
            }
            Err(e) => {
                error = Some(e);
                return true;
            }
        }
        false
    });
    entries.reverse();
    let mut tmp = tempfile::NamedTempFile::new_in(data)?;
    tmp.write_all(&serde_json::to_vec(&entries)?)?;
    tmp.as_file().sync_all()?;
    tmp.persist(&manifest)?;
    if let Some(error) = error {
        return Err(error);
    }
    Ok(())
}

#[test]
fn keeps_seven_complete_copies_and_never_removes_replacements_or_manual_files() {
    let dir = tempfile::tempdir().unwrap();
    let path = |i| {
        dir.path()
            .join(format!("TruongFlix Auto {i}.truongflix-backup"))
    };
    fs::write(path(99), "manual").unwrap();
    for i in 0..12 {
        fs::write(path(i), i.to_string()).unwrap();
        record(dir.path(), &path(i), i >= 10).unwrap();
        if i == 0 {
            fs::write(path(0), "personal").unwrap();
        }
    }
    assert_eq!(fs::read_to_string(path(0)).unwrap(), "personal");
    assert_eq!(fs::read_to_string(path(99)).unwrap(), "manual");
    for i in 1..12 {
        assert_eq!(path(i).exists(), (3..10).contains(&i) || i == 11);
    }
}
