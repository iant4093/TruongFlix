use crate::{
    catalog::{key, list, text},
    source::Owner,
    *,
};
use chrono::NaiveDate;
use parking_lot::Mutex;
use std::collections::{BTreeMap, VecDeque};

const HOUR: i64 = 3_600_000;
const WAITING: &str = "Waiting for media folders";

#[derive(Default)]
pub struct Following {
    queue: Mutex<Queue>,
    edits: Mutex<()>,
}

#[derive(Default)]
struct Queue {
    running: bool,
    next: i64,
    pending: VecDeque<Value>,
}

fn approvals(h: &Host) -> bool {
    h.settings().approvals && source::enabled(h)
}
fn admin(p: &Value) -> bool {
    p["role"] == "admin" && !p["pin"].is_null() && p["pin"] != false && p["pin"] != ""
}
fn rules(h: &Host, owner: i64) -> Vec<Value> {
    h.db.rows("following", owner)
        .into_iter()
        .map(|(_, v)| v)
        .collect()
}
fn save(h: &Host, rule: &Value) -> Result<()> {
    h.db.put("following", id(&rule["owner"]), key(rule), rule)
}

fn update(h: &Host, rule: &Value, fields: Value) {
    let _edit = h.catalog.following.edits.lock();
    if h.stopped() {
        return;
    }
    let mut fresh = h.db.read("following", id(&rule["owner"]), key(rule));
    if !fresh.is_object() || fresh["revision"] != rule["revision"] {
        return;
    }
    fresh
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    let _ = save(h, &fresh);
}

fn retry_at(at: i64, time: i64) -> i64 {
    let age = time.saturating_sub(at);
    for minutes in [
        15, 30, 60, 120, 180, 240, 300, 360, 540, 720, 900, 1080, 1260, 1440,
    ] {
        if minutes * 60_000 > age {
            return at + minutes * 60_000;
        }
    }
    time + (if age < 72 * HOUR {
        6
    } else if age < 336 * HOUR {
        24
    } else {
        168
    }) * HOUR
}

fn midnight(date: &Value) -> Option<i64> {
    Some(
        NaiveDate::parse_from_str(date.as_str()?, "%Y-%m-%d")
            .ok()?
            .and_hms_opt(0, 0, 0)?
            .and_local_timezone(chrono::Local)
            .earliest()?
            .timestamp_millis(),
    )
}

fn schedule(detail: &Value, seasons: &[Value], r: &Value) -> Vec<Value> {
    if detail["kind"] == "movie" {
        let date = &detail["homeRelease"];
        return midnight(date)
            .map(|at| json!({"date":date,"at":at,"season":0,"episode":0,"name":detail["title"]}))
            .into_iter()
            .collect();
    }
    let mut unique = BTreeMap::new();
    for e in seasons.iter().flat_map(|s| list(&s["episodes"])) {
        let season = id(&e["season_number"]);
        let episode = id(&e["episode_number"]);
        let date = &e["air_date"];
        if season <= 0
            || episode <= 0
            || text(date).is_empty()
            || (season != id(&r["season"]) && !(r["future"] == true && season > id(&r["season"])))
            || (r["backfill"] != true && text(date) < text(&r["since"]))
        {
            continue;
        }
        let Some(at) = e["airTime"].as_i64().or_else(|| midnight(date)) else {
            continue;
        };
        unique.insert(
            (season, episode),
            json!({"season":season,"episode":episode,"date":date,"at":at,"name":e["title"]}),
        );
    }
    unique.into_values().collect()
}

fn paused(h: &Host, rule: &Value) -> bool {
    if rule["mode"] != "download" || !h.settings().paused {
        return false;
    }
    update(
        h,
        rule,
        json!({"status":"Downloads paused","check":now(),"nextCheck":now()+6*HOUR}),
    );
    true
}

fn deferred(h: &Host, rule: &Value) -> bool {
    if rule["mode"] != "download" || !h.index.incomplete() {
        return false;
    }
    // A partial scan cannot establish that an episode is missing. This only
    // affects unattended acquisition. Explicit viewer requests still work.
    update(
        h,
        rule,
        json!({"status":WAITING,"check":now(),"nextCheck":now()+HOUR}),
    );
    true
}

fn run(h: &Host, rule: &Value) -> Result<()> {
    let Some(profile) = h.profile(id(&rule["owner"])) else {
        return Ok(());
    };
    if rule["mode"] == "request" || profile["maturity"] != "all" {
        return Ok(());
    }
    let owner = Owner::following(h, &profile, rule);
    owner.check()?;
    if deferred(h, rule) {
        return Ok(());
    }
    let kind = text(&rule["kind"]);
    let d = catalog::detail(&owner, kind, id(&rule["id"]))?;
    owner.check()?;
    let mut seasons = vec![];
    if kind == "tv" {
        let available = list(&d["seasons"])
            .iter()
            .map(|s| id(&s["number"]))
            .filter(|n| {
                *n == id(&rule["season"]) || (rule["future"] == true && *n > id(&rule["season"]))
            })
            .collect::<Vec<_>>();
        for &number in available.iter().skip(available.len().saturating_sub(12)) {
            seasons.push(catalog::season_data(&owner, &d, number)?);
            owner.check()?;
        }
    }
    let time = now();
    let slots = schedule(&d, &seasons, rule);
    let upcoming: Vec<_> = slots
        .iter()
        .filter(|s| id(&s["at"]) > time)
        .take(32)
        .collect();
    let aired: Vec<_> = slots.iter().filter(|s| id(&s["at"]) <= time).collect();
    let lib = owner.library()?;
    let owned = lib
        .titles
        .get(&key(rule))
        .map_or(&[][..], |t| list(&t["files"]));
    let missing: Vec<_> = aired
        .iter()
        .copied()
        .filter(|slot| {
            !owned.iter().any(|f| {
                f["expires"].is_null()
                    && (slot["season"] == 0 || episodes::Slot::of(slot).covered_by(f))
            })
        })
        .collect();
    let ended = matches!(text(&d["status"]), "Ended" | "Canceled");
    let next = upcoming.first().map_or(time + 6 * HOUR, |v| {
        id(&v["at"]).clamp(time + 60_000, time + 6 * HOUR)
    });
    let mut fields = json!({"upcoming":upcoming,"ended":ended,"homeRelease":d["homeRelease"],"check":time,"nextCheck":next});
    if missing.is_empty() || rule["mode"] == "notify" {
        fields["backfillAfter"] = Value::Null;
        fields["skipped"] = json!(0);
        fields["status"] = json!(if !missing.is_empty() {
            "Released"
        } else if !upcoming.is_empty() {
            "Following"
        } else if !aired.is_empty() {
            "In Library"
        } else if ended {
            "Series complete"
        } else {
            "Waiting for release dates"
        });
        update(h, rule, fields);
        return Ok(());
    }
    if h.settings().paused || owner.authorize(kind).is_err() {
        fields["status"] = json!("Downloads paused");
        update(h, rule, fields);
        return Ok(());
    }
    fields["status"] = json!("Preparing download");
    update(h, rule, fields.clone());
    // Persist the last attempted slot rather than an array index. Successful
    // copies disappear from the missing list between passes and after restarts.
    let after = &rule["backfillAfter"];
    let start = if after.is_object() {
        missing
            .iter()
            .position(|s| episodes::Slot::of(s) > episodes::Slot::of(after))
            .unwrap_or(0)
    } else {
        0
    };
    // Only the previously attempted slots that are still missing need a retry.
    let mut skipped = missing[..start].to_vec();
    let end = missing.len().min(start + 2);
    for &slot in &missing[start..end] {
        owner.check()?;
        if paused(h, rule) || deferred(h, rule) {
            return Ok(());
        }
        let episode = seasons
            .iter()
            .flat_map(|s| list(&s["episodes"]))
            .find(|ep| {
                ep["season_number"] == slot["season"] && ep["episode_number"] == slot["episode"]
            });
        let episodes = episode.map_or(&[][..], std::slice::from_ref);
        if video_transfers::acquire(&owner, &d, episodes, text(&rule["quality"]), false, false)
            .is_err()
        {
            skipped.push(slot);
        }
    }
    if paused(h, rule) {
        return Ok(());
    }
    let more = end < missing.len();
    fields["backfillAfter"] = if more {
        let last = missing[end - 1];
        json!({"season": last["season"], "episode": last["episode"]})
    } else {
        Value::Null
    };
    fields["skipped"] = json!(skipped.len());
    fields["nextCheck"] = json!(if more {
        time + 60_000
    } else if let Some(retry) = skipped.iter().map(|s| retry_at(id(&s["at"]), time)).min() {
        // A long backoff for old episodes must not delay a new release.
        upcoming.first().map_or(retry, |_| next.min(retry))
    } else {
        next
    });
    fields["status"] = json!(if more {
        "Adding to Library"
    } else if !skipped.is_empty() {
        "Waiting for a matching copy"
    } else {
        "In Library"
    });
    update(h, rule, fields);
    Ok(())
}

fn drain(h: Host) {
    loop {
        let mut q = h.catalog.following.queue.lock();
        let Some(r) = q.pending.pop_front().filter(|_| !h.stopped()) else {
            q.running = false;
            return;
        };
        drop(q);
        if run(&h, &r).is_err() {
            update(
                &h,
                &r,
                json!({"check":now(),"nextCheck":now()+HOUR,"status":"Schedule unavailable. Will retry."}),
            );
        }
    }
}

fn enqueue(h: &Host, r: Value) {
    let mut q = h.catalog.following.queue.lock();
    q.pending
        .retain(|v| v["owner"] != r["owner"] || v["kind"] != r["kind"] || v["id"] != r["id"]);
    q.pending.push_back(r);
    if q.running {
        return;
    }
    let worker = h.clone();
    q.running = std::thread::Builder::new()
        .name("followed-titles".into())
        .spawn(move || drain(worker))
        .is_ok();
}

// Restart just the automatic rules. Manual requests and release notifications
// are independent of the server's automatic-download pause.
pub fn resume(h: &Host) {
    for p in h.profiles().iter().filter(|p| p["maturity"] == "all") {
        for r in rules(h, id(&p["id"])) {
            if r["mode"] == "download" {
                enqueue(h, r);
            }
        }
    }
}

pub fn refresh(h: &Host) {
    let mut q = h.catalog.following.queue.lock();
    if h.stopped() || q.next > now() {
        return;
    }
    q.next = now() + 30_000;
    drop(q);
    for p in h.profiles().iter().filter(|p| p["maturity"] == "all") {
        for r in rules(h, id(&p["id"])) {
            if r["mode"] != "request"
                && (id(&r["nextCheck"]) <= now()
                    || (r["status"] == WAITING && !h.index.incomplete()))
            {
                enqueue(h, r);
            }
        }
    }
}

fn change(c: &Context, v: &Value, can: &[&str], approval: bool) -> Result<()> {
    let h = &c.h;
    let kind = text(&v["kind"]);
    let action = text(&v["action"]);
    let deciding = matches!(action, "approve" | "deny");
    check(matches!(kind, "movie" | "tv") && catalog::valid_id(&v["id"]))?;
    if deciding {
        require(
            admin(&c.p) && catalog::valid_id(&v["owner"]) && (approvals(h) || action == "deny"),
            403,
            "Invalid request",
        )?;
    }
    let profile = if deciding {
        id(&v["owner"])
    } else {
        c.profile()
    };
    let title = key(v);
    // Never hold this edit lock across a provider lookup.
    let mut detail = None;
    if action == "follow" {
        require(
            v["download"] != true || can.contains(&kind) || approval,
            403,
            "Set up a download source and check profile permissions first.",
        )?;
        let prior = h.db.read("following", profile, &title);
        let d = catalog::detail(&Owner::viewer(c), kind, id(&v["id"]))?;
        c.authorize()?;
        detail = Some((prior, d));
    }
    let _edit = h.catalog.following.edits.lock();
    let mut r = h.db.read("following", profile, &title);
    require(
        action == "follow" || r.is_object(),
        404,
        "This title is no longer followed.",
    )?;
    if action == "unfollow" {
        return h.db.put("following", profile, &title, &Value::Null);
    }
    if action == "pin" {
        r["pin"] = json!(r["pin"] != true);
        return save(h, &r);
    }
    if let Some((prior, d)) = detail {
        require(
            prior["revision"] == r["revision"],
            409,
            "This title changed. Refresh Following.",
        )?;
        require(
            !r.is_null() || rules(h, profile).len() < 500,
            409,
            "Following limit reached.",
        )?;
        let download = v["download"] == true;
        let mode = if !download {
            "notify"
        } else if can.contains(&kind) {
            "download"
        } else {
            "request"
        };
        let season = [&r["season"], &d["lastSeason"], &d["seasons"][0]["number"]]
            .into_iter()
            .map(id)
            .find(|n| *n > 0)
            .unwrap_or(1);
        let since = if r.is_null() || (download && r["mode"] == "notify") {
            json!(day())
        } else {
            r["since"].clone()
        };
        let quality = match text(&v["quality"]) {
            q @ ("1080p" | "4K") => q,
            _ => "Auto",
        };
        let mut card = metadata::card(&d);
        let fields = json!({
            "owner":profile,"web":true,"pin":r["pin"] == true,"season":season,"mode":mode,"since":since,
            "future":v["future"] != false,"backfill":v["backfill"] == true,"quality":quality,
            "upcoming":list(&r["upcoming"]),"homeRelease":d["homeRelease"]
        });
        card.as_object_mut()
            .ok_or_else(|| Error::status(404))?
            .extend(fields.as_object().unwrap().clone());
        r = card;
    } else if deciding {
        require(
            r["mode"] == "request" && r["revision"] == v["revision"],
            409,
            "Request expired.",
        )?;
        r["approved"] = json!(action == "approve");
        r["mode"] = json!(if action == "approve" {
            "download"
        } else {
            "notify"
        });
    } else {
        check(matches!(action, "refresh" | "retry"))?;
    }
    r["status"] = json!(if r["mode"] == "request" {
        "Awaiting approval"
    } else {
        "Checking release schedule…"
    });
    r["check"] = json!(0);
    r["nextCheck"] = json!(0);
    r["backfillAfter"] = Value::Null;
    r["revision"] = json!(random());
    save(h, &r)?;
    if r["mode"] != "request" {
        enqueue(h, r);
    }
    Ok(())
}

pub fn route(c: &Context) -> Result {
    let h = &c.h;
    let can: Vec<_> = ["movie", "tv"]
        .into_iter()
        .filter(|kind| source::enabled(h) && source::allowed(&c.p, kind))
        .collect();
    let approval = approvals(h) && source::permitted(&c.p);
    if !c.body["change"].is_null() {
        change(c, &c.body["change"], &can, approval)?;
    }
    let mut requests = vec![];
    if admin(&c.p) {
        for user in h.profiles() {
            for mut r in rules(h, id(&user["id"]))
                .into_iter()
                .filter(|r| r["mode"] == "request")
            {
                r["requester"] = user["name"].clone();
                requests.push(r);
            }
        }
    }
    let status = video_transfers::status(c);
    let mut rows = rules(h, c.profile());
    for r in &mut rows {
        if let Some(row) = r.as_object_mut() {
            row.remove("backfillAfter");
        }
        r["transfers"] = Value::Array(
            list(&status["transfers"])
                .iter()
                .filter(|t| {
                    t["kind"] == r["kind"] && t["tmdbId"] == r["id"] && t["status"] == "Downloading"
                })
                .map(|t| json!({"name":t["title"],"state":t["status"],"percent":t["percent"]}))
                .collect(),
        );
    }
    Ok(
        json!({"rules":rows,"requests":requests,"can":can,"approvals":approval,"paused":h.settings().paused}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn schedule_excludes_specials_and_old_episodes_and_honors_future_seasons() {
        let detail = json!({"kind":"tv"});
        let rule = json!({"since":"2026-01-01","season":1,"future":true,"backfill":false});
        let season = json!({"episodes":[
            {"season_number":0,"episode_number":1,"air_date":"2026-02-01"},
            {"season_number":1,"episode_number":1,"air_date":"2025-12-01"},
            {"season_number":1,"episode_number":2,"air_date":"2026-01-01","airTime":1000},
            {"season_number":1,"episode_number":2,"air_date":"2026-01-01","airTime":2000},
            {"season_number":2,"episode_number":1,"air_date":"2026-02-01"}
        ]});
        let result = schedule(&detail, &[season], &rule);
        assert_eq!(result.len(), 2);
        assert_eq!(result[0]["at"], 2000);
        assert_eq!(result[1]["season"], 2);
        assert_eq!(retry_at(0, HOUR), HOUR * 2);
        assert_eq!(retry_at(0, 400 * HOUR), 568 * HOUR);
    }
}
