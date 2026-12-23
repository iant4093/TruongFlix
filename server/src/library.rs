//! Per-profile library projection. Internal titles keep the local file records
//! for playback. The API returns only explicit, path-free views of those records.
use crate::{check, id, index, json, metadata, Error, Host, Result, Value};
use chrono::{DateTime, SecondsFormat, Utc};
use rand::seq::SliceRandom;
use std::{
    cmp::Ordering,
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

mod facts;
pub(crate) use facts::version_label;
use facts::{facts_for, version};

/// A title may be reached by its TMDB identity or any of its local keys.
/// Share the episode records across these lookups, especially on large shows.
#[derive(Default)]
pub struct Titles(HashMap<String, Arc<Value>>);
impl Titles {
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.get(key).map(Arc::as_ref)
    }
    pub fn contains_key(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }
    pub fn remove(&mut self, key: &str) -> Option<Value> {
        self.0.remove(key).map(Arc::unwrap_or_clone)
    }
}

#[derive(Default)]
pub struct Library {
    pub files: BTreeMap<i64, Value>,
    pub titles: Titles,
    pub values: Vec<Arc<Value>>,
    pub all: Vec<Value>,
    pub continuing: Vec<Value>,
    pub rows: Vec<Value>,
    pub featured: Value,
    pub edits: Value,
    pub overrides: Value,
    profile: Value,
    subtitles: HashMap<String, Value>,
}

pub(crate) fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub(crate) fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub(crate) fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default()
}
pub(crate) fn or(a: &Value, b: &Value) -> Value {
    if a.is_null() {
        b.clone()
    } else {
        a.clone()
    }
}
pub(crate) fn strings(v: &Value, limit: usize) -> bool {
    v.as_array().is_some_and(|a| {
        a.len() <= limit
            && a.iter()
                .all(|x| x.as_str().is_some_and(|s| s.encode_utf16().count() <= 200))
    })
}
pub(crate) fn unique(iter: impl IntoIterator<Item = Value>) -> Vec<Value> {
    let mut seen = HashSet::new();
    iter.into_iter()
        .filter(|v| !v.is_null() && v != "" && v != false && seen.insert(v.clone()))
        .collect()
}
pub(crate) fn merge(dest: &mut Value, src: &Value) {
    if let Some(m) = src.as_object() {
        for (k, v) in m {
            dest[k] = v.clone();
        }
    }
}
pub fn identity(item: &Value) -> String {
    let tmdb = id(&item["tmdbId"]);
    if tmdb > 0 {
        format!("{}:{tmdb}", text(&item["kind"]))
    } else {
        text(&item["key"]).to_owned()
    }
}
pub fn target(f: &Value) -> Value {
    json!({"key":f["key"],"label":f["label"],"id":f["id"],"type":f["type"],"resume":if f["watched"]==true{json!(0)}else{f["resume"].clone()}})
}
pub fn watch_details(f: &Value, t: &Value) -> Value {
    let movie = f["type"] == "movie";
    let item = &t["item"];
    json!({"media_type":f["type"],"title":if text(&f["episodeName"]).is_empty(){&f["label"]}else{&f["episodeName"]},
        "series_id":(!movie).then_some(&t["id"]),"series_title":(!movie).then_some(&item["title"]),
        "genres":item["genres"].to_string(),"season_number":f["season"],"episode_number":f["episode"],
        "poster":item["poster"],"tmdb_id":item["tmdbId"],"release_year":item["year"]})
}

fn item_for(f: &Value, details: &Value, edit: &Value, art: &Value) -> Value {
    let field = |name: &str| {
        art.get(name)
            .or_else(|| edit.get(name))
            .or_else(|| f["local"].get(name).filter(|v| !v.is_null()))
            .unwrap_or(&details[name])
    };
    let mut item = json!({"key":f["key"],"kind":if f["type"]=="movie"{"movie"}else{"tv"},
        "title":if text(field("title")).is_empty(){&f["title"]}else{field("title")},
        "year":or(field("year"),&f["year"]),"overview":text(field("overview")),
        "seasonCount":0,"genres":array(field("genres"))});
    for k in [
        "tmdbId",
        "imdbId",
        "imdbRating",
        "rtScore",
        "metacritic",
        "poster",
        "backdrop",
        "logo",
        "certification",
        "tagline",
        "runtime",
        "status",
        "stinger",
    ] {
        item[k] = field(k).clone()
    }
    if !edit.is_null() {
        item["metadata"] = edit.clone()
    }
    item
}

fn fraction(f: &Value) -> f64 {
    let duration = num(&f["duration"]);
    if duration > 0.0 {
        (num(&f["resume"]) / duration).clamp(0., 1.)
    } else {
        0.
    }
}
fn best(a: &Value, b: &Value) -> Ordering {
    id(&b["info"]["width"])
        .cmp(&id(&a["info"]["width"]))
        .then_with(|| id(&b["bytes"]).cmp(&id(&a["bytes"])))
}
fn folder(f: &Value) -> Value {
    json!(text(&f["relative"])
        .split_once(std::path::MAIN_SEPARATOR)
        .map_or("Media", |(s, _)| s))
}
pub(crate) fn remaining(seconds: f64) -> String {
    let m = (seconds / 60.).round() as i64;
    if m <= 0 {
        String::new()
    } else if m < 60 {
        format!("{m}m left")
    } else {
        format!("{}h {}m left", m / 60, m % 60)
    }
}
fn episode_name(f: &mut Value, episodes: &Value, signature: &str) {
    let combined = array(&f["combined"]);
    if !combined.is_empty() {
        let season = id(&f["season"]);
        let parts: Vec<_> = combined
            .iter()
            .filter_map(|n| episodes.get(format!("{season}-{n}")))
            .collect();
        if text(&f["episodeName"]).is_empty() {
            let titles = parts
                .iter()
                .map(|ep| text(&ep["title"]))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" / ");
            f["episodeName"] = if titles.is_empty() {
                json!(format!(
                    "Episodes {}",
                    combined
                        .iter()
                        .map(Value::to_string)
                        .collect::<Vec<_>>()
                        .join("–")
                ))
            } else {
                json!(titles)
            };
        }
        if parts.len() > 1 {
            f["episodeData"]["runtime"] =
                json!(parts.iter().map(|ep| id(&ep["runtime"])).sum::<i64>())
        }
    }
    if text(&f["episodeName"]).is_empty() {
        f["episodeName"] = episodes[signature]["title"].clone()
    }
}

#[derive(Default)]
struct Progress {
    seconds: f64,
    duration: f64,
    stamp: i64,
}
fn progress(h: &Host, profile: i64) -> Result<HashMap<i64, Progress>> {
    let db = h.db.conn();
    let mut q =
        db.prepare_cached("SELECT id,seconds,duration,stamp FROM progress WHERE profile=?")?;
    let rows = q.query_map([profile], |r| {
        Ok((
            r.get(0)?,
            Progress {
                seconds: r.get(1)?,
                duration: r.get(2)?,
                stamp: r.get(3)?,
            },
        ))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn prepare_title(t: &mut Value, states: &HashMap<i64, Progress>, listed: &HashSet<String>) {
    let mut item = t["item"].take();
    let movie = item["kind"] == "movie";
    let title = text(&item["title"]);
    let Value::Array(mut files) = t["files"].take() else {
        return;
    };
    let episodes = &t["details"]["episodes"];
    files.sort_by(|a, b| {
        id(&a["season"])
            .cmp(&id(&b["season"]))
            .then_with(|| id(&a["episode"]).cmp(&id(&b["episode"])))
            .then_with(|| best(a, b))
    });
    for f in &mut files {
        let state = states.get(&id(&f["id"]));
        let (season, episode) = (id(&f["season"]), id(&f["episode"]));
        let signature = if movie {
            "movie".to_string()
        } else {
            format!("{season}-{episode}")
        };
        f["key"] = item["key"].clone();
        let duration = num(&f["info"]["duration"]);
        f["duration"] = json!(if duration > 0. {
            duration
        } else {
            state.map_or(0., |s| s.duration)
        });
        f["resume"] = json!(state.map_or(0., |s| s.seconds));
        // A zero position can be a marker from a manual reset. It orders
        // delayed writes, but isn't a recent viewing or a next-up candidate.
        f["stamp"] = json!(state.filter(|s| s.seconds > 0.).map_or(0, |s| s.stamp));
        f["watched"] =
            json!(state.is_some_and(|s| crate::state::is_completed(s.seconds, s.duration)));
        f["signature"] = json!(signature);
        if !movie {
            episode_name(f, episodes, &signature)
        }
        let name = text(&f["episodeName"]);
        f["label"] = json!(if movie {
            title.to_string()
        } else {
            let mut label = format!("{title} · S{season}:E{episode}");
            if !name.is_empty() {
                label.push_str(" · ");
                label.push_str(name)
            }
            label
        });
    }
    let mut ordered: Vec<&Value> = vec![];
    for f in &files {
        if let Some(prev) = ordered
            .last_mut()
            .filter(|v| v["signature"] == f["signature"])
        {
            if id(&f["stamp"]) > id(&prev["stamp"]) {
                *prev = f
            }
        } else {
            ordered.push(f)
        }
    }
    let (last_index, last) = ordered
        .iter()
        .copied()
        .enumerate()
        .max_by_key(|(_, f)| id(&f["stamp"]))
        .expect("title has a file");
    let stamp = id(&last["stamp"]);
    let next = ordered
        .get(last_index + 1)
        .copied()
        .filter(|f| f["watched"] != true);
    let current = if stamp != 0 && last["watched"] != true {
        last
    } else {
        next.filter(|_| stamp != 0)
            .or_else(|| {
                ordered
                    .iter()
                    .copied()
                    .find(|f| f["watched"] != true && (movie || id(&f["season"]) > 0))
            })
            .or_else(|| ordered.iter().copied().find(|f| f["watched"] != true))
            .unwrap_or(ordered[0])
    };
    item["libraries"] = json!(unique(files.iter().map(folder)));
    item["badges"] = json!(unique([
        current["info"]["resolution"].clone(),
        current["info"]["hdr"].clone(),
        current["info"]["tech"]["audio_codec"].clone()
    ]));
    item["seasonCount"] = json!(if movie {
        0
    } else {
        ordered
            .iter()
            .map(|f| id(&f["season"]))
            .collect::<HashSet<_>>()
            .len()
    });
    item["watched"] = json!(ordered.iter().all(|f| f["watched"] == true));
    item["lastWatchedAt"] = json!(DateTime::<Utc>::from_timestamp_millis(stamp)
        .filter(|_| stamp != 0)
        .map(|d| d.to_rfc3339_opts(SecondsFormat::Millis, true)));
    item["myList"] = json!(
        listed.contains(text(&item["key"]))
            || listed.contains(&identity(&item))
            || files.iter().any(|f| listed.contains(text(&f["sourceKey"])))
    );
    item["progress"] = json!(if current["watched"] == true {
        0.
    } else {
        fraction(current)
    });
    if !item["lastWatchedAt"].is_null() && item["watched"] != true {
        let mut parts = vec![];
        if !movie {
            parts.push(format!("S{}:E{}", current["season"], current["episode"]))
        }
        let left = remaining(num(&current["duration"]) - num(&current["resume"]));
        if !left.is_empty() {
            parts.push(left)
        }
        item["hint"] = json!(parts.join(" · "));
    }
    let minutes = (num(&current["duration"]) / 60.).round() as i64;
    if movie && minutes > 0 {
        item["runtime"] = json!(minutes)
    }
    t["item"] = item;
    t["current"] = current.clone();
    t["ordered"] = json!(ordered);
    t["files"] = Value::Array(files);
}

/// Desktop can resume a ready copy while another version is still downloading,
/// so each host chooses its eligible rows before applying the common order.
pub(crate) fn recent_first(mut items: Vec<Value>) -> Vec<Value> {
    items.sort_by(|a, b| text(&b["lastWatchedAt"]).cmp(text(&a["lastWatchedAt"])));
    items
}

pub fn continue_watching(items: &[Value]) -> Vec<Value> {
    let result: Vec<_> = items
        .iter()
        .filter(|t| !text(&t["lastWatchedAt"]).is_empty() && t["watched"] != true)
        .cloned()
        .collect();
    recent_first(result)
}

pub fn build(h: &Host, p: &Value) -> Result<Library> {
    let owner = id(&p["id"]);
    let states = progress(h, owner)?;
    let listed =
        h.db.rows("listed", owner)
            .into_iter()
            .map(|(key, _)| key)
            .collect();
    let mut lib = Library {
        profile: p.clone(),
        subtitles: h.db.rows("subtitles", 0).into_iter().collect(),
        edits: Value::Object(h.db.rows("edits", 0).into_iter().collect()),
        overrides: Value::Object(h.db.rows("art", 0).into_iter().collect()),
        ..Default::default()
    };
    let raw: Vec<Value> = h
        .index
        .files
        .read()
        .values()
        .filter(|f| f["type"] != "track" && index::allowed(f, p))
        .cloned()
        .collect();
    let mut groups: Vec<(String, Value)> = vec![];
    let mut positions = HashMap::<String, usize>::new();
    let cache = metadata::snapshot(h);
    for mut f in raw {
        f["sourceKey"] = f["key"].clone();
        let details = cache.get(&f);
        if let Some(dated) = details["byDate"].get(text(&f["airDate"])) {
            f["season"] = dated["season"].clone();
            f["episode"] = dated["episode"].clone();
        }
        let tmdb = if id(&f["local"]["tmdbId"]) > 0 {
            id(&f["local"]["tmdbId"])
        } else {
            id(&details["tmdbId"])
        };
        let kind = if f["type"] == "movie" { "movie" } else { "tv" };
        let key = text(&f["key"]);
        let reference = if tmdb > 0 {
            format!("{kind}:{tmdb}")
        } else {
            key.to_owned()
        };
        let pos=positions.entry(reference.clone()).or_insert_with(||{
            let edit=lib.edits.get(&reference).unwrap_or(&lib.edits[key]);
            let art=lib.overrides.get(&reference).unwrap_or(&lib.overrides[key]);
            let item=item_for(&f,details,edit,art);
            let mut details=details.clone();
            merge(&mut details,&f["local"]);
            let title_id=key.split('-').nth(1).and_then(|s|s.parse::<i64>().ok()).unwrap_or_default();
            let mut t=json!({"item":item,"id":title_id,"people":array(&details["people"]),"crew":array(&details["crew"]),"files":[]});
            t["details"]=details;
            groups.push((reference,t));
            groups.len()-1
        });
        groups[*pos].1["files"]
            .as_array_mut()
            .expect("title files")
            .push(f);
    }
    drop(cache);
    for (reference, mut t) in groups {
        prepare_title(&mut t, &states, &listed);
        let title = Arc::new(t);
        lib.all.push(title["item"].clone());
        lib.titles.0.insert(reference, title.clone());
        for f in array(&title["files"]) {
            lib.titles
                .0
                .insert(text(&f["sourceKey"]).to_owned(), title.clone());
            lib.files.insert(id(&f["id"]), f.clone());
        }
        lib.values.push(title);
    }
    lib.continuing = continue_watching(&lib.all);
    lib.featured = lib
        .all
        .iter()
        .find(|t| !text(&t["backdrop"]).is_empty() && t["watched"] != true)
        .or_else(|| lib.all.iter().find(|t| !text(&t["poster"]).is_empty()))
        .cloned()
        .unwrap_or_default();
    lib.rows = vec![
        json!({"title":"Continue Watching","items":lib.continuing}),
        json!({"title":"My List","items":lib.all.iter().filter(|t|t["myList"]==true).collect::<Vec<_>>()}),
    ];
    Ok(lib)
}

impl Library {
    pub fn file(&self, id: i64, kind: &str) -> Result<&Value> {
        self.files
            .get(&id)
            .filter(|f| f["type"] == kind)
            .ok_or_else(|| Error::new(404, "File unavailable."))
    }
    pub fn title(&self, key: &str) -> Result<&Value> {
        self.titles
            .get(key)
            .ok_or_else(|| Error::new(404, "Title unavailable."))
    }
    pub fn detail(&self, key: &str) -> Result {
        let t = self.title(key)?;
        let item = &t["item"];
        let movie = item["kind"] == "movie";
        let files = array(&t["files"]);
        let mut episodes = vec![];
        if !movie {
            let mut versions = HashMap::<&str, Vec<&Value>>::new();
            for f in files {
                versions.entry(text(&f["signature"])).or_default().push(f)
            }
            for f in array(&t["ordered"]) {
                let signature = text(&f["signature"]);
                let mut ep = t["details"]["episodes"][signature].clone();
                merge(&mut ep, &f["episodeData"]);
                let minutes = (num(&f["duration"]) / 60.).round() as i64;
                let mut row = target(f);
                row["title"] = if text(&f["episodeName"]).is_empty() {
                    json!(format!("Episode {}", f["episode"]))
                } else {
                    f["episodeName"].clone()
                };
                row["season"] = f["season"].clone();
                row["episode"] = f["episode"].clone();
                row["overview"] = ep["overview"].clone();
                row["still"] = ep["still"].clone();
                row["runtime"] = if minutes > 0 {
                    json!(minutes)
                } else {
                    ep["runtime"].clone()
                };
                row["watched"] = f["watched"].clone();
                row["progress"] = json!(fraction(f));
                if let Some(group) = versions.get(signature).filter(|v| v.len() > 1) {
                    row["versions"] = json!(group.iter().map(|f| version(f)).collect::<Vec<_>>())
                }
                episodes.push(row);
            }
        }
        let similar = self
            .all
            .iter()
            .filter(|i| {
                i["key"] != item["key"]
                    && array(&i["genres"])
                        .iter()
                        .any(|g| array(&item["genres"]).contains(g))
            })
            .take(18)
            .collect::<Vec<_>>();
        let collection = &t["details"]["collection"];
        let mut result = json!({"item":item,"play":target(&t["current"]),"episodes":episodes,
            "cast":array(&t["people"]).iter().map(|person|&person["name"]).collect::<Vec<_>>(),
            "people":t["people"],"crew":t["crew"],"similar":similar,"collection":null});
        if movie && files.len() > 1 {
            result["versions"] = json!(files.iter().map(version).collect::<Vec<_>>())
        }
        if !collection.is_null() {
            result["collection"] = json!({"name":collection["name"],"items":self.values.iter().filter(|other|
                other["item"]["key"]!=item["key"]&&other["details"]["collection"]["id"]==collection["id"])
                .map(|other|&other["item"]).collect::<Vec<_>>()})
        }
        Ok(result)
    }
    pub fn technical(&self) -> Value {
        let mut facts = json!({});
        let mut franchises = BTreeMap::new();
        for t in &self.values {
            facts[identity(&t["item"])] = facts_for(t, &self.profile, &self.subtitles);
            if let Some(group) = t["details"].get("collection").filter(|g| g.is_object()) {
                let mut group = group.clone();
                let parts =
                    if self.profile["maturity"] == "all" && self.profile["folders"].is_null() {
                        array(&group["parts"])
                    } else {
                        &[]
                    };
                group["parts"] = json!(parts);
                franchises.insert(id(&group["id"]), group);
            }
        }
        json!({"facts":facts,"franchises":franchises.into_values().collect::<Vec<_>>()})
    }
    pub fn queue(&self, input: &Value) -> Result {
        let request = QueueRequest::parse(input, 10_000)?;
        let mut tracks = vec![];
        for &key in &request.keys {
            if let Some(episode) = key.strip_prefix("episode-") {
                if let Some(f) = episode
                    .parse::<i64>()
                    .ok()
                    .and_then(|n| self.files.get(&n))
                    .filter(|v| v["type"] == "episode")
                {
                    let mut track = target(f);
                    track["key"] = json!(key);
                    tracks.push(track);
                }
                continue;
            }
            let Some(t) = self.titles.get(key) else {
                continue;
            };
            if request.episodes.is_empty() || t["item"]["kind"] == "movie" {
                let mut track = target(&t["current"]);
                track["key"] = json!(identity(&t["item"]));
                tracks.push(track);
            } else {
                for f in array(&t["ordered"]) {
                    if request.includes(id(&f["season"]), f["watched"] == true) {
                        tracks.push(target(f));
                    }
                }
            }
        }
        request.order(&mut tracks);
        Ok(request.finish(tracks))
    }
}

/// Normalized queue selection shared by the two storage adapters. Keep paths
/// private and choose the first *available* item after checking the desktop's
/// mounts. A shuffled session always starts from the beginning of each item.
pub(crate) struct QueueRequest<'a> {
    pub keys: Vec<&'a str>,
    pub episodes: &'a str,
    season: Option<i64>,
    pub first: bool,
}

impl<'a> QueueRequest<'a> {
    pub fn parse(input: &'a Value, limit: usize) -> Result<Self> {
        check(
            strings(&input["keys"], limit)
                && (input["episodes"].is_null()
                    || input["episodes"] == false
                    || matches!(
                        input["episodes"].as_str(),
                        Some("" | "all" | "watched" | "unwatched" | "one")
                    ))
                && (input["season"].is_null() || input["season"].as_i64().is_some_and(|v| v >= 0)),
        )?;
        let mut seen = HashSet::new();
        let keys = array(&input["keys"])
            .iter()
            .map(text)
            .filter(|key| seen.insert(*key))
            .collect();
        let episodes = text(&input["episodes"]);
        Ok(Self {
            keys,
            episodes,
            season: input["season"].as_i64(),
            first: input["first"] == true || episodes == "one",
        })
    }
    pub fn includes(&self, season: i64, watched: bool) -> bool {
        self.season.is_none_or(|n| n == season)
            && (self.episodes != "watched" || watched)
            && (self.episodes != "unwatched" || !watched)
    }
    pub fn order<T>(&self, tracks: &mut [T]) {
        if !self.episodes.is_empty() {
            tracks.shuffle(&mut rand::thread_rng());
        }
    }
    pub fn finish(&self, mut tracks: Vec<Value>) -> Value {
        if self.first {
            tracks.truncate(1);
        }
        if !self.episodes.is_empty() {
            for track in &mut tracks {
                track["resume"] = json!(0);
            }
        }
        Value::Array(tracks)
    }
}
