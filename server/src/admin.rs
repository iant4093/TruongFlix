use crate::*;
use std::sync::atomic::Ordering;
pub fn route(c: &Context) -> Result {
    require(
        c.p["role"] == "admin" && c.p["maturity"] == "all",
        403,
        "Choose the owner profile.",
    )?;
    let h = &c.h;
    match c.path.as_str() {
        "/admin/status" => {
            c.rate("server-status", 40, 60_000)?;
            let (used, total, cpu) = {
                let mut system = h.stats.lock();
                system.refresh_memory();
                system.refresh_cpu_usage();
                (
                    system.used_memory(),
                    system.total_memory(),
                    system.global_cpu_usage().clamp(0.0, 100.0).round() as u32,
                )
            };
            let count = h
                .index
                .files
                .read()
                .values()
                .filter(|f| f["type"] != "track" && index::allowed(f, &c.p))
                .count();
            Ok(
                json!({"streams":playback::streams(h),"cpu":cpu,"used":used,"total":total,
                "sent":h.traffic.load(Ordering::Relaxed),"videoCount":count,"scanning":h.scanning.load(Ordering::Acquire)}),
            )
        }
        "/admin/stop" => {
            let key = c.body["id"]
                .as_str()
                .filter(|v| !v.is_empty())
                .ok_or_else(|| Error::bad("Choose a stream."))?;
            require(
                playback::stop_stream(h, key),
                404,
                "Playback has already ended.",
            )?;
            Ok(json!({"ok":true}))
        }
        "/admin/markers" => {
            c.rate("admin-markers", 30, 60000)?;
            playback::markers(c)
        }
        "/admin/scan" => {
            c.rate("admin-scan", 2, 60000)?;
            if !h.scanning.load(Ordering::Acquire) {
                let h = h.clone();
                tokio::task::spawn_blocking(move || {
                    if let Err(e) = h.scan() {
                        eprintln!("Could not rescan media: {e}");
                    }
                });
            }
            Ok(json!({"ok":true}))
        }
        _ => Err(Error::status(404)),
    }
}
