#[cfg(windows)]
mod windows;

use std::{ffi::OsString, path::PathBuf};
use truongflix_server::{Error, Result};

fn config(args: &[OsString]) -> Result<Option<PathBuf>> {
    match args {
        [] => Ok(None),
        [flag, file] if flag == "--config" && !file.is_empty() => Ok(Some(file.into())),
        _ => Err(Error::bad(
            "Usage: truongflix-server [--config settings.json]",
        )),
    }
}

fn main() {
    if let Err(e) = start() {
        eprintln!("Cannot start TruongFlix: {e}");
        std::process::exit(1);
    }
}

fn start() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    #[cfg(windows)]
    {
        windows::prepare()?;
        if args.first().is_some_and(|v| v == "--service") {
            return windows::dispatch();
        }
    }
    truongflix_server::run(config(&args)?.as_deref(), || {}, signal())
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
