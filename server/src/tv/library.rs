use super::collections::{add_to_lists, tile};
use super::*;
fn toggle(items: &Value, value: &Value, insert: bool) -> Value {
    let mut next = array(items)
        .iter()
        .filter(|v| *v != value)
        .cloned()
        .collect::<Vec<_>>();
    if insert {
        next.push(value.clone())
    }
    Value::Array(next)
}
fn playback(api: &dyn TvApi, input: &Value) -> Result {
    let mut patch = json!({});
    for (k, field) in [
        ("quality", "playQuality"),
        ("style", "subStyle"),
        ("speed", "speed"),
    ] {
        if present(&input[k]) {
            patch[field] = input[k].clone()
        }
    }
    let scope = short(&input["scope"]);
    let kind = text(&input["kind"]);
    if !scope.is_empty() && matches!(kind, "audio" | "sub") {
        let sync = api.get("/sync", json!({}))?;
        let mut choice = or(&sync["choices"]["languages"][&scope], &json!({}));
        let language = trim(&input["language"], 24);
        if !language.is_empty()
            && language
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && !(scope == "movies" && language == "off")
        {
            choice[kind] = json!(language)
        } else {
            remove(&mut choice, kind)
        }
        patch["languages"] = json!({(scope):choice});
    }
    require(patch != json!({}), 400, "Unknown preference")?;
    api.post("/sync", json!({"changes":patch}))?;
    Ok(json!({"message":"Playback preferences saved"}))
}
fn layout(api: &dyn TvApi, input: &Value) -> Result {
    let section = match text(&input["section"]) {
        "movies" => "movies",
        "tv" => "tv",
        _ => "home",
    };
    let key = format!("{section}Mode");
    if input["view"] == "library.style" {
        let field = text(&input["field"]);
        require(
            matches!(field, "layout" | "density") || field == key,
            400,
            "Unknown layout",
        )?;
        api.post("/sync", json!({"changes":{(field):input["value"]}}))?;
        return Ok(refresh("Library layout saved", true));
    }
    let sync = api.get("/sync", json!({}))?;
    let choice = |label: &str, field: &str, values: &[&str]| {
        let selected = sync["choices"][field]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(values[0]);
        folder(
            line!(label, selected),
            values
                .iter()
                .map(|&v| {
                    action(
                        current(v, v == selected),
                        "library.style",
                        json!({"section":section,"field":field,"value":v}),
                    )
                })
                .collect(),
        )
    };
    let area = match section {
        "movies" => "Movies",
        "tv" => "TV shows",
        _ => "Home",
    };
    Ok(
        json!({"title":"Library layout","hint":"Shared with your other devices","rows":[
        choice("Titles","layout",&["Posters","Landscape","List"]),choice("Size","density",&["Normal","Small","Large"]),
        choice(area,&key,&["Shelves","All titles","Collections"])]}),
    )
}

fn files(api: &dyn TvApi, input: &Value) -> Result {
    let item = short(&input["item"]);
    let mut request = json!({"item":item});
    let optimize = input["view"] == "library.optimize";
    if optimize {
        require(
            api.admin() && matches!(id(&input["height"]), 480 | 720),
            403,
            "Choose an available resolution",
        )?;
        request["height"] = input["height"].clone();
    }
    let files = api.post("/shelves/files", request)?;
    if optimize {
        return Ok(refresh("Creating a compatible version", false));
    }
    let mut rows = array(&files)
        .iter()
        .map(|f| json!({"label":f["label"],"play":f}))
        .collect::<Vec<_>>();
    if api.admin() {
        rows.push(folder("Create a compatible version",[480,720].into_iter().map(|h|
            add(action(format!("{h}p"),"library.optimize",json!({"item":item,"height":h})),
                json!({"confirm":format!("Create a {h}p copy on the server? This uses additional disk space.")}))).collect()));
    }
    Ok(json!({"title":"Versions and extras","rows":rows}))
}
fn info(api: &dyn TvApi, input: &Value) -> Result {
    let index = api.get("/shelves/index", json!({}))?;
    let facts = index["facts"][short(&input["item"])]
        .as_object()
        .ok_or_else(|| Error::new(404, "Details unavailable"))?;
    let mut rows = vec![];
    for (name, v) in facts {
        if name == "locations"
            || v == false
            || v.is_null()
            || v == ""
            || v.as_array().is_some_and(Vec::is_empty)
        {
            continue;
        }
        let mut label = String::new();
        for (n, c) in name.chars().enumerate() {
            if n == 0 {
                label.extend(c.to_uppercase())
            } else if c.is_ascii_uppercase() {
                label.push(' ');
                label.push(c.to_ascii_lowercase())
            } else {
                label.push(c)
            }
        }
        let value = if v.is_array() {
            array(v).iter().map(display).collect::<Vec<_>>().join(", ")
        } else if v == true {
            "Yes".to_owned()
        } else if name == "bytes" {
            format!("{:.2} GB", num(v) / 1e9)
        } else {
            display(v)
        };
        rows.push(json!({"label":line!(label,value),"info":value}))
    }
    Ok(json!({"title":"Media information","rows":rows}))
}

fn shelf_change(api: &dyn TvApi, input: &Value, settings: &Value) -> Result {
    let mut next = settings.clone();
    let field = text(&input["field"]);
    let flag = input["value"] == true;
    match field {
        "noHero" | "portrait" | "hideWatched" => next[field] = json!(flag),
        "resumeDays" => next[field] = json!(id(&input["value"])),
        "dismissed" => next[field] = toggle(&next[field], &json!(short(&input["item"])), flag),
        "restore" => next["dismissed"] = json!([]),
        "reset" => {
            next["order"] = json!([]);
            next["hidden"] = json!([])
        }
        "shelf" => {
            let home = api.get("/library", json!({"tv":1}))?;
            let key = json!(short(&input["item"]));
            let mut order = array(&home["shelves"])
                .iter()
                .map(|s| s["id"].clone())
                .collect::<Vec<_>>();
            let at = order
                .iter()
                .position(|k| *k == key)
                .ok_or_else(|| Error::new(409, "This shelf has changed"))?;
            let op = text(&input["change"]);
            if matches!(op, "hide" | "show") {
                next["hidden"] = toggle(&next["hidden"], &key, op == "hide")
            } else {
                order.remove(at);
                let pos = match op {
                    "first" => 0,
                    "up" => at.saturating_sub(1),
                    "down" => (at + 1).min(order.len()),
                    _ => return Err(Error::bad("Unknown shelf action")),
                };
                order.insert(pos, key);
                next["order"] = Value::Array(order);
            }
        }
        _ => return Err(Error::bad("Unknown Home setting")),
    }
    api.post(
        "/shelves/change",
        json!({"change":{"action":"settings","settings":next}}),
    )?;
    Ok(refresh("Home updated", true))
}
fn shelf_menu(api: &dyn TvApi, s: &Value) -> Result {
    let home = api.get("/library", json!({"tv":1}))?;
    let setting = |label: &str, field: &str, value: Value| {
        let mut args = json!({"field":field});
        if !value.is_null() {
            args["value"] = value
        }
        action(label, "library.settings", args)
    };
    let mut rows = vec![];
    for (key, on, off) in [
        ("noHero", "Show featured banner", "Hide featured banner"),
        ("hideWatched", "Show watched titles", "Hide watched titles"),
        ("portrait", "Use landscape shelves", "Use poster shelves"),
    ] {
        rows.push(setting(
            if s[key] == true { on } else { off },
            key,
            json!(s[key] != true),
        ));
    }
    rows.push(folder(
        "Continue Watching history",
        [0, 7, 14, 30, 60, 90, 180, 365]
            .into_iter()
            .map(|d| {
                let name = if d == 0 {
                    "Always".to_owned()
                } else {
                    format!("{d} days")
                };
                setting(
                    &current(name, id(&s["resumeDays"]) == d),
                    "resumeDays",
                    json!(d),
                )
            })
            .collect(),
    ));
    rows.push(setting("Restore hidden titles", "restore", Value::Null));
    rows.push(setting(
        "Reset shelf order and visibility",
        "reset",
        Value::Null,
    ));
    let shelves = array(&home["shelves"]);
    for (i, shelf) in shelves.iter().enumerate() {
        let hidden = array(&s["hidden"]).contains(&shelf["id"]);
        let edit = |label: &str, op: &str| {
            action(
                label,
                "library.settings",
                json!({"field":"shelf","item":shelf["id"],"change":op}),
            )
        };
        let mut changes = vec![if hidden {
            edit("Show shelf", "show")
        } else {
            edit("Hide shelf", "hide")
        }];
        if i > 0 {
            changes.extend([edit("Move up", "up"), edit("Move to top", "first")])
        }
        if i + 1 < shelves.len() {
            changes.push(edit("Move down", "down"))
        }
        rows.push(folder(
            line!(shelf["title"], hidden.then_some("Hidden")),
            changes,
        ))
    }
    Ok(json!({"title":"Customise Home","rows":rows,"hint":"Select a shelf to move or hide it."}))
}

fn person_key(p: &Value) -> String {
    if present(&p["id"]) {
        display(&p["id"])
    } else {
        text(&p["name"]).trim().to_lowercase()
    }
}
fn title_menu(api: &dyn TvApi, input: &Value, prefs: &Value) -> Result {
    let title = api.get("/title", json!({"item":short(&input["item"])}))?;
    let item = &title["item"];
    let episode = if present(&input["episode"]) {
        Some(
            array(&title["episodes"])
                .iter()
                .find(|e| e["id"] == input["episode"])
                .ok_or_else(|| Error::new(404, "Episode unavailable"))?,
        )
    } else {
        None
    };
    let key = episode.map_or_else(|| identity(item), |e| format!("episode-{}", e["id"]));
    let mut rows = vec![queue::enqueue(&key), add_to_lists(api, prefs, &key)];
    let active = episode.unwrap_or(&title["play"]);
    if !api.standalone() && active.is_object() {
        rows.push(action("Play on computer","pc.play",json!({"id":active["id"],"type":if episode.is_some(){json!("episode")}else{active["type"].clone()}})))
    }
    if item["kind"] == "tv" {
        let keys = json!([identity(item)]);
        let mut episodes = vec![
            action(
                "Play all",
                "queue.play",
                json!({"keys":keys,"episodes":"all"}),
            ),
            action(
                "Shuffle episodes",
                "queue.play",
                json!({"keys":keys,"episodes":"all","shuffle":true}),
            ),
            action(
                "Add unwatched to queue",
                "queue.add",
                json!({"keys":keys,"episodes":"unwatched"}),
            ),
        ];
        if let Some(ep) = episode {
            episodes.push(action(
                "Play this season",
                "queue.play",
                json!({"keys":keys,"episodes":"all","season":ep["season"]}),
            ))
        }
        rows.push(folder("Play episodes", episodes));
    }
    if episode.is_none() {
        rows.push(link(
            "Versions and extras",
            "library.files",
            json!({"item":key}),
        ));
        rows.push(link(
            "Media information",
            "library.info",
            json!({"item":key}),
        ));
        let hidden = array(&prefs["settings"]["dismissed"])
            .iter()
            .any(|v| v == &key);
        rows.push(action(
            if hidden {
                "Restore to Continue Watching"
            } else {
                "Hide from Continue Watching"
            },
            "library.settings",
            json!({"field":"dismissed","item":key,"value":!hidden}),
        ));
        rows.push(add(action("Reset progress","library.reset",json!({"item":key})),
            json!({"confirm":format!("Clear resume positions for {} on this profile?",text(&item["title"]))})));
        let favorites = array(&prefs["people"])
            .iter()
            .map(person_key)
            .collect::<HashSet<_>>();
        let people = array(&title["people"])
            .iter()
            .chain(array(&title["crew"]))
            .map(|p| {
                let marked = favorites.contains(&person_key(p));
                action(
                    line!(
                        p["name"],
                        if marked {
                            "Remove from favourites"
                        } else {
                            "Add to favourites"
                        }
                    ),
                    "library.favorite",
                    json!({"id":p["id"],"name":p["name"],"photo":p["photo"],"add":!marked}),
                )
            })
            .collect::<Vec<_>>();
        if !people.is_empty() {
            rows.push(folder("Favourite cast and crew", people))
        }
        if api.admin() {
            rows.push(link(
                "Edit metadata and artwork",
                "library.meta",
                json!({"item":key,"matched":id(&item["tmdbId"])>0}),
            ))
        }
    }
    let caption = if let Some(ep) = episode {
        line!(
            item["title"],
            format!("S{} E{}", ep["season"], ep["episode"])
        )
    } else {
        let mut pieces = vec![item["year"].clone()];
        pieces.extend_from_slice(array(&item["genres"]));
        join(&pieces)
    };
    let name = episode
        .map(|e| &e["title"])
        .filter(|n| present(n))
        .unwrap_or(&item["title"]);
    Ok(
        json!({"title":name,"header":{"poster":item["poster"],"backdrop":item["backdrop"],"eyebrow":"LIBRARY OPTIONS","caption":caption},"rows":rows}),
    )
}

pub(super) fn menu(api: &dyn TvApi, input: &Value) -> Result {
    let view = text(&input["view"]);
    match view {
        "library.playback" => return playback(api, input),
        "library.manage" => {
            let mut rows = vec![
                link(
                    "Manage collections",
                    "library.collections",
                    json!({"filters":input["filters"],"section":input["section"]}),
                ),
                link("Customise Home", "library.shelves", json!({})),
                link(
                    "Library layout",
                    "library.layout",
                    json!({"section":input["section"]}),
                ),
                link("Favourite people", "library.favorites", json!({})),
            ];
            if !api.standalone() {
                rows.push(link("Control computer playback", "pc.state", json!({})))
            }
            return Ok(json!({"title":"Manage library","rows":rows}));
        }
        "library.layout" | "library.style" => return layout(api, input),
        "library.files" | "library.optimize" => return files(api, input),
        "library.info" => return info(api, input),
        "library.reset" => {
            api.post(
                "/shelves/change",
                json!({"change":{"action":"reset","key":short(&input["item"])}}),
            )?;
            return Ok(refresh("Resume position cleared", true));
        }
        _ => {}
    }
    let prefs = api.get("/shelves", json!({}))?;
    match view {
        v if v.starts_with("library.meta") => metadata::menu(api, input, &prefs),
        "library.shelves" => shelf_menu(api, &prefs["settings"]),
        "library.settings" => shelf_change(api, input, &prefs["settings"]),
        "library.favorite" => {
            let mut person =
                json!({"name":trim(&input["name"],198),"profile":trim(&input["photo"],500)});
            if present(&input["id"]) {
                person["id"] = json!(valid_id(&input["id"])?)
            }
            api.post(
                "/shelves/change",
                json!({"change":{"action":"favorite","person":person,"add":input["add"]==true}}),
            )?;
            Ok(refresh("Favourite people updated", true))
        }
        "library.favorites" => {
            let rows = array(&prefs["people"])
                .iter()
                .map(|p| {
                    folder(
                        text(&p["name"]),
                        vec![
                            link(
                                "Find in library",
                                "library.person",
                                json!({"name":p["name"]}),
                            ),
                            action(
                                "Remove from favourites",
                                "library.favorite",
                                json!({"id":p["id"],"name":p["name"],"add":false}),
                            ),
                        ],
                    )
                })
                .collect::<Vec<_>>();
            Ok(
                json!({"title":"Favourite people","hint":"Choose a cast or crew member in Library options to add them.","rows":rows}),
            )
        }
        "library.person" => {
            let person = short(&input["name"]);
            let home = api.get("/library", json!({}))?;
            let found = api.post("/shelves/browse", json!({"person":person}))?;
            let keys = array(&found["keys"])
                .iter()
                .map(text)
                .collect::<HashSet<_>>();
            Ok(grid(
                person,
                array(&home["all"])
                    .iter()
                    .filter(|i| keys.contains(text(&i["key"])))
                    .map(tile)
                    .collect(),
                "",
            ))
        }
        "library.title" => title_menu(api, input, &prefs),
        _ => collections::menu(api, input, &prefs),
    }
}
