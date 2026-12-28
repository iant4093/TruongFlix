//! Library file management: tidying loose files into folders, and a per-library
//! "Recently Deleted" trash that lives on the same volume (so deleting is an instant rename).

use crate::scanner::{has_video_extension, is_hidden_name, is_library_video};
use crate::subtitles::{is_subtitle, subtitle_folder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
#[cfg(not(windows))]
use std::process::Command;
use tauri::AppHandle;
use walkdir::WalkDir;

pub const TRASH_DIR: &str = ".truongflix-trash";
/// Files that belong to a video and should travel with it (subtitles, metadata, artwork).
const SIDECAR_EXTENSIONS: &[&str] = &[
    "srt", "ass", "ssa", "vtt", "sub", "idx", "nfo", "jpg", "jpeg", "png", "webp",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FileMove {
    pub from: String,
    pub to: String,
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

// ---------------------------------------------------------------------------
// Which folders file operations may touch
// ---------------------------------------------------------------------------

/// Absolute path with symlinks and `\\?\` forms resolved, also for paths that don't exist yet
/// (the existing part is canonicalized and the rest appended). `..` and `.` are refused.
fn resolve(p: &Path) -> Option<PathBuf> {
    use std::path::Component;
    if !p.is_absolute()
        || p.components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return None;
    }
    let mut rest = Vec::new();
    let mut cur = p;
    loop {
        if let Ok(base) = std::fs::canonicalize(cur) {
            return Some(
                rest.iter()
                    .rev()
                    .fold(base, |acc: PathBuf, part| acc.join(part)),
            );
        }
        rest.push(cur.file_name()?.to_os_string());
        cur = cur.parent()?;
    }
}

fn resolve_roots(roots: &[PathBuf]) -> Vec<PathBuf> {
    roots.iter().filter_map(|r| resolve(r)).collect()
}

/// `p` lies below one of `roots` (both already resolved).
fn inside_any(p: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|r| strictly_inside(p, r))
}

/// Media folders, torrent folders and earlier rename roots from the database, plus the torrent
/// engine's own download folders.
async fn managed_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots = crate::backup::library_folders(app).await;
    let paths = crate::storage::paths(app);
    roots.push(paths.downloads.clone());
    roots.push(paths.stream_cache.clone());
    roots.extend(crate::torrent::current_stream_cache_root().await);
    roots
}

fn file_size(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

fn is_video(p: &Path) -> bool {
    has_video_extension(p) && is_library_video(p, file_size(p))
}

fn is_sidecar(p: &Path) -> bool {
    p.extension()
        .map(|e| SIDECAR_EXTENSIONS.contains(&e.to_string_lossy().to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn artwork_stem(name: &str) -> bool {
    matches!(
        name,
        "poster"
            | "cover"
            | "folder"
            | "fanart"
            | "backdrop"
            | "logo"
            | "banner"
            | "thumb"
            | "landscape"
            | "clearlogo"
    )
}

fn is_artwork(path: &Path) -> bool {
    path.extension().is_some_and(|e| {
        matches!(
            e.to_string_lossy().to_ascii_lowercase().as_str(),
            "jpg" | "jpeg" | "png" | "webp" | "gif" | "bmp"
        )
    })
}

// A prefix alone is too weak for photos: "Home.mkv" does not own "Home vacation.jpg".
fn extra_owner(name: &str, image: bool, known: impl Fn(&str) -> bool) -> Option<&str> {
    if known(name) {
        return Some(name);
    }
    // Walk filename boundaries from the right instead of checking every video in the folder.
    for (index, _) in name.rmatch_indices(['.', '-', '_', ' ', '[', '(']) {
        let stem = &name[..index];
        if known(stem)
            && (!image || artwork_stem(name[index + 1..].trim_start_matches(['.', '-', '_', ' '])))
        {
            return Some(stem);
        }
    }
    None
}

fn visible_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = entries
        .flatten()
        .filter(|e| !is_hidden_name(&e.file_name().to_string_lossy()))
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .collect();
    out.sort();
    out
}

/// Maps each video in `dir` to its sidecars. A sidecar belongs to the video with the *longest*
/// matching name prefix, so `Alien.Covenant.en.srt` goes with `Alien.Covenant.mkv`, not `Alien.mkv`.
fn sidecars_by_video(
    dir: &Path,
    deleting: Option<&HashSet<&PathBuf>>,
) -> HashMap<PathBuf, Vec<PathBuf>> {
    let files = visible_files(dir);
    let mut videos = HashMap::<String, Vec<&PathBuf>>::new();
    for video in files.iter().filter(|p| has_video_extension(p)) {
        if let Some(stem) = video.file_stem() {
            videos
                .entry(stem.to_string_lossy().to_lowercase())
                .or_default()
                .push(video);
        }
    }
    let mut map: HashMap<PathBuf, Vec<PathBuf>> = HashMap::new();
    let mut candidates: Vec<_> = files.iter().filter(|p| is_sidecar(p)).cloned().collect();
    // Match playback's Subs/Subtitles lookup without following a linked folder
    // or claiming ambiguous generic captions for one episode of a season.
    if deleting.is_none() {
        for folder in std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path())
        {
            if subtitle_folder(&folder) && direct_directory(&folder) {
                candidates.extend(visible_files(&folder).into_iter().filter(|p| {
                    is_subtitle(p) || p.extension().is_some_and(|e| e.eq_ignore_ascii_case("idx"))
                }));
            }
        }
    }
    for f in candidates {
        if f.is_symlink() {
            continue;
        }
        let name = f
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase();
        let matching = extra_owner(&name, is_artwork(&f), |stem| videos.contains_key(stem));
        let copies = match matching {
            Some(owner) => &videos[owner],
            None if f.parent() != Some(dir) && videos.len() == 1 => videos.values().next().unwrap(),
            _ => continue,
        };
        // Keep shared subtitles for a retained copy.
        if deleting.is_some_and(|wanted| copies.iter().any(|path| !wanted.contains(path))) {
            continue;
        }
        if let Some(&video) = copies.last() {
            map.entry(video.clone()).or_default().push(f);
        }
    }
    map
}

fn direct_directory(dir: &Path) -> bool {
    if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return false;
    }
    // Also reject Windows junctions that lead out of the video's folder.
    let Some(parent) = dir.parent().and_then(|p| p.canonicalize().ok()) else {
        return false;
    };
    dir.canonicalize()
        .is_ok_and(|p| p.parent() == Some(parent.as_path()))
}

fn move_sidecars(
    video: &Path,
    dest: &Path,
    sides: &[PathBuf],
    moved: &mut Vec<FileMove>,
    errors: &mut Vec<String>,
) {
    let old = video
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let new = dest.file_stem().unwrap_or_default().to_string_lossy();
    let Some(parent) = dest.parent() else {
        return;
    };
    for side in sides {
        let nested = side.parent() != video.parent();
        let folder = if nested {
            let Some(name) = side.parent().and_then(Path::file_name) else {
                continue;
            };
            let path = parent.join(name);
            if path.symlink_metadata().is_ok() && !direct_directory(&path) {
                errors.push(format!("{}: subtitle folder unavailable", path.display()));
                continue;
            }
            path
        } else {
            parent.to_path_buf()
        };
        let name = side.file_name().unwrap_or_default().to_string_lossy();
        let suffix = name.char_indices().find_map(|(at, c)| {
            (matches!(c, '.' | '-' | '_' | ' ' | '[' | '(') && name[..at].to_lowercase() == old)
                .then_some(&name[at..])
        });
        let target = match suffix {
            Some(suffix) if video.file_stem() != dest.file_stem() => {
                folder.join(format!("{new}{suffix}"))
            }
            Some(_) => folder.join(name.as_ref()),
            None if nested => folder.join(name.as_ref()),
            _ => {
                errors.push(format!(
                    "{}: could not match the sidecar name",
                    side.display()
                ));
                continue;
            }
        };
        if side == &target {
            continue;
        }
        let sync = is_subtitle(side) && crate::subsync::has_backup(side);
        let transfer =
            |from: &Path, to: &Path, moved: &mut Vec<FileMove>, errors: &mut Vec<String>| {
                match move_one(from, to) {
                    Ok(()) => {
                        moved.push(FileMove {
                            from: s(from),
                            to: s(to),
                        });
                        true
                    }
                    Err(error) => {
                        errors.push(format!("{}: {error}", from.display()));
                        false
                    }
                }
            };
        if transfer(side, &target, moved, errors) && sync {
            transfer(
                &crate::subsync::backup_path(side),
                &crate::subsync::backup_path(&target),
                moved,
                errors,
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Organize loose files
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Serialize)]
pub struct OrganizeResult {
    moved: Vec<FileMove>,
    errors: Vec<String>,
}

/// Windows rejects folder names ending in dots/spaces.
fn folder_name_for(video: &Path) -> Option<String> {
    let stem = video.file_stem()?.to_string_lossy();
    let name = stem.trim().trim_end_matches(['.', ' ']).to_owned();
    (!name.is_empty()).then_some(name)
}

fn organize_root(root: &Path, out: &mut OrganizeResult) {
    let sidecars = sidecars_by_video(root, None);
    for video in visible_files(root).into_iter().filter(|p| is_video(p)) {
        let Some(folder) = folder_name_for(&video) else {
            continue;
        };
        let target_dir = root.join(&folder);
        if target_dir.symlink_metadata().is_ok() && !direct_directory(&target_dir) {
            out.errors.push(format!(
                "{}: a file named “{folder}” is in the way",
                s(&video)
            ));
            continue;
        }
        let dest = target_dir.join(video.file_name().unwrap());
        if dest.exists() {
            out.errors
                .push(format!("{}: “{}” already exists", s(&video), s(&dest)));
            continue;
        }
        let created = !target_dir.exists();
        if let Err(e) = std::fs::create_dir_all(&target_dir) {
            out.errors.push(format!("{}: {e}", s(&video)));
            continue;
        }
        if let Err(e) = rename_exclusive(&video, &dest) {
            out.errors.push(format!("{}: {e}", s(&video)));
            if created {
                let _ = std::fs::remove_dir(&target_dir);
            }
            continue;
        }
        out.moved.push(FileMove {
            from: s(&video),
            to: s(&dest),
        });
        if let Some(sides) = sidecars.get(&video) {
            move_sidecars(&video, &dest, sides, &mut out.moved, &mut out.errors);
        }
    }
}

/// Moves videos sitting directly in a media root into a folder named after the file,
/// bringing their subtitles/artwork along. Already-foldered videos are untouched.
#[tauri::command]
pub async fn organize_loose_files(roots: Vec<String>) -> Result<OrganizeResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = OrganizeResult::default();
        for root in roots {
            let root = PathBuf::from(root);
            if root.is_dir() {
                organize_root(&root, &mut out);
            }
        }
        out
    })
    .await
    .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Rename (Plex-style naming) and undo
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Serialize)]
pub struct MoveResult {
    applied: Vec<FileMove>,
    errors: Vec<String>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    stamps: HashMap<String, String>,
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    #[cfg(target_os = "macos")]
    let result = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    fn extended(path: &Path) -> std::io::Result<Vec<u16>> {
        let parent = path
            .parent()
            .ok_or_else(|| std::io::Error::other("invalid move path"))?;
        let name = path
            .file_name()
            .ok_or_else(|| std::io::Error::other("invalid move name"))?;
        // Canonicalizing just the parent gives local and UNC paths extended-length syntax while
        // preserving the spelling of the final component for case-only renames.
        Ok(std::fs::canonicalize(parent)?
            .join(name)
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect())
    }
    let from = extended(from)?;
    let to = extended(to)?;
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::hard_link(from, to)?;
    std::fs::remove_file(from)
}

/// Moves a file into place without replacing an existing destination.
pub(crate) fn move_one(from: &Path, to: &Path) -> std::io::Result<()> {
    move_one_with_receipt(from, to, None)
}

fn move_one_with_receipt(from: &Path, to: &Path, receipt: Option<&Path>) -> std::io::Result<()> {
    if from == to {
        return Ok(());
    }
    let _claim = receipt.map(MoveClaim::acquire).transpose()?;
    if let Some(receipt) = receipt {
        if resume_copy(from, to, receipt)? {
            return Ok(());
        }
    }
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if same_file(from, to) {
        // Case-only rename. Keep the old directory entry recoverable if the new one is claimed.
        let parent = to
            .parent()
            .ok_or_else(|| std::io::Error::other("invalid destination"))?;
        let staging = tempfile::Builder::new()
            .prefix(".tfx-rename-")
            .tempdir_in(parent)?;
        let parked = staging.path().join("original");
        rename_exclusive(from, &parked)?;
        if let Err(error) = rename_exclusive(&parked, to) {
            if rename_exclusive(&parked, from).is_err() {
                let _ = staging.keep();
                return Err(std::io::Error::other(format!(
                    "{error}. Original remains at {}",
                    parked.display()
                )));
            }
            return Err(error);
        }
        return Ok(());
    }
    match rename_exclusive(from, to) {
        Err(e) if cross_device(&e) => copy_then_remove(from, to, receipt),
        other => other,
    }
}

/// A rename can't cross drives or shares (Windows ERROR_NOT_SAME_DEVICE, Unix EXDEV): "Keep in
/// Library" from the stream cache to a library on D: or a NAS always failed, and retried forever.
fn cross_device(e: &std::io::Error) -> bool {
    matches!(e.raw_os_error(), Some(17) if cfg!(windows))
        || matches!(e.raw_os_error(), Some(18) if !cfg!(windows))
}

#[derive(Serialize, Deserialize, PartialEq)]
struct FileStamp {
    identity: String,
    size: u64,
    modified: Option<std::time::SystemTime>,
}

impl FileStamp {
    fn from_open(file: &std::fs::File) -> std::io::Result<Self> {
        let metadata = file.metadata()?;
        let (volume, number) = crate::scanner::open_file_identity(file)
            .ok_or_else(|| std::io::Error::other("could not identify the file"))?;
        Ok(Self {
            identity: format!("{volume:x}-{number:x}"),
            size: metadata.len(),
            modified: metadata.modified().ok(),
        })
    }

    fn matches(&self, path: &Path) -> bool {
        std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file())
            && std::fs::File::open(path)
                .and_then(|file| Self::from_open(&file))
                .is_ok_and(|current| current == *self)
    }
}

#[derive(Serialize, Deserialize)]
struct CopyReceipt {
    source: FileStamp,
    copy: FileStamp,
}

static ACTIVE_MOVES: std::sync::LazyLock<std::sync::Mutex<HashSet<PathBuf>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashSet::new()));

struct MoveClaim<'a>(&'a Path);

impl<'a> MoveClaim<'a> {
    fn acquire(receipt: &'a Path) -> std::io::Result<Self> {
        if !ACTIVE_MOVES
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(receipt.to_path_buf())
        {
            return Err(std::io::Error::other(
                "a move for this file is already in progress",
            ));
        }
        Ok(Self(receipt))
    }
}

impl Drop for MoveClaim<'_> {
    fn drop(&mut self) {
        ACTIVE_MOVES
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(self.0);
    }
}

fn receipt_path(directory: &Path, from: &Path, to: &Path) -> PathBuf {
    let mut hash = Sha256::new();
    hash.update(from.as_os_str().as_encoded_bytes());
    hash.update([0]);
    hash.update(to.as_os_str().as_encoded_bytes());
    directory.join(format!("{:x}.json", hash.finalize()))
}

fn parked_copy_source(from: &Path, receipt: &Path) -> PathBuf {
    from.with_file_name(format!(
        ".tfx-move-{}",
        receipt.file_stem().unwrap().to_string_lossy()
    ))
}

fn resume_copy(from: &Path, to: &Path, receipt: &Path) -> std::io::Result<bool> {
    let file = match std::fs::File::open(receipt) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    let saved: CopyReceipt = serde_json::from_reader(file)?;
    let parked = parked_copy_source(from, receipt);
    if !saved.copy.matches(to) {
        if saved.source.matches(&parked) {
            rename_exclusive(&parked, from).map_err(|error| {
                std::io::Error::other(format!(
                    "{error}. The verified source was kept at {}",
                    parked.display()
                ))
            })?;
        }
        // A crash before publication can leave a receipt but no copy. The original is still safe
        // and the copy can be attempted again. An occupied or changed destination is a conflict.
        if to.try_exists()? || parked.try_exists()? || !saved.source.matches(from) {
            return Err(std::io::Error::other(
                "a saved move could not be verified. The files were kept",
            ));
        }
        std::fs::remove_file(receipt)?;
        return Ok(false);
    }
    if !parked.try_exists()? {
        if !from.try_exists()? {
            return Ok(true);
        }
        if !saved.source.matches(from) {
            return Err(std::io::Error::other(
                "the source changed after copying. Both files were kept",
            ));
        }
        rename_exclusive(from, &parked)?;
    }
    if !saved.source.matches(&parked) {
        let restored = rename_exclusive(&parked, from);
        return Err(std::io::Error::other(if restored.is_ok() {
            "the source changed during cleanup. Both files were kept".into()
        } else {
            format!("the changed source was kept at {}", parked.display())
        }));
    }
    std::fs::remove_file(&parked)?;
    Ok(true)
}

fn move_verified(from: &Path, to: &Path, stamp: &FileStamp) -> std::io::Result<()> {
    if !stamp.matches(from) {
        return Err(std::io::Error::other(
            "the file changed after the rename. It was kept",
        ));
    }
    let parent = from
        .parent()
        .ok_or_else(|| std::io::Error::other("invalid undo path"))?;
    let staging = tempfile::Builder::new()
        .prefix(".tfx-undo-")
        .tempdir_in(parent)?;
    let parked = staging.path().join("original");
    rename_exclusive(from, &parked)?;
    let moved = if stamp.matches(&parked) {
        move_one(&parked, to)
    } else {
        Err(std::io::Error::other("the file changed during undo"))
    };
    if let Err(error) = moved {
        if rename_exclusive(&parked, from).is_err() {
            let _ = staging.keep();
            return Err(std::io::Error::other(format!(
                "{error}. The file was kept at {}",
                parked.display()
            )));
        }
        return Err(error);
    }
    Ok(())
}

fn record_move_stamp(result: &mut MoveResult, target: &Path) {
    let stamp = std::fs::File::open(target).and_then(|file| FileStamp::from_open(&file));
    if let Ok(stamp) = stamp {
        if let Ok(json) = serde_json::to_string(&stamp) {
            result.stamps.insert(s(target), json);
        }
    }
}

/// Copies under a temporary name, checks the size, puts it in place, then removes the original.
/// Nothing is left half-copied at the destination, and the original stays if anything fails.
fn copy_then_remove(from: &Path, to: &Path, receipt: Option<&Path>) -> std::io::Result<()> {
    let parent = to
        .parent()
        .ok_or_else(|| std::io::Error::other("invalid destination"))?;
    let mut source = std::fs::File::open(from)?;
    let metadata = source.metadata()?;
    let original = FileStamp::from_open(&source)?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".tfx-copy-")
        .tempfile_in(parent)?;
    if std::io::copy(&mut source, tmp.as_file_mut())? != metadata.len() {
        return Err(std::io::Error::other("the copy is incomplete"));
    }
    tmp.as_file().set_permissions(metadata.permissions())?;
    if let Ok(modified) = metadata.modified() {
        tmp.as_file()
            .set_times(std::fs::FileTimes::new().set_modified(modified))?;
    }
    tmp.as_file().sync_all()?;
    if !original.matches(from) {
        return Err(std::io::Error::other(
            "the source file changed during the copy",
        ));
    }
    drop(source);
    if let Some(receipt) = receipt {
        let parent = receipt.parent().unwrap();
        std::fs::create_dir_all(parent)?;
        let journal = tempfile::NamedTempFile::new_in(parent)?;
        let copy = FileStamp::from_open(tmp.as_file())?;
        serde_json::to_writer(
            journal.as_file(),
            &CopyReceipt {
                source: original,
                copy,
            },
        )?;
        journal.as_file().sync_all()?;
        journal.persist_noclobber(receipt)?;
        if let Err(error) = rename_exclusive(&tmp.into_temp_path(), to) {
            let _ = std::fs::remove_file(receipt);
            return Err(error);
        }
        if resume_copy(from, to, receipt)? {
            return Ok(());
        }
        return Err(std::io::Error::other(
            "the published copy could not be confirmed",
        ));
    }
    // Keep the original at its normal path until the complete copy is published.
    rename_exclusive(&tmp.into_temp_path(), to)?;
    let source_parent = from
        .parent()
        .ok_or_else(|| std::io::Error::other("invalid source"))?;
    let staging = tempfile::Builder::new()
        .prefix(".tfx-move-")
        .tempdir_in(source_parent)?;
    let parked = staging.path().join("original");
    rename_exclusive(from, &parked)?;
    if !original.matches(&parked) {
        if rename_exclusive(&parked, from).is_err() {
            let _ = staging.keep();
            return Err(std::io::Error::other(format!(
                "The source changed. Its replacement was kept at {}",
                parked.display()
            )));
        }
        return Err(std::io::Error::other(
            "the source file changed before cleanup. Both files were kept",
        ));
    }
    if let Err(error) = std::fs::remove_file(&parked) {
        let _ = staging.keep();
        return Err(std::io::Error::other(format!(
            "{error}. The source was kept at {}",
            parked.display()
        )));
    }
    Ok(())
}

/// Removes now-empty folders (ignoring OS junk files), walking up but never removing a root.
fn prune_empty_dirs(start: &Path, roots: &[PathBuf]) {
    let mut dir = start.to_path_buf();
    loop {
        if roots.iter().any(|r| r == &dir) || !roots.iter().any(|r| dir.starts_with(r)) {
            return;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return;
        };
        let entries: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        let junk = |p: &PathBuf| {
            p.file_name()
                .is_some_and(|n| n == ".DS_Store" || n == "Thumbs.db" || n == "desktop.ini")
        };
        if entries.iter().any(|p| !junk(p)) {
            return;
        }
        for j in &entries {
            let _ = std::fs::remove_file(j);
        }
        if std::fs::remove_dir(&dir).is_err() {
            return;
        }
        match dir.parent() {
            Some(p) => dir = p.to_path_buf(),
            None => return,
        }
    }
}

fn apply_moves_inner(
    moves: &[FileMove],
    with_sidecars: bool,
    roots: &[PathBuf],
    receipts: Option<&Path>,
    expected: Option<&HashMap<String, String>>,
) -> MoveResult {
    let mut out = MoveResult::default();
    let mut touched_dirs = Vec::new();
    let mut extras = HashMap::new();
    for FileMove { from, to } in moves {
        let (src, dest) = (Path::new(from), Path::new(to));
        if src == dest {
            continue;
        }
        let receipt = receipts.map(|directory| receipt_path(directory, src, dest));
        if !src.exists() && !receipt.as_ref().is_some_and(|path| path.is_file()) {
            out.errors.push(format!("{from}: file not found"));
            continue;
        }
        // Collect sidecars before the video moves (they're matched by its old name).
        let sidecars = if with_sidecars {
            src.parent()
                .and_then(|p| {
                    extras
                        .entry(p.to_path_buf())
                        .or_insert_with(|| sidecars_by_video(p, None))
                        .remove(src)
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let moved = match expected {
            Some(expected) => expected
                .get(from)
                .and_then(|raw| serde_json::from_str::<FileStamp>(raw).ok())
                .ok_or_else(|| {
                    std::io::Error::other("this rename has no saved file identity. It was kept")
                })
                .and_then(|stamp| move_verified(src, dest, &stamp)),
            None => move_one_with_receipt(src, dest, receipt.as_deref()),
        };
        if let Err(e) = moved {
            out.errors.push(format!("{from}: {e}"));
            continue;
        }
        out.applied.push(FileMove {
            from: from.clone(),
            to: to.clone(),
        });
        if with_sidecars {
            record_move_stamp(&mut out, dest);
        }
        if let Some(p) = src.parent() {
            touched_dirs.push(p.to_path_buf());
        }
        let mut applied = Vec::new();
        move_sidecars(src, dest, &sidecars, &mut applied, &mut out.errors);
        for side in applied {
            if let Some(dir) = Path::new(&side.from).parent() {
                touched_dirs.push(dir.to_path_buf());
            }
            record_move_stamp(&mut out, Path::new(&side.to));
            out.applied.push(side);
        }
    }
    touched_dirs.sort();
    touched_dirs.dedup();
    for d in touched_dirs.iter().rev() {
        prune_empty_dirs(d, roots);
    }
    out
}

/// Both ends of every move must be inside `allowed` (resolved); the rest are reported as errors.
fn checked_moves(moves: Vec<FileMove>, allowed: &[PathBuf]) -> (Vec<FileMove>, Vec<String>) {
    let mut ok = Vec::new();
    let mut errors = Vec::new();
    for m in moves {
        let inside = |p: &str| resolve(Path::new(p)).is_some_and(|r| inside_any(&r, allowed));
        if inside(&m.from) && inside(&m.to) {
            ok.push(m);
        } else {
            errors.push(format!("{}: outside the library folders", m.from));
        }
    }
    (ok, errors)
}

/// Applies planned renames. With `with_sidecars`, each video's subtitles/.nfo/artwork follow it
/// (renamed to the new name); undo passes the exact recorded list with `with_sidecars = false`.
/// Only files inside the library's folders (as recorded by the app) can be moved; `roots` only
/// limits which emptied folders are cleaned up.
#[tauri::command]
pub async fn apply_moves(
    app: AppHandle,
    moves: Vec<FileMove>,
    with_sidecars: Option<bool>,
    roots: Option<Vec<String>>,
    recoverable: Option<bool>,
    expected: Option<HashMap<String, String>>,
) -> Result<MoveResult, String> {
    let managed = managed_roots(&app).await;
    let receipts = if recoverable.unwrap_or(false) {
        Some(crate::storage::paths(&app).data.join("file-move-receipts"))
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let allowed = resolve_roots(&managed);
        let roots: Vec<PathBuf> = roots
            .unwrap_or_default()
            .iter()
            .map(|r| PathBuf::from(r.trim_end_matches(['/', '\\'])))
            .collect();
        let (moves, rejected) = checked_moves(moves, &allowed);
        let mut out = apply_moves_inner(
            &moves,
            with_sidecars.unwrap_or(false),
            &roots,
            receipts.as_deref(),
            expected.as_ref(),
        );
        out.errors.extend(rejected);
        out
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn confirm_file_moves(app: AppHandle, moves: Vec<FileMove>) -> Result<(), String> {
    let directory = crate::storage::paths(&app).data.join("file-move-receipts");
    for movement in moves {
        let path = receipt_path(
            &directory,
            Path::new(&movement.from),
            Path::new(&movement.to),
        );
        match tokio::fs::remove_file(path).await {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Trash ("Recently Deleted")
// ---------------------------------------------------------------------------

fn strictly_inside(path: &Path, root: &Path) -> bool {
    // Every path "starts with" an empty one: an unknown root must never count as containing anything.
    !root.as_os_str().is_empty() && path != root && path.starts_with(root)
}

/// A folder as Windows needs it to count as a full path: `E:` becomes `E:\` and `\\nas\share`
/// becomes `\\nas\share\` (without the trailing separator neither is absolute, so libraries at a
/// drive root or on a share couldn't delete or rename anything).
pub(crate) fn dir_path(s: &str) -> PathBuf {
    let t = s.trim();
    let b = t.as_bytes();
    let bare_drive = b.len() == 2 && b[1] == b':' && b[0].is_ascii_alphabetic();
    let unc_share = (t.starts_with("\\\\") || t.starts_with("//"))
        && !t.ends_with(['\\', '/'])
        && t.split(['\\', '/']).filter(|x| !x.is_empty()).count() == 2;
    if bare_drive || unc_share {
        PathBuf::from(format!("{t}{}", std::path::MAIN_SEPARATOR))
    } else {
        PathBuf::from(t)
    }
}

/// Files that only exist for the videos next to them: deleting a title may take them along.
const TITLE_EXTRAS: &[&str] = &[
    "sup", "smi", "tbn", "sfv", "md5", "gif", "bmp", "nzb", "torrent", "url",
];

/// Whether a folder holds nothing but these videos and things that belong to them (subtitles,
/// artwork, .nfo, samples and trailers, Thumbs.db). Anything else (other videos, documents,
/// photos, archives, music) means the folder isn't the title's to take: only counting videos
/// used to send a downloads folder's other files to the trash (and on to deletion 30 days later).
fn owned_folder(
    dir: &Path,
    wanted: &HashSet<&PathBuf>,
    stems: &HashMap<&Path, HashSet<String>>,
) -> bool {
    WalkDir::new(dir).into_iter().all(|entry| {
        let Ok(e) = entry else { return false }; // unreadable: don't take it
        if e.file_name() == TRASH_DIR || e.file_type().is_symlink() {
            return false;
        }
        if !e.file_type().is_file() {
            return true;
        }
        let p = e.path();
        if wanted.contains(&p.to_path_buf()) {
            return true;
        }
        let name = e.file_name().to_string_lossy().to_ascii_lowercase();
        let ext = p
            .extension()
            .map(|x| x.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(name.as_str(), "thumbs.db" | "desktop.ini" | ".ds_store") {
            return true;
        }
        let Some(parent) = p.parent() else {
            return false;
        };
        if is_sidecar(p) || TITLE_EXTRAS.contains(&ext.as_str()) {
            let Some(videos) = stems.get(parent) else {
                return false;
            };
            let stem = p
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            let image = is_artwork(p);
            return (image && artwork_stem(&stem))
                || extra_owner(&stem, image, |s| videos.contains(s)).is_some();
        }
        // Only treat a small bonus clip as an extra inside the title's own sample folder.
        has_video_extension(p)
            && file_size(p) < 60 * 1024 * 1024
            && !is_video(p)
            && parent.file_name().is_some_and(|n| {
                n.eq_ignore_ascii_case("sample") || n.eq_ignore_ascii_case("samples")
            })
            && parent.parent().is_some_and(|dir| stems.contains_key(dir))
    })
}

/// Decides what to move for a set of videos: the highest folder (below the media root) that
/// contains nothing but these videos and their extras — e.g. a movie's folder or a whole show —
/// otherwise just the video files plus their sidecars.
fn plan_trash(
    videos: &[PathBuf],
    root: &Path,
    files_only: bool,
    protected: &[PathBuf],
) -> Vec<PathBuf> {
    let wanted: HashSet<&PathBuf> = videos.iter().collect();
    let mut stems = HashMap::<&Path, HashSet<String>>::new();
    for video in videos {
        if let (Some(parent), Some(stem)) = (video.parent(), video.file_stem()) {
            stems
                .entry(parent)
                .or_default()
                .insert(stem.to_string_lossy().to_lowercase());
        }
    }
    let mut extras = HashMap::new();
    plan_trash_with(
        videos,
        root,
        files_only,
        protected,
        |dir| owned_folder(dir, &wanted, &stems),
        |video| {
            video
                .parent()
                .and_then(|parent| {
                    extras
                        .entry(parent.to_path_buf())
                        .or_insert_with(|| sidecars_by_video(parent, Some(&wanted)))
                        .remove(video)
                })
                .unwrap_or_default()
        },
    )
}

/// The highest folder below `root` that `owned` says holds nothing but these files, otherwise each
/// file with its `sidecars`. Shared by videos and songs (which differ in what counts as an extra).
fn plan_trash_with(
    files: &[PathBuf],
    root: &Path,
    files_only: bool,
    protected: &[PathBuf],
    owned: impl Fn(&Path) -> bool,
    mut sidecars: impl FnMut(&PathBuf) -> Vec<PathBuf>,
) -> Vec<PathBuf> {
    let mut owned_cache: HashMap<PathBuf, bool> = HashMap::new();
    let mut targets = Vec::new();
    for file in files {
        let mut best = None;
        let mut cur = if files_only { None } else { file.parent() };
        while let Some(dir) = cur {
            if !strictly_inside(dir, root) {
                break;
            }
            let is_owned = *owned_cache.entry(dir.to_path_buf()).or_insert_with(|| {
                resolve(dir).is_some_and(|dir| !protected.iter().any(|root| root.starts_with(&dir)))
                    && owned(dir)
            });
            if !is_owned {
                break;
            }
            best = Some(dir.to_path_buf());
            cur = dir.parent();
        }
        match best {
            Some(dir) => targets.push(dir),
            None => {
                targets.push(file.clone());
                targets.extend(sidecars(file));
            }
        }
    }
    targets.sort();
    targets.dedup();
    let all = targets.clone();
    targets.retain(|t| !all.iter().any(|o| o != t && t.starts_with(o)));
    targets
}

fn path_size(p: &Path) -> u64 {
    if p.is_file() {
        return file_size(p);
    }
    WalkDir::new(p)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .map(|e| file_size(e.path()))
        .sum()
}

fn entry_name() -> String {
    use std::hash::{BuildHasher, Hasher};
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(now.as_nanos());
    format!("{}-{:08x}", now.as_secs(), h.finish() as u32)
}

#[derive(Debug, Serialize)]
pub struct TrashResult {
    entry_dir: String,
    items: Vec<FileMove>,
    size_bytes: u64,
    journaled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashJournal {
    label: String,
    kind: String,
    poster_path: Option<String>,
    snapshot: String,
}

async fn record_trash(
    app: &AppHandle,
    journal: &TrashJournal,
    entry: &TrashResult,
) -> Result<(), String> {
    let mut db = crate::backup::writable_library_db(app).await?;
    let items = serde_json::to_string(&entry.items).map_err(|e| e.to_string())?;
    sqlx::query("INSERT INTO trash (label, kind, poster_path, entry_dir, items, snapshot, size_bytes, pending)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 1)")
        .bind(&journal.label).bind(&journal.kind).bind(&journal.poster_path).bind(&entry.entry_dir)
        .bind(items).bind(&journal.snapshot).bind(entry.size_bytes as i64)
        .execute(&mut db).await.map_err(|e| e.to_string())?;
    Ok(())
}

async fn finish_trash(app: &AppHandle, entry: &TrashResult) -> Result<(), String> {
    let mut db = crate::backup::writable_library_db(app).await?;
    if entry.items.is_empty() {
        sqlx::query("DELETE FROM trash WHERE entry_dir = ? AND pending = 1")
            .bind(&entry.entry_dir)
            .execute(&mut db)
            .await
            .map_err(|e| e.to_string())?;
    } else {
        let items = serde_json::to_string(&entry.items).map_err(|e| e.to_string())?;
        sqlx::query("UPDATE trash SET pending = 0, items = ? WHERE entry_dir = ? AND pending = 1")
            .bind(items)
            .bind(&entry.entry_dir)
            .execute(&mut db)
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The folder whose trash takes these files: `root` when they're inside it, else the first file's
/// own folder. The trash stays on the same volume as the files so deleting is a rename, never a copy.
fn trash_root(files: &[PathBuf], root: &Path) -> Result<PathBuf, String> {
    let first = files.first().ok_or("Nothing to delete")?;
    let root = if strictly_inside(first, root) {
        root.to_path_buf()
    } else {
        first.parent().ok_or("Invalid path")?.to_path_buf()
    };
    if !root.is_absolute() {
        return Err("Couldn’t find the folder this file is in.".into());
    }
    Ok(root)
}

#[cfg(test)]
fn trash_paths(videos: &[PathBuf], root: &Path, files_only: bool) -> Result<TrashResult, String> {
    trash_paths_with_journal(videos, root, files_only, &[], None)
}

fn trash_paths_with_journal(
    videos: &[PathBuf],
    root: &Path,
    files_only: bool,
    protected: &[PathBuf],
    journal: Option<(&AppHandle, &TrashJournal)>,
) -> Result<TrashResult, String> {
    let root = trash_root(videos, root)?;
    let targets = plan_trash(videos, &root, files_only, protected);
    move_to_trash(&root, &targets, journal)
}

/// Moves the files of a delete that failed part way back from its trash `entry`. The entry is
/// removed only when every one is back: otherwise it's kept (with what couldn't be moved, which
/// would be lost with it) and `Err` names it.
fn roll_back(entry: &Path, items: &[FileMove]) -> Result<(), String> {
    let mut all_back = true;
    for FileMove { from, to } in items.iter().rev() {
        if rename_exclusive(Path::new(to), Path::new(from)).is_err() {
            all_back = false;
        }
    }
    if !all_back {
        return Err(s(entry));
    }
    let _ = std::fs::remove_dir_all(entry);
    Ok(())
}

/// Moves `targets` into a new entry of `<root>/.truongflix-trash`, all or nothing.
fn move_to_trash(
    root: &Path,
    targets: &[PathBuf],
    journal: Option<(&AppHandle, &TrashJournal)>,
) -> Result<TrashResult, String> {
    let _guard = RESTORE_TRASH.lock().unwrap();
    let entry = root.join(TRASH_DIR).join(entry_name());
    let mut res = TrashResult {
        entry_dir: s(&entry),
        items: Vec::new(),
        size_bytes: 0,
        journaled: journal.is_some(),
    };
    let mut planned = Vec::new();
    for (i, target) in targets.iter().enumerate() {
        if !target.try_exists().map_err(|e| e.to_string())? {
            continue;
        }
        let slot = entry.join(i.to_string());
        let dest = slot.join(target.file_name().ok_or("Invalid path")?);
        res.size_bytes += path_size(target);
        res.items.push(FileMove {
            from: s(target),
            to: s(&dest),
        });
        planned.push((target, slot, dest));
    }
    if res.items.is_empty() {
        return Err("The files no longer exist on disk.".into());
    }
    if let Some((app, metadata)) = journal {
        tauri::async_runtime::block_on(record_trash(app, metadata, &res))?;
    }
    res.items.clear();
    for (target, slot, dest) in planned {
        let moved = std::fs::create_dir_all(&slot).and_then(|_| std::fs::rename(target, &dest));
        if let Err(e) = moved {
            // Roll back so a half-finished delete never leaves the library inconsistent.
            let failed = format!("Couldn’t delete “{}”: {e}", s(target));
            return Err(match roll_back(&entry, &res.items) {
                Ok(()) => {
                    if let Some((app, _)) = journal {
                        res.items.clear();
                        let _ = tauri::async_runtime::block_on(finish_trash(app, &res));
                    }
                    failed
                }
                Err(kept) => {
                    format!("{failed}. Some files couldn’t be put back: they’re in “{kept}”.")
                }
            });
        }
        res.items.push(FileMove {
            from: s(target),
            to: s(&dest),
        });
    }
    if let Some((app, _)) = journal {
        if let Err(e) = tauri::async_runtime::block_on(finish_trash(app, &res)) {
            eprintln!("[trash] could not finalize deletion record: {e}");
        }
    }
    Ok(res)
}

/// Moves a movie/episode/show's files into `<media root>/.truongflix-trash/<entry>/`.
#[tauri::command]
pub async fn trash_media(
    app: AppHandle,
    video_paths: Vec<String>,
    root: String,
    files_only: Option<bool>,
    journal: Option<TrashJournal>,
) -> Result<TrashResult, String> {
    let managed = managed_roots(&app).await;
    let music = crate::backup::music_folders(&app).await;
    tauri::async_runtime::spawn_blocking(move || {
        let allowed = resolve_roots(&managed);
        let videos: Vec<PathBuf> = video_paths.into_iter().map(PathBuf::from).collect();
        if videos
            .iter()
            .any(|v| !resolve(v).is_some_and(|r| inside_any(&r, &allowed)))
        {
            return Err("Only files in your library folders can be deleted.".into());
        }
        // Whole folders are only taken below a real library folder; otherwise just the files.
        let root_path = dir_path(&root);
        let root_known = resolve(&root_path).is_some_and(|r| allowed.contains(&r));
        let protected: Vec<_> = allowed.into_iter().chain(resolve_roots(&music)).collect();
        trash_paths_with_journal(
            &videos,
            if root_known {
                root_path.as_path()
            } else {
                Path::new("")
            },
            files_only.unwrap_or(false) || !root_known,
            &protected,
            journal.as_ref().map(|j| (&app, j)),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Songs and albums ("Recently Deleted" as for videos)
// ---------------------------------------------------------------------------

fn is_song_lyrics(p: &Path) -> bool {
    p.extension().is_some_and(|e| e.eq_ignore_ascii_case("lrc"))
}

/// Only move a whole folder when every entry belongs to one of the selected songs.
fn owned_music_folder(
    dir: &Path,
    wanted: &HashSet<&PathBuf>,
    song_folders: &HashSet<&Path>,
    lyrics: &HashMap<PathBuf, HashSet<String>>,
) -> bool {
    WalkDir::new(dir)
        .into_iter()
        .filter_entry(|entry| entry.file_name() != "@eaDir")
        .all(|entry| {
            let Ok(e) = entry else { return false };
            if e.file_name() == TRASH_DIR || e.file_type().is_symlink() {
                return false;
            }
            if !e.file_type().is_file() {
                return true;
            }
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_ascii_lowercase();
            wanted.contains(&p.to_path_buf())
                || (is_song_lyrics(p)
                    && p.parent()
                        .and_then(|folder| lyrics.get(folder))
                        .is_some_and(|stems| {
                            p.file_stem().is_some_and(|stem| {
                                stems.contains(&stem.to_string_lossy().to_lowercase())
                            })
                        }))
                || (p
                    .parent()
                    .is_some_and(|folder| song_folders.contains(folder))
                    && crate::music::is_folder_cover(p))
                || matches!(name.as_str(), "thumbs.db" | "desktop.ini" | ".ds_store")
                || name.starts_with("._")
        })
}

/// A song's own lyrics ("Song.lrc" next to "Song.flac").
fn song_sidecars(song: &Path) -> Vec<PathBuf> {
    let (Some(dir), Some(stem)) = (song.parent(), song.file_stem()) else {
        return Vec::new();
    };
    let stem = stem.to_string_lossy().to_lowercase();
    visible_files(dir)
        .into_iter()
        .filter(|p| {
            p != song
                && is_song_lyrics(p)
                && p.file_stem()
                    .is_some_and(|s| s.to_string_lossy().to_lowercase() == stem)
        })
        .collect()
}

/// What deleting these songs moves: their album's folder (and the artist's, if it holds nothing
/// else) when it holds only these songs and their art, else each song with its own lyrics. The
/// music folder itself never goes.
fn plan_music_trash(songs: &[PathBuf], root: &Path, protected: &[PathBuf]) -> Vec<PathBuf> {
    let wanted: HashSet<&PathBuf> = songs.iter().collect();
    let song_folders: HashSet<_> = songs.iter().filter_map(|p| p.parent()).collect();
    let mut lyrics: HashMap<PathBuf, HashSet<String>> = HashMap::new();
    for song in songs {
        if let (Some(folder), Some(stem)) = (song.parent(), song.file_stem()) {
            lyrics
                .entry(folder.to_path_buf())
                .or_default()
                .insert(stem.to_string_lossy().to_lowercase());
        }
    }
    plan_trash_with(
        songs,
        root,
        false,
        protected,
        |dir| owned_music_folder(dir, &wanted, &song_folders, &lyrics),
        |song| song_sidecars(song),
    )
}

/// The music folder (as configured) that holds every one of `songs`. Only audio files inside one
/// of the music folders can be deleted; songs from two folders are deleted one folder at a time.
fn music_root_for(songs: &[PathBuf], roots: &[PathBuf]) -> Result<PathBuf, String> {
    const OUTSIDE: &str = "Only songs in your music folders can be deleted.";
    if songs.is_empty() {
        return Err("Nothing to delete".into());
    }
    if songs.iter().any(|p| !crate::music::has_audio_extension(p)) {
        return Err(OUTSIDE.into());
    }
    let resolved: Vec<PathBuf> = songs
        .iter()
        .map(|p| resolve(p).ok_or(OUTSIDE))
        .collect::<Result<_, _>>()?;
    let mut best: Option<(&PathBuf, PathBuf)> = None;
    for root in roots {
        let Some(r) = resolve(root) else { continue };
        if resolved.iter().all(|p| strictly_inside(p, &r))
            && best
                .as_ref()
                .is_none_or(|(_, b)| r.as_os_str().len() > b.as_os_str().len())
        {
            best = Some((root, r));
        }
    }
    best.map(|(root, _)| root.clone())
        .ok_or_else(|| OUTSIDE.into())
}

#[cfg(test)]
fn trash_music_inner(songs: &[PathBuf], roots: &[PathBuf]) -> Result<TrashResult, String> {
    trash_music_with_journal(songs, roots, roots, None)
}

fn trash_music_with_journal(
    songs: &[PathBuf],
    roots: &[PathBuf],
    protected: &[PathBuf],
    journal: Option<(&AppHandle, &TrashJournal)>,
) -> Result<TrashResult, String> {
    let root = trash_root(songs, &music_root_for(songs, roots)?)?;
    move_to_trash(
        &root,
        &plan_music_trash(songs, &root, &resolve_roots(protected)),
        journal,
    )
}

/// Moves songs (with their album's folder and art when nothing else is in it) into
/// `<music folder>/.truongflix-trash/<entry>/`, restored and purged like a movie's.
#[tauri::command]
pub async fn trash_music(
    app: AppHandle,
    paths: Vec<String>,
    journal: Option<TrashJournal>,
) -> Result<TrashResult, String> {
    let roots = crate::backup::music_folders(&app).await;
    let protected: Vec<_> = crate::backup::library_folders(&app)
        .await
        .into_iter()
        .chain(roots.iter().cloned())
        .collect();
    tauri::async_runtime::spawn_blocking(move || {
        let songs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
        trash_music_with_journal(
            &songs,
            &roots,
            &protected,
            journal.as_ref().map(|j| (&app, j)),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Folders whose trash entries may be restored or purged: the library's and the music folders.
async fn trash_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots = managed_roots(app).await;
    roots.extend(crate::backup::music_folders(app).await);
    roots
}

#[derive(Debug, Serialize)]
pub struct RestoreResult {
    restored: usize,
    /// The items (their original paths) this call put back.
    restored_items: Vec<String>,
    conflicts: Vec<String>,
    /// Items moved during this or an earlier attempt and still at their original paths.
    verified_items: Vec<String>,
}

/// For `<folder>/.truongflix-trash/<entry>` (exactly that shape, no `..`), returns the resolved
/// entry and the folder its files came from.
fn trash_entry(p: &Path) -> Option<(PathBuf, PathBuf)> {
    let entry = resolve(p)?;
    let trash = entry.parent()?;
    if trash.file_name()? != TRASH_DIR || entry.file_name()? == TRASH_DIR {
        return None;
    }
    Some((entry.clone(), trash.parent()?.to_path_buf()))
}

/// A drive that's unplugged or a share that's offline: said plainly (it used to read "Not a
/// TruongFlix trash entry").
/// Ok(false): the drive is there but this entry is gone (its trash folder was deleted by hand).
fn reachable(entry_dir: &str) -> Result<bool, String> {
    let path = Path::new(entry_dir);
    let plain = path.components().all(|c| {
        matches!(
            c,
            std::path::Component::Normal(_)
                | std::path::Component::RootDir
                | std::path::Component::Prefix(_)
        )
    });
    let trash = path
        .parent()
        .filter(|p| p.file_name().is_some_and(|n| n == TRASH_DIR));
    if !(plain && looks_like_entry(path)) || trash.is_none() {
        return Ok(true); // the usual entry validation reports an invalid path
    }
    let unavailable = "The drive or network folder holding this item isn’t connected right now.";
    match path.symlink_metadata() {
        Ok(_) => return Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(unavailable.into()),
    }
    let origin = trash.and_then(Path::parent).ok_or(unavailable)?;
    if !origin.is_dir() {
        return Err(unavailable.into());
    }
    #[cfg(target_os = "macos")]
    if let Ok(relative) = origin.strip_prefix("/Volumes") {
        if let Some(name) = relative.components().next() {
            let mount = Path::new("/Volumes").join(name);
            if crate::scanner::folder_identity(&mount).map(|id| id.0)
                == crate::scanner::folder_identity(Path::new("/Volumes")).map(|id| id.0)
            {
                return Err(unavailable.into());
            }
        }
    }
    Ok(false)
}

/// Entry folders are named "<seconds>-<8 hex digits>" when created (see `entry_name`).
fn looks_like_entry(entry: &Path) -> bool {
    entry.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
        n.split_once('-').is_some_and(|(secs, hex)| {
            !secs.is_empty()
                && secs.bytes().all(|b| b.is_ascii_digit())
                && hex.len() == 8
                && hex.bytes().all(|b| b.is_ascii_hexdigit())
        })
    })
}

static RESTORE_TRASH: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Serialize, Deserialize, PartialEq, Eq)]
struct RestoreReceipt {
    volume: u64,
    file: String,
}

fn restore_identity(path: &Path) -> Option<RestoreReceipt> {
    let (volume, file) = crate::scanner::filesystem_identity(path)?;
    Some(RestoreReceipt {
        volume,
        file: format!("{file:x}"),
    })
}

fn restore_trash_inner(
    entry_dir: &str,
    items: &[FileMove],
    allowed: Option<&[PathBuf]>,
) -> Result<RestoreResult, String> {
    let _guard = RESTORE_TRASH.lock().unwrap();
    if !reachable(entry_dir)? {
        return Ok(RestoreResult {
            restored: 0,
            restored_items: Vec::new(),
            conflicts: Vec::new(),
            verified_items: Vec::new(),
        }); // nothing left to bring back
    }
    let (entry, origin) =
        trash_entry(Path::new(entry_dir)).ok_or("Not a TruongFlix trash entry")?;
    if allowed.is_some_and(|roots| {
        !roots
            .iter()
            .any(|r| origin == *r || strictly_inside(&origin, r))
    }) {
        return Err("This item was deleted from a folder that’s no longer in your library. Add the folder back to restore it, or delete it for good.".into());
    }
    let trash = origin.join(TRASH_DIR);
    // Items only come out of this entry, and only go back into the folder they were deleted from.
    for FileMove { from, to } in items {
        let original = resolve(Path::new(from)).ok_or_else(|| format!("Invalid path: {from}"))?;
        let trashed = resolve(Path::new(to)).ok_or_else(|| format!("Invalid path: {to}"))?;
        if !strictly_inside(&trashed, &entry)
            || !strictly_inside(&original, &origin)
            || original.starts_with(&trash)
        {
            return Err(format!("“{from}” doesn't belong to this trash entry"));
        }
    }
    let mut restored_items = Vec::new();
    let mut verified_items = Vec::new();
    let mut conflicts = Vec::new();
    for (index, FileMove { from, to }) in items.iter().enumerate() {
        let (original, trashed) = (Path::new(from), Path::new(to));
        let receipt_path = entry.join(format!(".restored-{index}.json"));
        // Only a definite missing path can be skipped. The caller purges the entry
        // after a successful restore, so a transient I/O error must leave it retryable.
        if !trashed
            .try_exists()
            .map_err(|e| format!("Couldn’t check “{to}”: {e}"))?
        {
            if let Some(current) = restore_identity(original) {
                let receipt = std::fs::File::open(&receipt_path)
                    .ok()
                    .and_then(|file| serde_json::from_reader::<_, RestoreReceipt>(file).ok());
                if receipt.as_ref() == Some(&current) {
                    verified_items.push(from.clone());
                }
            }
            continue;
        }
        if original
            .try_exists()
            .map_err(|e| format!("Couldn’t check “{from}”: {e}"))?
        {
            conflicts.push(from.clone());
            continue;
        }
        if let Some(parent) = original.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if let Some(identity) = restore_identity(trashed) {
            let save = || -> std::io::Result<()> {
                let mut temp = tempfile::NamedTempFile::new_in(&entry)?;
                serde_json::to_writer(&mut temp, &identity)?;
                temp.as_file().sync_all()?;
                temp.persist(&receipt_path)?;
                Ok(())
            };
            save().map_err(|e| format!("Couldn’t save restore progress: {e}"))?;
        }
        if let Err(error) = rename_exclusive(trashed, original) {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                conflicts.push(from.clone());
                continue;
            }
            return Err(format!("Couldn’t restore “{from}”: {error}"));
        }
        restored_items.push(from.clone());
        verified_items.push(from.clone());
    }
    Ok(RestoreResult {
        restored: restored_items.len(),
        restored_items,
        conflicts,
        verified_items,
    })
}

/// Moves trashed items back to where they came from (skipping anything that's been replaced).
#[tauri::command]
pub async fn restore_trash(
    app: AppHandle,
    entry_dir: String,
    items: Vec<FileMove>,
) -> Result<RestoreResult, String> {
    let managed = trash_roots(&app).await;
    tauri::async_runtime::spawn_blocking(move || {
        restore_trash_inner(&entry_dir, &items, Some(&resolve_roots(&managed)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Determines which files a journaled deletion actually moved. An unavailable drive leaves the
/// pending entry intact so startup can try again when it returns.
#[tauri::command]
pub async fn reconcile_trash(
    app: AppHandle,
    entry_dir: String,
    items: Vec<FileMove>,
) -> Result<Vec<FileMove>, String> {
    let managed = trash_roots(&app).await;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = RESTORE_TRASH.lock().unwrap();
        if !reachable(&entry_dir)? {
            return Ok(Vec::new());
        }
        let (entry, origin) =
            trash_entry(Path::new(&entry_dir)).ok_or("Not a TruongFlix trash entry")?;
        let allowed = resolve_roots(&managed);
        if !allowed
            .iter()
            .any(|root| origin == *root || strictly_inside(&origin, root))
        {
            return Err("The original library folder is unavailable.".into());
        }
        let mut moved = Vec::new();
        for item in items {
            let path = Path::new(&item.to);
            if !resolve(path).is_some_and(|resolved| strictly_inside(&resolved, &entry)) {
                return Err("A file does not belong to this trash entry.".into());
            }
            if path.try_exists().map_err(|e| e.to_string())? {
                moved.push(item);
            }
        }
        Ok(moved)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn purge_trash_inner(entry_dir: &str, allowed: Option<&[PathBuf]>) -> Result<(), String> {
    let _guard = RESTORE_TRASH.lock().unwrap();
    if !reachable(entry_dir)? {
        return Ok(()); // already gone
    }
    let (entry, origin) =
        trash_entry(Path::new(entry_dir)).ok_or("Not a TruongFlix trash entry")?;
    // An entry whose library folder was removed from Settings can still be deleted for good (it
    // used to stay forever, past its 30 days): only a TruongFlix entry folder inside a
    // .truongflix-trash folder is ever removed.
    let in_library = allowed.is_none_or(|roots| {
        roots
            .iter()
            .any(|r| origin == *r || strictly_inside(&origin, r))
    });
    if !in_library && !looks_like_entry(&entry) {
        return Err("This trash entry isn't in a library folder".into());
    }
    match std::fs::remove_dir_all(&entry) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Permanently deletes one trash entry.
#[tauri::command]
pub async fn purge_trash(app: AppHandle, entry_dir: String) -> Result<(), String> {
    let managed = trash_roots(&app).await;
    tauri::async_runtime::spawn_blocking(move || {
        purge_trash_inner(&entry_dir, Some(&resolve_roots(&managed)))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn reveal_target(path: &Path) -> Result<(&Path, bool), String> {
    if let Ok(info) = std::fs::metadata(path) {
        return Ok((path, info.is_dir()));
    }
    let parent = path
        .parent()
        .filter(|dir| dir.is_dir())
        .ok_or("Path not found")?;
    Ok((parent, true))
}

/// Opens Finder / File Explorer with the file selected.
#[tauri::command]
pub async fn reveal_in_file_manager(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || reveal(Path::new(&path)))
        .await
        .map_err(|error| error.to_string())?
}

fn reveal(path: &Path) -> Result<(), String> {
    let (target, _directory) = reveal_target(path)?;
    #[cfg(windows)]
    return reveal_in_explorer(target, _directory);

    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg("-R").arg(target).spawn();
    #[cfg(target_os = "linux")]
    let result = {
        if let (Ok(bus), Ok(url)) = (
            dbus::blocking::Connection::new_session(),
            tauri::Url::from_file_path(target),
        ) {
            let api = "org.freedesktop.FileManager1";
            let proxy = bus.with_proxy(
                api,
                "/org/freedesktop/FileManager1",
                std::time::Duration::from_millis(800),
            );
            let shown: Result<(), _> =
                proxy.method_call(api, "ShowItems", (vec![url.as_str()], ""));
            if shown.is_ok() {
                return Ok(());
            }
        }
        Command::new("xdg-open")
            .arg(target.parent().unwrap_or(target))
            .spawn()
    };
    #[cfg(not(windows))]
    result.map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(windows)]
fn explorer_path(path: &Path) -> PathBuf {
    use std::path::{Component, Prefix};

    // The Shell expects ordinary DOS/UNC names. Only drop a verbatim prefix if the
    // ordinary name still refers to the same item (trailing spaces and dots may differ).
    let normal = match (path.components().next(), path.to_str()) {
        (Some(Component::Prefix(prefix)), Some(text)) => match prefix.kind() {
            Prefix::VerbatimDisk(_) => text.strip_prefix(r"\\?\").map(PathBuf::from),
            Prefix::VerbatimUNC(..) => text
                .strip_prefix(r"\\?\UNC\")
                .map(|rest| PathBuf::from(format!(r"\\{rest}"))),
            _ => None,
        },
        _ => None,
    };
    normal
        .filter(|normal| same_file(path, normal))
        .unwrap_or_else(|| path.to_owned())
}

#[cfg(windows)]
fn reveal_in_explorer(path: &Path, directory: bool) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows_sys::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
        COINIT_DISABLE_OLE1DDE,
    };
    use windows_sys::Win32::UI::Shell::{
        SHOpenFolderAndSelectItems, SHParseDisplayName, ShellExecuteW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let path = std::path::absolute(path).map_err(|error| error.to_string())?;
    let path = explorer_path(&path);
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();

    // Use Shell items so spaces, commas, and Unicode never go through Explorer's switch parser.
    unsafe {
        let init = CoInitializeEx(
            null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        );
        if init < 0 && init != RPC_E_CHANGED_MODE {
            return Err(format!("Could not initialize File Explorer (0x{init:08X})"));
        }
        let result = if directory {
            let status = ShellExecuteW(
                null_mut(),
                windows_sys::core::w!("explore"),
                wide.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            );
            if status as isize > 32 {
                Ok(())
            } else {
                Err(format!(
                    "Could not open the folder in File Explorer (Windows error {})",
                    status as isize
                ))
            }
        } else {
            let mut item = null_mut();
            let parsed = SHParseDisplayName(wide.as_ptr(), null_mut(), &mut item, 0, null_mut());
            if parsed < 0 || item.is_null() {
                Err(format!(
                    "Could not locate the file in File Explorer (0x{parsed:08X})"
                ))
            } else {
                let opened = SHOpenFolderAndSelectItems(item, 0, null(), 0);
                CoTaskMemFree(item.cast());
                if opened < 0 {
                    Err(format!(
                        "Could not select the file in File Explorer (0x{opened:08X})"
                    ))
                } else {
                    Ok(())
                }
            }
        };
        if init >= 0 {
            CoUninitialize();
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_a_published_copy_after_source_cleanup_was_interrupted() {
        let directory = tempfile::tempdir().unwrap();
        let from = directory.path().join("source.mp4");
        let to = directory.path().join("dest.mp4");
        let receipt = receipt_path(directory.path(), &from, &to);
        std::fs::write(&from, b"video").unwrap();
        std::fs::write(&to, b"video").unwrap();
        let stamp = |path| FileStamp::from_open(&std::fs::File::open(path).unwrap()).unwrap();
        let saved = CopyReceipt {
            source: stamp(&from),
            copy: stamp(&to),
        };
        serde_json::to_writer(std::fs::File::create(&receipt).unwrap(), &saved).unwrap();
        let parked = parked_copy_source(&from, &receipt);
        std::fs::rename(&from, &parked).unwrap();
        assert!(resume_copy(&from, &to, &receipt).unwrap());
        assert!(!parked.exists());
        assert!(resume_copy(&from, &to, &receipt).unwrap());
        std::fs::write(&from, b"replacement").unwrap();
        assert!(resume_copy(&from, &to, &receipt).is_err());
        assert_eq!(std::fs::read(from).unwrap(), b"replacement");
        assert_eq!(std::fs::read(to).unwrap(), b"video");
    }

    #[test]
    fn drive_roots_and_shares_count_as_full_paths() {
        assert_eq!(
            dir_path("E:"),
            PathBuf::from(format!("E:{}", std::path::MAIN_SEPARATOR))
        );
        assert_eq!(
            dir_path(r"\\nas\share"),
            PathBuf::from(format!(r"\\nas\share{}", std::path::MAIN_SEPARATOR))
        );
        assert_eq!(dir_path(r"D:\Movies"), PathBuf::from(r"D:\Movies"));
        assert_eq!(
            dir_path(r"\\nas\share\Movies"),
            PathBuf::from(r"\\nas\share\Movies")
        );
        // An unknown (empty) root never contains anything.
        assert!(!strictly_inside(
            Path::new(r"D:\Movies\a.mkv"),
            Path::new("")
        ));
    }
    use std::fs;

    const BIG: u64 = 100 * 1024 * 1024;

    fn temp_root(tag: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("truongflix-files-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn touch(path: &Path, size: u64) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::File::create(path).unwrap().set_len(size).unwrap();
    }

    fn rel(root: &Path, p: &str) -> String {
        Path::new(p)
            .strip_prefix(root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/")
    }

    #[test]
    fn reveals_media_file_or_opens_its_existing_folder() {
        let root = temp_root("reveal");
        let folder = root.join("Fiction, 日本語");
        let file = folder.join("Film (2020).mkv");
        touch(&file, 10);
        assert_eq!(reveal_target(&file).unwrap(), (file.as_path(), false));
        assert_eq!(reveal_target(&folder).unwrap(), (folder.as_path(), true));
        assert_eq!(
            reveal_target(&folder.join("missing.mkv")).unwrap(),
            (folder.as_path(), true)
        );
        assert!(reveal_target(&folder.join("offline/missing.mkv")).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn explorer_accepts_a_canonical_media_path_with_spaces_and_unicode() {
        use std::path::{Component, Prefix};

        let root = temp_root("explorer-path");
        let file = root.join("Fiction, 日本語/Film (2020).mkv");
        touch(&file, 10);
        let shell_path = explorer_path(&fs::canonicalize(&file).unwrap());
        assert!(same_file(&file, &shell_path));
        assert!(matches!(
            shell_path.components().next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::UNC(..))
        ));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn organizes_loose_videos_with_their_sidecars() {
        let root = temp_root("organize");
        touch(&root.join("Alien.1979.mkv"), BIG);
        touch(&root.join("Alien.1979.en.srt"), 10);
        touch(&root.join("Alien.Covenant.2017.mkv"), BIG);
        touch(&root.join("Alien.Covenant.2017.en.srt"), 10);
        touch(&root.join("Alien.Covenant.2017.nfo"), 10);
        touch(&root.join("Trailer.mkv"), 1024); // small extra: ignored
        touch(&root.join("Already Foldered (2020)/movie.mkv"), BIG);

        let mut out = OrganizeResult::default();
        organize_root(&root, &mut out);
        assert!(out.errors.is_empty(), "{:?}", out.errors);
        let mut moved: Vec<_> = out
            .moved
            .iter()
            .map(|m| (rel(&root, &m.from), rel(&root, &m.to)))
            .collect();
        moved.sort();
        assert_eq!(
            moved,
            [
                (
                    "Alien.1979.en.srt".into(),
                    "Alien.1979/Alien.1979.en.srt".into()
                ),
                ("Alien.1979.mkv".into(), "Alien.1979/Alien.1979.mkv".into()),
                (
                    "Alien.Covenant.2017.en.srt".into(),
                    "Alien.Covenant.2017/Alien.Covenant.2017.en.srt".into()
                ),
                (
                    "Alien.Covenant.2017.mkv".into(),
                    "Alien.Covenant.2017/Alien.Covenant.2017.mkv".into()
                ),
                (
                    "Alien.Covenant.2017.nfo".into(),
                    "Alien.Covenant.2017/Alien.Covenant.2017.nfo".into()
                ),
            ]
            .map(|(a, b): (String, String)| (a, b))
        );
        assert!(root.join("Trailer.mkv").exists());
        assert!(root.join("Already Foldered (2020)/movie.mkv").exists());

        // Running again is a no-op.
        let mut again = OrganizeResult::default();
        organize_root(&root, &mut again);
        assert!(again.moved.is_empty());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn organizes_subfolders_and_bracketed_subtitles_without_claiming_shared_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in ["Film.mkv", "Film Two.mkv"] {
            touch(&root.join(name), BIG);
        }
        for name in [
            "Film[en].srt",
            "Subs/Film(fr).srt",
            "Subs/Film Two.es.srt",
            "Subs/English.srt",
        ] {
            touch(&root.join(name), 15);
        }
        let mut result = OrganizeResult::default();
        organize_root(root, &mut result);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        for name in [
            "Film/Film[en].srt",
            "Film/Subs/Film(fr).srt",
            "Film Two/Subs/Film Two.es.srt",
            "Subs/English.srt",
        ] {
            assert!(root.join(name).is_file(), "{name}");
        }
    }

    #[test]
    fn rename_and_undo_keep_language_tags_generic_subfolders_and_timing_backups() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let video = root.join("Old/Movie.mkv");
        let dest = root.join("New/Title.mkv");
        touch(&video, BIG);
        let side = root.join("Old/Subtitles/Movie[fr].srt");
        let original = b"1\n00:00:01,000 --> 00:00:02,000\nHello\n";
        touch(&side, 1);
        fs::write(&side, original).unwrap();
        fs::write(crate::subsync::backup_path(&side), original).unwrap();
        touch(&root.join("Old/Subtitles/en.srt"), 5);
        let roots = [root.to_path_buf()];
        let res = apply_moves_inner(
            &[FileMove {
                from: s(&video),
                to: s(&dest),
            }],
            true,
            &roots,
            None,
            None,
        );
        assert!(res.errors.is_empty(), "{:?}", res.errors);
        assert!(crate::subsync::has_backup(
            &root.join("New/Subtitles/Title[fr].srt")
        ));
        assert!(root.join("New/Subtitles/en.srt").is_file());
        assert!(!root.join("Old").exists());
        let reverse = res
            .applied
            .iter()
            .rev()
            .map(|m| FileMove {
                from: m.to.clone(),
                to: m.from.clone(),
            })
            .collect::<Vec<_>>();
        let undo = apply_moves_inner(&reverse, false, &roots, None, Some(&res.stamps));
        assert!(undo.errors.is_empty(), "{:?}", undo.errors);
        assert!(video.exists() && crate::subsync::has_backup(&side));
        assert!(!root.join("New").exists());
    }

    #[test]
    fn organizing_never_overwrites_a_conflicting_caption() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        touch(&root.join("Film.mkv"), BIG);
        touch(&root.join("Subs/Film.en.srt"), 11);
        touch(&root.join("Film/Subs/Film.en.srt"), 20);
        let mut result = OrganizeResult::default();
        organize_root(root, &mut result);
        assert_eq!(result.errors.len(), 1);
        assert_eq!(file_size(&root.join("Subs/Film.en.srt")), 11);
        assert_eq!(file_size(&root.join("Film/Subs/Film.en.srt")), 20);
    }

    #[test]
    fn renames_with_sidecars_and_undoes() {
        let root = temp_root("rename");
        let video = root.join("Downloads Mess/the.matrix.1999.1080p.mkv");
        touch(&video, BIG);
        touch(
            &root.join("Downloads Mess/the.matrix.1999.1080p.en.srt"),
            10,
        );
        touch(&root.join("Downloads Mess/.DS_Store"), 10);
        let dest = root.join("The Matrix (1999)/The Matrix (1999).mkv");
        let roots = vec![root.clone()];
        let res = apply_moves_inner(
            &[FileMove {
                from: s(&video),
                to: s(&dest),
            }],
            true,
            &roots,
            None,
            None,
        );
        assert!(res.errors.is_empty(), "{:?}", res.errors);
        assert!(dest.exists());
        assert!(root
            .join("The Matrix (1999)/The Matrix (1999).en.srt")
            .exists());
        assert!(
            !root.join("Downloads Mess").exists(),
            "empty source folder should be pruned"
        );

        // Undo: exact reverse of what was applied.
        let reverse: Vec<FileMove> = res
            .applied
            .iter()
            .rev()
            .map(|m| FileMove {
                from: m.to.clone(),
                to: m.from.clone(),
            })
            .collect();
        let undo = apply_moves_inner(&reverse, false, &roots, None, Some(&res.stamps));
        assert!(undo.errors.is_empty(), "{:?}", undo.errors);
        assert!(
            video.exists()
                && root
                    .join("Downloads Mess/the.matrix.1999.1080p.en.srt")
                    .exists()
        );
        assert!(!root.join("The Matrix (1999)").exists());

        // Case-only rename works on case-insensitive filesystems too.
        let upper = root.join("Downloads Mess/The.Matrix.1999.1080p.mkv");
        let res = apply_moves_inner(
            &[FileMove {
                from: s(&video),
                to: s(&upper),
            }],
            false,
            &roots,
            None,
            None,
        );
        assert!(res.errors.is_empty(), "{:?}", res.errors);
        assert!(upper.exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_replacement_file_is_kept_when_undoing_a_rename() {
        let temp = tempfile::tempdir().unwrap();
        let from = temp.path().join("original.mkv");
        let to = temp.path().join("renamed.mkv");
        fs::write(&from, b"original").unwrap();
        let renamed = apply_moves_inner(
            &[FileMove {
                from: s(&from),
                to: s(&to),
            }],
            true,
            &[],
            None,
            None,
        );
        assert!(renamed.errors.is_empty());
        fs::rename(&to, temp.path().join("saved.mkv")).unwrap();
        fs::write(&to, b"replaced").unwrap();
        let undo = apply_moves_inner(
            &[FileMove {
                from: s(&to),
                to: s(&from),
            }],
            false,
            &[],
            None,
            Some(&renamed.stamps),
        );
        assert!(undo.applied.is_empty());
        assert_eq!(undo.errors.len(), 1);
        assert_eq!(fs::read(&to).unwrap(), b"replaced");
        assert!(!from.exists());
    }

    #[cfg(unix)]
    #[test]
    fn restore_preserves_a_destination_link_and_keeps_unreadable_items_retryable() {
        use std::os::unix::fs::symlink;
        let root = temp_root("restore-interrupted");
        let video = root.join("Film.mkv");
        touch(&video, 10);
        let entry = trash_paths(std::slice::from_ref(&video), &root, true).unwrap();
        let stored = Path::new(&entry.items[0].to);
        symlink(root.join("offline"), &video).unwrap();
        let result = restore_trash_inner(&entry.entry_dir, &entry.items, None).unwrap();
        assert_eq!(result.conflicts, [s(&video)]);
        assert!(video.is_symlink() && stored.exists());
        fs::remove_file(&video).unwrap();

        // A broken intermediate path makes metadata fail with NotADirectory, not NotFound.
        let slot = stored.parent().unwrap();
        let parked = slot.with_extension("saved");
        fs::rename(slot, &parked).unwrap();
        touch(slot, 1);
        assert!(restore_trash_inner(&entry.entry_dir, &entry.items, None).is_err());
        fs::remove_file(slot).unwrap();
        fs::rename(parked, slot).unwrap();
        assert_eq!(
            restore_trash_inner(&entry.entry_dir, &entry.items, None)
                .unwrap()
                .restored,
            1
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn trash_keeps_personal_photos_inside_and_beside_title_folders() {
        let root = temp_root("trash-photos");
        let film = root.join("Downloads/Home/Home.mkv");
        let sibling = root.join("Downloads/Photos/IMG_0123.jpg");
        let beside = root.join("Downloads/Home/Home vacation.jpg");
        let poster = root.join("Downloads/Home/Home-poster.jpg");
        for path in [&film, &sibling, &poster] {
            touch(path, 10);
        }
        assert_eq!(
            plan_trash(std::slice::from_ref(&film), &root, false, &[]),
            [root.join("Downloads/Home")]
        );
        touch(&beside, 10);
        trash_paths(std::slice::from_ref(&film), &root, false).unwrap();
        assert!(sibling.exists() && beside.exists());
        assert!(!film.exists() && !poster.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn trash_takes_owned_folders_and_restores() {
        let root = temp_root("trash");
        let movie = root.join("Movies/Dune (2021)/Dune.2021.mkv");
        touch(&movie, BIG);
        touch(&root.join("Movies/Dune (2021)/Dune.2021.en.srt"), 10);
        let e1 = root.join("Shows/Severance/Season 01/S01E01.mkv");
        let e2 = root.join("Shows/Severance/Season 01/S01E02.mkv");
        touch(&e1, BIG);
        touch(&e2, BIG);
        touch(&root.join("Shows/Severance/Season 01/S01E01.en.srt"), 10);
        let loose = root.join("Loose.Movie.mkv");
        touch(&loose, BIG);
        touch(&root.join("Loose.Movie.en.srt"), 10);
        touch(&root.join("Loose.Movie.Two.mkv"), BIG);

        let movies_root = root.join("Movies");
        // A movie in its own folder: the whole folder goes.
        assert_eq!(
            plan_trash(std::slice::from_ref(&movie), &movies_root, false, &[]),
            [root.join("Movies/Dune (2021)")]
        );
        // One episode of several: just that file + its subtitle.
        let shows_root = root.join("Shows");
        assert_eq!(
            plan_trash(std::slice::from_ref(&e1), &shows_root, false, &[]),
            [
                root.join("Shows/Severance/Season 01/S01E01.en.srt"),
                e1.clone()
            ]
        );
        // Every episode: the whole show folder.
        assert_eq!(
            plan_trash(&[e1.clone(), e2.clone()], &shows_root, false, &[]),
            [root.join("Shows/Severance")]
        );
        let season = resolve(e1.parent().unwrap()).unwrap();
        assert_eq!(
            plan_trash(std::slice::from_ref(&e2), &shows_root, false, &[season]),
            std::slice::from_ref(&e2)
        );
        let earlier = root
            .join("Shows/Severance/Season 01")
            .join(TRASH_DIR)
            .join("earlier");
        touch(&earlier.join("movie.mkv"), BIG);
        let planned = plan_trash(&[e1.clone(), e2.clone()], &shows_root, false, &[]);
        assert!(
            planned.contains(&e1)
                && planned.contains(&e2)
                && !planned.iter().any(|p| earlier.starts_with(p))
        );
        fs::remove_dir_all(earlier.parent().unwrap()).unwrap();
        // Loose file in the root: file + its own sidecar only (not Loose.Movie.Two).
        assert_eq!(
            plan_trash(std::slice::from_ref(&loose), &root, false, &[]),
            [root.join("Loose.Movie.en.srt"), loose.clone()]
        );
        // A folder that also holds other files (a downloads folder) isn't taken: just the movie.
        let shared = root.join("Downloads/Heat.1995.mkv");
        touch(&shared, BIG);
        touch(&root.join("Downloads/taxes-2025.pdf"), 10);
        touch(&root.join("Downloads/Heat.1995.nfo"), 10);
        let planned = plan_trash(std::slice::from_ref(&shared), &root, false, &[]);
        assert_eq!(planned.len(), 2);
        assert!(
            planned.contains(&shared) && planned.contains(&root.join("Downloads/Heat.1995.nfo"))
        );
        // Its own folder with a sample and artwork still goes whole.
        let own = root.join("Films/Ronin (1998)/Ronin.mkv");
        touch(&own, BIG);
        touch(&root.join("Films/Ronin (1998)/Sample/ronin-sample.mkv"), 10);
        touch(&root.join("Films/Ronin (1998)/poster.jpg"), 10);
        assert_eq!(
            plan_trash(std::slice::from_ref(&own), &root.join("Films"), false, &[]),
            [root.join("Films/Ronin (1998)")]
        );

        let res = trash_paths(&[e1.clone(), e2.clone()], &shows_root, false).unwrap();
        assert!(!root.join("Shows/Severance").exists());
        assert!(res.entry_dir.contains(TRASH_DIR));
        assert_eq!(res.size_bytes, BIG * 2 + 10);

        // Restoring can't be pointed outside the folder the files were deleted from.
        let elsewhere = vec![FileMove {
            from: s(&root.join("Movies/evil.mkv")),
            to: res.items[0].to.clone(),
        }];
        assert!(restore_trash_inner(&res.entry_dir, &elsewhere, None).is_err());
        let escape = vec![FileMove {
            from: res.items[0].from.clone(),
            to: s(&root.join("Loose.Movie.mkv")),
        }];
        assert!(restore_trash_inner(&res.entry_dir, &escape, None).is_err());
        let allowed = resolve_roots(&[root.join("Movies")]);
        assert!(restore_trash_inner(&res.entry_dir, &res.items, Some(&allowed)).is_err());

        let allowed = resolve_roots(std::slice::from_ref(&shows_root));
        let restored = restore_trash_inner(&res.entry_dir, &res.items, Some(&allowed)).unwrap();
        assert_eq!(restored.restored, 1);
        assert!(e1.exists() && e2.exists());
        purge_trash_inner(&res.entry_dir, Some(&allowed)).unwrap();
        assert!(!Path::new(&res.entry_dir).exists());

        // Purge refuses paths outside the trash, `..` tricks and the trash folder itself.
        assert!(purge_trash_inner(&s(&root), None).is_err());
        assert!(purge_trash_inner(&s(&shows_root.join(TRASH_DIR)), None).is_err());
        assert!(purge_trash_inner(
            &s(&shows_root.join(TRASH_DIR).join("x").join("..").join("..")),
            None
        )
        .is_err());
        let entry = shows_root.join(TRASH_DIR).join("123-abc");
        touch(&entry.join("0/file.mkv"), 10);
        assert!(
            purge_trash_inner(&s(&entry), Some(&resolve_roots(&[root.join("Movies")]))).is_err()
        );
        // A real entry whose library folder was removed from Settings can still be deleted for good.
        let orphan = shows_root.join(TRASH_DIR).join("1700000000-0a1b2c3d");
        touch(&orphan.join("0/file.mkv"), 10);
        assert!(
            purge_trash_inner(&s(&orphan), Some(&resolve_roots(&[root.join("Movies")]))).is_ok()
        );
        assert!(!orphan.exists());
        // An entry whose trash folder was deleted by hand is simply gone (it used to stay stuck).
        let vanished = root
            .join("Gone")
            .join(TRASH_DIR)
            .join("1700000001-0a1b2c3d");
        assert!(restore_trash_inner(&s(&vanished), &[], None).is_err());
        assert!(purge_trash_inner(&s(&vanished), None).is_err());
        fs::create_dir(root.join("Gone")).unwrap();
        assert!(purge_trash_inner(&s(&vanished), None).is_ok());
        assert_eq!(
            restore_trash_inner(&s(&vanished), &[], None)
                .unwrap()
                .restored,
            0
        );
        assert!(purge_trash_inner(&s(&entry), Some(&allowed)).is_ok());
        assert!(!entry.exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn music_trash_takes_an_album_with_its_art_and_restores_it() {
        let root = temp_root("music-trash");
        let music = root.join("Music");
        let neon = music.join("Luma/Neon");
        let (one, two) = (neon.join("01 Glow.mp3"), neon.join("02 Haze.flac"));
        touch(&one, 1000);
        touch(&two, 2000);
        touch(&neon.join("01 Glow.lrc"), 10);
        touch(&neon.join("cover.jpg"), 50);
        let other = music.join("Luma/Dusk/03 Dawn.mp3");
        touch(&other, 1000);

        // The whole album: its folder goes with the cover and lyrics (the artist's stays: another album is in it).
        assert_eq!(
            plan_music_trash(&[one.clone(), two.clone()], &music, &[]),
            std::slice::from_ref(&neon)
        );
        // One song of several: that song and its own lyrics only.
        assert_eq!(
            plan_music_trash(std::slice::from_ref(&one), &music, &[]),
            [neon.join("01 Glow.lrc"), one.clone()]
        );
        // Every song of the artist: the artist's folder, so no empty folders are left behind.
        assert_eq!(
            plan_music_trash(&[one.clone(), two.clone(), other.clone()], &music, &[]),
            [music.join("Luma")]
        );
        // The last song left in an album folder: the folder too.
        assert_eq!(
            plan_music_trash(std::slice::from_ref(&other), &music, &[]),
            [music.join("Luma/Dusk")]
        );
        // A song loose in the music folder: just the file (the music folder never goes).
        let loose = music.join("Single.mp3");
        touch(&loose, 1000);
        assert_eq!(
            plan_music_trash(std::slice::from_ref(&loose), &music, &[]),
            std::slice::from_ref(&loose)
        );
        // A folder with something else in it (a video, a song in a format the library doesn't read) stays.
        let mixed = music.join("Mixed/Track.mp3");
        touch(&mixed, 1000);
        touch(&music.join("Mixed/Live.mkv"), 1000);
        touch(&music.join("Mixed/Bonus.wma"), 1000);
        assert_eq!(
            plan_music_trash(std::slice::from_ref(&mixed), &music, &[]),
            std::slice::from_ref(&mixed)
        );
        let shared = music.join("Shared/01 Song.mp3");
        touch(&shared, 1000);
        touch(&shared.with_extension("lrc"), 10);
        touch(&shared.with_extension("pdf"), 500);
        touch(&music.join("Shared/Photos/back.png"), 500);
        assert_eq!(
            plan_music_trash(std::slice::from_ref(&shared), &music, &[]),
            [shared.with_extension("lrc"), shared]
        );

        let res =
            trash_music_inner(&[one.clone(), two.clone()], std::slice::from_ref(&music)).unwrap();
        assert!(!neon.exists() && other.exists());
        assert!(Path::new(&res.entry_dir).starts_with(music.join(TRASH_DIR)));
        assert_eq!(
            res.items,
            [FileMove {
                from: s(&neon),
                to: res.items[0].to.clone()
            }]
        );
        assert_eq!(res.size_bytes, 1000 + 2000 + 10 + 50);

        // Restored like a movie: the folder comes back with its art, and the entry is gone.
        let restored = restore_trash_inner(
            &res.entry_dir,
            &res.items,
            Some(&resolve_roots(std::slice::from_ref(&music))),
        )
        .unwrap();
        assert_eq!(restored.restored, 1);
        assert!(one.exists() && two.exists() && neon.join("cover.jpg").exists());
        purge_trash_inner(
            &res.entry_dir,
            Some(&resolve_roots(std::slice::from_ref(&music))),
        )
        .unwrap();
        assert!(!Path::new(&res.entry_dir).exists());

        // Deleted for good: only the entry, never the music folder.
        let res =
            trash_music_inner(std::slice::from_ref(&mixed), std::slice::from_ref(&music)).unwrap();
        assert!(!mixed.exists() && music.join("Mixed/Live.mkv").exists());
        purge_trash_inner(
            &res.entry_dir,
            Some(&resolve_roots(std::slice::from_ref(&music))),
        )
        .unwrap();
        assert!(
            !Path::new(&res.entry_dir).exists()
                && music.join("Mixed/Bonus.wma").exists()
                && one.exists()
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_failed_delete_keeps_the_trash_entry_when_a_file_cannot_be_put_back() {
        let root = temp_root("rollback");
        let entry = root.join(TRASH_DIR).join("1700000000-0a1b2c3d");
        let (a, b) = (root.join("A.mkv"), root.join("B.mkv"));
        let (a_trashed, b_trashed) = (entry.join("0/A.mkv"), entry.join("1/B.mkv"));
        touch(&a_trashed, 10);
        touch(&b_trashed, 20);
        // Every file goes back: the entry goes.
        let items = vec![
            FileMove {
                from: s(&a),
                to: s(&a_trashed),
            },
            FileMove {
                from: s(&b),
                to: s(&b_trashed),
            },
        ];
        roll_back(&entry, &items).unwrap();
        assert!(a.exists() && b.exists() && !entry.exists());
        // One can't (something took its place, its folder is gone...): the entry, with it, stays.
        touch(&a_trashed, 10);
        fs::remove_file(&a).unwrap();
        touch(&b_trashed, 20);
        let blocked = vec![
            FileMove {
                from: s(&a),
                to: s(&a_trashed),
            },
            FileMove {
                from: s(&root.join("Gone/Sub/B.mkv")),
                to: s(&b_trashed),
            },
        ];
        assert_eq!(roll_back(&entry, &blocked).unwrap_err(), s(&entry));
        assert!(a.exists() && b_trashed.exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_restore_retried_after_a_conflict_finishes() {
        let root = temp_root("restore-retry");
        let music = root.join("Music");
        let (one, two) = (music.join("One.mp3"), music.join("Two.mp3"));
        touch(&one, 1000);
        touch(&two, 2000);
        let res =
            trash_music_inner(&[one.clone(), two.clone()], std::slice::from_ref(&music)).unwrap();
        assert_eq!(res.items.len(), 2);
        let allowed = resolve_roots(std::slice::from_ref(&music));
        // Something new at one song's place: the other comes back, the entry stays.
        touch(&one, 5);
        let first = restore_trash_inner(&res.entry_dir, &res.items, Some(&allowed)).unwrap();
        assert_eq!(
            (
                first.restored,
                first.restored_items.clone(),
                first.conflicts.clone()
            ),
            (1, vec![s(&two)], vec![s(&one)])
        );
        assert!(Path::new(&res.entry_dir).exists());
        // Moved out of the way and tried again: the song already back isn't a conflict any more.
        fs::remove_file(&one).unwrap();
        let again = restore_trash_inner(&res.entry_dir, &res.items, Some(&allowed)).unwrap();
        assert_eq!(
            (
                again.restored,
                again.restored_items.clone(),
                again.conflicts.clone()
            ),
            (1, vec![s(&one)], vec![])
        );
        assert_eq!(file_size(&one), 1000);
        assert_eq!(again.verified_items, vec![s(&one), s(&two)]);
        purge_trash_inner(&res.entry_dir, Some(&allowed)).unwrap();
        assert!(!Path::new(&res.entry_dir).exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn music_deletes_stay_inside_the_music_folders() {
        let root = temp_root("music-guard");
        let music = root.join("Music");
        let song = music.join("Album/01.mp3");
        touch(&song, 1000);
        touch(&music.join("Album/notes.pdf"), 10);
        let outside = root.join("Documents/voice memo.mp3");
        touch(&outside, 1000);
        let videos = root.join("Videos");
        touch(&videos.join("Film/song.mp3"), 1000);
        let roots = [music.clone()];
        let refused = |paths: &[PathBuf]| trash_music_inner(paths, &roots).unwrap_err();

        // Outside every music folder (another library folder too), or reached through "..".
        assert!(refused(std::slice::from_ref(&outside)).contains("music folders"));
        assert!(refused(&[videos.join("Film/song.mp3")]).contains("music folders"));
        assert!(
            refused(&[music.join("Album/../../Documents/voice memo.mp3")])
                .contains("music folders")
        );
        // A song in the folder doesn't let another one outside it come along.
        assert!(refused(&[song.clone(), outside.clone()]).contains("music folders"));
        // Only songs: not a document, the music folder or a relative path.
        assert!(refused(&[music.join("Album/notes.pdf")]).contains("music folders"));
        assert!(refused(std::slice::from_ref(&music)).contains("music folders"));
        assert!(refused(&[PathBuf::from("Album/01.mp3")]).contains("music folders"));
        assert!(refused(&[]).contains("Nothing"));
        assert!(trash_music_inner(std::slice::from_ref(&song), &[]).is_err());
        assert!(outside.exists() && song.exists() && videos.join("Film/song.mp3").exists());
        // Nested music folders: the trash goes in the innermost one holding the songs.
        let inner = music.join("Album");
        assert_eq!(
            music_root_for(std::slice::from_ref(&song), &[music.clone(), inner.clone()]).unwrap(),
            inner
        );
        assert_eq!(
            music_root_for(std::slice::from_ref(&song), &[inner.clone(), music.clone()]).unwrap(),
            inner
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn moves_must_stay_inside_library_folders() {
        let root = temp_root("guard");
        let lib = root.join("Library");
        touch(&lib.join("Film/film.mkv"), 10);
        touch(&root.join("Outside/secret.txt"), 10);
        let allowed = resolve_roots(std::slice::from_ref(&lib));
        let moves = vec![
            FileMove {
                from: s(&lib.join("Film/film.mkv")),
                to: s(&lib.join("Film (2020)/Film (2020).mkv")),
            },
            FileMove {
                from: s(&root.join("Outside/secret.txt")),
                to: s(&lib.join("secret.txt")),
            },
            FileMove {
                from: s(&lib.join("Film/film.mkv")),
                to: s(&root.join("Outside/film.mkv")),
            },
            FileMove {
                from: s(&lib.join("Film/../../Outside/secret.txt")),
                to: s(&lib.join("x.txt")),
            },
            FileMove {
                from: s(&lib),
                to: s(&root.join("Moved")),
            },
            FileMove {
                from: "relative/film.mkv".into(),
                to: s(&lib.join("y.mkv")),
            },
        ];
        let (ok, rejected) = checked_moves(moves, &allowed);
        assert_eq!(ok.len(), 1);
        assert_eq!(rejected.len(), 5);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn deleting_a_version_keeps_a_partial_copy_and_its_subtitle_in_the_same_folder() {
        let root = temp_root("trash-version");
        let selected = root.join("Film/Film.mkv");
        let selected_subtitle = root.join("Film/Film.en.srt");
        let partial = root.join("Film/Film.1080p.ts");
        let partial_subtitle = root.join("Film/Film.1080p.en.srt");
        touch(&selected, BIG);
        touch(&selected_subtitle, 10);
        touch(&partial, 10);
        touch(&partial_subtitle, 10);

        let res = trash_paths(std::slice::from_ref(&selected), &root, true).unwrap();
        assert_eq!(res.items.len(), 2);
        assert!(!selected.exists() && !selected_subtitle.exists());
        assert!(partial.exists() && partial_subtitle.exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn keeps_a_shared_subtitle_when_either_version_remains() {
        let root = temp_root("shared-subtitle");
        let first = root.join("Film.mkv");
        let second = root.join("Film.mp4");
        let subtitle = root.join("Film.en.srt");
        for path in [&first, &second, &subtitle] {
            touch(path, 10);
        }

        for path in [&first, &second] {
            assert_eq!(
                plan_trash(std::slice::from_ref(path), &root, true, &[]),
                vec![path.clone()]
            );
        }
        assert!(plan_trash(&[first, second], &root, true, &[]).contains(&subtitle));
        fs::remove_dir_all(&root).unwrap();
    }
}
