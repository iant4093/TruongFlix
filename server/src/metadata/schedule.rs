//! For recent or upcoming episodes compare the provider's release date with
//! the local airtime. Older seasons and library scans never query TVmaze.
use super::*;
use chrono::{DateTime, Local, NaiveDate};
use std::{sync::Arc, time::Instant};

struct Airing {
    date: NaiveDate,
    instant: Option<i64>,
}
type Guide = HashMap<(i64, i64), Airing>;

// Same policy as the desktop guide. Empty or failed lookups never extend
// the age of a previously verified streaming release.
const REFRESH: i64 = 6 * 3_600_000;
const RETRY: i64 = 5 * 60_000;
const MAX_STALE: i64 = 7 * 86_400_000;
const AREA: &str = "episode-guides";
struct Saved {
    tv: i64,
    verified: i64,
    retry: i64,
    guide: Guide,
}
impl Saved {
    fn read(h: &Host, tv: i64, stamp: i64) -> Self {
        let row = h.db.read(AREA, 0, tv);
        let verified = id(&row["time"]);
        if (0..=MAX_STALE).contains(&stamp.saturating_sub(verified)) {
            let guide = parse(&row["episodes"]);
            if !guide.is_empty() {
                return Self {
                    tv,
                    verified,
                    retry: verified.saturating_add(REFRESH),
                    guide,
                };
            }
        }
        Self {
            tv,
            verified: stamp,
            retry: 0,
            guide: Guide::new(),
        }
    }
    fn persist(&self, h: &Host) -> Result<()> {
        // Only the schedule is needed after a restart, not artwork or descriptions.
        let mut slots = self.guide.iter().collect::<Vec<_>>();
        slots.sort_unstable_by_key(|(key, _)| **key);
        let episodes = slots.into_iter().rev().take(512).map(|((season, number), airing)| {
            let instant = airing.instant.and_then(DateTime::from_timestamp_millis).map(|t| t.to_rfc3339());
            json!({"season":season,"number":number,"airdate":airing.date.to_string(),"airstamp":instant})
        }).collect::<Vec<_>>();
        h.db.put(
            AREA,
            0,
            self.tv,
            &json!({"time":self.verified,"episodes":episodes}),
        )?;
        h.db.trim(AREA, 0, 192)
    }
}
struct Show {
    tv: i64,
    saved: Mutex<Option<Saved>>,
}

#[derive(Default)]
struct Pace {
    next: Option<Instant>,
    rate_limited_until: i64,
}

#[derive(Default)]
pub(super) struct Cache {
    guides: Mutex<VecDeque<Arc<Show>>>,
    pace: Mutex<Pace>,
}
fn date(v: &Value) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(string(v), "%Y-%m-%d").ok()
}

fn parse(raw: &Value) -> Guide {
    let mut guide = Guide::new();
    for row in array(raw) {
        let key = (id(&row["season"]), id(&row["number"]));
        if key.0 <= 0 || key.1 <= 0 {
            continue;
        }
        let stamp = DateTime::parse_from_rfc3339(string(&row["airstamp"])).ok();
        let Some(date) = stamp
            .as_ref()
            .map(|d| d.with_timezone(&Local).date_naive())
            .or_else(|| date(&row["airdate"]))
        else {
            continue;
        };
        guide.insert(
            key,
            Airing {
                date,
                instant: stamp.map(|d| d.timestamp_millis()),
            },
        );
    }
    guide
}

impl Cache {
    // Pin one entry per active series. Never evict an in-flight lookup or
    // hold this lock while waiting for SQLite, a provider, or another caller.
    fn show(&self, tv: i64) -> Option<Arc<Show>> {
        let mut guides = self.guides.lock();
        let entry = if let Some(i) = guides.iter().position(|e| e.tv == tv) {
            guides.remove(i)?
        } else {
            if guides.len() >= 150 {
                let index = guides.iter().position(|e| Arc::strong_count(e) == 1)?;
                guides.remove(index);
            }
            Arc::new(Show {
                tv,
                saved: Mutex::default(),
            })
        };
        guides.push_back(entry.clone());
        Some(entry)
    }

    fn reserve(&self, h: &Host) -> Result<()> {
        loop {
            require(!h.stopped(), 503, "Server stopping")?;
            let mut pace = self.pace.lock();
            if now() < pace.rate_limited_until {
                return Err(unavailable());
            }
            let at = Instant::now();
            if let Some(next) = pace.next.filter(|&t| t > at) {
                drop(pace);
                std::thread::sleep(next - at);
                continue;
            }
            // Space request starts across shows, including failed requests.
            pace.next = Some(at + Duration::from_millis(550));
            return Ok(());
        }
    }
    fn fetch(&self, h: &Host, path: &str) -> Result {
        self.reserve(h)?;
        let response = h
            .request("GET", &format!("https://api.tvmaze.com{path}"))
            .header("Accept", "application/json")
            .timeout(Duration::from_secs(5))
            .send()?;
        if response.status().as_u16() == 429 {
            self.pace.lock().rate_limited_until = now() + 60_000;
        }
        if response.status().as_u16() == 404 {
            return Ok(Value::Null);
        }
        // Lookups commonly redirect to a show. Extract only the numeric ID,
        // never follow an arbitrary provider redirect.
        if response.status().is_redirection() && path.starts_with("/lookup/") {
            let target = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(unavailable)?;
            let n = target
                .strip_prefix("https://api.tvmaze.com")
                .unwrap_or(target)
                .strip_prefix("/shows/")
                .and_then(|s| s.parse::<i64>().ok())
                .filter(|n| *n > 0)
                .ok_or_else(unavailable)?;
            return Ok(json!({"id":n}));
        }
        if !response.status().is_success() {
            return Err(unavailable());
        }
        let mut bytes = Vec::new();
        response.take(8 * 1024 * 1024 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err(unavailable());
        }
        Ok(serde_json::from_slice(&bytes)?)
    }
    fn load(&self, h: &Host, tv: i64) -> Result<Guide> {
        let ids = catalog::external(h, "tv", tv)?;
        let imdb = string(&ids["imdb_id"]);
        let mut show = 0;
        if imdb.strip_prefix("tt").is_some_and(|s| {
            !s.is_empty() && s.len() <= 18 && s.bytes().all(|c| c.is_ascii_digit())
        }) {
            show = id(&self.fetch(h, &format!("/lookup/shows?imdb={imdb}"))?["id"]);
        }
        let tvdb = id(&ids["tvdb_id"]);
        if show <= 0 && tvdb > 0 {
            show = id(&self.fetch(h, &format!("/lookup/shows?thetvdb={tvdb}"))?["id"])
        }
        if show <= 0 {
            return Ok(Guide::new());
        }
        Ok(parse(&self.fetch(h, &format!("/shows/{show}/episodes"))?))
    }
}

fn apply(guide: &Guide, season: i64, episodes: &mut [Value]) {
    for ep in episodes {
        let Some(airing) = guide.get(&(season, id(&ep["episode_number"]))) else {
            continue;
        };
        if let Some(listed) = date(&ep["air_date"]) {
            let days = (listed - airing.date).num_days();
            if !(0..=14).contains(&days) {
                continue;
            }
        }
        ep["air_date"] = json!(airing.date.to_string());
        if let Some(instant) = airing.instant {
            ep["airTime"] = json!(instant)
        }
    }
}

pub(super) fn merge(h: &Host, tv: i64, season: i64, episodes: &mut [Value]) {
    let today = Local::now().date_naive();
    if season <= 0
        || !episodes
            .iter()
            .any(|e| date(&e["air_date"]).is_none_or(|d| (today - d).num_days() <= 30))
    {
        return;
    }
    let cache = &h.index.metadata.schedule;
    let Some(show) = cache.show(tv) else {
        // All cache slots are busy. A saved guide is still useful offline.
        apply(&Saved::read(h, tv, now()).guide, season, episodes);
        return;
    };
    let mut entry = show.saved.lock();
    let stamp = now();
    if entry
        .as_ref()
        .is_some_and(|item| !(0..=MAX_STALE).contains(&stamp.saturating_sub(item.verified)))
    {
        *entry = None;
    }
    let saved = entry.get_or_insert_with(|| Saved::read(h, tv, stamp));
    if stamp >= saved.retry && stamp >= cache.pace.lock().rate_limited_until {
        match cache.load(h, tv) {
            Ok(guide) if !guide.is_empty() => {
                *saved = Saved {
                    tv,
                    verified: stamp,
                    retry: stamp + REFRESH,
                    guide,
                };
                let _ = saved.persist(h);
            }
            _ => saved.retry = stamp + RETRY,
        }
    }
    apply(&saved.guide, season, episodes);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn air_dates_ignore_outliers_and_other_seasons() {
        let guide = parse(&json!([
            {"season":1,"number":1,"airdate":"2026-09-08"},
            {"season":1,"number":2,"airdate":"2025-05-09"},
            {"season":1,"number":3,"airstamp":"2026-10-01T12:00:00Z"},
            {"season":2,"number":1,"airdate":"2027-09-02"}
        ]));
        let mut episodes = vec![
            json!({"episode_number":1,"air_date":"2026-09-10"}),
            json!({"episode_number":2,"air_date":"2026-09-11"}),
            json!({"episode_number":3,"air_date":null}),
        ];
        apply(&guide, 1, &mut episodes);
        assert_eq!(episodes[0]["air_date"], "2026-09-08");
        assert_eq!(episodes[1]["air_date"], "2026-09-11");
        assert!(episodes[2]["airTime"].is_i64());
    }
}
