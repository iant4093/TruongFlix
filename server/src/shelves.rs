//! Saved shelves, collections and the compact views used by TV remotes.
use crate::library::{array, identity, merge, num, or, strings, text, unique, Library};
use crate::{
    check, id, json, metadata, now, playback, require, state, Context, Error, Host, Result, Store,
    Value,
};
use rusqlite::{params, OptionalExtension};
use std::{
    collections::{HashMap, HashSet},
    sync::atomic::Ordering,
};

mod browse;
pub(crate) mod changes;
mod plan;
pub use browse::{collection_rows, tv_browse};
#[cfg(test)]
pub(crate) use browse::{MODES, SORTS, STATUSES};
pub use changes::check_rule;
pub use plan::tv_home;

pub(crate) fn admin(p: &Value) -> bool {
    p["role"] == "admin" && p["maturity"] == "all"
}
fn unrestricted(p: &Value) -> bool {
    p["maturity"] == "all" && p["folders"].is_null()
}
fn revision(h: &Host, p: &Value, version: &str) -> String {
    format!(
        "{}.{}.{}",
        text(&p["epoch"]),
        version,
        h.index.shelf_version.load(Ordering::Acquire)
    )
}
fn raw(h: &Host, owner: i64) -> Result {
    let value: Option<String> =
        h.db.conn()
            .query_row(
                "SELECT value FROM preferences WHERE profile=?",
                [owner],
                |r| r.get(0),
            )
            .optional()?;
    Ok(value.and_then(|v|serde_json::from_str::<Value>(&v).ok()).filter(Value::is_object).unwrap_or_else(||json!({
        "settings":{"order":[],"hidden":[],"pins":[],"portrait":true},"lists":[],"people":[],"art":{}
    })))
}
pub(crate) fn person_key(v: &Value) -> String {
    if id(&v["id"]) > 0 {
        v["id"].to_string()
    } else {
        text(&v["name"]).trim().to_lowercase()
    }
}
fn visible_people(lib: &Library) -> HashSet<String> {
    lib.values
        .iter()
        .flat_map(|t| array(&t["people"]).iter().chain(array(&t["crew"])))
        .map(person_key)
        .collect()
}

fn episode_for<'a>(lib: &'a Library, key: &str) -> Option<&'a Value> {
    lib.files
        .get(&key.strip_prefix("episode-")?.parse().ok()?)
        .filter(|f| f["type"] == "episode")
}
fn allowed_key(lib: &Library, key: &str) -> Option<String> {
    lib.titles
        .get(key)
        .map(|t| identity(&t["item"]))
        .or_else(|| episode_for(lib, key).map(|_| key.to_owned()))
}
fn resolve(h: &Host, lib: &Library, key: &str) -> Vec<String> {
    let mut resolved: Vec<_> = allowed_key(lib, key).into_iter().collect();
    if let Some(previous) = h.index.legacy_keys.read().get(key) {
        resolved.extend(previous.iter().filter_map(|k| allowed_key(lib, k)));
    }
    resolved
}

/// Shared lists are resolved against the reader's visible titles. Never return
/// another profile’s hidden members, episode metadata or local folder details.
pub fn preferences(h: &Host, p: &Value, lib: &Library) -> Result {
    let owner = id(&p["id"]);
    let prefs = raw(h, owner)?;
    let rows = {
        let db = h.db.conn();
        let mut q = db.prepare_cached("SELECT profile,value FROM preferences")?;
        let rows = q.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut lists = vec![];
    let mut clips = vec![];
    let mut seen = HashSet::new();
    for (who, row) in rows {
        let Ok(saved) = serde_json::from_str::<Value>(&row) else {
            continue;
        };
        for list in array(&saved["lists"]) {
            if !list.is_object() || (who != owner && list["shared"] != true) {
                continue;
            }
            let members = unique(
                array(&list["members"])
                    .iter()
                    .flat_map(|key| resolve(h, lib, text(key)))
                    .map(Value::String),
            );
            if who != owner && members.is_empty() && list["rule"].is_null() {
                continue;
            }
            let mut clean = list.clone();
            clean["owner"] = json!(who);
            clean["description"] = json!(text(&list["description"]));
            clean["version"] = or(&list["version"], &json!(1));
            clean["shared"] = json!(list["shared"] == true);
            if let Some(cover) = resolve(h, lib, text(&list["cover"])).first() {
                clean["cover"] = json!(cover)
            } else if let Some(m) = clean.as_object_mut() {
                m.remove("cover");
            }
            for key in &members {
                let Some(f) = episode_for(lib, text(key)) else {
                    continue;
                };
                if !seen.insert(key.clone()) {
                    continue;
                }
                let mut clip = lib.title(text(&f["key"]))?["item"].clone();
                let duration = num(&f["duration"]);
                let minutes = (duration / 60.).round() as i64;
                merge(
                    &mut clip,
                    &json!({"key":key,"tmdbId":null,"episodeRef":f["id"],"title":f["label"],
                    "watched":f["watched"],"myList":false,"runtime":(minutes>0).then_some(minutes),
                    "progress":if duration>0.{(num(&f["resume"])/duration).min(1.)}else{0.}}),
                );
                clips.push(clip);
            }
            clean["members"] = Value::Array(members);
            lists.push(clean)
        }
    }
    let visible = (!unrestricted(p)).then(|| visible_people(lib));
    let people = array(&prefs["people"])
        .iter()
        .filter(|person| {
            visible
                .as_ref()
                .is_none_or(|set| set.contains(&person_key(person)))
        })
        .collect::<Vec<_>>();
    let mut result = json!({"revision":revision(h,p,&lib.revision),"artVersion":lib.revision,"settings":prefs["settings"],
        "lists":lists,"clips":clips,"people":people,"art":{}});
    if admin(p) {
        result["edits"] = lib.edits.clone();
        result["art"] = lib.overrides.clone()
    }
    Ok(result)
}

pub fn route(c: &Context) -> Result {
    let (h, p, b, q) = (&c.h, &c.p, &c.body, &c.query);
    let path = c.path.as_str();
    if path == "/shelves" && q["since"] == revision(h, p, &h.revision(c.profile())) {
        return Ok(Value::Null);
    }
    if path == "/shelves/change" {
        return changes::change(c);
    }
    let lib = c.library()?;
    match path {
        "/library" if q["tv"] == "1" => Ok(tv_home(
            &lib.all,
            &lib.continuing,
            &lib.technical(),
            &preferences(h, p, &lib)?,
            &lib.featured,
            &state::read(h, p)["choices"],
        )),
        "/library" => Ok(json!({"all":lib.all,"featured":lib.featured,"rows":lib.rows})),
        "/title" => lib.detail(text(&q["item"])),
        "/shelves" => preferences(h, p, &lib),
        "/shelves/index" => Ok(lib.technical()),
        "/shelves/collections" => Ok(collection_rows(
            &lib.all,
            &preferences(h, p, &lib)?,
            &lib.technical(),
        )),
        "/shelves/queue" => lib.queue(&b["query"]),
        "/shelves/browse" => tv_browse(&lib.all, &lib.technical(), b, |request| lib.queue(request)),
        "/shelves/artwork" => {
            require(admin(p), 403, "Admin access required.")?;
            let t = lib.title(text(&q["item"]))?;
            metadata::artwork(h, crate::library::current(t), &t["item"])
        }
        "/shelves/files" => playback::companions(
            c,
            crate::library::current(lib.title(text(&b["item"]))?),
            &b["height"],
        ),
        "/watched" => {
            h.db.assert_generation(&b["generation"])?;
            check(b["watched"].is_boolean())?;
            let f = lib.file(id(&b["id"]), text(&b["type"]))?;
            let watched = b["watched"] == true;
            let files = if !watched && f["type"] == "movie" {
                array(&lib.title(text(&f["key"]))?["files"])
            } else {
                std::slice::from_ref(f)
            };
            let stamp = now();
            let mut db = h.db.conn();
            let tx = db.transaction()?;
            for file in files {
                let duration = num(&file["duration"]);
                let duration = if duration > 0. { duration } else { 1. };
                tx.execute("INSERT OR REPLACE INTO progress(profile,id,seconds,duration,stamp) VALUES(?,?,?,?,?)",
                    params![c.profile(),id(&file["id"]),if watched{duration}else{0.},duration,stamp])?;
            }
            tx.commit()?;
            drop(db);
            h.profile_changed(c.profile());
            Ok(json!({"ok":true}))
        }
        "/mylist" => {
            check(b["value"].is_boolean())?;
            let t = lib.title(&format!("{}-{}", text(&b["kind"]), id(&b["id"])))?;
            let item = &t["item"];
            let value = b["value"] == true;
            metadata::save(h, p, t, (id(&item["tmdbId"]) > 0).then_some(item), value)?;
            Ok(json!({"ok":true}))
        }
        _ => Err(Error::new(404, "Unknown library action")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continue_watching_stays_in_its_section() {
        let items = vec![
            json!({"key":"movie-1","kind":"movie","title":"A","tmdbId":42}),
            json!({"key":"tv-2","kind":"tv","title":"B"}),
            json!({"key":"tv-3","kind":"tv","title":"C"}),
        ];
        let prefs = json!({"settings":{"dismissed":["tv-3"],"order":["continue"]}});
        let home = tv_home(
            &items,
            &items,
            &json!({}),
            &prefs,
            &Value::Null,
            &json!({"moviesMode":"Shelves","tvMode":"Shelves"}),
        );
        assert_eq!(home["rows"][0]["keys"], json!(["movie-1", "tv-2"]));
        assert_eq!(
            home["sections"]["movies"]["rows"][0]["keys"],
            json!(["movie-1"])
        );
        assert_eq!(home["sections"]["tv"]["rows"][0]["keys"], json!(["tv-2"]));
        assert_eq!(home["sections"]["tv"]["rows"][0]["id"], "continue");
    }
    #[test]
    fn tv_browsing_uses_only_visible_items() {
        let items = vec![
            json!({"key":"movie-1","kind":"movie","title":"Été 10","runtime":120}),
            json!({"key":"movie-2","kind":"movie","title":"Ete 2","runtime":80}),
            json!({"key":"tv-3","kind":"tv","title":"Summer"}),
        ];
        let index = json!({"facts":{"movie-1":{"genres":["Action"]},"movie-2":{"resolution":"4K","audio":["en"]},"tv-3":{"audio":["fr"]}}});
        let result = tv_browse(
            &items,
            &index,
            &json!({"section":"movies","selections":{"audio":"fr"}}),
            |_| unreachable!(),
        )
        .unwrap();
        assert_eq!(result["keys"], json!(["movie-2", "movie-1"]));
        assert!(!result.to_string().contains("\"fr\""));
        let result = tv_browse(
            &items,
            &index,
            &json!({"pick":"Under 90 minutes"}),
            |request| {
                assert_eq!(request["keys"], json!(["movie-2"]));
                Ok(json!([{"key":"movie-2"}]))
            },
        )
        .unwrap();
        assert_eq!(result["item"]["title"], "Ete 2");
        assert!(result["item"].get("facts").is_none());
        let prefs = json!({"lists":[{"id":1,"name":"Summer","rule":{"filter":{"query":"été"},"sort":"Title","desc":false}}]});
        assert_eq!(
            collection_rows(&items, &prefs, &index)["groups"][0]["keys"],
            json!(["movie-2", "movie-1"])
        );
    }
    #[test]
    fn validate_rules_for_shared_and_private_lists() {
        let rule = json!({"filter":{"location":"Source"},"sort":"Title","desc":true});
        assert!(check_rule(&rule, false).is_err());
        assert!(check_rule(&rule, true).is_ok());
        assert!(check_rule(
            &json!({"filter":{"rating":-1},"sort":"IMDb","desc":true}),
            false
        )
        .is_err());
    }
}
