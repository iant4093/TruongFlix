use super::{
    feed::Pool,
    model::{strings, Interests, Profile},
    *,
};
use std::collections::HashSet;

struct Ranked {
    items: HashMap<i64, Value>,
    sources: HashMap<i64, HashSet<&'static str>>,
    scores: HashMap<i64, f64>,
    ranked: Vec<i64>,
    available: Vec<i64>,
    upcoming: HashSet<i64>,
    avoid: HashSet<i64>,
    favorites: HashSet<String>,
    tastes: Interests,
}

fn average(item: &Value) -> f64 {
    item["voteAverage"].as_f64().unwrap_or_default()
}
impl Ranked {
    fn new(profile: &Profile, pools: &[Pool]) -> Self {
        let tastes = Interests::new(profile);
        let favorites = if tastes.groups.is_empty() {
            tastes.genres.repeated.iter().take(3).cloned().collect()
        } else {
            tastes.groups.iter().cloned().collect()
        };
        let mut sources = HashMap::<i64, HashSet<&'static str>>::new();
        let mut positions = HashMap::<i64, usize>::new();
        let mut candidates = Vec::<Value>::new();
        for pool in pools {
            for item in &pool.items {
                let n = id(&item["id"]);
                if n <= 0 || item["kind"] != profile.kind || profile.excluded.contains(&n) {
                    continue;
                }
                sources.entry(n).or_default().insert(pool.source);
                if let Some(&i) = positions.get(&n) {
                    candidates[i] = model::enrich(&candidates[i], item.clone());
                } else {
                    positions.insert(n, candidates.len());
                    candidates.push(item.clone());
                }
            }
        }
        candidates.retain(|v| {
            !text(&v["poster"]).is_empty()
                && id(&v["year"]) > 0
                && !text(&v["title"]).trim().is_empty()
                && v["title"] != "Untitled"
        });
        let model = model::fit(&tastes, &candidates);
        let mut items = HashMap::new();
        let mut ranked = vec![];
        let mut scores = HashMap::new();
        let mut upcoming = HashSet::new();
        let mut avoid = HashSet::new();
        for (v, signal) in candidates.into_iter().zip(model) {
            let n = id(&v["id"]);
            let tags = &sources[&n];
            let votes = v["votes"].as_f64().unwrap_or(100.).max(0.);
            let quality = (average(&v) * votes + 480.) / (votes + 80.);
            let rotation = ((n as u32 ^ profile.day as u32).wrapping_mul(2654435761) as f64
                / 4294967296.)
                * 0.018;
            let affinity = signal
                + 0.25 * tastes.genres.score(&v["genres"])
                + 0.2 * tastes.people.score(&v["people"])
                + if tags.contains("related") { 0.12 } else { 0. }
                + if tags.contains("person") { 0.05 } else { 0. };
            let base = quality * 0.06
                + if tags.contains("trending") { 0.035 } else { 0. }
                + if tags.contains("popular") { 0.015 } else { 0. };
            scores.insert(
                n,
                base + rotation
                    + affinity
                        * if affinity < 0. {
                            tastes.negative
                        } else {
                            tastes.confidence
                        },
            );
            if text(&v["releaseDate"]) > profile.today.as_str() {
                upcoming.insert(n);
            }
            if tastes.avoid(&v) {
                avoid.insert(n);
            }
            ranked.push(n);
            items.insert(n, v);
        }
        ranked.sort_by(|a, b| scores[b].total_cmp(&scores[a]));
        let available = ranked
            .iter()
            .copied()
            .filter(|n| !profile.owned.contains(n) && !upcoming.contains(n))
            .collect();
        Self {
            items,
            sources,
            scores,
            ranked,
            available,
            upcoming,
            avoid,
            favorites,
            tastes,
        }
    }

    fn diversify(&self, mut ids: Vec<i64>, trend: Option<&HashMap<i64, usize>>) -> Vec<i64> {
        let confidence = if trend.is_some() {
            0.
        } else {
            self.tastes.confidence
        };
        let penalty = 0.055 + 0.09 * confidence;
        let mut result = vec![];
        let mut counts = HashMap::<&str, usize>::new();
        let genres = |n: &i64| {
            let mut g = strings(&self.items[n]["genres"]).collect::<Vec<_>>();
            if g.is_empty() {
                g.push("");
            }
            g
        };
        while !ids.is_empty() && result.len() < 12 {
            let mut best = 0;
            let mut score = f64::NEG_INFINITY;
            for (i, n) in ids.iter().enumerate() {
                let g = genres(n);
                let overlap =
                    g.iter().filter_map(|v| counts.get(v)).sum::<usize>() as f64 / g.len() as f64;
                let uncovered = self
                    .tastes
                    .groups
                    .iter()
                    .any(|s| !counts.contains_key(s.as_str()) && g.contains(&s.as_str()));
                let rank = trend.map_or(self.scores[n], |pos| 1. / (10. + pos[n] as f64));
                let value =
                    rank - penalty * overlap + if uncovered { 0.16 * confidence } else { 0. };
                if value > score {
                    score = value;
                    best = i;
                }
            }
            let n = ids.remove(best);
            for genre in genres(&n) {
                *counts.entry(genre).or_default() += 1;
            }
            result.push(n);
        }
        result.extend(ids);
        result
    }

    fn pool(&self, profile: &Profile, pool: &Pool) -> Vec<i64> {
        let positions = pool
            .items
            .iter()
            .enumerate()
            .map(|(i, v)| (id(&v["id"]), i))
            .collect::<HashMap<_, _>>();
        let all = matches!(pool.source, "returning" | "upcoming");
        let eligible = if all { &self.ranked } else { &self.available };
        let mut ids: Vec<_> = eligible
            .iter()
            .copied()
            .filter(|n| {
                positions.contains_key(n)
                    && (pool.source != "upcoming"
                        || (!profile.owned.contains(n) && self.upcoming.contains(n)))
            })
            .collect();
        match pool.source {
            "top" => ids.sort_by(|a, b| {
                average(&self.items[b])
                    .total_cmp(&average(&self.items[a]))
                    .then(positions[a].cmp(&positions[b]))
            }),
            "upcoming" => ids.sort_by(|a, b| {
                text(&self.items[a]["releaseDate"]).cmp(text(&self.items[b]["releaseDate"]))
            }),
            "popular" | "new" | "related" | "trending" => ids.sort_by_key(|n| positions[n]),
            _ => {}
        }
        ids
    }
}

#[derive(Default)]
struct Shelves {
    rows: Vec<Row>,
    used: HashSet<i64>,
}
struct Row {
    key: String,
    title: String,
    ids: Vec<i64>,
    candidates: std::vec::IntoIter<i64>,
}
impl Shelves {
    fn take(&mut self, key: &str, title: &str, list: Vec<i64>, minimum: usize, cap: usize) {
        let mut candidates = list
            .into_iter()
            .filter(|n| !self.used.contains(n))
            .collect::<Vec<_>>()
            .into_iter();
        let ids: Vec<_> = candidates.by_ref().take(cap).collect();
        if ids.len() < minimum {
            return;
        }
        self.used.extend(&ids);
        self.rows.push(Row {
            key: key.into(),
            title: title.into(),
            ids,
            candidates,
        });
    }
    fn extend(&mut self) {
        // Round-robin allocation keeps neighboring shelves useful even when
        // several charts from the provider contain the very same titles.
        loop {
            let mut changed = false;
            for row in &mut self.rows {
                if row.ids.len() >= 36 {
                    continue;
                }
                if let Some(n) = row.candidates.find(|n| self.used.insert(*n)) {
                    row.ids.push(n);
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
    }
    fn render(self, ranked: &Ranked, pools: &[Pool]) -> Vec<Value> {
        self.rows
            .into_iter()
            .map(|row| {
                let mut reasons = json!({});
                let mut items = vec![];
                for n in row.ids {
                    let item = &ranked.items[&n];
                    let mut reason = row.title.clone();
                    if row.key == "picks" {
                        if let Some(pool) = pools.iter().find(|pool| {
                            matches!(pool.source, "related" | "person")
                                && pool.items.iter().any(|v| v["id"] == n)
                        }) {
                            reason = pool.title.clone();
                        } else if let Some(g) =
                            strings(&item["genres"]).find(|g| ranked.favorites.contains(*g))
                        {
                            reason = format!("Because you enjoy {g}");
                        } else if ranked.sources[&n].contains("trending") {
                            reason = "Trending this week".into();
                        } else if ranked.sources[&n].contains("top") {
                            reason = "Top Rated".into();
                        }
                    }
                    reasons[n.to_string()] = json!(reason);
                    items.push(item);
                }
                json!({"key":row.key,"title":row.title,"items":items,"reasons":reasons})
            })
            .collect()
    }
}

pub(super) fn home(profile: &Profile, pools: &[Pool]) -> Vec<Value> {
    let ranked = Ranked::new(profile, pools);
    let mut shelves = Shelves::default();
    let safe = || {
        ranked
            .available
            .iter()
            .copied()
            .filter(|n| !ranked.avoid.contains(n))
    };
    let show = |s: &mut Shelves, source: &str, offset: usize| {
        for p in pools
            .iter()
            .filter(|p| p.source == source)
            .skip(offset)
            .take(if source == "related" { 1 } else { usize::MAX })
        {
            let mut ids = ranked.pool(profile, p);
            ids.retain(|n| !s.used.contains(n));
            if source == "trending" {
                let positions = p
                    .items
                    .iter()
                    .enumerate()
                    .map(|(i, v)| (id(&v["id"]), i))
                    .collect::<HashMap<_, _>>();
                ids = ranked.diversify(ids, Some(&positions));
            }
            let min = match source {
                "returning" => 1,
                "related" | "person" => 3,
                _ => 8,
            };
            s.take(&p.key(), &p.title, ids, min, 12);
        }
    };
    if ranked.tastes.personal {
        shelves.take(
            "picks",
            &format!("Top Picks for {}", profile.name),
            ranked.diversify(safe().collect(), None),
            3,
            12,
        );
    }
    for source in ["returning", "trending", "related", "new"] {
        show(&mut shelves, source, 0);
    }
    let broad: Vec<_> = safe()
        .filter(|n| {
            !shelves.used.contains(n)
                && ranked.sources[n].iter().any(|t| {
                    matches!(
                        *t,
                        "trending" | "popular" | "top" | "new" | "gems" | "genre" | "limited"
                    )
                })
        })
        .collect();
    let mut picker =
        themes::Picker::new(&ranked.items, &broad, profile.day, &ranked.favorites, None);
    let mut previews = (1 + broad.len() / 22).min(7);
    let mut theme = |s: &mut Shelves| {
        if previews == 0 {
            return false;
        }
        let Some(t) = picker.next(&s.used) else {
            return false;
        };
        s.take(&t.key, &t.title, t.items, t.min, 12);
        previews -= 1;
        true
    };
    theme(&mut shelves);
    show(&mut shelves, "genre", 0);
    show(&mut shelves, "limited", 0);
    let gems = ranked
        .available
        .iter()
        .copied()
        .filter(|n| {
            average(&ranked.items[n]) >= 7. && (40..1500).contains(&id(&ranked.items[n]["votes"]))
        })
        .collect();
    shelves.take("gems", "Hidden Gems", gems, 8, 12);
    theme(&mut shelves);
    show(&mut shelves, "person", 0);
    show(&mut shelves, "related", 1);
    if !ranked.favorites.is_empty() {
        let different = safe()
            .filter(|n| {
                let genres = &ranked.items[n]["genres"];
                !list(genres).is_empty() && !strings(genres).any(|g| ranked.favorites.contains(g))
            })
            .collect();
        shelves.take("different", "Something Different", different, 8, 12);
    }
    theme(&mut shelves);
    for source in ["top", "popular", "upcoming"] {
        show(&mut shelves, source, 0);
    }
    while theme(&mut shelves) {}
    if shelves.rows.is_empty() {
        let names = if profile.kind == "movie" {
            "Movies"
        } else {
            "TV Shows"
        };
        shelves.take(
            "explore",
            &format!("Explore {names}"),
            ranked
                .ranked
                .iter()
                .copied()
                .filter(|n| !profile.owned.contains(n))
                .collect(),
            1,
            12,
        );
    }
    shelves.extend();
    shelves.render(&ranked, pools)
}

pub(super) fn more(profile: &Profile, pool: &Pool, previous: &HashSet<String>) -> Vec<Value> {
    let pools = std::slice::from_ref(pool);
    let ranked = Ranked::new(profile, pools);
    let eligible = ranked
        .available
        .iter()
        .copied()
        .filter(|n| !ranked.avoid.contains(n))
        .collect::<Vec<_>>();
    let mut picker = themes::Picker::new(
        &ranked.items,
        &eligible,
        profile.day,
        &ranked.favorites,
        Some(previous),
    );
    let mut shelves = Shelves::default();
    while shelves.rows.len() < 3 {
        let Some(theme) = picker.next(&shelves.used) else {
            break;
        };
        shelves.take(&theme.key, &theme.title, theme.items, theme.min, 16);
    }
    shelves.render(&ranked, pools)
}
