#[cfg(windows)]
mod windows;

use std::path::Path;
use truongflix_server::{Error, Result};

const USAGE: &str = "Usage: truongflix-server [--config settings.json] [--import-desktop FILE.truongflix-backup [--dry-run]]\n       truongflix-server [--config settings.json] --backup-server FILE.truongflix-server\n       truongflix-server [--config settings.json] --restore-server FILE.truongflix-server [--dry-run]\n       truongflix-server --version";

fn main() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    limit_scan_memory();
    if let Err(e) = start() {
        eprintln!("Cannot start TruongFlix: {e}");
        std::process::exit(1);
    }
}

// Each glibc arena can retain the memory from a full library rebuild.
// On small hosts, let the next worker reuse that space across scans.
#[cfg(any(test, all(target_os = "linux", target_env = "gnu")))]
fn scan_arenas(bytes: u64, tunables: &str) -> Option<i32> {
    const GIB: u64 = 1 << 30;
    if bytes == 0
        || bytes > 4 * GIB
        || tunables
            .split(':')
            .any(|v| v.starts_with("glibc.malloc.arena_"))
    {
        return None;
    }
    Some(if bytes <= 2 * GIB { 1 } else { 2 })
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn limit_scan_memory() {
    if std::env::var_os("MALLOC_ARENA_MAX").is_some()
        || std::env::var_os("MALLOC_ARENA_TEST").is_some()
    {
        return;
    }
    let mut system = sysinfo::System::new();
    system.refresh_memory();
    let total = system.total_memory();
    // sysinfo requires a successful read of /proc/meminfo before cgroup_limits.
    if total == 0 {
        return;
    }
    let bytes = system
        .cgroup_limits()
        .map_or(total, |limits| limits.total_memory);
    let tunables = std::env::var("GLIBC_TUNABLES").unwrap_or_default();
    if let Some(arenas) = scan_arenas(bytes, &tunables) {
        // SAFETY: process startup, before creating the runtime or any workers.
        unsafe { libc::mallopt(libc::M_ARENA_MAX, arenas) };
    }
}

#[test]
fn small_servers_share_scan_memory_unless_the_allocator_is_configured() {
    const GIB: u64 = 1 << 30;
    assert_eq!(scan_arenas(0, ""), None);
    assert_eq!(scan_arenas(GIB, ""), Some(1));
    assert_eq!(
        scan_arenas(2 * GIB, "glibc.malloc.trim_threshold=65536"),
        Some(1)
    );
    assert_eq!(scan_arenas(4 * GIB, ""), Some(2));
    assert_eq!(scan_arenas(8 * GIB, ""), None);
    let custom = "glibc.malloc.trim_threshold=65536:glibc.malloc.arena_max=3";
    assert_eq!(scan_arenas(GIB, custom), None);
}

#[cfg(any(windows, target_os = "macos"))]
fn bundled_tools() -> Result<()> {
    use std::env;
    let exe = env::current_exe()?;
    let dir = exe
        .parent()
        .ok_or_else(|| Error::bad("Missing server directory."))?;
    let tools = [dir.join("ffmpeg"), dir.join("trailers")];
    let path = env::var_os("PATH").unwrap_or_default();
    let dirs = tools
        .into_iter()
        .filter(|p| p.is_dir())
        .chain(env::split_paths(&path).filter(|p| !p.as_os_str().is_empty()));
    // Before creating any threads or connecting to the service dispatcher.
    env::set_var(
        "PATH",
        env::join_paths(dirs).map_err(|_| Error::bad("Invalid server path."))?,
    );
    env::set_var("DENO_NO_UPDATE_CHECK", "1");
    Ok(())
}

#[cfg(any(windows, target_os = "macos"))]
fn service_config() -> Result<std::path::PathBuf> {
    let args: Vec<_> = std::env::args_os().skip(2).collect();
    match args.as_slice() {
        [flag, file] if flag == "--config" && !file.is_empty() => Ok(file.into()),
        _ => Err(Error::bad("Missing service settings.")),
    }
}

#[cfg(target_os = "macos")]
fn launched_service() -> Result<()> {
    use std::io::Write;
    let config = service_config()?;
    let directory = config
        .parent()
        .ok_or_else(|| Error::bad("Missing service folder."))?;
    let marker = directory.join(".truongflix-service.pid");
    let mut status = tempfile::NamedTempFile::new_in(directory)?;
    writeln!(status, "{}", std::process::id())?;
    let mut announced = false;
    // Opening the port alone does not mean the initial scan has finished.
    // Only acknowledge a successful launch of this instance to the installer.
    let result = truongflix_server::run(
        Some(&config),
        || {
            announced = status.persist(&marker).is_ok();
        },
        signal(),
    );
    if announced {
        let _ = std::fs::remove_file(marker);
    }
    result
}

fn start() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() == 1 && args[0] == "--version" {
        println!("TruongFlix Server {}", truongflix_server::BUILD_VERSION);
        return Ok(());
    }
    if args.len() == 1 && (args[0] == "--help" || args[0] == "-h") {
        println!("{USAGE}");
        return Ok(());
    }
    #[cfg(any(windows, target_os = "macos"))]
    bundled_tools()?;
    #[cfg(target_os = "macos")]
    if args.first().is_some_and(|v| v == "--service") {
        return launched_service();
    }
    #[cfg(windows)]
    {
        windows::prepare()?;
        if args.first().is_some_and(|v| v == "--service") {
            return windows::dispatch();
        }
    }
    let mut config = None;
    let mut backup = None;
    let mut server_mode = None;
    let mut preview = false;
    let mut args = args.iter();
    while let Some(flag) = args.next() {
        if flag == "--dry-run" && !preview {
            preview = true;
            continue;
        }
        let slot = if flag == "--config" && config.is_none() {
            &mut config
        } else if (flag == "--backup-server" || flag == "--restore-server") && backup.is_none() {
            server_mode = Some(flag == "--restore-server");
            &mut backup
        } else if flag == "--import-desktop" && backup.is_none() {
            &mut backup
        } else {
            return Err(Error::bad(USAGE));
        };
        *slot = Some(Path::new(
            args.next()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| Error::bad(USAGE))?,
        ));
    }
    if let (Some(file), Some(restore)) = (backup, server_mode) {
        println!(
            "{}",
            truongflix_server::server_backup(config, file, restore, preview)?
        );
        return Ok(());
    }
    if let Some(file) = backup {
        println!(
            "{}",
            truongflix_server::import_desktop(config, file, preview)?
        );
        return Ok(());
    }
    if preview {
        return Err(Error::bad(USAGE));
    }
    truongflix_server::run(config, || {}, signal())
}

async fn signal() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("signal handler");
        tokio::select! {_=tokio::signal::ctrl_c()=>{},_=term.recv()=>{}}
    }
    #[cfg(windows)]
    {
        use tokio::signal::windows::{ctrl_break, ctrl_close, ctrl_shutdown};
        if let (Ok(mut end), Ok(mut close), Ok(mut shutdown)) =
            (ctrl_break(), ctrl_close(), ctrl_shutdown())
        {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {},
                _ = end.recv() => {},
                _ = close.recv() => {},
                _ = shutdown.recv() => {},
            }
            return;
        }
        let _ = tokio::signal::ctrl_c().await;
    }
    #[cfg(not(any(unix, windows)))]
    let _ = tokio::signal::ctrl_c().await;
}
