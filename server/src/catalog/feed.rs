//! Bounded provider refresh and profile-local Home paging. Only public
//! provider fields are written to the shared discovery cache.
use super::{
    model::{strings, Interests, Profile},
    *,
};
use std::{
    collections::{HashSet, VecDeque},
    sync::{
        atomic::{AtomicI64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

#[derive(Default)]
pub(super) struct Feed {
    cache: Pending,
    cursors: Mutex<VecDeque<Arc<Cursor>>>,
}

struct Cursor {
    token: String,
    kind: String,
    session: String,
    profile: i64,
    until: AtomicI64,
    state: Mutex<Continuation>,
}

impl Feed {
    pub fn revoke(&self, session: Option<&str>, profile: Option<i64>) {
        self.cursors
            .lock()
            .retain(|c| Some(c.session.as_str()) != session && Some(c.profile) != profile);
    }
    pub fn sweep(&self) {
        self.cursors
            .lock()
            .retain(|c| c.until.load(Ordering::Relaxed) > now());
    }
    pub fn close(&self) {
        self.cursors.lock().clear();
    }
}

#[derive(Clone)]
pub(super) struct Pool {
    pub source: &'static str,
    pub title: String,
    pub items: Vec<Value>,
    param: String,
    offset: i64,
    total: Option<i64>,
}
impl Pool {
    pub fn key(&self) -> String {
        if self.param.is_empty() {
            self.source.into()
        } else {
            format!("{}:{}", self.source, self.param)
        }
    }
    fn new(source: &'static str, title: impl Into<String>, param: impl Into<String>) -> Self {
        Self {
            source,
            title: title.into(),
            param: param.into(),
            items: vec![],
            offset: 0,
            total: None,
        }
    }
    fn cache_key(&self, kind: &str) -> String {
        let version = if self.source == "detail" { 1 } else { 2 };
        format!("browse:{version}:{kind}:{}", self.key())
    }
    fn page(&self, h: &Host, kind: &str, n: i64) -> Result {
        let (source, filters) = match self.source {
            "related" => {
                return metadata::recommendations(h, kind, self.param.parse().unwrap_or(0), n)
            }
            "genre" => ("discover", json!({"genre":self.param,"rating":6.5})),
            "limited" => ("discover", json!({"limited":true})),
            "gems" => (
                "discover",
                json!({"rating":7,"minVotes":40,"maxVotes":1499}),
            ),
            k => (k, json!({})),
        };
        metadata::catalog(h, kind, source, n, "", &filters)
    }
    fn preview(&self, h: &Host, kind: &str, valid: impl Fn() -> bool) -> Result {
        let mut offset = 1;
        let mut total = 1;
        let items = match self.source {
            "detail" => {
                let item = self.items.first().ok_or_else(|| Error::status(404))?;
                vec![public(&metadata::catalog_detail(h, item)?)]
            }
            "person" => {
                let credits = metadata::person_titles(h, kind, &json!(self.param))?;
                list(&credits).iter().take(60).map(public).collect()
            }
            _ => {
                let first = self.page(h, kind, 1)?;
                let mut items = list(&first["items"]).iter().map(public).collect::<Vec<_>>();
                total = id(&first["pages"]);
                let limit = if self.source == "gems" { 3 } else { 2 };
                while offset < limit.min(total) && valid() {
                    let Ok(next) = self.page(h, kind, offset + 1) else {
                        break;
                    };
                    items.extend(list(&next["items"]).iter().map(public));
                    offset += 1;
                    total = id(&next["pages"]);
                }
                items
            }
        };
        Ok(json!({"items":items,"offset":offset,"total":total}))
    }
}

fn public(item: &Value) -> Value {
    let mut card = json!({});
    for field in [
        "id",
        "kind",
        "title",
        "overview",
        "year",
        "genres",
        "people",
        "language",
        "keywords",
        "poster",
        "backdrop",
        "lastSeason",
        "voteAverage",
        "releaseDate",
        "votes",
        "popularity",
        "logo",
    ] {
        if let Some(v) = item.get(field) {
            card[field] = v.clone();
        }
    }
    card
}

fn spotlight(p: &Profile, tastes: &Interests, favorite: Option<&str>) -> Option<&'static str> {
    let totals = &tastes.genres.totals;
    let choices = [
        "Comedy",
        "Mystery",
        "Animation",
        "Science Fiction",
        "Documentary",
        "Action & Adventure",
        "Crime",
        "Adventure",
        "Drama",
        "Sci-Fi & Fantasy",
        "Thriller",
        "Family",
        "Fantasy",
        "Romance",
        "Action",
        "Horror",
    ]
    .into_iter()
    .filter(|g| {
        genre_allowed(&p.kind, g)
            && Some(*g) != favorite
            && totals.get(*g).copied().unwrap_or_default() >= 0.
    })
    .collect::<Vec<_>>();
    if choices.is_empty() {
        return None;
    }
    let mut pool = choices
        .iter()
        .copied()
        .filter(|g| !totals.contains_key(*g))
        .collect::<Vec<_>>();
    if pool.is_empty() {
        pool = choices;
        pool.sort_by(|a, b| totals[*a].total_cmp(&totals[*b]));
        pool.truncate(4);
    }
    Some(pool[p.day % pool.len()])
}

fn tasks(p: &Profile) -> Vec<Pool> {
    let movie = p.kind == "movie";
    let mut jobs = vec![Pool::new("trending", "Trending This Week", "")];
    if !movie {
        jobs.push(Pool::new("new", "Airing This Week", ""));
    }
    let tastes = Interests::new(p);
    let mut rotation = tastes.groups.clone();
    if !rotation.is_empty() {
        let offset = p.day % rotation.len();
        rotation.rotate_left(offset);
    }
    let anchors = tastes
        .anchors
        .iter()
        .map(|&i| &tastes.examples[i])
        .collect::<Vec<_>>();
    let first = rotation
        .first()
        .and_then(|g| {
            anchors
                .iter()
                .copied()
                .find(|s| strings(&s.item["genres"]).any(|k| k == g))
        })
        .or_else(|| anchors.first().copied());
    let mut other = None;
    for genre in rotation.iter().skip(1) {
        other = anchors.iter().copied().find(|s| {
            let genres = &s.item["genres"];
            strings(genres).any(|g| g == genre) && !strings(genres).any(|g| g == rotation[0])
        });
        if other.is_some() {
            break;
        }
    }
    if other.is_none() && tastes.confidence >= 1. / 3. {
        if let Some(a) = first {
            let known = list(&a.item["genres"]);
            other = anchors.iter().copied().find(|s| {
                let genres = list(&s.item["genres"]);
                !genres.is_empty() && !genres.iter().any(|g| known.contains(g))
            });
        }
    }
    for seed in [first, other].into_iter().flatten() {
        jobs.push(Pool::new(
            "related",
            format!("Because you {} {}", seed.reason, text(&seed.item["title"])),
            id(&seed.item["id"]).to_string(),
        ));
    }
    jobs.push(Pool::new("top", "Top Rated", ""));
    jobs.push(Pool::new("gems", "Hidden Gems", ""));
    jobs.push(Pool::new(
        "popular",
        if movie {
            "Popular Movies"
        } else {
            "Popular Series"
        },
        "",
    ));
    let favorite = rotation
        .iter()
        .chain(&tastes.genres.repeated)
        .map(String::as_str)
        .find(|g| genre_allowed(&p.kind, g));
    if let Some(g) = favorite {
        jobs.push(Pool::new("genre", format!("{g} Favorites"), g));
    }
    if let Some(g) = spotlight(p, &tastes, favorite) {
        jobs.push(Pool::new("genre", format!("Spotlight on {g}"), g));
    }
    if let Some(person) = tastes.people.repeated.first() {
        jobs.push(Pool::new("person", format!("More from {person}"), person));
    }
    if !movie {
        jobs.push(Pool::new("limited", "Limited Series", ""));
    }
    jobs.push(Pool::new("upcoming", "Coming Soon", ""));
    jobs
}

fn refresh(c: &Context, kind: &str, pools: &mut [Pool], deadline: Instant, detail: bool) -> bool {
    let mut queue = VecDeque::new();
    for (i, pool) in pools.iter_mut().enumerate() {
        let cache_key = pool.cache_key(kind);
        let mut row = c.h.db.read("discover", 0, &cache_key);
        if row.is_null() && !detail && pool.source != "gems" {
            row =
                c.h.db
                    .read("discover", 0, format!("browse:1:{kind}:{}", pool.key()));
            if !row.is_null() {
                row["time"] = json!(0);
            }
        }
        let mut job = pool.clone();
        if !detail {
            job.items.clear();
        }
        pool.items = list(&row["items"]).iter().map(public).collect();
        pool.offset = if pool.source == "person" {
            0
        } else {
            pool.items.len() as i64 / 20
        };
        let ttl = if detail { 86_400_000 } else { 21_600_000 };
        if row.is_null()
            || now().saturating_sub(id(&row["time"])) >= ttl
            || (detail && pool.items.is_empty())
        {
            queue.push_back((i, cache_key, job));
        }
    }
    let concurrency = queue.len().min(if detail { 2 } else { 3 });
    if concurrency == 0 || Instant::now() >= deadline {
        return true;
    }
    let queue = Arc::new(Mutex::new(queue));
    let (tx, rx) = mpsc::channel();
    for _ in 0..concurrency {
        let (ctx, kind, jobs, send) = (c.clone(), kind.to_owned(), queue.clone(), tx.clone());
        let _ = std::thread::Builder::new()
            .name("catalog-preview".into())
            .spawn(move || {
                let h = &ctx.h;
                let valid = || Instant::now() < deadline && !h.stopped() && ctx.authorize().is_ok();
                while valid() {
                    let Some((idx, key, pool)) = jobs.lock().pop_front() else {
                        break;
                    };
                    let data = h.catalog.feed.cache.run(&key, 12, "Catalog busy.", || {
                        let data = pool.preview(h, &kind, valid)?;
                        if valid() {
                            let _ = h.db.put(
                                "discover",
                                0,
                                &key,
                                &json!({"items":data["items"],"time":now()}),
                            );
                            let _ = h.db.trim("discover", 0, 192);
                        }
                        Ok(data)
                    });
                    if send.send((idx, data)).is_err() {
                        break;
                    }
                }
            });
    }
    drop(tx);
    let (mut received, mut failed) = (false, 0);
    while let Ok((idx, data)) = rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
    {
        if let Ok(data) = data {
            let pool = &mut pools[idx];
            pool.items = list(&data["items"]).to_vec();
            pool.offset = id(&data["offset"]);
            pool.total = data["total"].as_i64();
            received = true;
        } else {
            failed += 1;
            if failed >= 3 && !received {
                queue.lock().clear();
                break;
            }
        }
    }
    failed == 0 || received
}

fn enrich(c: &Context, p: &mut Profile, pools: &mut Vec<Pool>, deadline: Instant) {
    let fav = p
        .seeds
        .iter()
        .enumerate()
        .filter(|(_, s)| s.item["kind"] == p.kind && id(&s.item["id"]) > 0 && s.weight > 0.);
    let mut recent: Vec<_> = fav
        .clone()
        .filter(|(_, s)| p.kind == "tv" && s.season > 0)
        .collect();
    recent.sort_by(|(_, a), (_, b)| b.last.cmp(&a.last));
    let mut seen = HashSet::new();
    let best = recent
        .into_iter()
        .take(2)
        .chain(fav)
        .filter(|(i, _)| seen.insert(*i))
        .map(|(i, _)| i)
        .take(4)
        .collect::<Vec<_>>();
    let mut details: Vec<_> = best
        .iter()
        .map(|&i| {
            let item = &p.seeds[i].item;
            let mut pool = Pool::new("detail", "", id(&item["id"]).to_string());
            pool.items.push(item.clone());
            pool
        })
        .collect();
    refresh(c, &p.kind, &mut details, deadline, true);
    let mut returning = Pool::new("returning", "New Seasons of Shows You Watched", "");
    for (i, detail) in best.into_iter().zip(details) {
        let Some(data) = detail.items.first() else {
            continue;
        };
        let seed = &mut p.seeds[i];
        if p.kind == "tv" && seed.season > 0 && id(&data["lastSeason"]) > seed.season {
            returning.items.push(data.clone());
        }
        let needs_tags = seed.watched && seed.item["keywords"].is_null();
        seed.item = model::enrich(&seed.item, data.clone());
        if needs_tags && data["keywords"].is_array() && !c.h.stopped() && c.authorize().is_ok() {
            let _ = c.h.db.put(
                "enriched",
                c.profile(),
                key(&seed.item),
                &metadata::card(&seed.item),
            );
            let _ = c.h.db.trim("enriched", c.profile(), 256);
        }
    }
    if !returning.items.is_empty() {
        pools.push(returning);
    }
}

struct Continuation {
    profile: Profile,
    previous: HashSet<String>,
    seen: HashSet<i64>,
    candidates: VecDeque<Value>,
    queue: VecDeque<Pool>,
    buffered: bool,
    step: i64,
    last: Value,
}

fn pages(profile: &Profile, pools: &[Pool]) -> VecDeque<Pool> {
    let mut genres = vec![
        "Action",
        "Action & Adventure",
        "Adventure",
        "Animation",
        "Comedy",
        "Crime",
        "Documentary",
        "Drama",
        "Family",
        "Fantasy",
        "History",
        "Horror",
        "Kids",
        "Music",
        "Mystery",
        "Reality",
        "Romance",
        "Sci-Fi & Fantasy",
        "Science Fiction",
        "Thriller",
        "War",
        "War & Politics",
        "Western",
    ];
    genres.retain(|g| genre_allowed(&profile.kind, g));
    let offset = profile.day % genres.len();
    genres.rotate_left(offset);
    let mut jobs = genres
        .into_iter()
        .map(|g| Pool::new("genre", "", g))
        .collect::<Vec<_>>();
    jobs.insert(jobs.len() / 2, Pool::new("top", "", ""));
    jobs.push(Pool::new("popular", "", ""));
    jobs.into_iter()
        .filter_map(|mut pool| {
            if let Some(loaded) = pools.iter().find(|p| p.key() == pool.key()) {
                pool.offset = loaded.offset;
                pool.total = loaded.total;
            }
            pool.total.is_none_or(|n| pool.offset < n).then_some(pool)
        })
        .collect()
}

impl Continuation {
    fn remember(&mut self, rows: &[Value]) {
        for r in rows {
            self.previous.insert(text(&r["key"]).into());
            self.previous.insert(text(&r["title"]).into());
            self.seen
                .extend(list(&r["items"]).iter().map(|v| id(&v["id"])));
        }
        self.candidates
            .retain(|v| !self.seen.contains(&id(&v["id"])));
    }
    fn add(&mut self, items: &[Value]) {
        for item in items {
            let n = id(&item["id"]);
            if self.seen.contains(&n)
                || item["kind"] != self.profile.kind
                || text(&item["poster"]).is_empty()
                || id(&item["year"]) == 0
            {
                continue;
            }
            if let Some(existing) = self.candidates.iter_mut().find(|v| v["id"] == n) {
                *existing = item.clone();
                continue;
            }
            if self.candidates.len() >= 160 {
                self.candidates.pop_front();
            }
            self.candidates.push_back(item.clone());
        }
    }
    fn choose(&mut self) -> Vec<Value> {
        if self.candidates.len() < 5 {
            return vec![];
        }
        let mut pool = Pool::new("popular", "", "");
        pool.items = self.candidates.iter().cloned().collect();
        let rows = rank::more(&self.profile, &pool, &self.previous);
        self.remember(&rows);
        rows
    }
    fn read(&mut self, c: &Context) -> Result {
        if self.buffered {
            let rows = self.choose();
            if !rows.is_empty() {
                return Ok(
                    json!({"rows":rows,"more":!self.queue.is_empty() || self.candidates.len()>=5}),
                );
            }
            self.buffered = false;
        }
        // Advance neither cursor when either provider page fails. A retry
        // must not silently skip the failed page or duplicate a partial batch.
        let pages = self
            .queue
            .iter()
            .take(2)
            .map(|p| p.page(&c.h, &self.profile.kind, p.offset + 1))
            .collect::<Result<Vec<_>>>()?;
        c.authorize()?;
        for page in pages {
            let mut job = self.queue.pop_front().unwrap();
            self.add(list(&page["items"]));
            job.offset += 1;
            if job.offset < id(&page["pages"]) {
                self.queue.push_back(job);
            }
        }
        let rows = self.choose();
        self.buffered = rows.len() == 3 && self.candidates.len() >= 5;
        Ok(json!({"rows":rows,"more":!self.queue.is_empty() || self.buffered}))
    }
}

pub(super) fn home(c: &Context, kind: &str) -> Result {
    if !metadata::enabled(&c.h) {
        return Ok(json!([]));
    }
    let mut profile = Profile::new(c, kind)?;
    let mut pools = tasks(&profile);
    let deadline = Instant::now() + Duration::from_millis(5500);
    let online = refresh(c, kind, &mut pools, deadline, false);
    enrich(
        c,
        &mut profile,
        &mut pools,
        if online { deadline } else { Instant::now() },
    );
    c.authorize()?;
    let mut rows = rank::home(&profile, &pools);
    if rows.is_empty() {
        return Ok(json!([]));
    }
    let mut state = Continuation {
        queue: pages(&profile, &pools),
        profile,
        previous: HashSet::new(),
        seen: HashSet::new(),
        candidates: VecDeque::new(),
        buffered: true,
        step: 0,
        last: Value::Null,
    };
    state.remember(&rows);
    for pool in &pools {
        if !matches!(pool.source, "related" | "person" | "returning" | "upcoming") {
            state.add(&pool.items);
        }
    }
    let token = random();
    rows[0]["cursor"] = json!(token);
    for row in &mut rows {
        if let Some(items) = row["items"].as_array_mut() {
            items.truncate(32);
        }
    }
    let mut cursors = c.h.catalog.feed.cursors.lock();
    if cursors.len() >= 12 {
        cursors.pop_front();
    }
    cursors.push_back(Arc::new(Cursor {
        token,
        session: c.session.clone(),
        profile: c.profile(),
        kind: kind.into(),
        until: AtomicI64::new(now() + 3_600_000),
        state: Mutex::new(state),
    }));
    Ok(Value::Array(rows))
}

pub(super) fn more(c: &Context, kind: &str) -> Result {
    let cursor =
        c.h.catalog
            .feed
            .cursors
            .lock()
            .iter()
            .find(|s| {
                s.token == c.query["cursor"]
                    && s.kind == kind
                    && s.session == c.session
                    && s.profile == c.profile()
                    && s.until.load(Ordering::Relaxed) > now()
            })
            .cloned()
            .ok_or_else(|| Error::new(410, "Refresh Home to keep browsing."))?;
    let step = id(&c.query["step"]);
    let mut state = cursor.state.lock();
    if state.step == step && !state.last.is_null() {
        return Ok(state.last.clone());
    }
    check(step == state.step + 1 && state.last["more"] != false)?;
    let batch = state.read(c)?;
    c.authorize()?;
    state.step = step;
    state.last = batch.clone();
    cursor.until.store(now() + 3_600_000, Ordering::Relaxed);
    Ok(batch)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn home_excludes_owned_and_hidden_and_shares_titles_between_rows() {
        let p = Profile {
            kind: "movie".into(),
            name: "Viewer".into(),
            seeds: vec![],
            day: 12,
            today: "2026-01-01".into(),
            owned: HashSet::from([1]),
            excluded: HashSet::from([2]),
        };
        let mut pool = Pool::new("trending", "Trending This Week", "");
        pool.items=(1..=60).map(|i| json!({"kind":"movie","title":format!("Title {i}"),"id":i,
            "genres":["Crime","Thriller"],"overview":"Two detectives lead a heist.","year":2017,"poster":"a.jpg","votes":800,"voteAverage":7.8})).collect();
        let rows = rank::home(&p, &[pool]);
        assert!(rows.len() >= 2);
        let mut seen = HashSet::new();
        for row in rows {
            for item in list(&row["items"]) {
                let n = id(&item["id"]);
                assert!(n > 2 && seen.insert(n));
            }
        }
    }
}
