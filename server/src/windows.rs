//! Windows-only host integration. Foreground and service launches share the
//! same listener, database, initial scan and shutdown path with Linux.
use std::{
    env,
    ffi::OsString,
    io,
    os::windows::io::{FromRawHandle, OwnedHandle},
    sync::mpsc,
    time::Duration,
};
use truongflix_server::{Error, Result};
use windows_service::{
    define_windows_service,
    service::{
        ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus,
        ServiceType,
    },
    service_control_handler::{self, ServiceControlHandlerResult},
    service_dispatcher,
};

const NAME: &str = "TruongFlixServer";

pub fn prepare() -> Result<()> {
    let exe = env::current_exe()?;
    let dir = exe
        .parent()
        .ok_or_else(|| Error::bad("Missing server directory."))?;
    let tools = [dir.join("ffmpeg"), dir.join("trailers")];
    let path = env::var_os("PATH").unwrap_or_default();
    let dirs = tools
        .iter()
        .filter(|p| p.is_dir())
        .cloned()
        .chain(env::split_paths(&path));
    // Before creating any threads or connecting to the service dispatcher.
    env::set_var(
        "PATH",
        env::join_paths(dirs).map_err(|_| Error::bad("Invalid server path."))?,
    );
    env::set_var("DENO_NO_UPDATE_CHECK", "1");
    // All child processes in this headless executable are server-owned.
    // A forced exit must retire FFmpeg, yt-dlp and their descendants too.
    protect_children().map_err(|_| Error::bad("Cannot supervise server media processes."))
}

fn protect_children() -> io::Result<()> {
    use windows_sys::Win32::System::{JobObjects::*, Threading::GetCurrentProcess};
    // SAFETY: CreateJobObjectW returns a new non-inheritable handle. The process
    // holds the only handle until Windows closes it at process termination.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const _,
            std::mem::size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(raw, GetCurrentProcess()) == 0
        {
            return Err(io::Error::last_os_error());
        }
        // Dropping it here would terminate this process along with its children.
        std::mem::forget(job);
    }
    Ok(())
}

define_windows_service!(service_entry, service_main);

pub fn dispatch() -> Result<()> {
    service_dispatcher::start(NAME, service_entry).map_err(|_| {
        Error::bad("Use the service installer, or start the server without --service.")
    })
}

enum Event {
    Ready,
    Stop,
    Finished(bool),
}

fn service_main(_: Vec<OsString>) {
    let _ = supervise();
}

fn supervise() -> windows_service::Result<()> {
    let (tx, events) = mpsc::channel();
    let control = tx.clone();
    let status = service_control_handler::register(NAME, move |event| {
        match event {
            ServiceControl::Stop | ServiceControl::Shutdown => {
                let _ = control.send(Event::Stop);
            }
            ServiceControl::Interrogate => {}
            _ => return ServiceControlHandlerResult::NotImplemented,
        }
        ServiceControlHandlerResult::NoError
    })?;
    let mut state = ServiceState::StartPending;
    let mut checkpoint = 0;
    let mut exit_code = ServiceExitCode::Win32(0);
    let (stop, shutdown) = tokio::sync::oneshot::channel::<()>();
    let mut stop = Some(stop);
    let mut worker = Some(move || {
        // A panicking worker is never reused. Report its failure to SCM.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let args: Vec<_> = env::args_os().skip(2).collect();
            let path =
                super::config(&args)?.ok_or_else(|| Error::bad("Missing service settings."))?;
            truongflix_server::run(
                Some(&path),
                || {
                    let _ = tx.send(Event::Ready);
                },
                async {
                    let _ = shutdown.await;
                },
            )
        }));
        let _ = tx.send(Event::Finished(matches!(result, Ok(Ok(())))));
    });
    loop {
        let pending = matches!(
            state,
            ServiceState::StartPending | ServiceState::StopPending
        );
        checkpoint = if pending { checkpoint + 1 } else { 0 };
        status.set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: state,
            controls_accepted: if state == ServiceState::Running {
                ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN
            } else {
                ServiceControlAccept::empty()
            },
            exit_code,
            checkpoint,
            wait_hint: if pending {
                Duration::from_secs(20)
            } else {
                Duration::ZERO
            },
            process_id: None,
        })?;
        if state == ServiceState::Stopped {
            return Ok(());
        }
        if let Some(start) = worker.take() {
            std::thread::spawn(start);
        }
        // Initial scans may take minutes. Send progress only while starting or stopping.
        let event = if pending {
            match events.recv_timeout(Duration::from_secs(5)) {
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                result => result.ok(),
            }
        } else {
            events.recv().ok()
        };
        match event {
            Some(Event::Ready) if stop.is_some() => state = ServiceState::Running,
            Some(Event::Ready) => {}
            Some(Event::Stop) => {
                state = ServiceState::StopPending;
                if let Some(signal) = stop.take() {
                    let _ = signal.send(());
                }
            }
            finished => {
                if stop.is_some() || !matches!(finished, Some(Event::Finished(true))) {
                    exit_code = ServiceExitCode::ServiceSpecific(1);
                }
                state = ServiceState::Stopped;
            }
        }
    }
}
