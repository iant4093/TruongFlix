//! Chapter markers and optional opening detection use the same media clock
//! and audio matcher as desktop. Cache each episode against both neighbours.
use crate::intro;
use crate::playback::process::capture_until;
use crate::{digest, id, index, json, Host, Result, Value};
use regex::Regex;
use std::{collections::BTreeMap, process::Command, sync::LazyLock, time::Duration};

const CHECK_VERSION: i64 = 3;
const SECONDS: usize = 600;
fn time(n: &Value) -> f64 {
    n.as_f64().unwrap_or(0.)
}

fn chapter_kind(title: &str) -> Option<&'static str> {
    static RECAP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\b(recap|previously|last time)\b").unwrap());
    static CREDITS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(credits|ending|end credits|outro|ed|closing)\b").unwrap()
    });
    static INTRO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(intro|opening|op|theme|main title|title sequence|opening credits)\b")
            .unwrap()
    });
    if RECAP.is_match(title) {
        Some("recap")
    } else if CREDITS.is_match(title) && !title.to_ascii_lowercase().contains("opening") {
        Some("credits")
    } else if INTRO.is_match(title) {
        Some("intro")
    } else {
        None
    }
}

pub fn chapters(info: &Value) -> Vec<Value> {
    let duration = time(&info["duration"]);
    let list = info["chapters"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut blocks: Vec<Value> = Vec::new();
    let mut last = None;
    for (i, c) in list.iter().enumerate() {
        let kind = chapter_kind(c["title"].as_str().unwrap_or_default());
        let end = list.get(i + 1).map_or(duration, |next| time(&next["time"]));
        if let Some(k) = kind {
            if last == kind {
                blocks.last_mut().unwrap()["end"] = json!(end)
            } else {
                blocks.push(json!({"kind":k,"start":c["time"],"end":end,"source":"chapter"}))
            }
        }
        last = kind;
    }
    blocks.retain(|s| {
        let start = time(&s["start"]);
        time(&s["end"]) - start >= 5.
            && if s["kind"] == "credits" {
                start >= duration * 0.6
            } else {
                start <= (duration * 0.4).min(900.)
            }
    });
    let mut starts = blocks.iter().filter(|s| s["kind"] == "intro");
    let opening = starts.next_back();
    let recap = blocks
        .iter()
        .find(|s| {
            s["kind"] == "recap"
                && opening.is_none_or(|intro| time(&s["start"]) < time(&intro["start"]))
        })
        .or_else(|| blocks.iter().find(|s| s["kind"] == "recap"))
        .cloned()
        .or_else(|| {
            starts.next().map(|s| {
                let mut s = s.clone();
                s["kind"] = json!("recap");
                s
            })
        });
    let end = blocks.iter().find(|s| s["kind"] == "credits");
    [recap, opening.cloned(), end.cloned()]
        .into_iter()
        .flatten()
        .collect()
}

fn apply(file: &mut Value, range: &Value) {
    let mut segments = chapters(&file["info"]["info"]);
    if let (Some(start), Some(end)) = (range[0].as_f64(), range[1].as_f64()) {
        let matches = segments.iter().filter(|s| s["kind"] == "intro").all(|s| {
            let (a, b) = (time(&s["start"]), time(&s["end"]));
            end.min(b) - start.max(a) > 0.5 * (end - start).min(b - a)
        });
        if matches {
            segments.retain_mut(|s| {
                if s["kind"] == "intro" {
                    return false;
                }
                if s["kind"] == "recap" && time(&s["end"]) > start && time(&s["start"]) < end {
                    s["end"] = json!(start);
                    return start - time(&s["start"]) >= 5.;
                }
                true
            });
            segments.push(json!({"kind":"intro","source":"audio","start":start,"end":end}));
        }
    }
    file["info"]["segments"] = Value::Array(segments);
}

pub(crate) fn reset(h: &Host, files: &mut BTreeMap<i64, Value>) -> Result<()> {
    for (key, row) in h.db.rows("intros", 0) {
        let Some(f) = files
            .get_mut(&key.parse().unwrap_or_default())
            .filter(|f| f["fingerprint"] == row["fingerprint"])
        else {
            h.db.put("intros", 0, key, &Value::Null)?;
            continue;
        };
        if h.settings().detect_intros && !f["info"]["info"].is_null() {
            apply(f, &row["range"])
        }
    }
    Ok(())
}

struct Episode {
    file: i64,
    path: String,
    fingerprint: String,
    scope: String,
    pending: bool,
}

pub(crate) fn analyze(h: &Host, generation: u64, restore: bool) -> Result<()> {
    if !h.settings().detect_intros {
        return Ok(());
    }
    let mut seasons: BTreeMap<(String, i64), BTreeMap<i64, Episode>> = BTreeMap::new();
    for (key, f) in h.index.files.read().iter() {
        if f["type"] != "episode"
            || id(&f["season"]) == 0
            || time(&f["info"]["duration"]) < 15.
            || f["info"]["info"]["audio"]
                .as_array()
                .is_none_or(Vec::is_empty)
        {
            continue;
        }
        let group = (
            f["key"].as_str().unwrap_or_default().to_owned(),
            id(&f["season"]),
        );
        seasons
            .entry(group)
            .or_default()
            .entry(id(&f["episode"]))
            .or_insert_with(|| Episode {
                file: *key,
                path: f["full"].as_str().unwrap_or_default().to_owned(),
                fingerprint: f["fingerprint"].as_str().unwrap_or_default().to_owned(),
                scope: String::new(),
                pending: false,
            });
    }
    let stopped =
        || h.stopped() || generation != h.index.generation() || !h.settings().detect_intros;
    for group in seasons.into_values() {
        if stopped() {
            return Ok(());
        }
        if group.len() < 2 {
            continue;
        }
        let mut entries: Vec<_> = group.into_values().collect();
        for i in 0..entries.len() {
            let ident = |n: usize| entries.get(n).map(|e| json!([e.file, e.fingerprint]));
            let scope = digest(
                json!([
                    CHECK_VERSION,
                    ident(i.wrapping_sub(1)),
                    ident(i),
                    ident(i + 1)
                ])
                .to_string(),
            );
            let cached = h.db.read("intros", 0, entries[i].file);
            entries[i].pending = cached["scope"] != scope;
            if restore && !entries[i].pending {
                // A scan performed while disabled omits saved audio markers.
                // Restore them without decoding the same season again.
                if let Some(file) = h
                    .index
                    .files
                    .write()
                    .get_mut(&entries[i].file)
                    .filter(|f| f["fingerprint"] == entries[i].fingerprint)
                {
                    apply(file, &cached["range"]);
                    h.index.views.invalidate();
                }
            }
            entries[i].scope = scope;
        }
        let mut begin = None;
        for i in 0..=entries.len() {
            let needed = i < entries.len()
                && [i.wrapping_sub(1), i, i + 1]
                    .iter()
                    .any(|&n| entries.get(n).is_some_and(|e| e.pending));
            if needed {
                begin.get_or_insert(i);
            } else if let Some(start) = begin.take() {
                if stopped() {
                    return Ok(());
                }
                analyze_group(h, &entries[start..i], stopped)?;
            }
        }
    }
    Ok(())
}

fn analyze_group(h: &Host, group: &[Episode], stop: impl Fn() -> bool) -> Result<()> {
    let mut previous = None;
    let mut shared = Vec::new();
    let mut decoded = Vec::new();
    let rate = intro::SAMPLE_RATE.to_string();
    for ep in group {
        if stop() {
            return Ok(());
        }
        let mut pcm = vec![];
        if index::current_file(&ep.path, Some(&ep.fingerprint)) {
            let mut cmd = Command::new("ffmpeg");
            cmd.args([
                "-nostdin",
                "-v",
                "error",
                "-protocol_whitelist",
                "file",
                "-threads",
                "1",
                "-i",
                &ep.path,
                "-t",
                &SECONDS.to_string(),
                "-vn",
                "-sn",
                "-dn",
                "-ac",
                "1",
                "-ar",
                &rate,
                "-f",
                "s16le",
                "pipe:1",
            ]);
            if let Ok(bytes) = capture_until(
                &mut cmd,
                Duration::from_secs(90),
                SECONDS * intro::SAMPLE_RATE * 2 + 65536,
                &stop,
            ) {
                pcm = bytes
                    .chunks_exact(2)
                    .map(|s| i16::from_le_bytes([s[0], s[1]]))
                    .collect();
            }
        }
        decoded.push(!pcm.is_empty());
        if stop() {
            return Ok(());
        }
        let next = intro::fingerprint(&pcm);
        if let Some(last) = previous.replace(next) {
            shared.push(intro::shared_segments(&last, previous.as_ref().unwrap()));
        }
    }
    let ranges = intro::pick_intros(&shared, group.len());
    for (i, ep) in group.iter().enumerate() {
        if stop() {
            return Ok(());
        }
        if !ep.pending
            || !decoded[i]
            || (ranges[i].is_none()
                && [i.wrapping_sub(1), i + 1]
                    .iter()
                    .any(|&n| decoded.get(n) == Some(&false)))
        {
            continue;
        }
        let row = json!({"fingerprint":ep.fingerprint,"scope":ep.scope,"range":ranges[i]});
        if let Some(f) = h
            .index
            .files
            .write()
            .get_mut(&ep.file)
            .filter(|f| f["fingerprint"] == ep.fingerprint)
        {
            apply(f, &row["range"]);
            h.index.views.invalidate();
        }
        h.db.put("intros", 0, ep.file, &row)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chapter_boundaries() {
        let blocks = chapters(&json!({"duration":120,"chapters":[
            {"time":0,"title":"Intro"},{"time":11,"title":"Scene"},
            {"time":20,"title":"Opening credits"},{"time":30,"title":"Theme"},
            {"time":45,"title":"Chapter 4"},{"time":97,"title":"Ending"}]}));
        assert_eq!(blocks[0]["kind"], "recap");
        assert_eq!(blocks[1]["end"], 45.);
        assert_eq!(blocks[2]["kind"], "credits");
    }
}
