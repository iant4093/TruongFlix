//! Companion videos, local optimized copies, seek previews and chapter edits.
use super::{
    current,
    encoder::{self, Encoder},
    num,
    plan::Plan,
    process, text, visible, Session, CHANGED, MISSING,
};
use crate::{
    check, digest, id, index, json, library, now, require, Context, Error, Host, Result, Value,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fs,
    path::Path,
    process::Command,
    sync::{atomic::Ordering, Arc},
    thread,
    time::Duration,
};

fn variant_id(f: &Value, height: i64) -> String {
    digest(format!(
        "optimized:{}:{}:{height}",
        id(&f["id"]),
        index::edition(f)
    ))
}
fn variants(h: &Host, p: &Value, f: &Value) -> Vec<Value> {
    let mut list = Vec::new();
    for height in [720, 480] {
        let id = variant_id(f, height);
        let file = h.storage.join("optimized").join(format!("{id}.mp4"));
        if index::current_file(&file, None) {
            list.push(json!({"id":id,"full":file,"label":format!("Optimized · {height}p"),"optimized":true}));
        }
    }
    if p["maturity"] == "all" {
        if let Some(parent) = Path::new(text(&f["full"])).parent() {
            if let Some(extras) = h.index.extras.read().get(parent) {
                list.extend_from_slice(extras);
            }
        }
    }
    list
}
fn finish(h: &Host, e: &Arc<Encoder>) {
    let mut registry = h.playback.registry.lock();
    if registry
        .optimization
        .as_ref()
        .is_some_and(|job| Arc::ptr_eq(job, e))
    {
        registry.optimization = None;
    }
}
fn optimize(c: &Context, f: &Value, height: i64) -> Result<()> {
    require(
        c.p["role"] == "admin" && matches!(height, 480 | 720),
        403,
        "Choose a supported optimized version.",
    )?;
    require(current(f), 404, MISSING)?;
    let folder = c.h.storage.join("optimized");
    fs::create_dir_all(&folder)?;
    require(
        folder.canonicalize()? == folder,
        409,
        "Invalid optimized directory.",
    )?;
    let key = variant_id(f, height);
    let destination = folder.join(format!("{key}.mp4"));
    if index::current_file(&destination, None) {
        return Ok(());
    }
    let mut file = f.clone();
    index::load_info(&c.h, &mut file)?;
    require(!file["info"].is_null(), 422, "Could not read this video.")?;
    let plan = Plan::optimized(&file, height);
    let duration = num(&file["info"]["duration"]);
    let bytes = super::plan::estimate(plan.bitrate, duration)
        .as_u64()
        .unwrap_or_else(|| file["bytes"].as_u64().unwrap_or_default());
    let space = crate::source::reserve(&c.h, bytes.saturating_add(bytes / 10))?;
    let encoder = Encoder::new(&c.h.work, &plan)?;
    c.authorize()?;
    {
        let mut registry = c.h.playback.registry.lock();
        require(
            !c.h.stopped() && registry.optimization.is_none() && registry.slots(None) < 3,
            409,
            "An encoder is busy. Try again shortly.",
        )?;
        registry.optimization = Some(Arc::clone(&encoder));
    }
    let ctx = c.clone();
    let worker = Arc::clone(&encoder);
    let result = thread::Builder::new()
        .name("optimize-video".into())
        .spawn(move || {
            let check = || {
                ctx.authorize()?;
                require(
                    !ctx.h.stopped() && visible(&ctx.h, &ctx.p, &file) && current(&file),
                    409,
                    CHANGED,
                )
            };
            if worker.start(&file, &plan, 0., 0., false, check).is_ok() {
                let mut last = std::time::Instant::now();
                while worker.status().0 == "converting" && !ctx.h.stopped() {
                    if last.elapsed() >= Duration::from_secs(1) {
                        if !space.has_room() || check().is_err() {
                            break;
                        }
                        last = std::time::Instant::now();
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                if worker.status().0 == "ready" && space.has_room() && check().is_ok() {
                    if let Err(err) =
                        super::optimized::publish(&ctx.h, &key, &worker.dir().join("video.mp4"))
                    {
                        eprintln!("Could not save optimized video: {err}");
                    }
                }
            }
            worker.stop();
            finish(&ctx.h, &worker);
        });
    if result.is_err() {
        finish(&c.h, &encoder);
        return Err(Error::status(503));
    }
    Ok(())
}

pub fn companions(c: &Context, f: &Value, height: &Value) -> Result {
    if !height.is_null() {
        optimize(c, f, height.as_i64().unwrap_or_default())?;
    }
    let target = library::target(f);
    let list = variants(&c.h, &c.p, f)
        .into_iter()
        .map(|v| {
            let mut entry = target.clone();
            entry["key"] = c.body["item"].clone();
            entry["label"] = v["label"].clone();
            entry["alternate"] = v["id"].clone();
            entry["extra"] = json!(v["optimized"] != true);
            if v["optimized"] != true {
                entry["resume"] = json!(0);
            }
            entry
        })
        .collect();
    Ok(Value::Array(list))
}

pub(super) fn source_for(c: &Context, f: &Value, alternate: Option<&str>) -> Result {
    require(current(f), 404, MISSING)?;
    let Some(alternate) = alternate else {
        let mut source = f.clone();
        index::load_info(&c.h, &mut source)?;
        return Ok(source);
    };
    let variant = variants(&c.h, &c.p, f)
        .into_iter()
        .find(|v| v["id"] == alternate)
        .filter(current)
        .ok_or_else(|| Error::new(404, "Video unavailable."))?;
    if variant["optimized"] == true {
        super::optimized::touch(&c.h, text(&variant["id"]))?;
    }
    let meta = fs::symlink_metadata(text(&variant["full"]))?;
    let mut source = json!({"full":variant["full"],"fingerprint":index::fingerprint(&meta),
        "bytes":meta.len(),"subs":[],"label":variant["label"],"extra":variant["optimized"]!=true,"partial":f["partial"]});
    source["info"] = index::probe(&source)?;
    require(!source["info"].is_null(), 422, "Could not read this video.")?;
    Ok(source)
}

pub(crate) fn validate(value: &Value, duration: f64) -> Option<Value> {
    const TOLERANCE: f64 = 0.001;
    let list = value.as_array()?;
    if !duration.is_finite() || duration <= 0. || list.len() > 3 {
        return None;
    }
    let mut entries = Vec::new();
    for item in list {
        let kind = item["kind"].as_str()?;
        let start = item["start"].as_f64()?;
        let end = item["end"].as_f64()?;
        if !matches!(kind, "intro" | "credits" | "recap")
            || entries.iter().any(|(k, _, _)| *k == kind)
            || start < -TOLERANCE
            || end > duration + TOLERANCE
        {
            return None;
        }
        entries.push((kind, start.max(0.), end.min(duration)));
    }
    entries.sort_by(|a, b| a.1.total_cmp(&b.1));
    let mut previous = 0.;
    let mut segments = Vec::new();
    for (kind, start, end) in entries {
        if start < previous - TOLERANCE {
            return None;
        }
        let start = start.max(previous);
        if start >= end {
            return None;
        }
        previous = end;
        segments.push(json!({"kind":kind,"start":start,"end":end,"source":"manual"}));
    }
    Some(Value::Array(segments))
}
pub fn markers(c: &Context) -> Result {
    let body = &c.body;
    require(c.p["role"] == "admin", 403, "Administrator required.")?;
    c.h.db.assert_generation(&body["generation"])?;
    let lib = c.library()?;
    let f = lib.file(id(&body["id"]), text(&body["type"]))?;
    let source = source_for(c, f, None)?;
    let segments = validate(&body["segments"], num(&source["info"]["duration"]))
        .ok_or_else(|| Error::bad("Use non-overlapping markers within the video duration."))?;
    c.authorize()?;
    require(
        visible(&c.h, &c.p, f) && current(f),
        409,
        "The video changed.",
    )?;
    // Saving an empty list explicitly suppresses detected chapters and audio matches.
    c.h.db.put(
        "markers",
        0,
        id(&f["id"]),
        &json!({"fingerprint":index::edition(f),"segments":segments}),
    )?;
    Ok(json!({"segments":segments}))
}

pub(super) fn preview(c: &Context, s: &Session) -> Result {
    let time = c.body["time"].as_f64().ok_or_else(|| Error::status(400))?;
    let (duration, hdr) = {
        let state = s.state.lock();
        (
            state.duration,
            state.encoder.is_some() && state.plan.as_ref().is_some_and(|p| p.tone_map),
        )
    };
    check(!s.extra && duration > 0. && time >= 0. && time <= duration)?;
    let time = (time.min((duration - 0.1).max(0.)) / 5.).floor() as i64 * 5;
    if let Some((_, jpeg)) = s.frames.lock().cache.iter().find(|(at, _)| *at == time) {
        return Ok(json!({"time":time,"jpeg":jpeg}));
    }
    require(current(&s.source), 404, MISSING)?;
    let previews = &c.h.playback.previews;
    {
        let mut frames = s.frames.lock();
        let now = now();
        require(
            frames.last.is_none_or(|last| now - last >= 150)
                && previews
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                        (n < 2).then_some(n + 1)
                    })
                    .is_ok(),
            429,
            "Too many preview requests.",
        )?;
        frames.last = Some(now);
    }
    let filter = if hdr {
        format!("{},scale=240:-2", encoder::TONE_MAP)
    } else {
        "scale=240:-2".into()
    };
    let output = process::capture_until(
        Command::new("ffmpeg")
            .args([
                "-nostdin",
                "-v",
                "error",
                "-protocol_whitelist",
                "file",
                "-ss",
            ])
            .arg(time.to_string())
            .arg("-i")
            .arg(text(&s.source["full"]))
            .args([
                "-map",
                "0:V:0",
                "-an",
                "-sn",
                "-frames:v",
                "1",
                "-vf",
                &filter,
                "-threads",
                "1",
                "-c:v",
                "mjpeg",
                "-f",
                "image2pipe",
                "pipe:1",
            ]),
        Duration::from_secs(8),
        160_000,
        || c.h.stopped() || s.cancelled.load(Ordering::Acquire),
    );
    previews.fetch_sub(1, Ordering::AcqRel);
    let bytes = output.map_err(|_| Error::status(404))?;
    require(
        s.available(&c.h) && bytes.starts_with(&[255, 216]),
        404,
        MISSING,
    )?;
    let jpeg = STANDARD.encode(&bytes);
    let mut frames = s.frames.lock();
    if frames.cache.len() >= 12 {
        frames.cache.pop_front();
    }
    frames.cache.push_back((time, jpeg.clone()));
    Ok(json!({"time":time,"jpeg":jpeg}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn edited_boundaries_are_tolerant_but_do_not_overlap() {
        let entries = json!([{"kind":"intro","start":1.9999,"end":4.0001},{"kind":"recap","start":-0.0005,"end":2.0}]);
        let checked = validate(&entries, 4.).unwrap();
        assert_eq!(checked[0]["kind"], "recap");
        assert_eq!(checked[1]["start"], 2.);
        assert_eq!(checked[1]["end"], 4.);
        assert!(validate(&json!([]), 0.).is_none());
        assert!(validate(&json!([]), 4.).is_some());
        assert!(validate(
            &json!([{"kind":"intro","start":0,"end":4},{"kind":"recap","start":3,"end":5}]),
            5.
        )
        .is_none());
    }
}
