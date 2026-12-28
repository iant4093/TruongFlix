//! Games (Windows only): browse a user-configured repack source, install repacks with their wizard
//! hidden, verify, launch and uninstall them.

mod automation;
mod guard;
pub mod helper;
mod installer;
mod launch;
mod mute;
mod source;
mod store;
mod verify;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use guard::Protected;
use helper::{HelperEvent, HelperJob, InstallJob, JobKind, JobResult, UninstallJob};

fn cache_dir(app: &AppHandle, sub: &str) -> Result<PathBuf, String> {
    let dir = crate::storage::paths(app).cache.join(sub);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn safe_job_id(job_id: &str) -> Result<&str, String> {
    if job_id.is_empty()
        || job_id.len() > 64
        || !job_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Invalid job id".into());
    }
    Ok(job_id)
}

fn job_files(app: &AppHandle, job_id: &str) -> Result<(PathBuf, PathBuf), String> {
    let dir = cache_dir(app, "game-jobs")?;
    let id = safe_job_id(job_id)?;
    Ok((
        dir.join(format!("{id}.jsonl")),
        dir.join(format!("{id}.cancel")),
    ))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct JobEvent {
    job_id: String,
    event: HelperEvent,
}

static INSTALLER_QUEUE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn run_helper(app: AppHandle, job_id: String, job: JobKind) -> Result<JobResult, String> {
    let (progress_file, cancel_file) = job_files(&app, &job_id)?;
    let notify = |event| {
        let _ = app.emit(
            "games-job",
            JobEvent {
                job_id: job_id.clone(),
                event,
            },
        );
    };
    let _turn = match INSTALLER_QUEUE.try_lock() {
        Ok(turn) => turn,
        Err(_) => {
            notify(HelperEvent::Progress {
                percent: 0.0,
                status: "Waiting for another Windows installer…".into(),
            });
            INSTALLER_QUEUE.lock().await
        }
    };
    if cancel_file.is_file() {
        let result = JobResult {
            cancelled: true,
            not_started: true,
            ..JobResult::default()
        };
        notify(HelperEvent::Done {
            result: result.clone(),
        });
        return Ok(result);
    }
    notify(HelperEvent::Progress {
        percent: 0.0,
        status: "Waiting for Windows permission…".into(),
    });
    let helper_job = HelperJob {
        job,
        progress_file,
        cancel_file,
        parent: helper::ProcessIdentity::current(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        helper::run_elevated(&helper_job, |event| {
            let _ = app.emit(
                "games-job",
                JobEvent {
                    job_id: job_id.clone(),
                    event,
                },
            );
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn games_previous_job(
    app: AppHandle,
    job_id: String,
) -> Result<Option<JobResult>, String> {
    let (progress, _) = job_files(&app, &job_id)?;
    blocking(move || {
        helper::wait_until_idle(progress.parent().ok_or("Missing installer job folder")?)?;
        Ok(helper::previous_result(&progress))
    })
    .await?
}

#[tauri::command]
pub async fn games_forget_job(app: AppHandle, job_id: String) -> Result<(), String> {
    let (progress, cancel) = job_files(&app, &job_id)?;
    for path in [progress.with_extension("log"), progress, cancel] {
        let _ = tokio::fs::remove_file(path).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn games_source_get(
    origin: String,
    path: String,
) -> Result<source::SourceResponse, String> {
    source::get(&origin, &path).await
}

#[tauri::command]
pub async fn games_cache_image(app: AppHandle, url: String) -> Result<String, String> {
    source::cache_image(cache_dir(&app, "game-images")?, &url).await
}

#[tauri::command]
pub async fn games_inspect_installer(
    app: AppHandle,
    game_id: i64,
) -> Result<installer::InstallerInfo, String> {
    let game = load_installer(&app, game_id).await?;
    let roots = download_roots(&app, &game).await?;
    blocking(move || {
        let (setup, _, digest) = pinned_setup(game, &roots)?;
        let _file = helper::open_verified_installer(&setup, &digest)?;
        installer::read(&setup)
    })
    .await?
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())
}

async fn download_root(app: &AppHandle) -> Result<String, String> {
    store::setting(app, "games_download_dir")
        .await?
        .ok_or_else(|| "Choose a folder for game downloads in Settings › Games.".to_string())
}

/// Download folders a game's files may be in: the current setting, and the folder its torrent was
/// downloaded to (picking another folder for one download changes the setting, which used to
/// strand every earlier download: "the installer is missing", and it couldn't be deleted either).
async fn download_roots(app: &AppHandle, game: &store::GameRecord) -> Result<Vec<String>, String> {
    let mut roots = Vec::new();
    let setting = download_root(app).await;
    if let Ok(root) = &setting {
        roots.push(root.clone());
    }
    if let Some(hash) = &game.info_hash {
        if let Some(saved) = store::torrent_save_path(app, hash).await? {
            if let Some(parent) = Path::new(&saved).parent() {
                roots.push(parent.to_string_lossy().into_owned());
            }
        }
    }
    if roots.is_empty() {
        return Err(setting.err().unwrap_or_default());
    }
    Ok(roots)
}

/// The first of `roots` (a valid games download folder) that holds `path`.
fn root_holding(roots: &[String], path: &Path, protected: &Protected) -> Option<PathBuf> {
    roots.iter().find_map(|r| {
        let root = guard::download_root(Path::new(r), protected).ok()?;
        guard::existing_inside(path, &root).ok().map(|_| root)
    })
}

#[tauri::command]
pub async fn games_pin_installer(app: AppHandle, info_hash: String) -> Result<String, String> {
    let hash = info_hash.to_ascii_lowercase();
    if let Some(dir) = store::pinned_installer_dir(&app, &hash).await? {
        store::retain_installer_location(&app, &hash).await?;
        return Ok(dir);
    }
    let status = crate::torrent::completed_download_files(&hash).await?;
    let (dir, name, digest) = blocking(move || {
        let root = PathBuf::from(status.output_folder);
        let setup = installer::select_setup(
            status
                .files
                .into_iter()
                .filter(|file| file.included && file.downloaded_bytes == file.size && file.size > 0)
                .map(|file| PathBuf::from(file.full_path)),
        )
        .ok_or("This torrent has no complete, selected setup executable.")?;
        let root = std::fs::canonicalize(&root).map_err(|e| e.to_string())?;
        let resolved = guard::existing_inside(&setup, &root)?;
        if !guard::same(&setup, &resolved) {
            return Err("The installer must be the exact file downloaded by the torrent.".into());
        }
        let (_, digest) = helper::installer_fingerprint(&resolved)?;
        let dir = setup
            .parent()
            .ok_or("The installer folder is missing.")?
            .to_string_lossy()
            .into_owned();
        let name = setup
            .file_name()
            .ok_or("The installer filename is missing.")?
            .to_string_lossy()
            .into_owned();
        Ok::<_, String>((dir, name, digest))
    })
    .await??;
    store::pin_installer(&app, &hash, &dir, &name, &digest).await?;
    store::retain_installer_location(&app, &hash).await?;
    Ok(dir)
}

async fn load_installer(app: &AppHandle, game_id: i64) -> Result<store::GameRecord, String> {
    let game = store::game(app, game_id).await?;
    if game.installer_file.is_some() && game.installer_digest.is_some() {
        return Ok(game);
    }
    let hash = game
        .info_hash
        .ok_or("Download this game's installer again before installing.")?;
    games_pin_installer(app.clone(), hash).await?;
    store::game(app, game_id).await
}

fn pinned_setup(
    game: store::GameRecord,
    roots: &[String],
) -> Result<(PathBuf, PathBuf, String), String> {
    let missing = "Download this game's installer again before installing.";
    let dir = game.installer_dir.ok_or(missing)?;
    let file = game.installer_file.ok_or(missing)?;
    let digest = game.installer_digest.ok_or(missing)?;
    let filename = Path::new(&file);
    if filename.file_name() != Some(filename.as_os_str()) {
        return Err(missing.into());
    }
    let setup = Path::new(&dir).join(filename);
    let root = root_holding(roots, &setup, &Protected::system()).ok_or(missing)?;
    let resolved = guard::existing_inside(&setup, &root)?;
    if !guard::same(&resolved, &setup) {
        return Err(missing.into());
    }
    Ok((resolved, root, digest))
}

/// The install dialog's choices. Everything else comes from the library and the installer.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallRequest {
    install_dir: PathBuf,
    language: Option<String>,
    components: Option<Vec<String>>,
    tasks: Option<Vec<String>>,
    no_icons: bool,
    limit_ram: Option<bool>,
    remove_shortcuts: Vec<PathBuf>,
    /// Indices into the installer's after-install (`[Run]`) entries.
    post_actions: Vec<usize>,
}

#[tauri::command]
pub async fn games_install(
    app: AppHandle,
    job_id: String,
    game_id: i64,
    job: InstallRequest,
) -> Result<JobResult, String> {
    safe_job_id(&job_id)?;
    let game = load_installer(&app, game_id).await?;
    let roots = download_roots(&app, &game).await?;
    let package = match &game.info_hash {
        Some(hash) => store::torrent_save_path(&app, hash).await?,
        None => None,
    };
    let job = blocking(move || {
        let (setup_exe, root, setup_digest) = pinned_setup(game, &roots)?;
        let package_dir = package
            .map(PathBuf::from)
            .or_else(|| setup_exe.parent().map(Path::to_path_buf))
            .ok_or("The installer folder is missing.")?;
        let job = InstallJob {
            setup_exe,
            package_dir,
            setup_digest,
            download_root: root,
            install_dir: job.install_dir,
            language: job.language,
            components: job.components,
            tasks: job.tasks,
            no_icons: job.no_icons,
            limit_ram: job.limit_ram,
            remove_shortcuts: job.remove_shortcuts,
            post_actions: job.post_actions,
        };
        helper::check_install(&job, &Protected::system(), &guard::shortcut_roots())?;
        Ok::<_, String>(job)
    })
    .await??;
    run_helper(app, job_id, JobKind::Install(Box::new(job))).await
}

#[tauri::command]
pub async fn games_uninstall(
    app: AppHandle,
    job_id: String,
    game_id: i64,
) -> Result<JobResult, String> {
    safe_job_id(&job_id)?;
    let game = store::game(&app, game_id).await?;
    let Some(dir) = game.install_dir else {
        return Ok(JobResult {
            ok: true,
            ..JobResult::default()
        });
    };
    let cleanup = game.status == "uninstall_cleanup";
    let other_installs = store::install_dirs(&app, Some(game_id)).await?;
    let install_dir = blocking(move || {
        let target = Path::new(&dir);
        match target.symlink_metadata() {
            Ok(_) => {
                let dir = guard::install_dir(target, &Protected::system())?;
                if other_installs.iter().map(Path::new).any(|other| {
                    guard::overlaps(
                        &dir,
                        &guard::resolve(other).unwrap_or_else(|_| other.to_path_buf()),
                    )
                }) {
                    return Err(
                        "Another game shares this folder. Use Windows Settings to uninstall it."
                            .into(),
                    );
                }
                if !cleanup {
                    guard::uninstall_target(&dir, &Protected::system())?;
                }
                Ok(Some(dir))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if target.ancestors().last().is_some_and(Path::is_dir) {
                    Ok(None)
                } else {
                    Err("The game's drive or network share isn’t available.".into())
                }
            }
            Err(error) => Err(format!("Couldn’t reach the game folder: {error}")),
        }
    })
    .await??;
    match install_dir {
        Some(install_dir) => {
            let job = UninstallJob { install_dir };
            run_helper(
                app,
                job_id,
                if cleanup {
                    JobKind::Cleanup(job)
                } else {
                    JobKind::Uninstall(job)
                },
            )
            .await
        }
        None => Ok(JobResult {
            ok: true,
            ..JobResult::default()
        }),
    }
}

#[tauri::command]
pub fn games_cancel(app: AppHandle, job_id: String) -> Result<(), String> {
    let (_, cancel_file) = job_files(&app, &job_id)?;
    std::fs::write(cancel_file, b"cancel").map_err(|e| e.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifyEvent {
    job_id: String,
    progress: verify::VerifyProgress,
}

#[tauri::command]
pub async fn games_verify(
    app: AppHandle,
    job_id: String,
    install_dir: String,
) -> Result<verify::VerifyResult, String> {
    blocking(move || {
        verify::verify(Path::new(&install_dir), |progress| {
            let _ = app.emit(
                "games-verify",
                VerifyEvent {
                    job_id: job_id.clone(),
                    progress: progress.clone(),
                },
            );
        })
    })
    .await?
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionEvent {
    game_id: String,
    seconds: u64,
    error: Option<String>,
}

/// Starts the program recorded for the game, which must be inside its install folder.
#[tauri::command]
pub async fn games_launch(app: AppHandle, game_id: i64) -> Result<(), String> {
    let game = store::game(&app, game_id).await?;
    let missing = "The game's program file is missing. Choose it again in the game's settings.";
    let (Some(exe), Some(dir)) = (game.exe_path, game.install_dir) else {
        return Err(missing.into());
    };
    let (exe, dir) = blocking(move || {
        let dir = guard::plain(&std::fs::canonicalize(&dir).map_err(|_| missing)?);
        let exe = guard::plain(&std::fs::canonicalize(&exe).map_err(|_| missing)?);
        let is_exe = exe
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
        if !exe.is_file()
            || !is_exe
            || !guard::strictly_inside(&exe, &dir)
            || Protected::system().covers(&dir)
        {
            return Err(missing.to_string());
        }
        Ok((exe, dir))
    })
    .await??;
    std::thread::spawn(move || {
        let game_id = game_id.to_string();
        let event = match launch::launch_and_wait(&exe, &dir) {
            Ok(played) => SessionEvent {
                game_id,
                seconds: played.as_secs(),
                error: None,
            },
            Err(e) => SessionEvent {
                game_id,
                seconds: 0,
                error: Some(e),
            },
        };
        let _ = app.emit("games-session", event);
    });
    Ok(())
}

#[tauri::command]
pub async fn games_is_running(install_dir: String) -> bool {
    blocking(move || launch::is_running(Path::new(&install_dir)))
        .await
        .unwrap_or(false)
}

/// For each install folder, when the game running from it started (ms since 1970), or null:
/// how play started outside TruongFlix (shortcuts, the game's own launcher) is noticed and timed.
#[tauri::command]
pub async fn games_running_since(dirs: Vec<String>) -> Result<Vec<Option<u64>>, String> {
    if dirs.len() > 2_000 {
        return Err("Too many folders".into());
    }
    let dirs: Vec<PathBuf> = dirs.into_iter().map(PathBuf::from).collect();
    blocking(move || launch::running_since(&dirs)).await
}

#[tauri::command]
pub async fn games_find_executables(install_dir: String) -> Vec<launch::ExeCandidate> {
    blocking(move || launch::find_executables(Path::new(&install_dir)))
        .await
        .unwrap_or_default()
}

/// Free space on the drive that would hold `path` (it may not exist yet).
#[tauri::command]
pub async fn games_disk_free(path: String) -> Result<u64, String> {
    blocking(move || crate::disk::available(Path::new(&path)).map_err(|error| error.to_string()))
        .await?
}

#[tauri::command]
pub async fn games_folder_size(dir: String) -> u64 {
    blocking(move || {
        walkdir::WalkDir::new(dir)
            .into_iter()
            .filter_map(|e| e.ok())
            .filter_map(|e| e.metadata().ok())
            .filter(|m| m.is_file())
            .map(|m| m.len())
            .sum()
    })
    .await
    .unwrap_or(0)
}

/// Deletes a game's downloaded installer: the folder its torrent was saved to (or the installer
/// folder), which must be strictly inside the games download folder.
#[tauri::command]
pub async fn games_delete_folder(app: AppHandle, game_id: i64) -> Result<(), String> {
    let game = store::game(&app, game_id).await?;
    let saved = match &game.info_hash {
        Some(hash) => store::torrent_save_path(&app, hash).await?,
        None => None,
    };
    let roots = download_roots(&app, &game).await?;
    let Some(target) = saved.or(game.installer_dir) else {
        return Ok(());
    };
    let installs = store::install_dirs(&app, None).await?;
    let dir = blocking(move || {
        let target = Path::new(&target);
        match target.symlink_metadata() {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let reachable = roots.iter().map(Path::new).any(|root| {
                    guard::strictly_inside(target, root) && root.is_dir()
                });
                if reachable {
                    return Ok(None);
                }
                return Err("The games download drive or network folder isn’t available.".into());
            }
            Err(error) => return Err(format!("Couldn’t reach the installer folder: {error}")),
        }
        let refused = "Only installers inside the games download folder can be deleted.";
        let protected = Protected::system();
        let root = root_holding(&roots, target, &protected).ok_or(refused)?;
        let dir = guard::existing_inside(target, &root).map_err(|_| refused)?;
        if !dir.is_dir() || protected.covers(&dir) {
            return Err(refused.to_string());
        }
        if installs.iter().map(Path::new).any(|install| {
            guard::overlaps(&dir, &guard::resolve(install).unwrap_or_else(|_| install.to_path_buf()))
        }) {
            return Err("The installer folder overlaps an installed game. Move the game before deleting the installer.".into());
        }
        Ok(Some(dir))
    })
    .await??;
    match dir {
        Some(dir) => tokio::fs::remove_dir_all(&dir)
            .await
            .map_err(|e| format!("Couldn't delete '{}': {e}", dir.display())),
        None => Ok(()),
    }
}

/// Installed memory, used to pre-tick a repack's "limit installer to 2 GB of RAM" option on PCs
/// with 8 GB or less (WebView2 caps `navigator.deviceMemory` at 8).
#[tauri::command]
pub fn games_total_memory_gb() -> f64 {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return 16.0;
    }
    status.ullTotalPhys as f64 / (1024.0 * 1024.0 * 1024.0)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownFolders {
    common_desktop: String,
    user_desktop: String,
    common_programs: String,
    user_programs: String,
}

/// Folders behind Inno's shortcut constants, used to find shortcuts the installer creates.
#[tauri::command]
pub fn games_known_folders() -> KnownFolders {
    use guard::known_folder;
    use windows_sys::Win32::UI::Shell::{
        FOLDERID_CommonPrograms, FOLDERID_Desktop, FOLDERID_Programs, FOLDERID_PublicDesktop,
    };
    KnownFolders {
        common_desktop: known_folder(&FOLDERID_PublicDesktop),
        user_desktop: known_folder(&FOLDERID_Desktop),
        common_programs: known_folder(&FOLDERID_CommonPrograms),
        user_programs: known_folder(&FOLDERID_Programs),
    }
}
