//! Use the same shelf rules as the standalone host against the desktop's
//! existing tables. No network or device actions run inside a SQL transaction.
use super::*;
use crate::desktop::{progress::timestamp, rows, Desktop, Running, LOCAL};
use crate::library::strings;
use crate::protocol::{Operation, Request};
use crate::shelves::{admin, changes, person_key};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use std::sync::atomic::Ordering;

fn people(titles: &[Title]) -> HashSet<String> {
    let mut visible = HashSet::new();
    for t in titles {
        visible.extend(array(&parsed(&t.row()["cast_crew"])).iter().map(person_key));
    }
    visible
}

fn restricted(p: &Value) -> bool {
    p["maturity"] != "all" || (p["role"] != "admin" && !text(&p["video_access"]).is_empty())
}

fn episode_keys(titles: &[Title]) -> impl Iterator<Item = String> + '_ {
    titles
        .iter()
        .filter(|t| !t.movie())
        .flat_map(|t| t.files.iter())
        .map(|f| format!("episode-{}", id(&f["id"])))
}

fn clips(titles: &[Title], wanted: &HashSet<&str>) -> Vec<Value> {
    let mut result = vec![];
    if wanted.is_empty() {
        return result;
    }
    for t in titles.iter().filter(|t| !t.movie()) {
        let row = t.row();
        for f in &t.files {
            let key = format!("episode-{}", id(&f["id"]));
            if !wanted.contains(key.as_str()) {
                continue;
            }
            let label = format!(
                "{} · {} “{}”",
                text(&row["title"]),
                episode_label(f),
                text(&f["title"])
            );
            let backdrop = if text(&f["still_path"]).is_empty() {
                &row["backdrop_path"]
            } else {
                &f["still_path"]
            };
            result.push(json!({
                "kind":"tv","key":key,"episodeRef":f["id"],"title":label,"year":row["year"],
                "overview":text(&f["overview"]),"poster":row["poster_path"],"backdrop":backdrop,
                "myList":false,"genres":array(&parsed(&row["genres"])),"watched":f["ps_watched"]==1,
                "runtime":f["runtime"],"seasonCount":0,"imdbRating":null,"logo":null,
                "certification":row["certification"],"tagline":null
            }));
        }
    }
    result
}

fn revision(core: &Desktop, p: &Value) -> String {
    format!(
        "{}.{}",
        text(&p["epoch"]),
        core.shelf_revision.load(Ordering::Acquire)
    )
}

pub(in crate::desktop) fn read(core: &Desktop, p: &Value, since: &Value) -> Result {
    let stamp = revision(core, p);
    if since == &stamp {
        return Ok(Value::Null);
    }
    let owner = id(&p["id"]);
    let mut db = core.db.lock();
    let tx = db.transaction()?;
    let settings = tx
        .query_row(
            "SELECT settings FROM library_preferences WHERE profile_id=?",
            [owner],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({"order":[],"hidden":[],"pins":[]}));
    let mut favorites = rows(
        &tx,
        "SELECT data FROM favorite_people WHERE profile_id=? ORDER BY rowid DESC",
        [owner],
    )?
    .iter()
    .map(|r| parsed(&r["data"]))
    .filter(Value::is_object)
    .collect::<Vec<_>>();
    let mut lists=rows(&tx,"SELECT id,profile_id,version,shared,data FROM user_collections WHERE profile_id=? OR shared=1 ORDER BY id DESC",[owner])?
        .into_iter().filter_map(|r| {
            let mut list = parsed(&r["data"]);
            if !list.is_object() || !list["members"].is_array() {return None}
            list["id"]=r["id"].clone();
            list["owner"]=r["profile_id"].clone();
            list["version"]=r["version"].clone();
            list["shared"]=json!(r["shared"]==1);
            Some(list)
        }).collect::<Vec<_>>();
    let requested = lists
        .iter()
        .flat_map(|l| array(&l["members"]))
        .filter_map(Value::as_str)
        .filter(|k| k.starts_with("episode-"))
        .collect::<HashSet<_>>();
    let filter_people = restricted(p) && !favorites.is_empty();
    let filter_lists = |list: &Value| restricted(p) || list["owner"] != owner;
    let titles = if !requested.is_empty() || filter_people {
        load(&tx, p, &core.settings.read(), Projection::Shelves)?
    } else if lists.iter().any(filter_lists) {
        load(&tx, p, &core.settings.read(), Projection::History)?
    } else {
        vec![]
    };
    let clips = clips(&titles, &requested);
    if filter_people {
        let cast = people(&titles);
        favorites.retain(|f| cast.contains(&person_key(f)));
    }
    let allowed = titles
        .iter()
        .map(Title::identity)
        .chain(clips.iter().map(|c| text(&c["key"]).to_owned()))
        .collect::<HashSet<_>>();
    lists.retain_mut(|l| {
        if !filter_lists(l) {
            return true;
        }
        if let Some(keys) = l["members"].as_array_mut() {
            keys.retain(|k| allowed.contains(text(k)));
        }
        if !allowed.contains(text(&l["cover"])) {
            l.as_object_mut().unwrap().remove("cover");
        }
        l["owner"] == owner || !array(&l["members"]).is_empty() || !l["rule"].is_null()
    });
    let mut result = json!({"settings":settings,"lists":lists,"people":favorites,"art":{},"clips":clips,
        "revision":stamp,"artVersion":format!("{}.{}",core.epoch,core.art_revision.load(Ordering::Acquire))});
    if admin(p) {
        for (field, sql) in [
            ("art", "SELECT item,data FROM artwork_overrides"),
            ("edits", "SELECT item,data FROM metadata_overrides"),
        ] {
            let mut map = json!({});
            for row in rows(&tx, sql, [])? {
                let value = parsed(&row["data"]);
                if value.is_object() {
                    map[text(&row["item"])] = value;
                }
            }
            result[field] = map;
        }
    }
    tx.commit()?;
    Ok(result)
}

fn save_list(tx: &Connection, p: &Value, list: &Value, titles: &[Title]) -> Result<()> {
    changes::validate_list(list, p)?;
    let owner = id(&p["id"]);
    let mut allowed = titles
        .iter()
        .map(Title::identity)
        .chain(episode_keys(titles))
        .collect::<HashSet<_>>();
    let mut members = if list["rule"].is_null() {
        unique(array(&list["members"]).iter().cloned())
    } else {
        vec![]
    };
    let editing = !list["id"].is_null() && list["id"] != 0;
    let number = id(&list["id"]);
    let version = id(&list["version"]);
    if editing {
        let old: String = tx
            .query_row(
                "SELECT data FROM user_collections WHERE id=? AND profile_id=? AND version=?",
                params![number, owner, version],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| Error::new(409, changes::STALE))?;
        // Keep saved references to a disconnected drive and anything that
        // became hidden since this viewer first created the collection.
        if list["rule"].is_null() {
            let old: Value = serde_json::from_str(&old)?;
            let mut saved: HashSet<_> = members.iter().cloned().collect();
            for k in array(&old["members"]) {
                if allowed.insert(text(k).to_string()) && saved.insert(k.clone()) {
                    members.push(k.clone())
                }
            }
        }
    }
    check(members.len() <= 3000 && members.iter().all(|k| allowed.contains(text(k))))?;
    let mut value = json!({"name":text(&list["name"]).trim(),"description":text(&list["description"]).trim(),"members":members});
    if !list["rule"].is_null() {
        value["rule"] = list["rule"].clone()
    }
    if !list["cover"].is_null() && list["cover"] != "" {
        check(allowed.contains(text(&list["cover"])))?;
        value["cover"] = list["cover"].clone()
    }
    let shared = list["shared"] == true;
    if editing {
        let updated=tx.execute("UPDATE user_collections SET data=?,shared=?,version=version+1 WHERE id=? AND profile_id=? AND version=?",
            params![value.to_string(),shared,number,owner,version])?;
        require(updated == 1, 409, changes::STALE)?
    } else {
        tx.execute(
            "INSERT INTO user_collections(profile_id,data,shared) VALUES(?,?,?)",
            params![owner, value.to_string(), shared],
        )?;
    }
    Ok(())
}

fn update(tx: &Connection, p: &Value, settings: &Value, c: &Value) -> Result<()> {
    let owner = id(&p["id"]);
    match text(&c["action"]) {
        "settings" => {
            let value = changes::settings(&c["settings"])?;
            tx.execute(
                "INSERT OR REPLACE INTO library_preferences(profile_id,settings) VALUES(?,?)",
                params![owner, value.to_string()],
            )?;
        }
        "favorite" => {
            let person = changes::favorite(&c["person"])?;
            let key = person_key(&person);
            if c["add"] == true {
                if restricted(p) {
                    let titles = load(tx, p, settings, Projection::Shelves)?;
                    require(people(&titles).contains(&key), 403, "Person unavailable.")?;
                }
                tx.execute(
                    "INSERT OR REPLACE INTO favorite_people(profile_id,person,data) VALUES(?,?,?)",
                    params![owner, key, person.to_string()],
                )?;
            } else {
                tx.execute(
                    "DELETE FROM favorite_people WHERE profile_id=? AND person=?",
                    params![owner, key],
                )?;
            }
        }
        "save" => save_list(
            tx,
            p,
            &c["list"],
            &load(tx, p, settings, Projection::History)?,
        )?,
        "delete" => {
            let count = tx.execute(
                "DELETE FROM user_collections WHERE profile_id=? AND id=? AND version=?",
                params![owner, id(&c["id"]), id(&c["version"])],
            )?;
            require(count == 1, 409, changes::STALE)?;
        }
        "edit" => {
            check(strings(&c["keys"], 3000) && !array(&c["keys"]).is_empty())?;
            let titles = load(tx, p, settings, Projection::History)?;
            let targets = titles.iter().map(Title::identity).collect::<HashSet<_>>();
            let mut get = tx.prepare_cached("SELECT data FROM metadata_overrides WHERE item=?")?;
            let mut save = tx.prepare_cached(
                "INSERT OR REPLACE INTO metadata_overrides(item,data) VALUES(?,?)",
            )?;
            for value in unique(array(&c["keys"]).iter().cloned()) {
                let key = text(&value);
                require(targets.contains(key), 404, "Title unavailable")?;
                let current = get
                    .query_row([key], |r| r.get::<_, String>(0))
                    .optional()?
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or_default();
                let patch = changes::apply_edits(&current, &c["patch"], c["appendTags"] == true)?;
                save.execute(params![key, patch.to_string()])?;
            }
        }
        "reset" | "art" => {
            let key = text(&c["key"]);
            let titles = load(tx, p, settings, Projection::History)?;
            let t = titles
                .iter()
                .find(|t| t.identity() == key)
                .ok_or_else(|| Error::new(404, "Title unavailable"))?;
            if c["action"] == "art" {
                require(id(&t.row()["tmdb_id"]) > 0, 400, "Match this title first.")?;
                let previous: Option<String> = tx
                    .query_row(
                        "SELECT data FROM artwork_overrides WHERE item=?",
                        [key],
                        |row| row.get(0),
                    )
                    .optional()?;
                let current = previous
                    .and_then(|data| serde_json::from_str(&data).ok())
                    .unwrap_or_default();
                let art = changes::clean_art(&c["art"], &current)?;
                if art.is_null() {
                    tx.execute("DELETE FROM artwork_overrides WHERE item=?", [key])?;
                } else {
                    tx.execute(
                        "INSERT OR REPLACE INTO artwork_overrides(item,data) VALUES(?,?)",
                        params![key, art.to_string()],
                    )?;
                }
            } else {
                let stamp = timestamp(now())?;
                let kind = if t.movie() { "movie" } else { "episode" };
                let mut reset=tx.prepare_cached(
                    "UPDATE profile_state SET progress_seconds=0,last_watched_at=NULL,watch_changed_at=?
                    WHERE profile_id=? AND media_type=? AND media_id=? AND watched=0")?;
                for f in &t.files {
                    reset.execute(params![stamp, owner, kind, id(&f["id"])])?;
                }
            }
        }
        _ => return Err(Error::bad("Unknown library action")),
    }
    Ok(())
}

pub(in crate::desktop) fn handle(host: &Running, r: &Request, p: &Value) -> Result {
    let core = host.core;
    let input = r.input();
    if r.op == Operation::Shelves {
        return read(core, p, &input["since"]);
    }
    let c = &input["change"];
    let action = text(&c["action"]);
    let metadata = matches!(action, "local" | "refresh" | "edit" | "art");
    if metadata {
        require(admin(p), 403, "Admin access required.")?
    }
    if matches!(action, "local" | "refresh") {
        // These two actions need the app's active provider or a local sidecar.
        host.shell.invoke(r.op, id(&p["id"]), r.method, input)?;
    } else {
        let mut db = core.db.lock();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        update(&tx, p, &core.settings.read(), c)?;
        tx.commit()?;
    }
    if metadata || action == "reset" {
        core.art_revision.fetch_add(1, Ordering::Release);
        if host.session != LOCAL {
            // Metadata is shared even if another profile is open on the PC.
            host.shell
                .library_changed(if metadata { 0 } else { id(&p["id"]) }, false);
        }
    }
    core.collections_changed();
    read(core, p, &Value::Null)
}
