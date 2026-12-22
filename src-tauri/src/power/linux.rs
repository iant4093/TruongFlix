//! Linux desktops have separate idle inhibitors for the screen and the system.
//! Keep the cookie's connection and the logind fd alive only during playback.
use dbus::{arg::OwnedFd, blocking::Connection, message::MatchRule};
use std::{sync::Mutex, time::Duration};

const SAVER: &str = "org.freedesktop.ScreenSaver";
const MANAGER: &str = "org.freedesktop.login1.Manager";
const TIMEOUT: Duration = Duration::from_millis(500);
const REASON: &str = "Playing video in TruongFlix";

#[derive(Default)]
struct Inhibitor {
    screen: Option<(Connection, u32)>,
    idle: Option<OwnedFd>,
}

static HELD: Mutex<Option<Inhibitor>> = Mutex::new(None);

fn screen() -> Option<(Connection, u32)> {
    let bus = Connection::new_session().ok()?;
    let proxy = bus.with_proxy(SAVER, "/org/freedesktop/ScreenSaver", TIMEOUT);
    let (token,): (u32,) = proxy
        .method_call(SAVER, "Inhibit", ("TruongFlix", REASON))
        .ok()?;
    Some((bus, token))
}

fn idle() -> Option<OwnedFd> {
    let bus = Connection::new_system().ok()?;
    let proxy = bus.with_proxy("org.freedesktop.login1", "/org/freedesktop/login1", TIMEOUT);
    let (fd,): (OwnedFd,) = proxy
        .method_call(MANAGER, "Inhibit", ("idle", "TruongFlix", REASON, "block"))
        .ok()?;
    Some(fd)
}

pub fn set(on: bool) -> Result<(), String> {
    let mut held = HELD.lock().map_err(|e| e.to_string())?;
    if on {
        *held = Some(Inhibitor {
            screen: screen(),
            idle: idle(),
        });
    } else if let Some(inhibitor) = held.take() {
        drop(inhibitor.idle);
        if let Some((bus, cookie)) = inhibitor.screen {
            let proxy = bus.with_proxy(SAVER, "/org/freedesktop/ScreenSaver", TIMEOUT);
            let _: Result<(), _> = proxy.method_call(SAVER, "UnInhibit", (cookie,));
        }
    }
    Ok(())
}

fn watch(system: bool) {
    let Ok(bus) = (if system {
        Connection::new_system()
    } else {
        Connection::new_session()
    }) else {
        return;
    };
    let signals = if system {
        &[(MANAGER, "PrepareForSleep", "sleep")][..]
    } else {
        &[
            (SAVER, "ActiveChanged", "lock"),
            ("org.gnome.ScreenSaver", "ActiveChanged", "lock"),
        ][..]
    };
    for &(interface, signal, reason) in signals {
        let _ = bus.add_match(
            MatchRule::new_signal(interface, signal),
            move |(active,): (bool,), _, _| {
                if active {
                    super::emit(reason);
                }
                true
            },
        );
    }
    while bus.process(Duration::from_secs(300)).is_ok() {}
}

pub fn start() {
    for system in [true, false] {
        let _ = std::thread::Builder::new()
            .name("desktop-power".into())
            .spawn(move || watch(system));
    }
}

pub fn idle_time() -> Option<Duration> {
    if let Ok(bus) = Connection::new_session() {
        let monitor = "org.gnome.Mutter.IdleMonitor";
        let proxy = bus.with_proxy(monitor, "/org/gnome/Mutter/IdleMonitor/Core", TIMEOUT);
        let ms: Result<(u64,), _> = proxy.method_call(monitor, "GetIdletime", ());
        if let Ok((ms,)) = ms {
            return Some(Duration::from_millis(ms));
        }
        let proxy = bus.with_proxy(SAVER, "/org/freedesktop/ScreenSaver", TIMEOUT);
        let seconds: Result<(u32,), _> = proxy.method_call(SAVER, "GetSessionIdleTime", ());
        if let Ok((s,)) = seconds {
            return Some(Duration::from_secs(s.into()));
        }
    }
    // XWayland cannot see input in native Wayland windows.
    if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        return None;
    }
    x11_idle()
}

fn x11_idle() -> Option<Duration> {
    use std::ffi::{c_char, c_int, c_ulong, c_void};
    #[repr(C)]
    #[derive(Default)]
    struct Info {
        window: c_ulong,
        state: c_int,
        kind: c_int,
        til_or_since: c_ulong,
        idle: c_ulong,
        mask: c_ulong,
    }
    #[link(name = "X11")]
    extern "C" {
        fn XOpenDisplay(name: *const c_char) -> *mut c_void;
        fn XDefaultRootWindow(display: *mut c_void) -> c_ulong;
        fn XCloseDisplay(display: *mut c_void) -> c_int;
    }
    #[link(name = "Xss")]
    extern "C" {
        fn XScreenSaverQueryInfo(display: *mut c_void, window: c_ulong, info: *mut Info) -> c_int;
    }
    let mut info = Info::default();
    unsafe {
        let display = XOpenDisplay(std::ptr::null());
        if display.is_null() {
            return None;
        }
        let ok = XScreenSaverQueryInfo(display, XDefaultRootWindow(display), &mut info);
        XCloseDisplay(display);
        (ok != 0).then(|| Duration::from_millis(info.idle))
    }
}

#[test]
fn x11_has_an_idle_counter_when_available() {
    if std::env::var_os("DISPLAY").is_some() && std::env::var_os("WAYLAND_DISPLAY").is_none() {
        assert!(x11_idle().is_some());
    }
}
