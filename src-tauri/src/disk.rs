use std::io;
use std::path::Path;

/// Only report capacity for an existing library destination. An offline mount
/// must not accidentally display the capacity of its parent volume.
#[tauri::command]
pub async fn download_free_bytes(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    path: String,
) -> Option<u64> {
    if window.label() != "main" {
        return None;
    }
    let folder = crate::files::dir_path(&path);
    if !crate::backup::library_folders(&app).await.contains(&folder) {
        return None;
    }
    crate::scanner::check_files(
        vec![folder.to_string_lossy().into_owned()],
        || None,
        |p| {
            if p.is_dir() {
                available_on(p).ok()
            } else {
                None
            }
        },
    )
    .await
    .pop()
    .flatten()
}

#[tauri::command]
pub async fn stream_free_bytes(window: tauri::WebviewWindow) -> Option<u64> {
    if window.label() != "main" {
        return None;
    }
    let folder = crate::torrent::running_manager()?.stream_cache_root().await;
    tauri::async_runtime::spawn_blocking(move || available(&folder).ok())
        .await
        .ok()
        .flatten()
}

pub fn available(path: &Path) -> io::Result<u64> {
    let folder = path
        .ancestors()
        .find(|p| p.is_dir())
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "No available parent folder"))?;
    available_on(folder)
}

#[cfg(unix)]
fn available_on(folder: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let folder = std::ffi::CString::new(folder.as_os_str().as_bytes())?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    if unsafe { libc::statvfs(folder.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let stats = unsafe { stats.assume_init() };
    // statvfs reports block counts using different integer widths on macOS and Linux.
    fn available_bytes(blocks: impl Into<u64>, size: impl Into<u64>) -> u64 {
        blocks.into().saturating_mul(size.into())
    }
    Ok(available_bytes(stats.f_bavail, stats.f_frsize))
}

#[cfg(windows)]
fn available_on(folder: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let folder: Vec<u16> = folder.as_os_str().encode_wide().chain([0]).collect();
    let mut bytes = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            folder.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(bytes)
    }
}
