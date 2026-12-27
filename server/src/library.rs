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

mod cache;
pub(crate) use cache::{build, Cache};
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
    pub fn shared(&self, key: &str) -> Option<Arc<Value>> {
        self.0.get(key).cloned()
    }
}

// The file index, playback selection and episode order all point into the
// same immutable title. Audio tracks, subtitles and probe results live once.
#[derive(Default)]
pub struct Files(BTreeMap<i64, (Arc<Value>, usize)>);
impl Files {
    pub fn get(&self, key: &i64) -> Option<&Value> {
        let (title, index) = self.0.get(key)?;
        title["files"].get(*index)
    }
}

pub(crate) fn ordered(t: &Value) -> impl ExactSizeIterator<Item = &Value> + Clone {
    array(&t["ordered"])
        .iter()
        .map(|n| &t["files"][id(n) as usize])
}

pub(crate) fn current(t: &Value) -> &Value {
    &t["files"][id(&t["current"]) as usize]
}

#[derive(Default)]
pub struct Library {
    pub files: Files,
    pub titles: Titles,
    pub values: Vec<Arc<Value>>,
    pub all: Vec<Value>,
    pub continuing: Vec<Value>,
    pub rows: Vec<Value>,
    pub featured: Value,
    pub edits: Value,
    pub overrides: Value,
    pub(crate) revision: String,
    profile: Value,
    states: HashMap<i64, Progress>,
    listed: HashSet<String>,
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

#[derive(Default, PartialEq)]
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

fn in_list(item: &Value, files: &[Value], listed: &HashSet<String>) -> bool {
    listed.contains(text(&item["key"]))
        || listed.contains(&identity(item))
        || files.iter().any(|f| listed.contains(text(&f["sourceKey"])))
}

/// Both hosts supply one preferred copy per episode, in season order.
pub(crate) struct EpisodeState<T> {
    pub regular: bool,
    pub watched: bool,
    pub started: bool,
    pub last: Option<T>,
}

pub(crate) fn next_episode<T: Ord>(
    episodes: impl Iterator<Item = EpisodeState<T>> + Clone,
) -> Option<usize> {
    // A completed special doesn't move the regular season cursor. When several
    // episodes are marked watched together, continue after the last one.
    let recent = |regular: bool| {
        episodes
            .clone()
            .enumerate()
            .filter(|(_, e)| e.last.is_some() && (!regular || e.regular))
            .reduce(|a, b| match b.1.last.cmp(&a.1.last) {
                Ordering::Greater => b,
                Ordering::Equal if a.1.watched && b.1.watched => b,
                _ => a,
            })
    };
    let (index, last) = recent(false)?;
    if !last.watched {
        return last.started.then_some(index);
    }
    let (after, base) = if last.regular {
        (index, last)
    } else {
        recent(true)?
    };
    if !base.watched && base.started {
        return Some(after);
    }
    episodes
        .enumerate()
        .skip(after + 1)
        .find(|(_, e)| e.regular && !e.watched)
        .map(|(i, _)| i)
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
    let mut indices: Vec<usize> = vec![];
    for (i, f) in files.iter().enumerate() {
        if let Some(prev) = indices
            .last_mut()
            .filter(|v| files[**v]["signature"] == f["signature"])
        {
            if id(&f["stamp"]) > id(&files[*prev]["stamp"]) {
                *prev = i
            }
        } else {
            indices.push(i)
        }
    }
    let ordered = || indices.iter().map(|&i| &files[i]);
    let stamp = ordered().map(|f| id(&f["stamp"])).max().unwrap_or_default();
    let unwatched = |&i: &usize| files[i]["watched"] != true;
    let resume = if movie {
        (stamp > 0 && unwatched(&indices[0])).then_some(indices[0])
    } else {
        next_episode(ordered().map(|f| {
            let last = id(&f["stamp"]);
            EpisodeState {
                regular: id(&f["season"]) > 0,
                watched: f["watched"] == true,
                started: num(&f["resume"]) > 0.,
                last: (last > 0).then_some(last),
            }
        }))
        .map(|i| indices[i])
    };
    // Explicit Play can restart a finished show even with no next episode.
    let regular = || {
        indices
            .iter()
            .copied()
            .filter(|&i| id(&files[i]["season"]) > 0)
    };
    let selected = resume
        .or_else(|| regular().find(unwatched))
        .or_else(|| regular().next())
        .unwrap_or(indices[0]);
    let current = &files[selected];
    item["libraries"] = json!(unique(files.iter().map(folder)));
    item["badges"] = json!(unique([
        current["info"]["resolution"].clone(),
        current["info"]["hdr"].clone(),
        current["info"]["tech"]["audio_codec"].clone()
    ]));
    item["seasonCount"] = json!(if movie {
        0
    } else {
        ordered()
            .map(|f| id(&f["season"]))
            .collect::<HashSet<_>>()
            .len()
    });
    item["watched"] = json!(ordered().all(|f| f["watched"] == true));
    item["lastWatchedAt"] = json!(DateTime::<Utc>::from_timestamp_millis(stamp)
        .filter(|_| stamp != 0)
        .map(|d| d.to_rfc3339_opts(SecondsFormat::Millis, true)));
    item["myList"] = json!(in_list(&item, &files, listed));
    item["progress"] = json!(if current["watched"] == true {
        0.
    } else {
        fraction(current)
    });
    // A previous version of this title may have been in Continue Watching.
    if let Some(fields) = item.as_object_mut() {
        fields.remove("hint");
    }
    t["continuing"] = json!(resume.is_some());
    if resume.is_some() {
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
    if movie {
        item["runtime"] = if minutes > 0 {
            json!(minutes)
        } else {
            t["runtime"].clone()
        }
    }
    t["item"] = item;
    t["current"] = json!(selected);
    t["ordered"] = json!(indices);
    t["files"] = Value::Array(files);
}

/// Desktop can resume a ready copy while another version is still downloading,
/// so each host chooses its eligible rows before applying the common order.
pub(crate) fn recent_first(mut items: Vec<Value>) -> Vec<Value> {
    items.sort_by(|a, b| text(&b["lastWatchedAt"]).cmp(text(&a["lastWatchedAt"])));
    items
}

fn project(h: &Host, p: &Value, revision: String, previous: Option<&Library>) -> Result<Library> {
    let owner = id(&p["id"]);
    let states = progress(h, owner)?;
    // A catalog save can predate the first local file. Include its stable
    // identity when projecting the library, without reading every saved card.
    let listed = {
        let db = h.db.conn();
        let mut query = db
            .prepare_cached("SELECT key FROM state WHERE owner=? AND area IN ('listed','saved')")?;
        let keys = query.query_map([owner], |r| r.get::<_, String>(0))?;
        keys.collect::<rusqlite::Result<HashSet<_>>>()?
    };
    let mut lib = Library {
        profile: p.clone(),
        revision,
        states,
        listed,
        ..Default::default()
    };
    if let Some(old) = previous {
        lib.subtitles = old.subtitles.clone();
        lib.edits = old.edits.clone();
        lib.overrides = old.overrides.clone();
        let list_changed = old.listed != lib.listed;
        for title in &old.values {
            let files = array(&title["files"]);
            let item = &title["item"];
            let changed = (list_changed && item["myList"] != in_list(item, files, &lib.listed))
                || files.iter().any(|f| {
                    let key = id(&f["id"]);
                    old.states.get(&key) != lib.states.get(&key)
                });
            if changed {
                let mut updated = (**title).clone();
                prepare_title(&mut updated, &lib.states, &lib.listed);
                lib.add(Arc::new(updated));
            } else {
                lib.add(title.clone());
            }
        }
    } else {
        lib.subtitles =
            h.db.try_rows("subtitles", 0)?
                .into_iter()
                .filter_map(|(key, mut rows)| {
                    let records = rows.as_array_mut()?;
                    records.retain(|row| crate::playback::caption_present(h, row));
                    (!records.is_empty()).then_some((key, rows))
                })
                .collect();
        lib.edits = Value::Object(h.db.try_rows("edits", 0)?.into_iter().collect());
        lib.overrides = Value::Object(h.db.try_rows("art", 0)?.into_iter().collect());
        group_titles(h, p, &mut lib);
    }
    lib.finish();
    Ok(lib)
}

fn group_titles(h: &Host, p: &Value, lib: &mut Library) {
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
        t["reference"] = json!(reference);
        t["runtime"] = t["item"]["runtime"].clone();
        prepare_title(&mut t, &lib.states, &lib.listed);
        lib.add(Arc::new(t));
    }
}

impl Library {
    fn add(&mut self, title: Arc<Value>) {
        if title["continuing"] == true {
            self.continuing.push(title["item"].clone());
        }
        self.all.push(title["item"].clone());
        self.titles
            .0
            .insert(text(&title["reference"]).to_owned(), title.clone());
        for (i, f) in array(&title["files"]).iter().enumerate() {
            self.titles
                .0
                .insert(text(&f["sourceKey"]).to_owned(), title.clone());
            self.files.0.insert(id(&f["id"]), (title.clone(), i));
        }
        self.values.push(title);
    }
    fn finish(&mut self) {
        self.continuing = recent_first(std::mem::take(&mut self.continuing));
        self.featured = self
            .all
            .iter()
            .find(|t| !text(&t["backdrop"]).is_empty() && t["watched"] != true)
            .or_else(|| self.all.iter().find(|t| !text(&t["poster"]).is_empty()))
            .cloned()
            .unwrap_or_default();
        self.rows = vec![
            json!({"title":"Continue Watching","items":self.continuing}),
            json!({"title":"My List","items":self.all.iter().filter(|t|t["myList"]==true).collect::<Vec<_>>()}),
        ];
    }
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
            for f in ordered(t) {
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
        let mut result = json!({"item":item,"play":target(current(t)),"episodes":episodes,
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
                let mut track = target(current(t));
                track["key"] = json!(identity(&t["item"]));
                tracks.push(track);
            } else {
                for f in ordered(t) {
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
