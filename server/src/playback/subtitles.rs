//! OpenSubtitles searches and selected files are scoped to the current video.
use super::{text, tracks, Session};
use crate::{id, index, json, now, random, require, Context, Error, Host, Result, Value};
use parking_lot::Mutex;
use std::{
    cmp::Reverse,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use url::Url;

pub(super) const MAX_BYTES: u64 = 8 * 1024 * 1024;
const API: &str = "https://api.opensubtitles.com/api/v1";
const UNAVAILABLE: &str =
    "OpenSubtitles is unavailable. Check the server credentials or download allowance.";
#[derive(Clone)]
struct Login {
    base: String,
    token: String,
    until: i64,
}

#[derive(Default)]
pub(super) struct Provider {
    login: Mutex<Option<Login>>,
    save: Mutex<()>,
}
pub(super) struct Matches {
    results: Vec<Value>,
    until: i64,
}

pub(super) fn available(h: &Host, p: &Value, f: &Value) -> bool {
    let flag = if f["type"] == "movie" { 1 } else { 2 };
    h.settings().downloads
        && !text(&h.options["subtitleKey"]).is_empty()
        && p["maturity"] == "all"
        && (p["role"] == "admin" || p["download_mask"].as_i64().unwrap_or(7) & flag != 0)
}
fn destination(h: &Host, s: &Value) -> Option<PathBuf> {
    let name = s["name"].as_str()?;
    let stem = name.strip_suffix(".srt")?;
    (!stem.is_empty() && stem.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| h.storage.join("subtitles").join(name))
}
pub(crate) fn caption_present(h: &Host, s: &Value) -> bool {
    destination(h, s).is_some_and(|file| index::current_file(file, None))
}
fn saved(h: &Host, f: &Value) -> Vec<Value> {
    h.db.read("subtitles", 0, id(&f["id"]))
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r["fingerprint"] == index::edition(f))
        .cloned()
        .collect()
}
pub(super) fn tracks(h: &Host, f: &Value) -> Vec<Value> {
    saved(h,f).into_iter().filter_map(|s|{
        let file=destination(h,&s)?;
        Some(json!({"file":file,"lang":s["language"],"download":s["id"],"codec":"srt","title":s["release"]}))
    }).collect()
}

fn release_id(f: &Value) -> Option<String> {
    let size = f["bytes"].as_u64()?;
    let path = Path::new(f["full"].as_str()?);
    if size < 131072 || !index::current_file(path, f["fingerprint"].as_str()) {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let mut sum = size;
    let mut buffer = vec![0; 65536];
    for offset in [0, size - 65536] {
        file.seek(SeekFrom::Start(offset)).ok()?;
        file.read_exact(&mut buffer).ok()?;
        for part in buffer.chunks_exact(8) {
            sum = sum.wrapping_add(u64::from_le_bytes(part.try_into().ok()?));
        }
    }
    Some(format!("{sum:016x}"))
}
fn provider(url: &str) -> Result<Url> {
    let url = Url::parse(url).map_err(|_| Error::new(503, "Unexpected subtitle host."))?;
    let domain = url.host_str().unwrap_or_default();
    let ok = url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (matches!(domain, "opensubtitles.com" | "opensubtitles.org")
            || domain.ends_with(".opensubtitles.com")
            || domain.ends_with(".opensubtitles.org"));
    require(ok, 503, "Unexpected subtitle host.")?;
    Ok(url)
}
fn request(h: &Host, url: &str, body: Option<Value>, token: Option<&str>) -> Result {
    let mut req = h
        .request(if body.is_some() { "POST" } else { "GET" }, url)
        .timeout(Duration::from_secs(20))
        .header(
            "User-Agent",
            concat!("TruongFlix v", env!("CARGO_PKG_VERSION")),
        )
        .header("Api-Key", text(&h.options["subtitleKey"]))
        .header("Accept", "application/json");
    if let Some(body) = body {
        req = req.json(&body);
    }
    if let Some(token) = token {
        req = req.bearer_auth(token);
    }
    let response = req.send().map_err(|_| Error::new(503, UNAVAILABLE))?;
    if response.status() == http::StatusCode::UNAUTHORIZED {
        *h.playback.subtitles.login.lock() = None;
    }
    require(response.status().is_success(), 503, UNAVAILABLE)?;
    serde_json::from_reader(response.take(MAX_BYTES)).map_err(|_| Error::new(503, UNAVAILABLE))
}

fn matches(data: &Value, language: &str) -> Vec<Value> {
    let mut results=data["data"].as_array().into_iter().flatten().filter_map(|row|{
        let data=&row["attributes"];
        let file=&data["files"][0];
        let file_id=file["file_id"].as_u64().filter(|v|*v>0 && *v<=9_007_199_254_740_991)?;
        if data["machine_translated"]==true{return None;}
        let release=data["release"].as_str().filter(|s|!s.is_empty())
            .or_else(||file["file_name"].as_str().filter(|s|!s.is_empty())).unwrap_or("Unnamed release");
        Some(json!({
            "fileId":file_id,"language":data["language"].as_str().unwrap_or(language),"release":release,
            "downloads":data["download_count"].as_u64().unwrap_or_default(),"hearingImpaired":data["hearing_impaired"]==true,
            "hashMatch":data["moviehash_match"]==true,"trusted":data["from_trusted"]==true,
            "aiTranslated":data["ai_translated"]==true,"uploader":data["uploader"]["name"].as_str(),
        }))
    }).collect::<Vec<_>>();
    results.sort_by_key(|r| {
        Reverse((
            r["hashMatch"] == true,
            r["downloads"].as_u64().unwrap_or_default(),
        ))
    });
    results.truncate(15);
    results
}
fn search(c: &Context, s: &Session) -> Result<Vec<Value>> {
    let lang = text(&c.body["language"]);
    require(tracks::valid(lang), 400, "Choose a language.")?;
    let f = &s.file;
    let meta = s.activity.lock()["meta"].clone();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    params.append_pair("languages", lang);
    if let Some(code) = release_id(f) {
        params.append_pair("moviehash", &code);
    }
    let episode = f["type"] == "episode";
    if id(&meta["tmdb_id"]) > 0 {
        params.append_pair(
            if episode { "parent_tmdb_id" } else { "tmdb_id" },
            &id(&meta["tmdb_id"]).to_string(),
        );
    } else {
        let title = meta["series_title"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| text(&meta["title"]));
        params.append_pair("query", title);
    }
    if episode {
        params.append_pair("season_number", &id(&f["season"]).to_string());
        params.append_pair("episode_number", &id(&f["episode"]).to_string());
    }
    let data = request(
        &c.h,
        &format!("{API}/subtitles?{}", params.finish()),
        None,
        None,
    )?;
    Ok(matches(&data, lang))
}

fn credentials(h: &Host) -> Result<Option<Login>> {
    let user = text(&h.options["subtitleUser"]);
    let password = text(&h.options["subtitlePassword"]);
    if user.is_empty() || password.is_empty() {
        return Ok(None);
    }
    if let Some(login) = h
        .playback
        .subtitles
        .login
        .lock()
        .as_ref()
        .filter(|l| l.until > now())
    {
        return Ok(Some(login.clone()));
    }
    let response = request(
        h,
        &format!("{API}/login"),
        Some(json!({"username":user,"password":password})),
        None,
    )?;
    let token = text(&response["token"]);
    require(
        !token.is_empty(),
        503,
        "Could not sign in to OpenSubtitles.",
    )?;
    let mut base = API.to_string();
    if let Some(host) = response["base_url"].as_str().filter(|s| !s.is_empty()) {
        let url = provider(&format!("https://{}", host.trim_start_matches("https://")))?;
        base = format!("{}/api/v1", url.origin().ascii_serialization());
    }
    let login = Login {
        base,
        token: token.into(),
        until: now() + super::HOUR,
    };
    *h.playback.subtitles.login.lock() = Some(login.clone());
    Ok(Some(login))
}
fn download(h: &Host, hit: &Value) -> Result<Vec<u8>> {
    let login = credentials(h)?;
    let base = login.as_ref().map_or(API, |l| l.base.as_str());
    let data = request(
        h,
        &format!("{base}/download"),
        Some(json!({"file_id":hit["fileId"],"sub_format":"srt"})),
        login.as_ref().map(|l| l.token.as_str()),
    )?;
    let url = provider(text(&data["link"]))?;
    let response = h
        .request("GET", url.as_str())
        .timeout(Duration::from_secs(20))
        .send()?;
    require(
        response.status().is_success(),
        503,
        "Subtitle file unavailable.",
    )?;
    let mut bytes = Vec::new();
    response.take(MAX_BYTES).read_to_end(&mut bytes)?;
    require((bytes.len() as u64) < MAX_BYTES, 413, "Subtitle too large.")?;
    require(
        !bytes.contains(&0) && bytes.windows(3).any(|w| w == b"-->"),
        503,
        "Could not read this subtitle.",
    )?;
    Ok(bytes)
}

fn previous(h: &Host, f: &Value, hit: &Value) -> Option<Value> {
    saved(h, f).iter().find_map(|r| {
        let path = destination(h, r)?;
        (r["source"] == hit["fileId"] && index::current_file(&path, None))
            .then(|| json!({"subtitleId":r["id"]}))
    })
}
fn save(h: &Host, f: &Value, hit: &Value, bytes: &[u8], check: &impl Fn() -> Result<()>) -> Result {
    let _guard = h.playback.subtitles.save.lock();
    check()?;
    if let Some(answer) = previous(h, f, hit) {
        return Ok(answer);
    }
    let folder = h.storage.join("subtitles");
    fs::create_dir_all(&folder)?;
    let name = format!("{}.srt", random());
    let path = folder.join(&name);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    let commit = || -> Result {
        file.write_all(bytes)?;
        drop(file);
        check()?;
        let file_id = id(&f["id"]);
        let mut records =
            h.db.read("subtitles", 0, file_id)
                .as_array()
                .cloned()
                .unwrap_or_default();
        let subtitle_id = id(&h.db.read("lastSubtitle", 0, "")).saturating_add(1);
        h.db.put("lastSubtitle", 0, "", &json!(subtitle_id))?;
        records.insert(0,json!({"id":subtitle_id,"name":name,"fingerprint":index::edition(f),"language":hit["language"],
            "release":hit["release"],"source":hit["fileId"]}));
        h.db.put(
            "subtitles",
            0,
            file_id,
            &json!(&records[..records.len().min(32)]),
        )?;
        h.changed();
        for old in records.iter().skip(32) {
            if let Some(path) = destination(h, old) {
                let _ = fs::remove_file(path);
            }
        }
        Ok(json!({"subtitleId":subtitle_id}))
    };
    let result = commit();
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result
}
pub(super) fn route(c: &Context, s: &Session, check: impl Fn() -> Result<()>) -> Result {
    let f = &s.file;
    let h = &c.h;
    require(
        !s.extra && available(h, &c.p, f),
        403,
        "Subtitle access denied.",
    )?;
    if c.path == "/play/subtitles" {
        let results = search(c, s)?;
        check()?;
        let result = json!({"results":results});
        *s.matches.lock() = Some(Matches {
            results,
            until: now() + 600_000,
        });
        return Ok(result);
    }
    let hit = s
        .matches
        .lock()
        .as_ref()
        .filter(|m| m.until > now())
        .and_then(|m| {
            m.results
                .iter()
                .find(|r| r["fileId"] == c.body["fileId"])
                .cloned()
        })
        .ok_or_else(|| Error::new(409, "Search again to select a subtitle."))?;
    if let Some(result) = previous(h, f, &hit) {
        check()?;
        return Ok(result);
    }
    let bytes = download(h, &hit)?;
    save(h, f, &hit, &bytes, &check)
}
