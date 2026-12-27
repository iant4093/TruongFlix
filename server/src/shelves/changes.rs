use super::*;
use std::sync::LazyLock;
pub(crate) const STALE: &str =
    "This collection changed on another device. Reopen it to see the latest version.";
fn valid_image(v: &Value) -> bool {
    static RE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"(?i-u)^https://image\.tmdb\.org/t/p/(?:w\d+|original)/[\w.-]+\.(jpg|png|webp)$",
        )
        .unwrap()
    });
    RE.is_match(text(v))
}
fn positive(v: &Value) -> bool {
    v.as_i64()
        .is_some_and(|n| (1..=9_007_199_254_740_991).contains(&n))
}
fn short(v: &Value, n: usize) -> bool {
    v.as_str().is_some_and(|s| s.encode_utf16().count() <= n)
}

pub fn check_rule(rule: &Value, allow_locations: bool) -> Result<()> {
    check(browse::SORTS.contains(&text(&rule["sort"])) && rule["desc"].is_boolean())?;
    let filter = rule["filter"]
        .as_object()
        .ok_or_else(|| Error::bad("Invalid filter"))?;
    for (key, v) in filter {
        check(match key.as_str() {
            "genres" => strings(v, 100),
            "kind" => matches!(text(v), "movie" | "tv"),
            "status" => browse::STATUSES.contains(&text(v)),
            "from" | "to" | "min" | "max" | "size" | "rating" => {
                v.as_f64().is_some_and(|n| (0.0..1e7).contains(&n))
            }
            "copies" | "missingSubs" | "unmatched" => v.is_boolean(),
            "location" => allow_locations && short(v, 200),
            "tag" | "library" | "query" | "quality" | "sound" | "video" | "audio" | "subtitles"
            | "person" | "director" | "studio" => short(v, 200),
            _ => false,
        })?
    }
    Ok(())
}

pub(crate) fn settings(s: &Value) -> Result {
    check(
        strings(&s["order"], 300)
            && strings(&s["hidden"], 300)
            && s["pins"]
                .as_array()
                .is_some_and(|pins| pins.len() <= 100 && pins.iter().all(positive)),
    )?;
    let mut result = json!({"hideWatched":s["hideWatched"]==true,"noHero":s["noHero"]==true,"portrait":s["portrait"]==true,
        "dismissed":if strings(&s["dismissed"],10_000){array(&s["dismissed"])}else{&[]}});
    for k in ["order", "hidden", "pins"] {
        result[k] = Value::Array(unique(array(&s[k]).iter().cloned()))
    }
    if matches!(
        s["resumeDays"].as_i64(),
        Some(7 | 14 | 30 | 60 | 90 | 180 | 365)
    ) {
        result["resumeDays"] = s["resumeDays"].clone()
    }
    Ok(result)
}

pub(crate) fn apply_edits(current: &Value, patch: &Value, append: bool) -> Result {
    let mut result = current.as_object().cloned().unwrap_or_default();
    for (field, v) in patch
        .as_object()
        .ok_or_else(|| Error::bad("Invalid edit"))?
    {
        let many = matches!(field.as_str(), "tags" | "genres");
        check(
            many || matches!(
                field.as_str(),
                "title" | "sortTitle" | "overview" | "edition" | "year"
            ),
        )?;
        if v.is_null() || v == "" || (many && v.as_array().is_some_and(Vec::is_empty)) {
            result.remove(field);
            continue;
        }
        if many {
            check(strings(v, 100))?;
            if field == "tags" && append {
                let prev = result.get("tags").map(array).unwrap_or_default();
                let tags = unique(prev.iter().chain(array(v)).cloned());
                check(tags.len() <= 100)?;
                result.insert(field.clone(), Value::Array(tags));
                continue;
            }
        } else if field == "year" {
            check(v.as_i64().is_some_and(|n| (1800..3000).contains(&n)))?
        } else {
            check(short(v, if field == "overview" { 12000 } else { 300 }))?
        }
        result.insert(field.clone(), v.clone());
    }
    Ok(Value::Object(result))
}

pub(crate) fn clean_art(input: &Value, current: &Value) -> Result {
    check(input.is_object())?;
    let mut result = Value::Null;
    for k in ["poster", "backdrop", "logo"] {
        if !input[k].is_null() && input[k] != "" {
            // Desktop imports store thumbnails inline. The artwork picker
            // can retain the same field on the same title, never add one.
            let kept = text(&input[k]).starts_with("data:image/") && input[k] == current[k];
            check(kept || valid_image(&input[k]))?;
            result[k] = input[k].clone()
        }
    }
    Ok(result)
}
pub(crate) fn validate_list(list: &Value, p: &Value) -> Result<()> {
    check(
        short(&list["name"], 80)
            && !text(&list["name"]).trim().is_empty()
            && short(&list["description"], 600)
            && strings(&list["members"], 3000)
            && (list["shared"] != true || p["maturity"] == "all"),
    )?;
    if !list["rule"].is_null() {
        check_rule(&list["rule"], admin(p) && list["shared"] != true)?
    }
    Ok(())
}

fn save_list(h: &Host, p: &Value, lib: &Library, prefs: &mut Value, input: &Value) -> Result<()> {
    let mut list = json!({"description":""});
    merge(&mut list, input);
    validate_list(&list, p)?;
    let old = array(&prefs["lists"])
        .iter()
        .find(|l| l["id"] == list["id"]);
    let version = old.map_or(0, |l| id(&l["version"]).max(1));
    require(
        list["id"].is_null() || list["id"] == 0 || (old.is_some() && list["version"] == version),
        409,
        STALE,
    )?;
    let mut members = vec![];
    if list["rule"].is_null() {
        // Preserve entries outside the editor's current view. Missing folders
        // may be temporarily disconnected or hidden by profile restrictions.
        let reserved = old
            .into_iter()
            .flat_map(|l| array(&l["members"]))
            .filter(|k| resolve(h, lib, text(k)).is_empty())
            .cloned();
        members = unique(
            array(&list["members"])
                .iter()
                .filter_map(|key| allowed_key(lib, text(key)))
                .map(Value::String)
                .chain(reserved),
        );
    }
    check(members.len() <= 3000)?;
    let list_id = if let Some(old) = old {
        id(&old["id"])
    } else {
        let value = now().max(id(&h.db.read("lastList", 0, "")).saturating_add(1));
        h.db.put("lastList", 0, "", &json!(value))?;
        value
    };
    let mut clean = json!({"id":list_id,"owner":p["id"],"name":text(&list["name"]).trim(),
        "description":text(&list["description"]).trim(),"members":members,"version":version+1,"shared":list["shared"]==true});
    if let Some(cover) = allowed_key(lib, text(&list["cover"])) {
        clean["cover"] = json!(cover)
    }
    if !list["rule"].is_null() {
        clean["rule"] = list["rule"].clone()
    }
    let mut lists = vec![clean];
    lists.extend(
        array(&prefs["lists"])
            .iter()
            .filter(|l| l["id"] != list_id)
            .cloned(),
    );
    prefs["lists"] = Value::Array(lists);
    Ok(())
}
pub(crate) fn favorite(person: &Value) -> Result {
    check(
        short(&person["name"], 199)
            && !text(&person["name"]).trim().is_empty()
            && (person["id"].is_null() || person["id"] == 0 || positive(&person["id"])),
    )?;
    let mut clean = json!({"name":person["name"],"profile":valid_image(&person["profile"]).then_some(&person["profile"])});
    if positive(&person["id"]) {
        clean["id"] = person["id"].clone()
    }
    Ok(clean)
}

fn local_change(h: &Host, p: &Value, lib: &Library, c: &Value) -> Result<()> {
    let owner = id(&p["id"]);
    let mut prefs = raw(h, owner)?;
    match text(&c["action"]) {
        "settings" => prefs["settings"] = settings(&c["settings"])?,
        "favorite" => {
            let person = favorite(&c["person"])?;
            let key = person_key(&person);
            let mut people = vec![];
            if c["add"] == true {
                require(
                    unrestricted(p) || visible_people(lib).contains(&key),
                    403,
                    "Person unavailable.",
                )?;
                people.push(person);
            }
            people.extend(
                array(&prefs["people"])
                    .iter()
                    .filter(|v| person_key(v) != key)
                    .cloned(),
            );
            people.truncate(2000);
            prefs["people"] = Value::Array(people);
        }
        "save" => save_list(h, p, lib, &mut prefs, &c["list"])?,
        "delete" => {
            let lists = array(&prefs["lists"]);
            require(
                lists
                    .iter()
                    .any(|l| l["id"] == c["id"] && id(&l["version"]).max(1) == c["version"]),
                409,
                STALE,
            )?;
            prefs["lists"] = json!(lists
                .iter()
                .filter(|l| l["id"] != c["id"])
                .collect::<Vec<_>>());
        }
        _ => return Err(Error::bad("Invalid library action")),
    }
    h.db.conn().execute(
        "INSERT OR REPLACE INTO preferences(profile,value) VALUES(?,?)",
        params![owner, prefs.to_string()],
    )?;
    Ok(())
}

pub(super) fn change(ctx: &Context) -> Result {
    let (h, p, c) = (&ctx.h, &ctx.p, &ctx.body["change"]);
    let action = c["action"]
        .as_str()
        .ok_or_else(|| Error::bad("Invalid library action"))?;
    if matches!(action, "local" | "edit" | "refresh" | "art") {
        require(admin(p), 403, "Admin access required.")?
    }
    if action == "local" {
        h.scan()?;
        ctx.authorize()?
    }
    // Don't serialize independent network lookups with preference writes.
    let _guard = (action != "refresh").then(|| h.index.shelf_lock.lock());
    let lib = ctx.library()?;
    match action {
        "reset" => {
            let t = lib.title(text(&c["key"]))?;
            let mut db = h.db.conn();
            let tx = db.transaction()?;
            // A cleared resume point still needs a timestamp. Otherwise a
            // queued save from an offline device can undo the user's reset.
            let stamp = now();
            for f in array(&t["files"]).iter().filter(|f| f["watched"] != true) {
                tx.prepare_cached(
                    "INSERT INTO progress(profile,id,seconds,duration,stamp) VALUES(?,?,0,?,?)
                     ON CONFLICT(profile,id) DO UPDATE SET seconds=0,stamp=excluded.stamp
                     WHERE progress.duration<=0 OR progress.seconds<0.9*progress.duration",
                )?
                .execute(params![
                    ctx.profile(),
                    id(&f["id"]),
                    num(&f["duration"]),
                    stamp
                ])?;
            }
            tx.commit()?;
            h.profile_changed(ctx.profile());
        }
        "local" | "edit" | "refresh" | "art" => {
            let keys = if matches!(action, "edit" | "refresh") {
                c["keys"].clone()
            } else {
                json!([c["key"]])
            };
            check(strings(&keys, 3000) && !array(&keys).is_empty())?;
            let mut seen = HashSet::new();
            let targets = array(&keys)
                .iter()
                .map(text)
                .filter(|key| seen.insert(*key))
                .map(|key| lib.title(key))
                .collect::<Result<Vec<_>>>()?;
            match action {
                "refresh" => {
                    for t in targets {
                        ctx.authorize()?;
                        metadata::refresh(h, crate::library::current(t))?;
                    }
                }
                "local" => require(
                    crate::library::current(targets[0])["local"]
                        .as_object()
                        .is_some_and(|obj| {
                            obj.values().any(|v| !v.is_null() && v != "" && v != false)
                        }),
                    404,
                    "No local NFO or artwork found for this title.",
                )?,
                "art" => h.db.put(
                    "art",
                    0,
                    identity(&targets[0]["item"]),
                    &clean_art(&c["art"], &Value::Null)?,
                )?,
                _ => {
                    let mut db = h.db.conn();
                    let tx = db.transaction()?;
                    for t in targets {
                        let updated = apply_edits(
                            &t["item"]["metadata"],
                            &c["patch"],
                            c["appendTags"] == true,
                        )?;
                        Store::put_at(&tx, "edits", 0, identity(&t["item"]), &updated)?;
                    }
                    tx.commit()?;
                }
            }
            ctx.authorize()?;
            h.changed();
        }
        _ => local_change(h, p, &lib, c)?,
    }
    if action != "reset" {
        h.index.shelf_version.fetch_add(1, Ordering::Release);
    }
    drop(lib);
    preferences(h, p, ctx.library()?.as_ref())
}
