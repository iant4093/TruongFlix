//! Trailer URLs are short-lived, profile-scoped grants. Provider signatures
//! and viewer headers must never cross the relay in either direction.
use crate::{
    catalog::{list, text, Pending},
    *,
};
use parking_lot::Mutex;
use std::{
    collections::VecDeque,
    path::Path,
    process::Command,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Trailers {
    sessions: Mutex<VecDeque<Grant>>,
    cache: Mutex<VecDeque<(String, i64, Value)>>,
    pending: Pending,
}
#[derive(Clone)]
struct Grant {
    token: String,
    session: String,
    profile: i64,
    until: i64,
    source: Value,
}

pub fn revoke(h: &Host, session: Option<&str>, profile: Option<i64>) {
    h.catalog
        .trailers
        .sessions
        .lock()
        .retain(|s| Some(s.session.as_str()) != session && Some(s.profile) != profile);
}
pub fn sweep(h: &Host) {
    let t = &h.catalog.trailers;
    t.sessions.lock().retain(|s| s.until > now());
    t.cache.lock().retain(|(_, until, _)| *until > now());
}
pub fn close(h: &Host) {
    h.catalog.trailers.sessions.lock().clear();
    h.catalog.trailers.cache.lock().clear();
}

fn resolve(h: &Host, key: &str, progressive: bool, timeout: Duration) -> Result {
    check(
        key.len() == 11
            && key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
    )?;
    if let Some(data) = h.resolve_trailer(key, progressive)? {
        return Ok(data);
    }
    let combined = "b[ext=mp4][vcodec^=avc1.][acodec=mp4a.40.2][height<=1080][protocol=https]";
    let split = "bv[ext=mp4][vcodec^=avc1.][height<=1080][protocol=https]+ba[ext=m4a][acodec=mp4a.40.2][protocol=https]";
    let format = if progressive {
        combined.to_string()
    } else {
        format!("{split}/{combined}")
    };
    let output = playback::process::capture_until(
        Command::new("yt-dlp").args([
            "--ignore-config",
            "--no-plugin-dirs",
            "--no-playlist",
            "--no-warnings",
            "--no-progress",
            "--no-cache-dir",
            "--socket-timeout",
            "6",
            "--retries",
            "1",
            "--extractor-retries",
            "1",
            "--skip-download",
            "--check-formats",
            "--dump-single-json",
            "--no-js-runtimes",
            "--js-runtimes",
            "deno",
            "--format",
            &format,
            &format!("https://www.youtube.com/watch?v={key}"),
        ]),
        timeout.min(Duration::from_secs(15)),
        8 * 1024 * 1024,
        || h.stopped(),
    )?;
    Ok(serde_json::from_slice(&output)?)
}

fn safe(v: &Value) -> bool {
    url::Url::parse(text(v)).is_ok_and(|u| {
        u.scheme() == "https"
            && u.port().is_none()
            && u.username().is_empty()
            && u.password().is_none()
            && u.host_str()
                .is_some_and(|s| s.ends_with(".googlevideo.com"))
    })
}

fn tracks(data: &Value, progressive: bool) -> Option<Value> {
    let formats = data["requested_formats"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(data));
    let video = formats.iter().find(|v| {
        let codec = text(&v["vcodec"]);
        safe(&v["url"])
            && v["ext"] == "mp4"
            && (1..=1080).contains(&id(&v["height"]))
            && codec.len() == 11
            && codec
                .get(..5)
                .is_some_and(|s| s.eq_ignore_ascii_case("avc1."))
            && codec.as_bytes()[5..].iter().all(|c| c.is_ascii_hexdigit())
    })?;
    if video["acodec"] == "mp4a.40.2" {
        return Some(json!({"video":video["url"]}));
    }
    if progressive || video["acodec"] != "none" {
        return None;
    }
    let audio = formats
        .iter()
        .find(|v| safe(&v["url"]) && v["ext"] == "m4a" && v["acodec"] == "mp4a.40.2")?;
    Some(
        json!({"video":video["url"],"audio":audio["url"],"videoCodec":video["vcodec"],"audioCodec":audio["acodec"]}),
    )
}

fn online(h: &Host, kind: &str, tmdb: i64, progressive: bool, refresh: bool) -> Result {
    let key = format!("{kind}/{tmdb}/{progressive}");
    let trailers = &h.catalog.trailers;
    if !refresh {
        if let Some((_, _, source)) = trailers
            .cache
            .lock()
            .iter()
            .find(|(k, until, _)| k == &key && *until > now())
        {
            return Ok(source.clone());
        }
    }
    trailers.pending.run(
        &key,
        2,
        "Another trailer is loading. Try again in a moment.",
        || {
            let candidates = metadata::trailer_candidates(h, kind, tmdb)?;
            let end = Instant::now() + Duration::from_millis(22_500);
            let mut source = Value::Null;
            for candidate in list(&candidates).iter().take(2) {
                if h.stopped() || Instant::now() >= end {
                    break;
                }
                if let Ok(data) = resolve(
                    h,
                    text(candidate),
                    progressive,
                    end.saturating_duration_since(Instant::now()),
                ) {
                    if let Some(value) = tracks(&data, progressive) {
                        source = value;
                        break;
                    }
                }
            }
            if !h.stopped() {
                let mut cache = trailers.cache.lock();
                cache.retain(|(k, _, _)| k != &key);
                if cache.len() >= 32 {
                    cache.pop_front();
                }
                cache.push_back((
                    key.clone(),
                    now() + if source.is_null() { 60_000 } else { 900_000 },
                    source.clone(),
                ));
            }
            Ok(source)
        },
    )
}

fn local_clip(h: &Host, local: &Value) -> Option<Value> {
    let folder = Path::new(crate::library::current(local)["full"].as_str()?).parent()?;
    let extras = h.index.extras.read();
    let clip = extras.get(folder)?.iter().find(|f| {
        let path = Path::new(text(&f["full"]));
        path.extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
            && [path.file_name(), path.parent().and_then(Path::file_name)]
                .into_iter()
                .flatten()
                .any(|s| s.to_string_lossy().to_lowercase().contains("trailer"))
    })?;
    Some(json!({"full":clip["full"]}))
}

pub fn grant(c: &Context, kind: &str, tmdb: i64, local: &Value) -> Result {
    c.rate("catalog-trailer", 18, 60_000)?;
    let h = &c.h;
    let source = if let Some(clip) = local_clip(h, local) {
        clip
    } else if metadata::enabled(h) {
        online(
            h,
            kind,
            tmdb,
            c.body["progressive"] == true,
            c.body["refresh"] == true,
        )?
    } else {
        Value::Null
    };
    c.authorize()?;
    require(!source.is_null(), 404, "Trailer unavailable.")?;
    let token = random();
    let mut response = json!({"videoUrl":format!("/trailer/{token}/video"),
        "audioUrl":source["audio"].as_str().map(|_|format!("/trailer/{token}/audio"))});
    for codec in ["videoCodec", "audioCodec"] {
        if let Some(value) = source.get(codec) {
            response[codec] = value.clone();
        }
    }
    let mut sessions = h.catalog.trailers.sessions.lock();
    if sessions.len() >= 32 {
        sessions.pop_front();
    }
    sessions.push_back(Grant {
        token,
        source,
        session: c.session.clone(),
        profile: c.profile(),
        until: now() + 1_800_000,
    });
    Ok(response)
}

fn valid_range(s: &str) -> bool {
    let Some((start, end)) = s.strip_prefix("bytes=").and_then(|r| r.split_once('-')) else {
        return false;
    };
    !(start.is_empty() && end.is_empty())
        && start.bytes().chain(end.bytes()).all(|b| b.is_ascii_digit())
}

pub fn open(h: &Host, path: &str) -> bool {
    let Some((token, _)) = path
        .strip_prefix("/trailer/")
        .and_then(|p| p.split_once('/'))
    else {
        return false;
    };
    h.catalog
        .trailers
        .sessions
        .lock()
        .iter()
        .any(|s| s.token == token && s.until > now())
}

pub fn resource(h: &Host, path: &str, headers: &http::HeaderMap, method: &str) -> Result<Resource> {
    let (token, part) = path
        .strip_prefix("/trailer/")
        .and_then(|p| p.split_once('/'))
        .filter(|(_, part)| matches!(*part, "video" | "audio"))
        .ok_or_else(|| Error::status(404))?;
    let grant = h
        .catalog
        .trailers
        .sessions
        .lock()
        .iter()
        .find(|g| g.token == token && g.until > now())
        .cloned()
        .ok_or_else(|| Error::status(404))?;
    require(h.active(&grant.session), 404, "Invalid request")?;
    if let Some(full) = grant.source["full"].as_str() {
        let path = Path::new(full);
        require(
            part == "video" && index::current_file(path, None),
            404,
            "Trailer unavailable.",
        )?;
        return Ok(Resource::File(path.to_owned()));
    }
    let url = grant.source[part]
        .as_str()
        .ok_or_else(|| Error::status(404))?;
    let mut request = h.request(method, url).timeout(Duration::from_secs(300));
    if let Some(range) = headers.get(http::header::RANGE) {
        require(
            headers.get_all(http::header::RANGE).iter().count() == 1
                && range.to_str().is_ok_and(valid_range),
            416,
            "Invalid range",
        )?;
        request = request.header(http::header::RANGE, range);
    }
    let mut response = request
        .send()
        .map_err(|_| Error::new(502, "Trailer unavailable."))?;
    let status = response.status().as_u16();
    require(
        matches!(status, 200 | 206),
        if status == 416 { 416 } else { 502 },
        "Trailer unavailable.",
    )?;
    require(
        h.active(&grant.session)
            && h.catalog
                .trailers
                .sessions
                .lock()
                .iter()
                .any(|s| s.token == token),
        404,
        "Trailer unavailable.",
    )?;
    let mime = if part == "video" {
        "video/mp4"
    } else {
        "audio/mp4"
    };
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static(mime),
    );
    Ok(Resource::Remote(response))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trailer_range_and_origin_are_restricted() {
        for r in ["bytes=0-", "bytes=1-3", "bytes=-50"] {
            assert!(valid_range(r));
        }
        for r in ["bytes=-", "bytes=1-2,4-6", "bogus=3-4"] {
            assert!(!valid_range(r));
        }
        for url in [
            "http://a.googlevideo.com/",
            "https://a.googlevideo.com.evil/",
            "https://user:secret@a.googlevideo.com/",
        ] {
            assert!(!safe(&json!(url)));
        }
    }
}
