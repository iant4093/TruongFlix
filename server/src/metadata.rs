//! TMDB matching and local metadata cache. Background refreshes are scoped to
//! the current scan, so a removed or replaced episode cannot reappear later.
use crate::{day, id, json, now, require, Error, Host, Result, Value};
use parking_lot::{Condvar, Mutex, RwLock};
use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    io::Read,
    sync::OnceLock,
    time::Duration,
};

mod catalog;
mod schedule;
pub use catalog::*;

#[derive(Default)]
pub(crate) struct Cache {
    records: OnceLock<RwLock<HashMap<String, Value>>>,
    requests: Mutex<VecDeque<(String, i64, Value)>>,
    active: Mutex<BTreeSet<String>>,
    available: Condvar,
    matches: [Mutex<()>; 16],
    schedule: schedule::Cache,
}

// Keep the six-request budget without putting unrelated shows behind a slow
// request just because their URLs happened to hash to the same slot.
struct Request<'a> {
    cache: &'a Cache,
    address: &'a str,
}
impl Drop for Request<'_> {
    fn drop(&mut self) {
        self.cache.active.lock().remove(self.address);
        self.cache.available.notify_all();
    }
}
impl Cache {
    fn reserve<'a>(&'a self, address: &'a str) -> Request<'a> {
        let mut active = self.active.lock();
        while active.len() >= 6 || active.contains(address) {
            self.available.wait(&mut active);
        }
        active.insert(address.to_owned());
        Request {
            cache: self,
            address,
        }
    }

    fn cached(&self, address: &str) -> Option<Value> {
        let stamp = now();
        self.requests
            .lock()
            .iter()
            .rev()
            .find(|(s, expiry, _)| s == address && *expiry > stamp)
            .map(|(_, _, data)| data.clone())
    }
}
fn key(h: &Host) -> &str {
    string(&h.options["tmdbKey"]).trim()
}
pub fn enabled(h: &Host) -> bool {
    !key(h).is_empty()
}
fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn or(a: &Value, b: &Value) -> Value {
    if a.is_null() {
        b.clone()
    } else {
        a.clone()
    }
}
fn names(v: &Value) -> Value {
    Value::Array(
        array(v)
            .iter()
            .filter_map(|i| i.get("name").cloned())
            .collect(),
    )
}
fn slot(name: &str, lanes: usize) -> usize {
    name.bytes()
        .fold(0usize, |a, b| a.wrapping_mul(31).wrapping_add(b as usize))
        % lanes
}
fn kind(f: &Value) -> &'static str {
    if f["type"] == "movie" {
        "movie"
    } else {
        "tv"
    }
}
fn year(v: &Value) -> Value {
    json!(string(v).get(..4).and_then(|s| s.parse::<u32>().ok()))
}

pub fn card(item: &Value) -> Value {
    json!({"id":or(&item["tmdbId"],&item["id"]),"kind":item["kind"],"title":item["title"],
        "year":item["year"],"poster":item["poster"],"backdrop":item["backdrop"],
        "overview":string(&item["overview"]),"voteAverage":or(&item["voteAverage"],&or(&item["imdbRating"],&json!(0))),
        "genres":array(&item["genres"]),"logo":item["logo"]})
}

/// Update the catalog card and all local editions together. Older imports
/// can have a separate local list flag on more than one copy.
pub fn save(
    h: &Host,
    p: &Value,
    local: &Value,
    catalog: Option<&Value>,
    value: bool,
) -> Result<()> {
    let owner = id(&p["id"]);
    let mut db = h.db.conn();
    let tx = db.transaction()?;
    if let Some(item) = catalog {
        let hit = card(item);
        let key = crate::catalog::key(&hit);
        crate::Store::put_at(
            &tx,
            "saved",
            owner,
            &key,
            if value { &hit } else { &Value::Null },
        )?;
        if value {
            crate::Store::trim_at(&tx, "saved", owner, 5000)?;
        } else {
            crate::Store::put_at(&tx, "listed", owner, key, &Value::Null)?;
        }
    }
    if let Some(key) = local["item"]["key"].as_str() {
        crate::Store::put_at(
            &tx,
            "listed",
            owner,
            key,
            if value {
                &Value::Bool(true)
            } else {
                &Value::Null
            },
        )?;
        if !value {
            for source in array(&local["files"])
                .iter()
                .filter_map(|f| f["sourceKey"].as_str())
                .collect::<BTreeSet<_>>()
            {
                if source != key {
                    crate::Store::put_at(&tx, "listed", owner, source, &Value::Null)?;
                }
            }
        }
    }
    tx.commit()?;
    drop(db);
    h.profile_changed(owner);
    Ok(())
}

fn records(h: &Host) -> &RwLock<HashMap<String, Value>> {
    h.index
        .metadata
        .records
        .get_or_init(|| RwLock::new(h.db.rows("metadata", 0).into_iter().collect()))
}

/// A series record contains the episode guide for the entire series. Borrow
/// that record while grouping its files instead of copying it per episode.
pub(crate) struct Snapshot<'a>(parking_lot::RwLockReadGuard<'a, HashMap<String, Value>>);

pub(crate) fn snapshot(h: &Host) -> Snapshot<'_> {
    Snapshot(records(h).read())
}
impl Snapshot<'_> {
    pub(crate) fn get(&self, f: &Value) -> &Value {
        let Some(row) = self.0.get(string(&f["key"])) else {
            return &Value::Null;
        };
        let hit = &row["value"];
        if !f["local"]["tmdbId"].is_null() && f["local"]["tmdbId"] != hit["tmdbId"] {
            &Value::Null
        } else {
            hit
        }
    }
}

pub fn get(h: &Host, f: &Value) -> Value {
    snapshot(h).get(f).clone()
}

fn img(path: &Value, size: &str) -> Value {
    let path = string(path);
    if !path.starts_with('/') || path.contains(['?', '#', '\\']) || path.contains("..") {
        return Value::Null;
    }
    json!(format!("https://image.tmdb.org/t/p/{size}{path}"))
}
fn unavailable() -> Error {
    Error::new(503, "The catalog is unavailable. Please try again.")
}
fn request(h: &Host, path: &str, params: Value, ttl: i64) -> Result {
    require(enabled(h), 503, "Check the TMDB key on the server.")?;
    let mut url = url::Url::parse(&format!("https://api.themoviedb.org/3{path}"))
        .map_err(|_| unavailable())?;
    if let Some(args) = params.as_object() {
        for (k, v) in args {
            if v.is_null() || v == "" {
                continue;
            }
            url.query_pairs_mut().append_pair(
                k,
                &v.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v.to_string()),
            );
        }
    }
    let cache = &h.index.metadata;
    let address = url.to_string();
    if ttl > 0 {
        if let Some(v) = cache.cached(&address) {
            return Ok(v);
        }
    }
    let _request = cache.reserve(&address);
    // The request ahead of us may have filled this exact entry.
    if ttl > 0 {
        if let Some(v) = cache.cached(&address) {
            return Ok(v);
        }
    }
    let token = key(h);
    let bearer = token.starts_with("eyJ");
    if !bearer {
        url.query_pairs_mut().append_pair("api_key", token);
    }
    for attempt in 0..4 {
        if h.stopped() {
            return Err(unavailable());
        }
        let mut req = h
            .request("GET", url.as_str())
            .header("Accept", "application/json")
            .timeout(Duration::from_secs(20));
        if bearer {
            req = req.bearer_auth(token)
        }
        let retry = match req.send() {
            Ok(r) if r.status().as_u16() == 401 => {
                return Err(Error::new(503, "Check the TMDB key on the server."))
            }
            Ok(r) if r.status().as_u16() == 429 => {
                r.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
                    .unwrap_or(1)
                    .clamp(1, 10)
                    * 1000
            }
            Ok(r) if r.status().is_success() => {
                let mut bytes = vec![];
                r.take(8 * 1024 * 1024 + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| unavailable())?;
                if bytes.len() > 8 * 1024 * 1024 {
                    return Err(unavailable());
                }
                let data: Value = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
                if ttl > 0 {
                    let mut entries = cache.requests.lock();
                    let stamp = now();
                    entries.retain(|(_, expiry, _)| *expiry > stamp);
                    entries.push_back((address.clone(), stamp + ttl, data.clone()));
                    while entries.len() > 150 {
                        entries.pop_front();
                    }
                }
                return Ok(data);
            }
            Ok(r) if r.status().as_u16() == 404 => {
                return Err(Error::new(404, "Title unavailable."))
            }
            Ok(_) => return Err(unavailable()),
            Err(_) => 500 * (attempt + 1),
        };
        if attempt < 3 {
            for _ in 0..retry / 100 {
                if h.stopped() {
                    return Err(unavailable());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
    Err(unavailable())
}

#[derive(Default, Clone)]
struct Group {
    file: Value,
    seasons: BTreeSet<i64>,
    dates: BTreeSet<String>,
}
impl Group {
    fn title(&self) -> &str {
        self.file["local"]["title"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| string(&self.file["title"]))
    }
    fn scope(&self) -> String {
        let mut seasons: Vec<_> = self.seasons.iter().copied().collect();
        seasons.sort_by_key(i64::to_string);
        json!([
            self.file["local"]["tmdbId"],
            self.title(),
            self.file["year"],
            seasons,
            self.dates
        ])
        .to_string()
    }
}
fn groups(h: &Host) -> HashMap<String, Group> {
    let mut groups = HashMap::new();
    for f in h.index.files.read().values() {
        if f["type"] == "track" || f["key"].is_null() {
            continue;
        }
        let group = groups
            .entry(string(&f["key"]).to_string())
            .or_insert_with(|| Group {
                file: f.clone(),
                ..Default::default()
            });
        if let Some(date) = f["airDate"].as_str() {
            group.dates.insert(date.to_owned());
        } else if f["type"] == "episode" {
            group.seasons.insert(id(&f["season"]));
        }
    }
    groups
}

pub(crate) fn scan(h: &Host, generation: u64) {
    if !enabled(h) {
        return;
    }
    let host = h.clone();
    let _ = std::thread::Builder::new()
        .name("metadata".into())
        .spawn(move || {
            for group in groups(&host).into_values() {
                if host.stopped() || generation != host.index.generation() {
                    return;
                }
                if let Err(e) = refresh_group(&host, &group, generation, false) {
                    if e.status == 503 {
                        return;
                    }
                }
            }
        });
}

pub fn refresh(h: &Host, f: &Value) -> Result {
    require(
        enabled(h),
        409,
        "Set TF_TMDB_KEY on the server to refresh from TMDB.",
    )?;
    let generation = h.index.generation();
    let group = groups(h)
        .remove(string(&f["key"]))
        .ok_or_else(|| Error::status(404))?;
    refresh_group(h, &group, generation, true)
}

fn refresh_group(h: &Host, group: &Group, generation: u64, manual: bool) -> Result {
    let file = &group.file;
    let key = string(&file["key"]);
    let locks = &h.index.metadata.matches;
    let _matching = locks[slot(key, locks.len())].lock();
    let scope = group.scope();
    if !manual {
        if let Some(row) = records(h).read().get(key) {
            let days = if row["value"].is_null() { 1 } else { 7 };
            if row["scope"] == scope && now() - id(&row["checked"]) < days * 86400000 {
                return Ok(row["value"].clone());
            }
        }
    }
    let matched = match lookup(h, group) {
        Err(e) if e.status == 404 => Value::Null,
        other => other?,
    };
    if generation != h.index.generation() || h.stopped() {
        return Ok(Value::Null);
    }
    let row = json!({"checked":now(),"scope":scope,"value":matched});
    h.db.put("metadata", 0, key, &row)?;
    records(h).write().insert(key.to_owned(), row);
    for f in h
        .index
        .files
        .write()
        .values_mut()
        .filter(|f| f["key"] == key)
    {
        f["certification"] = matched["certification"].clone();
    }
    h.changed();
    Ok(matched)
}

fn search(h: &Host, group: &Group) -> Result<i64> {
    let f = &group.file;
    let typ = kind(f);
    let label = group.title();
    let movie = typ == "movie";
    let title = if movie { "title" } else { "name" };
    let original = if movie {
        "original_title"
    } else {
        "original_name"
    };
    let date = if movie {
        "release_date"
    } else {
        "first_air_date"
    };
    let parameter = if movie {
        "primary_release_year"
    } else {
        "first_air_date_year"
    };
    let normalize = |s: &str| {
        s.to_lowercase()
            .chars()
            .filter(|c| c.is_alphanumeric())
            .collect::<String>()
    };
    let wanted = normalize(label);
    let mut args = json!({"query":label,"include_adult":false});
    args[parameter] = f["year"].clone();
    for _ in 0..2 {
        let data = request(h, &format!("/search/{typ}"), args.clone(), 90000)?;
        let rows = array(&data["results"]);
        if !rows.is_empty() {
            let best = rows
                .iter()
                .take(5)
                .min_by_key(|hit| {
                    let exact = [title, original]
                        .into_iter()
                        .any(|field| normalize(string(&hit[field])) == wanted);
                    (
                        !exact,
                        !f["year"].is_null() && year(&hit[date]) != f["year"],
                    )
                })
                .unwrap();
            return Ok(id(&best["id"]));
        }
        if args[parameter].is_null() {
            break;
        }
        args[parameter] = Value::Null;
    }
    Ok(0)
}

fn lookup(h: &Host, group: &Group) -> Result {
    let typ = kind(&group.file);
    let mut number = id(&group.file["local"]["tmdbId"]);
    if number == 0 {
        number = search(h, group)?
    }
    if number == 0 || h.stopped() {
        return Ok(Value::Null);
    }
    let movie = typ == "movie";
    let append = if movie {
        "credits,images,release_dates,videos,keywords"
    } else {
        "credits,images,external_ids,content_ratings,videos"
    };
    let raw = request(
        h,
        &format!("/{typ}/{number}"),
        json!({"append_to_response":append,"include_image_language":"en,null"}),
        0,
    )?;
    let details = detail_fields(&raw, &json!({"id":number,"kind":typ}));
    let mut out = json!({"tmdbId":number,"kind":typ,"studios":names(&raw["production_companies"])});
    for field in [
        "title",
        "year",
        "overview",
        "tagline",
        "runtime",
        "voteAverage",
        "genres",
        "poster",
        "backdrop",
        "logo",
        "imdbId",
        "certification",
        "status",
    ] {
        out[field] = details[field].clone();
    }
    if !array(&out["studios"]).is_empty() {
        h.db.put("studios", 0, format!("{typ}:{number}"), &out["studios"])?
    }
    for (field, is_crew) in [("people", false), ("crew", true)] {
        out[field]=Value::Array(array(&details["cast"]).iter().filter(|p|p["job"].is_null()!=is_crew)
            .map(|p|json!({"id":p["id"],"name":p["name"],"role":or(&p["job"],&p["character"]),"photo":p["profile_path"]})).collect());
    }
    if movie {
        let keys = array(&details["keywords"]);
        let during = keys
            .iter()
            .any(|s| string(s).eq_ignore_ascii_case("duringcreditsstinger"));
        let after = keys
            .iter()
            .any(|s| string(s).eq_ignore_ascii_case("aftercreditsstinger"));
        out["stinger"] = match (during, after) {
            (true, true) => json!("both"),
            (true, _) => json!("during"),
            (_, true) => json!("after"),
            _ => Value::Null,
        };
        let collection = &raw["belongs_to_collection"];
        let cid = id(&collection["id"]);
        if cid > 0 {
            let data =
                request(h, &format!("/collection/{cid}"), Value::Null, 0).unwrap_or_default();
            let mut parts:Vec<_>=array(&data["parts"]).iter().map(|p|json!({"tmdb_id":p["id"],"title":p["title"],
                "year":year(&p["release_date"]),"release_date":p["release_date"],"poster":img(&p["poster_path"],"w342"),
                "backdrop":img(&p["backdrop_path"],"w780"),"overview":p["overview"]})).collect();
            parts.sort_by(|a, b| string(&a["release_date"]).cmp(string(&b["release_date"])));
            out["collection"] = json!({"id":cid,"name":collection["name"],"art":or(&img(&data["backdrop_path"],"w1280"),&img(&data["poster_path"],"w500")),"parts":parts});
        }
    } else {
        let count = id(&raw["number_of_seasons"]).clamp(1, 200);
        let mut missing = group.dates.clone();
        out["episodes"] = json!({});
        out["byDate"] = json!({});
        let other = (1..=count).rev().filter(|n| !group.seasons.contains(n));
        for n in group.seasons.iter().copied().chain(other) {
            if !group.seasons.contains(&n) && missing.is_empty() {
                break;
            }
            for ep in episodes(h, number, n)? {
                let date = string(&ep["air_date"]);
                let matched = missing.remove(date);
                let num = id(&ep["episode_number"]);
                if matched {
                    out["byDate"][date] = json!({"season":n,"episode":num});
                }
                if matched || group.seasons.contains(&n) {
                    out["episodes"][format!("{n}-{num}")] = json!({"title":ep["title"],"runtime":ep["runtime"],"overview":ep["overview"],"still":ep["still_path"]});
                }
            }
        }
        if group.seasons.iter().filter(|&&n| n > 0).count() >= count as usize {
            out["totalEpisodes"] = json!(out["episodes"]
                .as_object()
                .unwrap()
                .keys()
                .filter(|key| !key.starts_with("0-"))
                .count());
        }
    }
    Ok(out)
}

pub fn artwork(h: &Host, f: &Value, item: &Value) -> Result {
    let number = id(&item["tmdbId"]);
    let typ = kind(f);
    let data = if number > 0 && enabled(h) {
        request(h, &format!("/{typ}/{number}/images"), Value::Null, 0)?
    } else {
        Value::Null
    };
    let mut result = json!({});
    let matched = get(h, f);
    for (field, key, size) in [
        ("poster", "posters", "w500"),
        ("backdrop", "backdrops", "w1280"),
        ("logo", "logos", "w500"),
    ] {
        let mut images: Vec<_> = array(&data[key])
            .iter()
            .filter(|v| field != "logo" || string(&v["file_path"]).ends_with(".png"))
            .collect();
        images.sort_by_key(|v| v["iso_639_1"] != "en");
        let mut urls = images
            .iter()
            .take(80)
            .map(|v| img(&v["file_path"], size))
            .filter(|v| !v.is_null())
            .collect::<Vec<_>>();
        if matched[field].is_string() && !urls.contains(&matched[field]) {
            urls.insert(0, matched[field].clone())
        }
        result[field] = Value::Array(urls);
    }
    Ok(result)
}
