//! Small bounded captures for ffprobe, frame previews and audio analysis.
use std::{
    io::{self, Read},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

pub(crate) fn spawn(command: &mut Command) -> io::Result<(Child, crate::process::Guard)> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    crate::process::spawn(
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
    )
}

pub fn capture(command: &mut Command, timeout: Duration, max_bytes: usize) -> io::Result<Vec<u8>> {
    capture_until(command, timeout, max_bytes, || false)
}

pub fn capture_until(
    command: &mut Command,
    timeout: Duration,
    max_bytes: usize,
    cancelled: impl Fn() -> bool,
) -> io::Result<Vec<u8>> {
    let start = Instant::now();
    let check = || {
        if cancelled() {
            Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "Media request cancelled",
            ))
        } else if start.elapsed() >= timeout {
            Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Media process timed out",
            ))
        } else {
            Ok(())
        }
    };
    check()?;
    let (mut child, _guard) = spawn(command)?;
    let output = child.stdout.take().expect("stdout is piped");
    let (tx, rx) = mpsc::sync_channel(1);
    let result = (|| {
        // Drain in parallel to avoid blocking on the OS pipe limit. Never wait
        // for a stalled decoder to close stdout before enforcing the timeout.
        thread::Builder::new()
            .name("media-output".into())
            .spawn(move || {
                let mut buf = Vec::new();
                let result = output
                    .take(max_bytes.saturating_add(1) as u64)
                    .read_to_end(&mut buf)
                    .map(|_| buf);
                let _ = tx.send(result);
            })?;
        let data = loop {
            check()?;
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(data) => break data?,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(_) => return Err(io::Error::other("Media output unavailable")),
            }
        };
        if data.len() > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Media output over limit",
            ));
        }
        loop {
            check()?;
            if let Some(status) = child.try_wait()? {
                return if status.success() {
                    Ok(data)
                } else {
                    Err(io::Error::other("Media process failed"))
                };
            }
            thread::sleep(Duration::from_millis(2));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_capture_can_stop_a_child_before_it_writes() {
        let executable = std::env::current_exe().unwrap();
        let data = capture(
            Command::new(&executable).arg("--list"),
            Duration::from_secs(10),
            1024 * 1024,
        )
        .unwrap();
        assert!(!data.is_empty());
        let err = capture(
            Command::new(&executable).arg("--list"),
            Duration::from_secs(10),
            1,
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        let checks = std::cell::Cell::new(0u32);
        let err = capture_until(
            Command::new(&executable).arg("--list"),
            Duration::from_secs(10),
            1024 * 1024,
            || {
                checks.set(checks.get() + 1);
                checks.get() > 1
            },
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::Interrupted);
    }
}
