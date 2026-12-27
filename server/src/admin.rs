use crate::*;
use protocol::{Operation, Request};
use service::Backend;
use std::sync::atomic::Ordering;

/// Authorize and validate owner actions once for either host. Adapters only
/// receive the fields they need. In particular no PIN grant crosses into the
/// desktop shell, or into a serialized monitoring response.
pub(super) fn dispatch(host: &dyn Backend, r: &Request, viewer: &Value) -> Result {
    use Operation::*;
    require(
        viewer["role"] == "admin" && viewer["maturity"] == "all",
        403,
        "Choose the owner profile.",
    )?;
    let input = r.input();
    let mut body = match r.op {
        AdminSettings => {
            host.rate("admin-settings", 30, 60_000)?;
            administration::request(input)?
        }
        AdminStatus => {
            host.rate("server-status", 40, 60_000)?;
            json!({})
        }
        AdminScan => {
            host.rate("admin-scan", 2, 60_000)?;
            json!({})
        }
        AdminStop => {
            host.rate("admin-stop", 60, 60_000)?;
            let key = input["id"]
                .as_str()
                .filter(|v| !v.is_empty() && v.len() <= 128)
                .ok_or_else(|| Error::bad("Choose a stream."))?;
            json!({"id":key})
        }
        AdminMarkers => {
            host.rate("admin-markers", 30, 60_000)?;
            let media_id = id(&input["id"]);
            check(media_id > 0 && matches!(input["type"].as_str(), Some("episode" | "movie")))?;
            // Catch overlap, duplicate kinds and untrusted source labels before
            // opening any media. Each adapter checks the actual video duration.
            let segments =
                playback::validate_markers(&input["segments"], f64::MAX).ok_or_else(|| {
                    Error::bad("Keep each marker inside the video, with no overlaps.")
                })?;
            json!({"type": input["type"],"id":media_id,"generation":input["generation"],"segments":segments})
        }
        _ => return Err(Error::status(404)),
    };
    // The standalone adapter probes the file and reauthorizes immediately
    // before saving. The desktop adapter has its own bound viewer handle.
    if host.standalone() && r.op == AdminMarkers {
        let selector = r.selector();
        body["profile"] = selector["profile"].clone();
        body["key"] = selector["key"].clone();
    }
    let answer = host.perform(
        &Request {
            op: r.op,
            method: r.method,
            query: &json!({}),
            body: &body,
        },
        viewer,
    )?;
    match r.op {
        AdminSettings => Ok(json!(
            serde_json::from_value::<models::ServerConfiguration>(answer)?
        )),
        AdminStatus => {
            let mut status: models::ServerStatus = serde_json::from_value(answer)?;
            status.cpu = status.cpu.map(|cpu| cpu.clamp(0., 100.).round());
            for stream in &mut status.streams {
                stream.progress = stream.progress.clamp(0., 1.);
            }
            Ok(json!(status))
        }
        AdminStop | AdminScan => Ok(json!({"ok":true})),
        _ => Ok(answer),
    }
}

pub fn route(c: &Context) -> Result {
    let h = &c.h;
    match c.path.as_str() {
        "/admin/settings" => {
            let result = h.configuration.apply(&h.db, &c.input)?;
            if c.input["expected"]["paused"] == true && c.input["settings"]["paused"] == false {
                following::resume(h);
            }
            if c.input["expected"]["detectIntros"] == false
                && c.input["settings"]["detectIntros"] == true
            {
                if let Err(e) = index::enable_intros(h) {
                    eprintln!("Could not start intro analysis: {e}");
                }
            }
            Ok(result)
        }
        "/admin/status" => {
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
                "sent":h.traffic.load(Ordering::Relaxed),"videoCount":count,"scanning":h.scanning.load(Ordering::Acquire),
                "scanWarnings":h.index.warnings(),"analyzing":h.index.analyzing(),"buildVersion":crate::BUILD_VERSION,"serverUpdate":updates::available()}),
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
        "/admin/markers" => playback::markers(c),
        "/admin/scan" => {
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
