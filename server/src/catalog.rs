use crate::{source::Owner, *};
use parking_lot::Mutex;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, OnceLock},
};

mod feed;
mod model;
mod rank;
mod themes;

#[derive(Default)]
pub struct Catalog {
    pub(crate) transfers: video_transfers::Queue,
    pub(crate) following: following::Following,
    pub(crate) trailers: trailers::Trailers,
    pub(crate) scores: Pending,
    feed: feed::Feed,
}

/// Coalesce simultaneous provider lookups, with a separate budget for each
/// service. Network calls never run under the map lock.
#[derive(Default)]
pub(crate) struct Pending(Mutex<HashMap<String, Arc<OnceLock<Result>>>>);
impl Pending {
    pub fn run(
        &self,
        key: &str,
        cap: usize,
        message: &str,
        fetch: impl FnOnce() -> Result,
    ) -> Result {
        let mut tasks = self.0.lock();
        require(tasks.len() < cap || tasks.contains_key(key), 429, message)?;
        let cell = tasks.entry(key.to_owned()).or_default().clone();
        drop(tasks);
        let result = cell.get_or_init(fetch).clone();
        let mut tasks = self.0.lock();
        if tasks.get(key).is_some_and(|t| Arc::ptr_eq(t, &cell)) {
            tasks.remove(key);
        }
        result
    }
}

pub(crate) fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
pub(crate) fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub(crate) fn valid_id(v: &Value) -> bool {
    v.as_i64()
        .is_some_and(|i| (1..=i32::MAX as i64).contains(&i))
}
pub(crate) fn key(item: &Value) -> String {
    format!("{}:{}", text(&item["kind"]), id(&item["id"]))
}

pub fn revoke(h: &Host, session: Option<&str>, profile: Option<i64>) {
    video_transfers::revoke(h, session, profile);
    trailers::revoke(h, session, profile);
    h.catalog.feed.revoke(session, profile);
}
pub fn sweep(h: &Host) {
    video_transfers::sweep(h);
    following::refresh(h);
    trailers::sweep(h);
    h.catalog.feed.sweep();
}
pub fn refresh(h: &Host) {
    sweep(h)
}
pub fn close(h: &Host) {
    video_transfers::close(h);
    trailers::close(h);
    h.catalog.feed.close();
}
pub fn resource(h: &Host, path: &str, headers: &http::HeaderMap, method: &str) -> Result<Resource> {
    trailers::resource(h, path, headers, method)
}

pub(crate) fn kind_of(v: &Value) -> Result<&str> {
    let kind = text(v);
    check(matches!(kind, "movie" | "tv"))?;
    Ok(kind)
}
pub(crate) fn id_of(v: &Value) -> Result<i64> {
    let n = id(v);
    check((1..=i32::MAX as i64).contains(&n))?;
    Ok(n)
}
fn values(h: &Host, area: &str, profile: i64) -> Vec<Value> {
    h.db.rows(area, profile)
        .into_iter()
        .map(|(_, v)| v)
        .collect()
}
fn local(owner: &Owner<'_>, kind: &str, tmdb: i64) -> Result<Arc<Value>> {
    Ok(owner
        .library()?
        .titles
        .shared(&format!("{kind}:{tmdb}"))
        .unwrap_or_default())
}

pub(crate) fn detail(owner: &Owner<'_>, kind: &str, tmdb: i64) -> Result {
    if metadata::enabled(owner.h) {
        return metadata::catalog_detail(
            owner.h,
            &json!({
                "kind":kind,"id":tmdb,"title":"","year":null,"overview":"","poster":null,"backdrop":null,"voteAverage":0
            }),
        );
    }
    let t = local(owner, kind, tmdb)?;
    require(!t.is_null(), 404, "This title is unavailable.")?;
    let mut seasons = BTreeMap::new();
    for f in library::ordered(&t) {
        let no = id(&f["season"]);
        if no > 0 {
            *seasons.entry(no).or_insert(0) += 1;
        }
    }
    let seasons = seasons
        .into_iter()
        .map(|(n, count)| json!({"number":n,"count":count,"name":format!("Season {n}")}))
        .collect();
    let mut d = metadata::card(&t["item"]);
    d["seasons"] = Value::Array(seasons);
    for field in ["imdbId", "certification", "status"] {
        d[field] = json!(text(&t["item"][field]));
    }
    d["runtime"] = t["item"]["runtime"].clone();
    let mut cast = vec![];
    for (group, key) in [("people", "character"), ("crew", "job")] {
        for person in list(&t[group]) {
            let mut item = person.clone();
            item[key] = person["role"].clone();
            cast.push(item);
        }
    }
    d["cast"] = Value::Array(cast);
    Ok(d)
}

pub(crate) fn season_data(owner: &Owner<'_>, d: &Value, n: i64) -> Result {
    if n == 0 || !list(&d["seasons"]).iter().any(|row| row["number"] == n) {
        return Ok(json!({"episodes":[],"complete":false}));
    }
    if metadata::enabled(owner.h) {
        return metadata::catalog_season(owner.h, d, n);
    }
    let t = local(owner, text(&d["kind"]), id(&d["id"]))?;
    let episodes = library::ordered(&t).filter(|f| f["season"] == n).map(|f| {
        let runtime = f["duration"].as_f64().map(|v|(v/60.).round() as i64).filter(|v|*v>0);
        json!({"season_number":n,"episode_number":f["episode"],"runtime":runtime,"air_date":null,
            "title":if text(&f["episodeName"]).is_empty(){&f["label"]}else{&f["episodeName"]}})
    }).collect::<Vec<_>>();
    Ok(json!({"complete":false,"episodes":episodes}))
}

fn aired(e: &Value) -> bool {
    let date = text(&e["air_date"]);
    !date.is_empty()
        && e["airTime"]
            .as_i64()
            .map_or_else(|| date <= day().as_str(), |at| at <= now())
}

fn genre_allowed(kind: &str, genre: &str) -> bool {
    matches!(
        genre,
        "" | "Animation"
            | "Comedy"
            | "Crime"
            | "Documentary"
            | "Drama"
            | "Family"
            | "Mystery"
            | "Western"
    ) || if kind == "movie" {
        matches!(
            genre,
            "Action"
                | "Adventure"
                | "Fantasy"
                | "History"
                | "Horror"
                | "Music"
                | "Romance"
                | "Science Fiction"
                | "TV Movie"
                | "Thriller"
                | "War"
        )
    } else {
        matches!(
            genre,
            "Action & Adventure"
                | "Kids"
                | "News"
                | "Reality"
                | "Sci-Fi & Fantasy"
                | "Soap"
                | "Talk"
                | "War & Politics"
        )
    }
}

/// The desktop adapter passes this exact, checked selection to its TMDB client.
/// Profile credentials and unrecognized client fields never leave the host.
#[derive(serde::Serialize)]
pub(crate) struct BrowseQuery<'a> {
    kind: &'a str,
    list: &'a str,
    page: i64,
    q: &'a str,
    filters: Value,
    similar: Option<i64>,
}

pub(crate) fn browse_query(q: &Value) -> Result<BrowseQuery<'_>> {
    let kind = kind_of(&q["kind"])?;
    let term = text(&q["q"]).trim();
    let page = if q["page"].is_null() {
        1
    } else {
        id_of(&q["page"])?
    };
    check(term.encode_utf16().count() <= 120 && page <= 500)?;
    let category = match text(&q["list"]) {
        k @ ("top" | "new" | "upcoming" | "popular" | "discover") => k,
        _ => "trending",
    };
    let genre = text(&q["genre"]);
    let language = text(&q["language"]);
    check(
        genre_allowed(kind, genre)
            && (language.is_empty()
                || (language.len() == 2 && language.bytes().all(|b| b.is_ascii_lowercase()))),
    )?;
    let mut filters = json!({"limited":kind=="tv" && q["limited"]=="1"});
    if !genre.is_empty() {
        filters["genre"] = json!(genre);
    }
    if !language.is_empty() {
        filters["language"] = json!(language);
    }
    for (field, min, max) in [("year", 1880, 2100), ("rating", 1, 10)] {
        if !q[field].is_null() && q[field] != "" {
            let value = id_of(&q[field])?;
            check((min..=max).contains(&value))?;
            filters[field] = json!(value);
        }
    }
    let similar = if !q["similar"].is_null() && q["similar"] != "" && term.is_empty() {
        Some(id_of(&q["similar"])?)
    } else {
        None
    };
    Ok(BrowseQuery {
        kind,
        list: category,
        page,
        q: term,
        filters,
        similar,
    })
}

fn browse(c: &Context) -> Result {
    let query = browse_query(&c.input)?;
    if !metadata::enabled(&c.h) {
        return Ok(json!({"items":[],"pages":1}));
    }
    let data = if let Some(similar) = query.similar {
        metadata::recommendations(&c.h, query.kind, similar, query.page)?
    } else {
        metadata::catalog(
            &c.h,
            query.kind,
            query.list,
            query.page,
            query.q,
            &query.filters,
        )?
    };
    c.authorize()?;
    Ok(browse_page(data))
}

pub(crate) fn browse_page(mut data: Value) -> Value {
    if let Some(items) = data["items"].as_array_mut() {
        items.retain(|v| {
            !text(&v["title"]).is_empty()
                && (!text(&v["poster"]).is_empty() || !text(&v["backdrop"]).is_empty())
        });
    }
    data
}

fn feedback(c: &Context) -> Result {
    let ratings = c.path == "/catalog/ratings";
    if c.method == "GET" {
        return Ok(Value::Array(values(
            &c.h,
            if ratings { "ratings" } else { "saved" },
            c.profile(),
        )));
    }
    let kind = kind_of(&c.body["kind"])?;
    let tmdb = id_of(&c.body["id"])?;
    let value = c.body.get("value").ok_or_else(|| Error::status(400))?;
    check(if ratings {
        value.is_null() || matches!(text(value), "love" | "like" | "dislike" | "hide")
    } else {
        value.is_boolean()
    })?;
    let set = !value.is_null() && value != false;
    let owner = Owner::viewer(c);
    let item = if set {
        metadata::card(&detail(&owner, kind, tmdb)?)
    } else {
        json!({"kind":kind,"id":tmdb})
    };
    c.authorize()?;
    let h = &c.h;
    if ratings {
        let payload = if set {
            json!({"item":item,"value":value})
        } else {
            Value::Null
        };
        h.db.put("ratings", c.profile(), key(&item), &payload)?;
        h.db.trim("ratings", c.profile(), 5000)?;
    } else {
        metadata::save(h, &c.p, &item, set)?;
        let matched = local(&owner, kind, tmdb)?;
        if let Some(title) = matched["item"]["key"].as_str() {
            h.db.put(
                "listed",
                c.profile(),
                title,
                if set {
                    &Value::Bool(true)
                } else {
                    &Value::Null
                },
            )?;
            h.profile_changed(c.profile());
        }
    }
    Ok(json!({"ok":true}))
}

fn person(c: &Context) -> Result {
    let q = &c.input;
    let person_id = if q["id"].is_null() || q["id"] == "" {
        None
    } else {
        Some(id_of(&q["id"])?)
    };
    let name: String = text(&q["name"]).trim().chars().take(200).collect();
    check(person_id.is_some() || !name.is_empty())?;
    let mut credits = vec![];
    for t in &c.library()?.values {
        let found = list(&t["people"]).iter().chain(list(&t["crew"])).find(|p| {
            if let Some(n) = person_id.filter(|_| id(&p["id"]) > 0) {
                p["id"] == n
            } else {
                text(&p["name"]).to_lowercase() == name.to_lowercase()
            }
        });
        if let Some(p) = found {
            credits.push(json!({"item":t["item"],"role":text(&p["role"])}));
        }
    }
    credits.sort_by_key(|v| std::cmp::Reverse(id(&v["item"]["year"])));
    let person = if metadata::enabled(&c.h) && c.p["maturity"] == "all" {
        metadata::person(&c.h, &json!({"id":person_id,"name":name})).unwrap_or_default()
    } else {
        Value::Null
    };
    c.authorize()?;
    Ok(json!({"person":person,"credits":credits}))
}

pub(crate) struct Availability {
    pub complete: bool,
    pub upcoming: bool,
}

// A dated or undated episode in the host's guide may already be available.
// Only a whole-season request needs every release time to have passed.
pub(crate) fn availability(kind: &str, detail: &Value, data: &Value) -> Availability {
    let all = list(&data["episodes"]);
    let complete = data["complete"] == true && !all.is_empty() && all.iter().all(aired);
    let upcoming = kind == "movie" && text(&detail["releaseDate"]) > day().as_str();
    Availability { complete, upcoming }
}

fn title(c: &Context, kind: &str, tmdb: i64) -> Result {
    let q = &c.input;
    let owner = Owner::viewer(c);
    let d = detail(&owner, kind, tmdb)?;
    let season = if kind != "tv" {
        0
    } else if !q["season"].is_null() {
        id_of(&q["season"])?
    } else if d["seasons"][0]["number"].is_null() {
        1
    } else {
        id_of(&d["seasons"][0]["number"])?
    };
    let data = season_data(&owner, &d, season)?;
    c.authorize()?;
    let Availability { complete, upcoming } = availability(kind, &d, &data);
    let episodes = list(&data["episodes"]);
    if c.method == "GET" {
        return Ok(
            json!({"detail":d,"season":season,"episodes":episodes,"complete":complete,"upcoming":upcoming,
            "allowed":source::allowed(&c.p,kind),"enabled":true,"configured":source::enabled(&c.h)}),
        );
    }
    c.rate("video-request", 16, 60_000)?;
    let stream = c.path == "/catalog/stream";
    let pack = q["fullSeason"] == true;
    require(
        !upcoming && (!pack || (season != 0 && complete && !stream)),
        409,
        "Choose an available release.",
    )?;
    if stream {
        check((1..120).contains(&text(&q["request"]).encode_utf16().count()))?;
    }
    let selected = if season != 0 && !pack {
        let number = id_of(&q["episode"])?;
        let episode = episodes
            .iter()
            .find(|e| e["episode_number"] == number)
            .ok_or_else(|| Error::new(409, "Choose an episode from this season."))?;
        std::slice::from_ref(episode)
    } else {
        episodes
    };
    let result = video_transfers::acquire(&owner, &d, selected, text(&q["quality"]), stream, pack)?;
    if !stream {
        return Ok(result);
    }
    Ok(
        json!({"type":result["type"],"id":result["id"],"label":result["label"],"resume":-1,"sourceQuality":q["quality"]}),
    )
}

pub fn route(c: &Context) -> Result {
    let q = &c.input;
    let h = &c.h;
    c.rate("catalog", 240, 60_000)?;
    let owner = Owner::viewer(c);
    let path = c.path.as_str();
    if path == "/catalog/person" {
        return person(c);
    }
    if path == "/scores" {
        let kind = kind_of(&q["kind"])?;
        let tmdb = id_of(&q["id"])?;
        let t = local(&owner, kind, tmdb)?;
        require(
            (c.p["maturity"] == "all" && c.p["folders"].is_null())
                || (!t.is_null() && t["item"]["key"] == q["item"]),
            404,
            "Invalid request",
        )?;
        c.rate("scores", 40, 60_000)?;
        let response = scores::lookup(h, kind, tmdb, &t["item"])?;
        c.authorize()?;
        return Ok(response);
    }
    require(
        c.p["maturity"] == "all",
        403,
        "Catalog unavailable for this profile.",
    )?;
    match path {
        "/catalog/saved" | "/catalog/ratings" => return feedback(c),
        "/catalog/following" => return following::route(c),
        "/catalog/status"
        | "/catalog/decision"
        | "/catalog/stream/status"
        | "/catalog/stream/cancel" => return video_transfers::action(c),
        "/catalog/auto-check" => return Ok(json!({"count":0})),
        "/catalog/discover" => return feed::home(c, kind_of(&q["kind"])?),
        "/catalog/discover/more" => return feed::more(c, kind_of(&q["kind"])?),
        "/catalog/people" => {
            let query = text(&q["q"]);
            if !metadata::enabled(h) || query.trim().chars().count() < 2 {
                return Ok(json!([]));
            }
            let result = metadata::search_people(h, &query.chars().take(100).collect::<String>())?;
            c.authorize()?;
            return Ok(result);
        }
        "/catalog/credits" => {
            if !metadata::enabled(h) {
                return Ok(json!([]));
            }
            let person = json!({"id":id_of(&q["id"])?,"name":""});
            let mut items = vec![];
            for kind in ["movie", "tv"] {
                items.extend_from_slice(list(&metadata::person_titles(h, kind, &person)?));
            }
            c.authorize()?;
            return Ok(Value::Array(items));
        }
        "/catalog" => return browse(c),
        _ => {}
    }
    let kind = kind_of(&q["kind"])?;
    let tmdb = id_of(&q["id"])?;
    match path {
        "/catalog/logo" => {
            let logo = if metadata::enabled(h) {
                metadata::catalog_logo(h, kind, tmdb)?
            } else {
                local(&owner, kind, tmdb)?["item"]["logo"].clone()
            };
            c.authorize()?;
            Ok(json!({"logo":logo}))
        }
        "/catalog/trailer" => trailers::grant(c, kind, tmdb, local(&owner, kind, tmdb)?.as_ref()),
        "/catalog/title" | "/catalog/request" | "/catalog/stream" => title(c, kind, tmdb),
        _ => Err(Error::new(
            409,
            "No download source is configured on this server.",
        )),
    }
}

pub fn next(c: &Context, f: &Value, title: &Value, check: impl Fn() -> Result<()>) -> Result {
    use episodes::Slot;
    let current = Slot::after(f);
    let tmdb = &title["item"]["tmdbId"];
    let import = text(&f["importKey"]);
    let allowed = c.h.settings().prepare_next
        && source::enabled(&c.h)
        && !import.is_empty()
        && !f["expires"].is_null()
        && source::allowed(&c.p, "tv");
    // A count inferred from local files cannot prove that a season ended.
    if !current.regular()
        || !valid_id(tmdb)
        || !metadata::enabled(&c.h)
        || c.p["maturity"] != "all"
        || (!c.p["folders"].is_null() && !allowed)
    {
        return Ok(episodes::finished(&Value::Null));
    }
    let owner = Owner::viewer(c);
    let d = detail(&owner, "tv", id(tmdb))?;
    check()?;
    let Some(slot) = current.successor(&d) else {
        return Ok(episodes::finished(&d));
    };
    let mut blocked = false;
    for file in list(&title["files"])
        .iter()
        .filter(|file| Slot::of(file) == slot)
    {
        if file["partial"] == true || file["blocked"] == true {
            blocked = true;
        } else if index::current_file(text(&file["full"]), file["fingerprint"].as_str()) {
            return Ok(json!({"ready":{"id":file["id"],"label":file["label"]}}));
        }
    }
    let data = season_data(&owner, &d, slot.season)?;
    check()?;
    let ep = list(&data["episodes"])
        .iter()
        .find(|e| e["season_number"] == slot.season && e["episode_number"] == slot.episode)
        .unwrap_or(&Value::Null);
    if let Some(info) = slot.unavailable(ep, now(), blocked, allowed) {
        return Ok(info);
    }
    let quality = c.body["quality"]
        .as_str()
        .filter(|s| !s.is_empty() && *s != "Auto")
        .unwrap_or_else(|| import.rsplit('/').next().unwrap_or_default());
    let result = match video_transfers::acquire(
        &owner,
        &d,
        std::slice::from_ref(ep),
        quality,
        true,
        false,
    ) {
        Err(e) if e.status == 404 => {
            return Ok(json!({
                "message":format!("{} isn’t available in {quality} yet", slot.name()),
                "retry":true, "alternative":if quality == "4K" { "1080p" } else { "4K" }
            }))
        }
        other => other?,
    };
    Ok(json!({"ready":{"id":result["id"],"label":result["label"]}}))
}
