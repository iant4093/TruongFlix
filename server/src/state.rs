//! Profile preferences, queue conflict detection, viewing limits and watch credit.
//! Keep authorization in the host, and merge portable fields only.
use crate::*;
use chrono::{Datelike, Timelike};
use regex::Regex;
use rusqlite::params;
use std::sync::LazyLock;

pub const LAYOUTS: &[&str] = &["Posters", "Landscape", "List"];
pub const DENSITIES: &[&str] = &["Small", "Normal", "Large"];
pub const LIBRARY_MODES: &[&str] = &["Shelves", "All titles", "Collections"];
pub const PLAYBACK_SPEEDS: &[f64] = &[0.5, 0.75, 1., 1.25, 1.5, 1.75, 2.];

fn one_of(v: &Value, options: &[&str]) -> bool {
    v.as_str().is_some_and(|v| options.contains(&v))
}
fn only(v: &Value, keys: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|o| o.keys().all(|k| keys.contains(&k.as_str())))
}
fn short(s: &Value, len: usize) -> bool {
    s.as_str().is_some_and(|s| s.encode_utf16().count() <= len)
}
fn numeric(s: &Value) -> bool {
    s.as_str()
        .is_some_and(|s| !s.is_empty() && s.len() <= 24 && s.bytes().all(|c| c.is_ascii_digit()))
}
fn album(v: &Value) -> bool {
    static COVER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^https://[a-z0-9.-]+\.mzstatic\.com/").unwrap());
    only(
        v,
        &[
            "id",
            "title",
            "artist",
            "artistId",
            "cover",
            "year",
            "type",
            "released",
            "explicit",
            "genres",
            "chartRank",
            "selectedTrackId",
        ],
    ) && numeric(&v["id"])
        && short(&v["title"], 500)
        && short(&v["artist"], 500)
        && (v["artistId"].is_null() || numeric(&v["artistId"]))
        && (v["cover"].is_null()
            || v["cover"]
                .as_str()
                .is_some_and(|s| s.len() < 1024 && COVER.is_match(s)))
        && (v["genres"].is_null()
            || v["genres"]
                .as_array()
                .is_some_and(|a| a.len() <= 30 && a.iter().all(|g| short(g, 200))))
        && (v["explicit"].is_null() || v["explicit"].is_boolean())
        && ["year", "chartRank"].iter().all(|k| {
            v[*k].is_null()
                || v[*k]
                    .as_i64()
                    .is_some_and(|x| x.unsigned_abs() <= 9007199254740991)
        })
        && ["type", "released", "selectedTrackId"]
            .iter()
            .all(|k| v[*k].is_null() || short(&v[*k], 79))
}

/// Validate patches from every host before writing. Credentials, device settings,
/// absolute paths and session data never enter a viewer's portable preferences.
pub fn validate(patch: &Value, admin: bool, adult: bool) -> Result<()> {
    static LANGUAGE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:movies|tv(?:-[0-9]{1,16})?)$").unwrap());
    static QUEUE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:movie[-:]|episode-)[0-9]{1,16}$").unwrap());
    for (key, v) in patch
        .as_object()
        .ok_or_else(|| Error::bad("Invalid profile preferences"))?
    {
        let valid = match key.as_str() {
            "skipIntro" => v.is_boolean(),
            "speed" => v.as_f64().is_some_and(|x| PLAYBACK_SPEEDS.contains(&x)),
            "subStyle" => {
                only(v, &["size", "background"])
                    && one_of(&v["size"], &["small", "medium", "large", "xlarge"])
                    && one_of(
                        &v["background"],
                        &["none", "shadow", "translucent", "solid"],
                    )
            }
            "languages" => v.as_object().is_some_and(|langs| {
                langs.len() <= 2000
                    && langs.iter().all(|(k, choice)| {
                        LANGUAGE.is_match(k)
                            && only(choice, &["audio", "sub"])
                            && choice.as_object().unwrap().values().all(|s| {
                                s.as_str().is_some_and(|s| {
                                    !s.is_empty()
                                        && s.len() <= 24
                                        && s.bytes().all(|x| x.is_ascii_alphanumeric() || x == b'-')
                                })
                            })
                    })
            }),
            "playQuality" | "downloadQuality" => {
                only(v, &["res", "level"])
                    && one_of(&v["res"], &["original", "2160", "1080", "720", "480"])
                    && one_of(&v["level"], &["low", "medium", "high"])
            }
            "layout" => one_of(v, LAYOUTS),
            "density" => one_of(v, DENSITIES),
            "homeMode" | "moviesMode" | "tvMode" => one_of(v, LIBRARY_MODES),
            "homeRule" | "moviesRule" | "tvRule" => {
                only(v, &["filter", "sort", "desc"]) && shelves::check_rule(v, admin).is_ok()
            }
            "queue" => v.as_array().is_some_and(|a| {
                a.len() <= 10000
                    && a.iter()
                        .all(|key| key.as_str().is_some_and(|s| QUEUE.is_match(s)))
            }),
            "albums" => {
                require(adult, 403, "Unavailable for this profile.")?;
                v.as_array()
                    .is_some_and(|a| a.len() <= 2000 && a.iter().all(album))
            }
            _ => return Err(Error::bad("Unknown profile preference")),
        };
        require(valid, 400, "Invalid library selection")?;
    }
    Ok(())
}

pub fn merge(data: &mut Value, patch: &Value) {
    if !data.is_object() {
        *data = json!({});
    }
    let Some(entries) = patch.as_object() else {
        return;
    };
    for (key, value) in entries {
        if key != "languages" {
            data[key] = value.clone();
            continue;
        }
        if !data[key].is_object() {
            data[key] = json!({});
        }
        let map = data[key].as_object_mut().unwrap();
        if let Some(changes) = value.as_object() {
            for (k, v) in changes {
                map.shift_remove(k);
                map.insert(k.clone(), v.clone());
            }
        }
        if map.len() > 2000 {
            let start = map.len() - 2000;
            let mut i = 0;
            map.retain(|_, _| {
                i += 1;
                i > start
            });
        }
    }
}

pub(crate) fn snapshot(p: &Value, stored: &Value) -> Value {
    let mut choices = stored["data"].clone();
    if !choices.is_object() {
        choices = json!({});
    }
    let map = choices.as_object_mut().unwrap();
    let queue = map.shift_remove("queue").unwrap_or_else(|| json!([]));
    if p["maturity"] != "all" {
        map.shift_remove("albums");
    }
    if p["role"] != "admin" || p["maturity"] != "all" {
        for k in ["homeRule", "moviesRule", "tvRule"] {
            if let Some(filter) = map
                .get_mut(k)
                .and_then(|v| v.get_mut("filter"))
                .and_then(Value::as_object_mut)
            {
                filter.shift_remove("location");
            }
        }
    }
    let revision = |key: &str| {
        format!(
            "{}.{}",
            p["epoch"].as_str().unwrap_or_default(),
            stored[key].as_str().unwrap_or("0")
        )
    };
    json!({"choices":choices,"queue":queue,"revision":revision("revision"),"queueRevision":revision("queueRevision")})
}
pub fn read(h: &Host, p: &Value) -> Value {
    snapshot(p, &h.db.read("sync", id(&p["id"]), ""))
}
/// Run within the storage adapter's write transaction. Queue revision is
/// independent from ordinary preference changes on a second device.
pub(crate) fn apply(p: &Value, body: &Value, stored: &mut Value) -> Result {
    let patch = &body["changes"];
    let adult = p["maturity"] == "all";
    validate(patch, p["role"] == "admin" && adult, adult)?;
    let prev = snapshot(p, stored);
    let expected = &body["expectedQueueRevision"];
    let update = patch.get("queue").is_some();
    require(
        !update || expected.is_null() || expected == &prev["queueRevision"],
        409,
        "The queue changed on another device. Refresh and try again.",
    )?;
    let mut data = prev["choices"].clone();
    data["queue"] = prev["queue"].clone();
    merge(&mut data, patch);
    let revision = random();
    if !stored.is_object() {
        *stored = json!({})
    }
    stored["revision"] = json!(revision);
    if update {
        stored["queueRevision"] = json!(revision)
    }
    stored["data"] = data;
    Ok(snapshot(p, stored))
}
pub(crate) fn resolve_queue(
    mut result: Value,
    input: &Value,
    resolve: impl FnOnce(&Value) -> Result,
) -> Result {
    if result.is_null() {
        return Ok(result);
    }
    if result["queueRevision"] == input["queueRevision"] {
        result.as_object_mut().unwrap().shift_remove("queue");
    } else if result["queue"].as_array().is_some_and(|a| !a.is_empty()) {
        result["queue"] = resolve(&json!({"keys":result["queue"]}))?;
    }
    Ok(result)
}
fn sync(c: &Context) -> Result {
    let result = if c.method == "GET" {
        let reply = read(&c.h, &c.p);
        if c.query["since"] == reply["revision"] {
            return Ok(Value::Null);
        }
        reply
    } else {
        c.h.db.transaction(|db| {
            let mut stored = Store::read_at(db, "sync", c.profile(), "")?;
            let result = apply(&c.p, &c.body, &mut stored)?;
            Store::put_at(db, "sync", c.profile(), "", &stored)?;
            Ok(result)
        })?
    };
    resolve_queue(result, &c.input, |query| c.library()?.queue(query))
}

fn bedtime(p: &Value, t: u32) -> bool {
    let minutes = |text: &str| {
        let (h, m) = text.split_once(':')?;
        h.parse::<u32>()
            .ok()?
            .checked_mul(60)?
            .checked_add(m.parse::<u32>().ok()?)
    };
    let start = minutes(p["bedtime"].as_str().unwrap_or_default());
    let end = minutes(
        p["wake_time"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("07:00"),
    );
    match (start, end) {
        (Some(a), Some(b)) if a < b => t >= a && t < b,
        (Some(a), Some(b)) if a > b => t >= a || t < b,
        _ => false,
    }
}

pub fn blocked(h: &Host, p: &Value) -> Option<String> {
    let current = chrono::Local::now();
    let name = p["name"].as_str().unwrap_or_default();
    if bedtime(p, current.hour() * 60 + current.minute()) {
        let end = p["wake_time"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("07:00");
        return Some(format!(
            "It’s past bedtime for {name}. TruongFlix will be ready again at {end}."
        ));
    }
    let limit = id(&p["daily_limit"]);
    if limit > 0 {
        let watched = h.db.conn().query_row(
            "SELECT COALESCE(sum(seconds),0) FROM history WHERE profile=? AND day=?",
            params![id(&p["id"]), day()],
            |r| r.get::<_, f64>(0),
        );
        if watched.unwrap_or(f64::MAX) >= limit as f64 * 60. {
            return Some(format!(
                "That’s all the TV for {name} today. See you tomorrow!"
            ));
        }
    }
    None
}

/// Treat the server's receipt time as the ceiling for delayed offline
/// positions. A paused heartbeat keeps the session alive without winning a
/// race with a newer seek, and retries of a cumulative counter are idempotent.
pub(crate) struct WatchReport {
    pub time: f64,
    pub duration: f64,
    pub stamp: i64,
    pub save: bool,
    pub seconds: f64,
    pub total: Option<f64>,
    pub received: i64,
}
impl WatchReport {
    pub fn from_session(s: &Value, b: &Value, received: i64) -> Result<Self> {
        let time = b["time"].as_f64().ok_or_else(|| Error::status(400))?;
        let duration = b["duration"].as_f64().ok_or_else(|| Error::status(400))?;
        check(time >= 0. && duration > 0. && duration <= 7. * 86400.)?;
        let at = if b["at"].is_null() && b["offline"] == true {
            &b["positionAt"]
        } else {
            &b["at"]
        };
        let stamp = at
            .as_f64()
            .filter(|&n| n > 0.)
            .map_or(received, |n| (n as i64).min(received));
        let moved = s["lastTime"].as_f64().map(|n| (time - n).abs());
        let save = s["extra"] != true
            && moved.is_none_or(|n| n >= 1.)
            && !(b["offline"] == true && b["unchanged"] == true);
        let total = b["totalWatched"].as_f64().filter(|&n| n >= 0.);
        let prev = s["watched"].as_f64().unwrap_or_default();
        let elapsed = total
            .map(|n| n - prev)
            .or_else(|| b["watched"].as_f64())
            .or(moved)
            .unwrap_or_default();
        let last = id(&s["lastProgress"]);
        let max = (received.saturating_sub(last) as f64 / 1000.).max(0.) + 5.;
        let seconds = if s["disconnected"] == true || s["extra"] == true {
            0.
        } else {
            elapsed.min(max).clamp(0., 120.)
        };
        Ok(Self {
            time,
            duration,
            stamp,
            save,
            seconds,
            total: total.map(|n| n.max(prev)),
            received: received.max(last),
        })
    }
    pub fn completed(&self) -> bool {
        is_completed(self.time, self.duration)
    }
}
pub const COMPLETED_RATIO: f64 = 0.9;
pub fn is_completed(time: f64, duration: f64) -> bool {
    duration > 0. && time >= duration * COMPLETED_RATIO
}
pub fn record(h: &Host, p: &Value, s: &mut Value, b: &Value) -> Result<()> {
    let WatchReport {
        time,
        duration,
        stamp,
        save,
        seconds,
        total,
        received,
    } = WatchReport::from_session(s, b, now())?;
    let credit = seconds > 0.;
    let (profile, media) = (id(&p["id"]), id(&s["f"]["id"]));
    if s["extra"] != true && (save || credit) {
        let updated = h.db.transaction(|db|{
            let mut updated = false;
            if save{
                let live = b["at"].is_null() && (b["offline"] != true || b["positionAt"].is_null());
                updated = db.prepare_cached(
                    "INSERT INTO progress(profile,id,seconds,duration,stamp) VALUES(?,?,?,?,?)
                     ON CONFLICT(profile,id) DO UPDATE SET seconds=excluded.seconds,duration=excluded.duration,stamp=excluded.stamp
                     WHERE excluded.stamp>progress.stamp OR (? AND excluded.stamp=progress.stamp)")?
                    .execute(params![profile,media,time.min(duration),duration,stamp,live])? != 0;
            }
            if credit {
                db.prepare_cached("INSERT INTO history(profile,id,day,seconds,metadata) VALUES(?,?,?,?,?)
                    ON CONFLICT(profile,id,day) DO UPDATE SET seconds=history.seconds+excluded.seconds,metadata=excluded.metadata,hidden=0")?
                    .execute(params![profile,media,day(),seconds,s["meta"].to_string()])?;
                if s["logTrimmed"]!=true {
                    db.prepare_cached("DELETE FROM history WHERE rowid IN (SELECT rowid FROM history WHERE profile=? ORDER BY day DESC,rowid DESC LIMIT -1 OFFSET 50000)")?.execute([profile])?;
                }
            }
            Ok(updated)
        })?;
        if credit {
            s["logTrimmed"] = json!(true);
        }
        if updated {
            h.profile_changed(profile);
        }
    }
    if s["disconnected"] != true {
        if let Some(total) = total {
            s["watched"] = json!(total);
        }
        s["lastProgress"] = json!(received);
        s["lastTime"] = json!(time);
    }
    Ok(())
}

pub fn history_page(log: &[Value], query: &str, offset: usize, limit: usize) -> Value {
    let q = query.trim().to_lowercase();
    let mut rows: Vec<_> = log
        .iter()
        .filter(|r| {
            q.is_empty()
                || ["title", "series_title"].iter().any(|k| {
                    r[*k]
                        .as_str()
                        .is_some_and(|v| v.to_lowercase().contains(&q))
                })
        })
        .collect();
    rows.sort_by(|a, b| b["day"].as_str().cmp(&a["day"].as_str()));
    let total = rows
        .iter()
        .filter_map(|r| r["seconds"].as_f64())
        .sum::<f64>();
    let values: Vec<_> = rows
        .iter()
        .skip(offset)
        .take(limit)
        .map(|r| {
            let mut row = json!({});
            for k in [
                "profile_id",
                "media_type",
                "media_id",
                "day",
                "seconds",
                "title",
                "series_id",
                "series_title",
                "season_number",
                "episode_number",
                "key",
                "available",
            ] {
                if let Some(value) = r.get(k) {
                    row[k] = value.clone();
                }
            }
            row
        })
        .collect();
    json!({"rows":values,"count":rows.len(),"total":total})
}
fn history(c: &Context) -> Result<Vec<Value>> {
    let library = c.library()?;
    let restricted = !c.p["folders"].is_null() || c.p["maturity"] != "all";
    let db = c.h.db.conn();
    let mut stmt=db.prepare_cached("SELECT id,day,seconds-excluded_seconds,metadata FROM history WHERE profile=? AND hidden=0 ORDER BY day DESC,rowid DESC")?;
    let mut rows = stmt.query([c.profile()])?;
    let mut output = vec![];
    while let Some(row) = rows.next()? {
        let key = row.get::<_, i64>(0)?;
        let current = library.files.get(&key);
        if restricted && current.is_none() {
            continue;
        }
        let mut item: Value = serde_json::from_str(&row.get::<_, String>(3)?)?;
        if !item.is_object() {
            continue;
        }
        item["profile_id"] = json!(c.profile());
        item["media_id"] = json!(key);
        item["day"] = json!(row.get::<_, String>(1)?);
        item["seconds"] = json!(row.get::<_, f64>(2)?);
        item["available"] = json!(current.is_some());
        if let Some(f) = current {
            item["key"] = f["key"].clone();
        }
        output.push(item);
    }
    Ok(output)
}
pub fn route(c: &Context) -> Result {
    match c.path.as_str() {
        "/sync" => sync(c),
        "/activity/hide" => {
            let b = &c.body;
            static DAY: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").unwrap());
            check(
                b["id"]
                    .as_i64()
                    .is_some_and(|n| (1..=2147483647).contains(&n))
                    && b["day"].as_str().is_some_and(|s| DAY.is_match(s))
                    && one_of(&b["type"], &["episode", "movie"]),
            )?;
            c.h.db.conn().execute("UPDATE history SET hidden=1,excluded_seconds=seconds WHERE profile=? AND id=? AND day=? AND json_extract(metadata,'$.media_type')=?",params![c.profile(),id(&b["id"]),b["day"].as_str(),b["type"].as_str()])?;
            Ok(json!({"ok":true}))
        }
        "/activity" => Ok(history_page(
            &history(c)?,
            &c.query["q"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .take(250)
                .collect::<String>(),
            id(&c.query["offset"]).max(0) as usize,
            100,
        )),
        "/wrapped" => {
            let year = c.query["year"]
                .as_str()
                .filter(|s| s.len() == 4)
                .and_then(|v| v.parse().ok())
                .unwrap_or_else(|| chrono::Local::now().year());
            Ok(wrapped::summary(
                year,
                &history(c)?,
                &music::history(&c.h, &c.p),
                &[],
            ))
        }
        _ => Err(Error::status(404)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_preferences_never_take_private_fields() -> Result<()> {
        let mut data =
            json!({"languages":{"movies":{"audio":"eng"},"tv":{"audio":"es"}},"layout":"List"});
        let patch = json!({"languages":{"tv":{"sub":"off"}},"speed":1.25,"queue":["movie-4","episode-3","movie:22"]});
        validate(&patch, false, true)?;
        merge(&mut data, &patch);
        assert_eq!(
            data["languages"],
            json!({"movies":{"audio":"eng"},"tv":{"sub":"off"}})
        );
        assert_eq!(data["layout"], "List");
        for invalid in [
            json!({"volume":50}),
            json!({"languages":{"movies":{"sub":"/media/track.srt"}}}),
            json!({"albums":[{"artist":"Me","id":"3","title":"Test","cover":"file:///root"}]}),
            json!({"subStyle":{"size":"small","background":"none","token":"bad"}}),
            json!({"queue":["tv-1"]}),
        ] {
            assert!(validate(&invalid, true, true).is_err());
        }
        assert_eq!(
            validate(&json!({"albums":[]}), false, false)
                .unwrap_err()
                .status,
            403
        );
        Ok(())
    }
    #[test]
    fn bedtime_wraps_past_midnight() {
        let p = json!({"bedtime":"22:30","wake_time":"06:00"});
        assert!(!bedtime(&p, 22 * 60 + 29));
        assert!(bedtime(&p, 22 * 60 + 30));
        assert!(bedtime(&p, 0));
        assert!(!bedtime(&p, 360));
    }
}
