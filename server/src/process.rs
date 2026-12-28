//! Only for helpers owned by TruongFlix. External apps opened by the user, game
//! installs and the updater must be able to outlive the main process.
use std::io;
#[cfg(any(unix, test))]
use std::process::Stdio;
use std::process::{Child, Command};

pub struct Guard {
    #[cfg(windows)]
    job: std::os::windows::io::OwnedHandle,
    #[cfg(unix)]
    watcher: Child,
}

impl Guard {
    #[cfg(windows)]
    fn new() -> io::Result<Self> {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::System::JobObjects::*;
        // A separate kill-on-close job per operation also retires descendants on
        // cancellation or a timeout, while the rest of the app keeps running.
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = std::os::windows::io::OwnedHandle::from_raw_handle(handle);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of_val(&info) as u32,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self { job })
        }
    }

    #[cfg(windows)]
    fn assign(&self, process: std::os::windows::io::RawHandle) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        if unsafe { AssignProcessToJobObject(self.job.as_raw_handle(), process) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(unix)]
    fn new() -> io::Result<Self> {
        use std::os::unix::process::CommandExt;
        // The watcher leads a private process group. Only the parent holds the
        // write end, so a force quit also delivers EOF. There is no PID lookup,
        // polling, user input in the script or window for killing a reused PID.
        let watcher = Command::new("/bin/sh")
            .args(["-c", "read -r line; kill -KILL 0"])
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        Ok(Self { watcher })
    }
}

#[cfg(unix)]
impl Drop for Guard {
    fn drop(&mut self) {
        drop(self.watcher.stdin.take());
        let _ = self.watcher.wait();
    }
}

pub fn spawn(cmd: &mut Command) -> io::Result<(Child, Guard)> {
    let guard = Guard::new()?;
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(guard.watcher.id() as i32);
    }
    let child = cmd.spawn()?;
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        if let Err(e) = guard.assign(child.as_raw_handle()) {
            let mut child = child;
            if child.try_wait()?.is_none() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
            return Ok((child, guard));
        }
    }
    Ok((child, guard))
}

pub fn spawn_async(
    cmd: &mut tokio::process::Command,
) -> io::Result<(tokio::process::Child, Guard)> {
    let guard = Guard::new()?;
    #[cfg(unix)]
    cmd.process_group(guard.watcher.id() as i32);
    let child = cmd.kill_on_drop(true).spawn()?;
    #[cfg(windows)]
    if let Some(handle) = child.raw_handle() {
        if let Err(e) = guard.assign(handle) {
            let mut child = child;
            if child.try_wait()?.is_none() {
                let _ = child.start_kill();
                return Err(e);
            }
            return Ok((child, guard));
        }
    }
    Ok((child, guard))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        net::{TcpListener, TcpStream},
        time::{Duration, Instant},
    };

    #[test]
    fn forced_quit_stops_owned_helpers() {
        const ROLE: &str = "TRUONGFLIX_JOB_TEST_ROLE";
        const ADDR: &str = "TRUONGFLIX_JOB_TEST_ADDR";
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args(["--exact", "process::tests::forced_quit_stops_owned_helpers"]);
        match std::env::var(ROLE).as_deref() {
            Ok("helper") => {
                let _stream = TcpStream::connect(std::env::var(ADDR).unwrap()).unwrap();
                std::thread::sleep(Duration::from_secs(25));
                return;
            }
            Ok("parent") => {
                let (_child, _guard) = spawn(command.env(ROLE, "helper")).unwrap();
                std::thread::sleep(Duration::from_secs(25));
                return;
            }
            _ => {}
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut parent = command
            .env(ROLE, "parent")
            .env(ADDR, listener.local_addr().unwrap().to_string())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let start = Instant::now();
        let mut socket = loop {
            if let Ok((s, _)) = listener.accept() {
                break s;
            }
            if start.elapsed() > Duration::from_secs(12) || parent.try_wait().unwrap().is_some() {
                let _ = parent.kill();
                let _ = parent.wait();
                panic!("helper did not start");
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        // No destructors run in this process. Closing its job/pipe must suffice.
        parent.kill().unwrap();
        parent.wait().unwrap();
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        match std::io::Read::read(&mut socket, &mut [0]) {
            Ok(0) => {}
            Err(e) if e.kind() == io::ErrorKind::ConnectionReset => {}
            other => panic!("helper survived the parent: {other:?}"),
        }
    }
}
