//! Resolve the desktop queue against a single profile snapshot. The caller
//! checks files *after* releasing the database and before choosing the first.
use super::{load, Projection, Selection, Title};
use crate::library::{text, QueueRequest};
use crate::*;
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};

pub(in crate::desktop) fn resolve(
    db: &Connection,
    p: &Value,
    settings: &Value,
    q: &QueueRequest<'_>,
) -> Result<Vec<(Value, String)>> {
    if q.keys.is_empty() {
        return Ok(Vec::new());
    }
    let titles = load(db, p, settings, Projection::Queue(&q.keys))?;
    let requested = q.keys.iter().copied().collect::<HashSet<_>>();
    let clips = requested.iter().any(|k| k.starts_with("episode-"));
    let mut index = HashMap::new();
    for title in &titles {
        for key in [title.identity(), title.key()] {
            if requested.contains(key.as_str()) {
                index.insert(key, (title, None));
            }
        }
        if clips && !title.movie() {
            for file in &title.files {
                let key = format!("episode-{}", id(&file["id"]));
                if requested.contains(key.as_str()) {
                    index.insert(key, (title, Some(file)));
                }
            }
        }
    }

    let mut tracks = Vec::new();
    let mut push = |title: &Title, file: &Value, key: &str| {
        let path = text(&file["file_path"]);
        if path.is_empty() || file["blocked"] == true {
            return;
        }
        let mut item = title.track(file);
        item["key"] = json!(key);
        if !q.episodes.is_empty() {
            item["resume"] = json!(0);
        }
        tracks.push((item, path.to_owned()));
    };
    for &key in &q.keys {
        let Some(&(title, clip)) = index.get(key) else {
            continue;
        };
        if let Some(file) = clip {
            push(title, file, key);
            continue;
        }
        let selection = Selection::new(title);
        if q.episodes.is_empty() || title.movie() {
            if let Some(file) = selection.play {
                push(title, file, key);
            }
        } else {
            for e in selection.episodes {
                if q.includes(id(&e.file["season_number"]), e.file["ps_watched"] == 1) {
                    push(title, e.file, key);
                }
            }
        }
    }
    Ok(tracks)
}
