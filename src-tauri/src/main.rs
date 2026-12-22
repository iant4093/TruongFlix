// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "linux")]
    {
        use std::env;
        // GTK's X11 texture-from-pixmap path can leave the WebView black after
        // removing a GLArea on Zink. Change only the window upload path for
        // that driver, before GTK or worker threads start. Keep GL video.
        let x11 = env::var("GDK_BACKEND")
            .map(|backend| backend == "x11")
            .unwrap_or_else(|_| env::var_os("WAYLAND_DISPLAY").is_none());
        let zink = ["MESA_LOADER_DRIVER_OVERRIDE", "GALLIUM_DRIVER"]
            .iter()
            .any(|key| env::var(key).as_deref() == Ok("zink"));
        if x11 && zink && env::var_os("GDK_GL").is_none() {
            env::set_var("GDK_GL", "software-draw-surface");
        }
    }
    truongflix_lib::run()
}
