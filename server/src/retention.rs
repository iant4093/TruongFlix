//! Rotate only backups made by this installation. A private manifest records
//! scheduled publications. No scan of a user-selected folder is required.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};
use tempfile::NamedTempFile;

const MANIFEST: &str = "scheduled-backups.json";
const KEEP: usize = 7;

#[derive(Serialize, Deserialize)]
struct Copy {
    name: String,
    digest: String,
    partial: bool,
}

fn digest(path: &Path) -> io::Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hash)?;
    Ok(hex::encode(hash.finalize()))
}

fn automatic(name: &str) -> bool {
    name.starts_with("TruongFlix Auto ")
        && !name.contains(['/', '\\', ':'])
        && (name.ends_with(".truongflix-backup") || name.ends_with(".truongflix-server"))
}

fn save(data: &Path, entries: &[Copy]) -> io::Result<()> {
    let mut tmp = NamedTempFile::new_in(data)?;
    tmp.write_all(&serde_json::to_vec(entries)?)?;
    tmp.as_file().sync_all()?;
    tmp.persist(data.join(MANIFEST))?;
    Ok(())
}

// Only hash a group once it needs pruning. A modified or missing copy cannot
// displace a good one, even if the replacement has the same name and size.
fn prune(entries: &mut Vec<Copy>, folder: &Path, prefix: &str) -> io::Result<bool> {
    let partial = entries.iter().filter(|e| e.partial).count();
    let (check_full, check_partial) = (entries.len() - partial > KEEP, partial > 1);
    if !check_full && !check_partial {
        return Ok(false);
    }
    let (mut full, mut incomplete) = (KEEP, 1);
    let mut kept = Vec::new();
    for entry in entries.drain(..).rev() {
        let check = if entry.partial {
            check_partial
        } else {
            check_full
        };
        if check {
            let path = folder.join(&entry.name[prefix.len()..]);
            match path.symlink_metadata() {
                Ok(meta) if !meta.is_file() => continue,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
                Ok(_) => (),
            }
            if digest(&path)? != entry.digest {
                continue;
            }
            let remaining = if entry.partial {
                &mut incomplete
            } else {
                &mut full
            };
            if *remaining == 0 {
                fs::remove_file(path)?;
                continue;
            }
            *remaining -= 1;
        }
        kept.push(entry);
    }
    kept.reverse();
    *entries = kept;
    Ok(true)
}

/// The caller serializes snapshots for this data folder. Persist a receipt
/// before publishing: failed writes cannot leave a succession of untracked
/// backups. If deletion failed (e.g. in-use on Windows), finish that rotation
/// before permitting another publication.
pub fn publish(data: &Path, saved: &Path, partial: bool, temp: NamedTempFile) -> io::Result<()> {
    let folder = saved
        .parent()
        .ok_or(io::ErrorKind::InvalidInput)?
        .canonicalize()?;
    let name = saved
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| automatic(n))
        .ok_or(io::ErrorKind::InvalidInput)?;
    if saved.try_exists()? {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    let mut entries: Vec<Copy> = match fs::read(data.join(MANIFEST)) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => vec![],
        Err(error) => return Err(error),
    };
    // A new backup destination must never prune the previous folder.
    let prefix = format!(
        "{}|",
        hex::encode(Sha256::digest(folder.to_string_lossy().as_bytes()))
    );
    let key = format!("{prefix}{name}");
    entries.retain(|e| e.name != key && e.name.strip_prefix(&prefix).is_some_and(automatic));
    prune(&mut entries, &folder, &prefix)?;
    entries.push(Copy {
        name: key,
        digest: digest(temp.path())?,
        partial,
    });
    save(data, &entries)?;
    if let Err(error) = temp.persist_noclobber(saved) {
        entries.pop();
        save(data, &entries)?;
        return Err(error.error);
    }
    if prune(&mut entries, &folder, &prefix)? {
        save(data, &entries)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn add(dir: &Path, id: usize, partial: bool) -> io::Result<()> {
        let mut temp = NamedTempFile::new_in(dir)?;
        write!(temp, "{id}")?;
        let file = dir.join(format!("TruongFlix Auto {id}.truongflix-backup"));
        publish(dir, &file, partial, temp)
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
            add(dir.path(), i, i >= 10).unwrap();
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

    #[test]
    fn replacements_in_newer_slots_cannot_displace_the_last_good_copy() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = |i| {
            dir.path()
                .join(format!("TruongFlix Auto {i}.truongflix-backup"))
        };
        for i in 0..KEEP {
            add(dir.path(), i, false)?;
        }
        for i in 1..KEEP {
            fs::write(path(i), "x")?;
        }
        add(dir.path(), KEEP, false)?;
        assert_eq!(fs::read_to_string(path(0))?, "0");
        for i in 1..KEEP {
            assert_eq!(fs::read_to_string(path(i))?, "x");
        }
        let copies: Vec<Copy> = serde_json::from_slice(&fs::read(dir.path().join(MANIFEST))?)?;
        assert_eq!(copies.len(), 2);
        Ok(())
    }

    #[test]
    fn broken_manifest_never_publishes_untracked_files() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let manifest = dir.path().join(MANIFEST);
        fs::write(&manifest, "[")?;
        for i in 1..5 {
            assert!(add(dir.path(), i, false).is_err());
        }
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        assert_eq!(fs::read_to_string(&manifest)?, "[");
        fs::remove_file(manifest)?;
        add(dir.path(), 5, false)?;
        assert!(add(dir.path(), 5, false).is_err());
        Ok(())
    }
}
