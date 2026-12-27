//! Rebuild the viewer's taste model from current visible signals only. No
//! learned data or identities are shared across profiles.
use super::*;
use std::collections::HashSet;

#[derive(Clone)]
pub(super) struct Seed {
    pub item: Value,
    pub weight: f64,
    pub reason: &'static str,
    pub watched: bool,
    pub season: i64,
    pub last: String,
}

pub(super) struct Profile {
    pub kind: String,
    pub name: String,
    pub today: String,
    pub day: usize,
    pub seeds: Vec<Seed>,
    pub owned: HashSet<i64>,
    pub excluded: HashSet<i64>,
}

pub(super) fn enrich(previous: &Value, mut item: Value) -> Value {
    if !previous.is_object() {
        return item;
    }
    for field in [
        "title",
        "overview",
        "language",
        "year",
        "releaseDate",
        "voteAverage",
        "votes",
        "genres",
        "keywords",
        "people",
        "poster",
        "backdrop",
    ] {
        let missing = match field {
            "title" => text(&item[field]).trim().is_empty() || item[field] == "Untitled",
            "overview" | "language" => text(&item[field]).is_empty(),
            "voteAverage" => item[field].as_f64().unwrap_or_default() == 0.,
            "genres" | "keywords" | "people" => list(&item[field]).is_empty(),
            _ => item[field].is_null(),
        };
        if missing && previous.get(field).is_some() {
            item[field] = previous[field].clone();
        }
    }
    item
}

pub(super) fn strings(v: &Value) -> impl Iterator<Item = &str> {
    list(v).iter().filter_map(Value::as_str)
}

impl Profile {
    pub fn new(c: &Context, kind: &str) -> Result<Self> {
        let today = day();
        let day = chrono::NaiveDate::parse_from_str(&today, "%Y-%m-%d")
            .ok()
            .and_then(|d| d.and_hms_opt(0, 0, 0))
            .map_or(0, |dt| dt.and_utc().timestamp().max(0) as usize / 86400);
        let mut profile = Self {
            kind: kind.into(),
            name: text(&c.p["name"]).into(),
            today,
            day,
            seeds: vec![],
            owned: HashSet::new(),
            excluded: HashSet::new(),
        };
        let lib = c.library()?;
        let mut positions = HashMap::<String, usize>::new();
        let history = {
            let db = c.h.db.conn();
            let mut query = db.prepare_cached("SELECT id,seconds-excluded_seconds,day FROM history WHERE profile=? AND hidden=0 ORDER BY day DESC LIMIT 4000")?;
            let result = query
                .query_map([c.profile()], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, f64>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            result
        };
        let seeds = &mut profile.seeds;
        let clock = now();
        for (file, seconds, watched) in history {
            if seconds < 90. {
                continue;
            }
            let Some(f) = lib.files.get(&file) else {
                continue;
            };
            let Ok(t) = lib.title(text(&f["key"])) else {
                continue;
            };
            let item = &t["item"];
            if text(&item["title"]).is_empty() {
                continue;
            }
            let days = chrono::NaiveDate::parse_from_str(&watched, "%Y-%m-%d")
                .ok()
                .and_then(|d| d.and_hms_opt(0, 0, 0))
                .map_or(0., |dt| {
                    (clock - dt.and_utc().timestamp_millis()).max(0) as f64 / 86_400_000.
                });
            let duration = f["duration"].as_f64().filter(|n| *n > 0.);
            let fraction = seconds
                / duration.unwrap_or(if item["kind"] == "movie" {
                    7200.
                } else {
                    2700.
                });
            let affinity = if fraction >= 1.65 {
                1.45
            } else if fraction >= 0.78 {
                1.
            } else if fraction >= 0.5 {
                0.45
            } else if days > 14. && fraction < 0.35 && duration.is_some() {
                -0.18
            } else {
                0.
            };
            let weight = affinity * (0.35 + 0.65 * 0.5_f64.powf(days / 180.));
            let tmdb = id(&item["tmdbId"]);
            let k = if tmdb > 0 {
                format!("{}:{tmdb}", text(&item["kind"]))
            } else {
                format!(
                    "{}:{}:{}",
                    text(&item["kind"]),
                    text(&item["title"]),
                    item["year"]
                )
            };
            if let Some(&i) = positions.get(&k) {
                let seed = &mut seeds[i];
                let extra = if seed.weight > 0. && weight > 0. {
                    0.12 * seed.weight.min(weight)
                } else {
                    0.
                };
                seed.weight = (seed.weight.max(weight) + extra).min(1.6);
                seed.season = seed.season.max(id(&f["season"]));
                continue;
            }
            let item = json!({"id":tmdb,"kind":item["kind"],"title":item["title"],"year":item["year"],
                "overview":text(&item["overview"]),"people":list(&t["people"]).iter().map(|v|&v["name"]).collect::<Vec<_>>(),
                "genres":item["genres"],"voteAverage":0,"poster":null,"backdrop":null});
            positions.insert(k, seeds.len());
            seeds.push(Seed {
                item,
                weight,
                watched: true,
                reason: "watched",
                last: watched,
                season: id(&f["season"]),
            });
        }
        let mut saved = values(&c.h, "saved", c.profile());
        for item in &lib.all {
            let tmdb = id(&item["tmdbId"]);
            if tmdb == 0 {
                continue;
            }
            if item["kind"] == kind {
                profile.owned.insert(tmdb);
            }
            if item["myList"] == true {
                let mut card = metadata::card(item);
                card["people"] = Value::Array(
                    list(&item["cast"])
                        .iter()
                        .map(|p| p["name"].clone())
                        .collect(),
                );
                saved.push(card);
            }
        }
        let mut insert = |item: Value, weight: f64, reason: &'static str| {
            if !item.is_object() {
                return;
            }
            let k = key(&item);
            if let Some(&i) = positions.get(&k) {
                let seed = &mut seeds[i];
                if reason == "saved" && seed.weight >= 0.4 {
                    return;
                }
                seed.item = enrich(&seed.item, item);
                seed.weight = weight;
                seed.reason = reason;
            } else {
                positions.insert(k, seeds.len());
                seeds.push(Seed {
                    item,
                    weight,
                    reason,
                    watched: false,
                    season: 0,
                    last: String::new(),
                });
            }
        };
        for item in saved {
            insert(item, 0.4, "saved");
        }
        for mut rating in values(&c.h, "ratings", c.profile()) {
            let (weight, reason) = match text(&rating["value"]) {
                "love" => (2., "loved"),
                "like" => (1.3, "liked"),
                "dislike" => (-1.5, "disliked"),
                "hide" => (-0.65, "hidden"),
                _ => continue,
            };
            insert(rating["item"].take(), weight, reason);
        }
        for s in seeds.iter_mut() {
            if s.item["kind"] != kind {
                s.weight *= 0.45;
                continue;
            }
            let tmdb = id(&s.item["id"]);
            if tmdb <= 0 {
                continue;
            }
            if s.weight < -0.3 {
                profile.excluded.insert(tmdb);
            }
            if s.watched || s.weight >= 1.3 {
                profile.owned.insert(tmdb);
            }
        }
        seeds.sort_by(|a, b| b.weight.abs().total_cmp(&a.weight.abs()));
        if seeds.len() > 256 {
            let local = seeds
                .iter()
                .enumerate()
                .filter(|(_, s)| s.item["kind"] == kind);
            let mut selected: HashSet<_> = local
                .clone()
                .filter(|(_, s)| s.weight > 0.)
                .take(64)
                .chain(local.clone().filter(|(_, s)| s.weight < 0.).take(32))
                .map(|(i, _)| i)
                .collect();
            let mut recent: Vec<_> = local
                .filter(|(_, s)| s.weight > 0. && id(&s.item["id"]) > 0 && !s.last.is_empty())
                .collect();
            recent.sort_by(|(_, a), (_, b)| b.last.cmp(&a.last));
            selected.extend(recent.into_iter().take(8).map(|(i, _)| i));
            for i in 0..seeds.len() {
                if selected.len() >= 256 {
                    break;
                }
                selected.insert(i);
            }
            let mut i = 0;
            seeds.retain(|_| {
                let keep = selected.contains(&i);
                i += 1;
                keep
            });
        }
        Ok(profile)
    }
}

const LABEL: f64 = 0.65;
pub(super) struct Preference {
    pub totals: HashMap<String, f64>,
    pub repeated: Vec<String>,
    scale: f64,
}
impl Preference {
    fn new(examples: &[Seed], field: &str) -> Self {
        let mut totals = HashMap::new();
        let mut support = HashMap::<&str, usize>::new();
        let mut repeated = vec![];
        for seed in examples {
            let mut seen = HashSet::new();
            let values = strings(&seed.item[field])
                .filter(|s| seen.insert(*s))
                .collect::<Vec<_>>();
            let scale = (values.len() as f64).sqrt();
            for s in values {
                if !totals.contains_key(s) {
                    repeated.push(s.to_owned());
                }
                *totals.entry(s.to_owned()).or_insert(0.) += seed.weight / scale;
                if seed.weight >= LABEL {
                    *support.entry(s).or_default() += 1;
                }
            }
        }
        repeated.retain(|s| totals[s] > 0. && support.get(s.as_str()).copied().unwrap_or(0) >= 2);
        repeated.sort_by(|a, b| totals[b].total_cmp(&totals[a]));
        let scale = totals.values().map(|n| n.abs()).fold(1., f64::max);
        Self {
            totals,
            repeated,
            scale,
        }
    }
    pub fn score(&self, values: &Value) -> f64 {
        strings(values)
            .filter_map(|s| self.totals.get(s))
            .sum::<f64>()
            / (self.scale * (list(values).len().max(1) as f64).sqrt())
    }
}

pub(super) struct Interests {
    pub examples: Vec<Seed>,
    pub anchors: Vec<usize>,
    pub genres: Preference,
    pub people: Preference,
    pub groups: Vec<String>,
    pub personal: bool,
    pub confidence: f64,
    pub negative: f64,
    disliked: HashSet<String>,
}

fn equivalent<'a>(kind: &str, genre: &'a str) -> &'a str {
    match (kind, genre) {
        ("movie", "Sci-Fi & Fantasy") => "Science Fiction",
        ("movie", "Action & Adventure") => "Action",
        ("movie", "War & Politics") => "War",
        ("tv", "Science Fiction" | "Fantasy") => "Sci-Fi & Fantasy",
        ("tv", "Adventure" | "Action") => "Action & Adventure",
        ("tv", "War") => "War & Politics",
        _ => genre,
    }
}

impl Interests {
    pub fn new(p: &Profile) -> Self {
        let mut examples = vec![];
        let mut anchors = vec![];
        let mut weak = vec![];
        let mut disliked = HashSet::new();
        let (mut strong, mut negative, mut hints) = (0., 0., 0.);
        for seed in &p.seeds {
            if seed.weight == 0. || seed.reason == "hidden" {
                continue;
            }
            let mut s = seed.clone();
            if s.item["kind"] != p.kind {
                let mut seen = HashSet::new();
                s.item["genres"] = json!(strings(&s.item["genres"])
                    .map(|g| equivalent(&p.kind, g))
                    .filter(|g| seen.insert(*g))
                    .collect::<Vec<_>>());
                weak.push(s);
            } else if s.weight.abs() < LABEL {
                weak.push(s);
            } else {
                if s.weight < 0. {
                    negative -= s.weight;
                    disliked.extend(strings(&s.item["genres"]).map(str::to_owned));
                } else {
                    strong += if s.reason == "watched" {
                        s.weight.min(1.)
                    } else {
                        s.weight
                    };
                    if id(&s.item["id"]) > 0 {
                        anchors.push(examples.len());
                    }
                }
                examples.push(s);
            }
        }
        let scale = weak.iter().map(|s| s.weight.abs()).sum::<f64>().max(1.);
        for mut s in weak {
            s.weight = (s.weight / scale).clamp(-0.45, 0.45);
            if s.weight > 0. {
                hints += s.weight;
            } else {
                negative -= s.weight;
            }
            examples.push(s);
        }
        let genres = Preference::new(&examples, "genres");
        let people = Preference::new(&examples, "people");
        let groups = groups(&examples, &genres.repeated);
        let confidence = (strong + hints) / (8. + strong + hints);
        Self {
            examples,
            anchors,
            genres,
            people,
            groups,
            confidence,
            personal: strong > 0.,
            negative: negative / (8. + negative),
            disliked,
        }
    }
    pub fn avoid(&self, item: &Value) -> bool {
        strings(&item["genres"]).any(|g| self.disliked.contains(g))
            && self.genres.score(&item["genres"]) < 0.
    }
}

fn groups(examples: &[Seed], repeated: &[String]) -> Vec<String> {
    let positive: Vec<_> = examples.iter().filter(|s| s.weight >= LABEL).collect();
    if positive.len() < 4 {
        return vec![];
    }
    let members: Vec<_> = repeated
        .iter()
        .map(|g| {
            positive
                .iter()
                .enumerate()
                .filter(|(_, s)| strings(&s.item["genres"]).any(|v| v == g))
                .map(|(i, _)| i)
                .collect::<HashSet<_>>()
        })
        .collect();
    let independent = |a: usize, b: usize| {
        let small = members[a].len().min(members[b].len());
        let shared = members[a].intersection(&members[b]).count();
        small - shared >= 2 && 2 * shared <= small
    };
    let mut selected = vec![];
    for i in 0..members.len() {
        if selected.is_empty() && !(0..members.len()).any(|j| independent(i, j)) {
            continue;
        }
        if selected.iter().all(|&j| independent(i, j)) {
            selected.push(i);
        }
        if selected.len() == 3 {
            break;
        }
    }
    selected.into_iter().map(|i| repeated[i].clone()).collect()
}

// Sparse random indexing of plot terms matches the shared frontend model.
const DIM: usize = 96;
type Vector = [f32; DIM];
fn add(out: &mut Vector, input: &Vector, weight: f64) {
    for (a, b) in out.iter_mut().zip(input) {
        *a = (*a as f64 + *b as f64 * weight) as f32;
    }
}
fn dot(a: &Vector, b: &Vector) -> f64 {
    a.iter().zip(b).map(|(x, y)| *x as f64 * *y as f64).sum()
}
fn normalize(v: &mut Vector) {
    let norm = dot(v, v).sqrt();
    if norm > 0. {
        for n in v {
            *n = (*n as f64 / norm) as f32;
        }
    }
}
fn terms(item: &Value) -> Vec<String> {
    use std::sync::LazyLock;
    static STOP: LazyLock<HashSet<&str>> = LazyLock::new(|| {
        "this that their there these those what have with they when where which into from about finds after during before world must only lives then life them some through take while first more than been will becomes once under himself herself years together young against between other over".split_whitespace().collect()
    });
    let overview = text(&item["overview"]).to_lowercase();
    let words = overview
        .split(|c: char| !c.is_alphabetic())
        .filter(|w| w.chars().count() >= 4 && !STOP.contains(w))
        .take(60);
    let keys = strings(&item["keywords"]).flat_map(|k| std::iter::once(k).chain(k.split(' ')));
    let mut seen = HashSet::new();
    words
        .chain(keys)
        .filter(|w| seen.insert(*w))
        .map(str::to_owned)
        .collect()
}

fn embeddings(items: &[&Value]) -> Vec<Vector> {
    let docs: Vec<_> = items.iter().map(|v| terms(v)).collect();
    let mut index = HashMap::<&str, (Vector, usize)>::new();
    for (i, words) in docs.iter().enumerate() {
        let n = id(&items[i]["id"]) as u32;
        let mut seed = if n == 0 { i as u32 + 1 } else { n }
            ^ if items[i]["kind"] == "tv" { 1021 } else { 4391 };
        let mut vector = [0.; DIM];
        for _ in 0..12 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            vector[(seed as usize >> 8) % DIM] += if seed & 0x80000000 != 0 { 1. } else { -1. };
        }
        for w in words {
            let (v, count) = index.entry(w).or_insert(([0.; DIM], 0));
            *count += 1;
            add(v, &vector, 1.);
        }
    }
    for (ctx, _) in index.values_mut() {
        normalize(ctx);
    }
    docs.iter()
        .map(|words| {
            let mut v = [0.; DIM];
            for word in words {
                let (ctx, n) = &index[word.as_str()];
                if *n > 1 {
                    add(&mut v, ctx, (1. + items.len() as f64 / *n as f64).ln());
                }
            }
            normalize(&mut v);
            v
        })
        .collect()
}

fn features(item: &Value) -> Vec<String> {
    let mut result = vec![];
    for (field, key, limit) in [
        ("genres", "genre", usize::MAX),
        ("people", "person", 12),
        ("keywords", "key", 12),
    ] {
        result.extend(
            strings(&item[field])
                .take(limit)
                .map(|s| format!("{key}:{s}")),
        );
    }
    let language = text(&item["language"]);
    if !language.is_empty() {
        result.push(format!("language:{language}"));
    }
    result
}

fn logit(v: &Vector, weights: &Vector, keys: &[String], coeff: &HashMap<&str, f64>) -> f64 {
    dot(v, weights)
        + keys
            .iter()
            .filter_map(|k| coeff.get(k.as_str()))
            .sum::<f64>()
}
pub(super) fn fit(interests: &Interests, candidates: &[Value]) -> Vec<f64> {
    let examples = &interests.examples;
    if examples.is_empty() {
        return vec![0.; candidates.len()];
    }
    let corpus: Vec<_> = examples.iter().map(|s| &s.item).chain(candidates).collect();
    let vectors = embeddings(&corpus);
    let mut mean = [0.; DIM];
    for (i, s) in examples.iter().enumerate() {
        add(&mut mean, &vectors[i], s.weight);
    }
    normalize(&mut mean);
    let centers: Vec<_> = interests
        .groups
        .iter()
        .map(|g| {
            let mut center = [0.; DIM];
            for (i, s) in examples.iter().enumerate() {
                if s.weight >= LABEL && strings(&s.item["genres"]).any(|name| name == g) {
                    add(&mut center, &vectors[i], s.weight);
                }
            }
            normalize(&mut center);
            (g, center)
        })
        .collect();
    let train: Vec<_> = examples
        .iter()
        .enumerate()
        .filter(|(_, s)| s.weight.abs() >= LABEL)
        .collect();
    let negative = train.iter().filter(|(_, s)| s.weight < 0.).count();
    let positive = train.len() - negative;
    let learn = train.len() >= 10 && negative.min(positive) >= 2;
    let mut weights = [0.; DIM];
    let mut coeff = HashMap::new();
    let features: Vec<_> = if learn {
        corpus.iter().map(|v| features(v)).collect()
    } else {
        vec![]
    };
    if learn {
        // Fit a regularized classifier only with sufficient positive and
        // negative examples. Saves do not count as completed plays.
        for _ in 0..10 {
            let mut grad = [0.; DIM];
            let mut updates = HashMap::<&str, f64>::new();
            for &(i, s) in &train {
                let (target, count) = if s.weight > 0. {
                    (1., positive)
                } else {
                    (0., negative)
                };
                let prediction =
                    1. / (1. + (-logit(&vectors[i], &weights, &features[i], &coeff)).exp());
                let update = (target - prediction) * s.weight.abs() / count as f64;
                add(&mut grad, &vectors[i], update);
                for key in &features[i] {
                    *updates.entry(key).or_default() += update;
                }
            }
            for j in 0..DIM {
                weights[j] = 0.95 * weights[j] + grad[j];
            }
            for (k, delta) in updates {
                let c = coeff.entry(k).or_default();
                *c = 0.95 * *c + delta;
            }
        }
    }
    candidates
        .iter()
        .enumerate()
        .map(|(index, item)| {
            let i = index + examples.len();
            let overall = dot(&mean, &vectors[i]);
            let base = overall.max(0.);
            let mut best = base;
            for (genre, center) in &centers {
                if strings(&item["genres"]).any(|s| s == *genre) {
                    best = best.max(dot(center, &vectors[i]));
                }
            }
            let similarity = overall + 0.5 * (best - base);
            0.32 * similarity
                + if learn {
                    0.27 * logit(&vectors[i], &weights, &features[i], &coeff).tanh()
                } else {
                    0.
                }
        })
        .collect()
}
