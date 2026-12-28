//! Transfer records stay on their originating computer. A shared library also needs to tell
//! another scanner about downloads in progress and sparse pieces left by a selective download.
use super::{download_folder_identity, recorded_download_folder, ManagedTorrent};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const PREFIX: &str = ".truongflix-download-";
const MAX_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Serialize, Deserialize, PartialEq, Eq)]
struct Revision {
    size: u64,
    modified: u128,
}

fn revision(path: &Path) -> Option<Revision> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    Some(Revision {
        size: meta.len(),
        modified: meta
            .modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos(),
    })
}

#[derive(Serialize, Deserialize)]
enum Marker {
    Active,
    Partial(HashMap<String, Revision>),
}

fn read(path: &Path) -> Option<Marker> {
    use std::io::Read;
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return None;
    }
    serde_json::from_reader(fs::File::open(path).ok()?.take(MAX_BYTES)).ok()
}

// Only touch a directory reserved by this installation. A marker is never used as evidence
// of ownership, or as a list of files to move or delete.
fn write(
    records: &Path,
    hash: &str,
    folder: &Path,
    pending: Option<Vec<PathBuf>>,
) -> std::io::Result<()> {
    let Some(owner) = recorded_download_folder(records, hash) else {
        return Ok(());
    };
    if owner.path != folder || download_folder_identity(folder).as_ref() != Some(&owner.identity) {
        return Ok(());
    }
    let path = folder.join(format!("{PREFIX}{hash}.json"));
    let exists = path.try_exists()?;
    if exists && read(&path).is_none() {
        return Ok(());
    }
    let marker = match pending {
        None => Marker::Active,
        Some(files) => {
            let mut partial = HashMap::new();
            for relative in files {
                if let Some(stamp) = revision(&folder.join(&relative)) {
                    partial.insert(relative.to_string_lossy().replace('\\', "/"), stamp);
                }
            }
            if partial.is_empty() {
                if exists {
                    fs::remove_file(path)?;
                }
                return Ok(());
            }
            Marker::Partial(partial)
        }
    };
    let bytes = serde_json::to_vec(&marker)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(std::io::Error::other("Too many partial download files"));
    }
    let mut temp = tempfile::NamedTempFile::new_in(folder)?;
    std::io::Write::write_all(&mut temp, &bytes)?;
    if exists {
        temp.persist(path)?;
    } else {
        temp.persist_noclobber(path)?;
    }
    Ok(())
}

pub(super) async fn publish(
    data: &Path,
    handle: &ManagedTorrent,
    active: bool,
    deleting: bool,
) -> std::io::Result<()> {
    let records = data.join("torrent-download-folders");
    let folder = handle.output_folder().to_path_buf();
    let hash = handle.info_hash().as_string();
    let pending = if active {
        None
    } else {
        let progress = handle.stats().file_progress;
        let selected = handle
            .only_files()
            .map(|files| files.into_iter().collect::<HashSet<_>>());
        let Ok(files) = handle.with_metadata(|meta| {
            meta.file_infos
                .iter()
                .enumerate()
                .filter(|(i, f)| {
                    !f.attrs.padding
                        && (!deleting || selected.as_ref().is_some_and(|s| !s.contains(i)))
                        && progress.get(*i).copied().unwrap_or_default() < f.len
                        && (crate::scanner::has_video_extension(&f.relative_filename)
                            || crate::music::has_audio_extension(&f.relative_filename))
                })
                .map(|(_, f)| f.relative_filename.to_path_buf())
                .collect()
        }) else {
            return Ok(());
        };
        Some(files)
    };
    tokio::task::spawn_blocking(move || write(&records, &hash, &folder, pending)).await?
}

#[derive(Default)]
pub(crate) struct ScanMarkers {
    folders: HashMap<PathBuf, Marker>,
}

impl ScanMarkers {
    // Collect during the normal walk instead of adding a network request to every folder.
    pub(crate) fn visible(&mut self, entry: &walkdir::DirEntry) -> bool {
        let name = entry.file_name().to_string_lossy();
        if entry.file_type().is_file()
            && name
                .strip_prefix(PREFIX)
                .and_then(|n| n.strip_suffix(".json"))
                .is_some_and(|hash| hash.len() == 40 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            if let (Some(dir), Some(marker)) = (entry.path().parent(), read(entry.path())) {
                self.folders.insert(dir.to_owned(), marker);
            }
        }
        !crate::scanner::is_hidden_or_system(entry)
    }

    pub(crate) fn blocked(&self, path: &Path) -> bool {
        if self.folders.is_empty() {
            return false;
        }
        path.ancestors()
            .skip(1)
            .any(|dir| match self.folders.get(dir) {
                None => false,
                Some(Marker::Active) => true,
                Some(Marker::Partial(map)) => {
                    let key = path
                        .strip_prefix(dir)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/");
                    map.get(&key).is_some_and(|stamp| {
                        revision(path)
                            .as_ref()
                            .is_none_or(|current| current == stamp)
                    })
                }
            })
    }
}

#[cfg(test)]
mod tests {
    use super::super::claim_download_folder;
    use super::*;

    #[tokio::test]
    async fn shared_scans_skip_active_downloads_and_sparse_neighbors_until_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("TV");
        let records = dir.path().join("records");
        let hash = "0123456789abcdef0123456789abcdef01234567";
        let folder = claim_download_folder(&records, &root, "Season", hash).unwrap();
        let first = folder.join("E01.mkv");
        let second = folder.join("E02.mkv");
        fs::File::create(&first).unwrap().set_len(1 << 20).unwrap();
        fs::write(&second, b"episode").unwrap();
        let scan = || crate::scanner::scan_media_folders(vec![root.to_string_lossy().into_owned()]);
        write(&records, hash, &folder, None).unwrap();
        assert!(scan().await.unwrap().files.is_empty());
        write(
            &records,
            hash,
            &folder,
            Some(vec![PathBuf::from("E01.mkv")]),
        )
        .unwrap();
        let result = scan().await.unwrap();
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].filename, "E02.mkv");
        assert_eq!(
            result.unreadable,
            vec![first.to_string_lossy().into_owned()]
        );
        fs::write(&first, b"replacement").unwrap();
        assert_eq!(scan().await.unwrap().files.len(), 2);
        write(&records, hash, &folder, Some(vec![])).unwrap();
        assert!(!folder.join(format!("{PREFIX}{hash}.json")).exists());
    }
}
