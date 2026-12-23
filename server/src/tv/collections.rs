use super::*;
fn new_list(label: &str, args: Value) -> Value {
    add(
        action(label, "library.create", args),
        json!({"ask":"Collection name"}),
    )
}
pub(super) fn add_to_lists(api: &dyn TvApi, prefs: &Value, key: &str) -> Value {
    let mut rows = vec![new_list("New collection", json!({"item":key}))];
    for l in array(&prefs["lists"])
        .iter()
        .filter(|l| l["owner"] == api.profile() && l["rule"].is_null())
    {
        let included = array(&l["members"]).iter().any(|k| k == key);
        let label = format!(
            "{}{}",
            if included { "Remove from " } else { "Add to " },
            text(&l["name"])
        );
        rows.push(action(
            label,
            "library.member",
            json!({"id":l["id"],"version":l["version"],"item":key,
            "move":if included{"remove"}else{"add"}}),
        ));
    }
    folder("Collections", rows)
}
pub(super) fn tile(item: &Value) -> Value {
    let poster = if present(&item["poster"]) {
        &item["poster"]
    } else {
        &item["backdrop"]
    };
    let watched = item["watched"] == true;
    let mut row = json!({"label":item["title"],"poster":poster,"badge":line!(item["year"],watched.then_some("Watched")),"progress":item["progress"]});
    if present(&item["episodeRef"]) {
        row["play"] = json!({"type":"episode","id":item["episodeRef"],"label":item["title"],"resume":if watched{0}else{-1}})
    } else {
        row["local"] = item["key"].clone()
    }
    row
}

fn save(api: &dyn TvApi, list: Value) -> Result {
    require(
        !text(&list["name"]).is_empty(),
        400,
        "Enter a collection name",
    )?;
    api.post(
        "/shelves/change",
        json!({"change":{"action":"save","list":list}}),
    )?;
    Ok(refresh("Collection saved", true))
}

fn create(api: &dyn TvApi, input: &Value) -> Result {
    let mut list = json!({"id":0,"version":0,"name":trim(&input["text"],80),"owner":api.profile(),"description":"",
        "members":if present(&input["item"]){json!([short(&input["item"])])}else{json!([])},"shared":false});
    if input["smart"] == true {
        let section = &input["section"];
        let selection = api.post(
            "/shelves/browse",
            json!({"section":section,"selections":or(&input["filters"],&json!({}))}),
        )?;
        let mut rule = selection["rule"].clone();
        check(rule["filter"].is_object())?;
        if section == "movies" || section == "tv" {
            rule["filter"]["kind"] = json!(if section == "movies" { "movie" } else { "tv" })
        }
        list["rule"] = rule;
    }
    save(api, list)
}

fn update(api: &dyn TvApi, input: &Value, list: &Value) -> Result {
    require(
        list["owner"] == api.profile() && input["version"] == list["version"],
        403,
        "You can only edit your own collections",
    )?;
    let mut next = list.clone();
    if input["view"] == "library.member" {
        let item = short(&input["item"]);
        let op = text(&input["move"]);
        require(
            list["rule"].is_null()
                && !item.is_empty()
                && matches!(op, "add" | "remove" | "cover" | "up" | "down"),
            400,
            "Choose a manual collection",
        )?;
        if op == "cover" {
            next["cover"] = json!(item);
            return save(api, next);
        }
        let old = array(&list["members"]);
        let at = old.iter().position(|v| v == &item).unwrap_or_default();
        let mut members = old
            .iter()
            .filter(|v| *v != &item)
            .cloned()
            .collect::<Vec<_>>();
        match op {
            "add" => members.push(json!(item)),
            "up" => members.insert(at.saturating_sub(1).min(members.len()), json!(item)),
            "down" => members.insert((at + 1).min(members.len()), json!(item)),
            _ => {}
        }
        if !members.contains(&list["cover"]) {
            remove(&mut next, "cover")
        }
        next["members"] = Value::Array(members);
        return save(api, next);
    }
    match text(&input["field"]) {
        "delete" => {
            api.post(
                "/shelves/change",
                json!({"change":{"action":"delete","id":list["id"],"version":list["version"]}}),
            )?;
            return Ok(json!({"back":true,"changed":true,"message":"Collection deleted"}));
        }
        "name" => next["name"] = json!(trim(&input["text"], 80)),
        "description" => next["description"] = json!(trim(&input["text"], 600)),
        "shared" if api.adult() => next["shared"] = json!(input["value"] == true),
        _ => return Err(Error::bad("Unknown collection option")),
    }
    save(api, next)
}

pub(super) fn menu(api: &dyn TvApi, input: &Value, prefs: &Value) -> Result {
    let view = text(&input["view"]);
    if view == "library.create" {
        return create(api, input);
    }
    if view == "library.collections" {
        let mut rows = vec![
            new_list("New collection", json!({})),
            new_list(
                "Save current filters as a smart collection",
                json!({"filters":input["filters"],"section":input["section"],"smart":true}),
            ),
        ];
        for l in array(&prefs["lists"]) {
            rows.push(link(
                line!(
                    l["name"],
                    l["rule"].is_object().then_some("Smart"),
                    (l["shared"] == true).then_some("Shared")
                ),
                "library.collection",
                json!({"id":l["id"]}),
            ));
        }
        return Ok(
            json!({"title":"Manage collections","rows":rows,"hint":"For a smart collection, choose filters in Library options first."}),
        );
    }
    // Standalone collections use Unix milliseconds; media IDs are much smaller.
    let key = input["id"]
        .as_i64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        .ok_or_else(|| Error::bad("Invalid selection"))?;
    let list = array(&prefs["lists"])
        .iter()
        .find(|l| l["id"] == key)
        .ok_or_else(|| Error::new(404, "This collection is no longer available"))?;
    let own = list["owner"] == api.profile();
    let target = json!({"id":key,"version":list["version"]});
    let pins = array(&prefs["settings"]["pins"]);
    let pinned = pins.contains(&input["id"]);
    require(
        input["version"].is_null() || input["version"] == list["version"],
        409,
        "This collection changed. Refresh it and try again.",
    )?;
    match view {
        "library.pin" => {
            let mut pins = pins
                .iter()
                .filter(|v| *v != &input["id"])
                .cloned()
                .collect::<Vec<_>>();
            let insert = input["add"] == true;
            if insert {
                pins.push(json!(key))
            }
            let settings = add(prefs["settings"].clone(), json!({"pins":pins}));
            api.post(
                "/shelves/change",
                json!({"change":{"action":"settings","settings":settings}}),
            )?;
            return Ok(refresh(
                if insert {
                    "Pinned to Home"
                } else {
                    "Unpinned from Home"
                },
                true,
            ));
        }
        "library.member" | "library.update" => return update(api, input, list),
        "library.collection" => {}
        _ => return Err(Error::bad("Unknown collection")),
    }
    let home = api.get("/library", json!({}))?;
    let index = api.get("/shelves/index", json!({}))?;
    let all = array(&home["all"]);
    let single = json!({"lists":[list],"clips":prefs["clips"]});
    let groups = crate::shelves::collection_rows(all, &single, &index);
    let lookup = all
        .iter()
        .chain(array(&prefs["clips"]))
        .map(|i| (text(&i["key"]), i))
        .collect::<HashMap<_, _>>();
    let contents = array(&groups["groups"][0]["keys"])
        .iter()
        .filter_map(|k| lookup.get(text(k)).copied())
        .collect::<Vec<_>>();
    let keys = contents
        .iter()
        .map(|item| identity(item))
        .collect::<Vec<_>>();
    let name = text(&list["name"]);
    let mut rows = vec![];
    if !keys.is_empty() {
        rows.push(json!({"label":"Browse titles","group":grid(name,contents.iter().map(|item|tile(item)).collect(),"")}));
        rows.push(action("Play all", "queue.play", json!({"keys":keys})));
        rows.push(action(
            "Shuffle",
            "queue.play",
            json!({"keys":keys,"shuffle":true}),
        ));
        rows.push(action(
            "Add all to queue",
            "queue.add",
            json!({"keys":keys}),
        ));
    }
    rows.push(action(
        if pinned {
            "Unpin from Home"
        } else {
            "Pin to Home"
        },
        "library.pin",
        add(target.clone(), json!({"add":!pinned})),
    ));
    if own {
        let update = |label: &str, field: &str| {
            action(
                label,
                "library.update",
                add(target.clone(), json!({"field":field})),
            )
        };
        if list["rule"].is_null() && !keys.is_empty() {
            let mut edits = vec![];
            for (i, item) in contents.iter().enumerate() {
                let change = |label: &str, op: &str| {
                    action(
                        label,
                        "library.member",
                        add(target.clone(), json!({"item":keys[i],"move":op})),
                    )
                };
                let mut options = vec![change("Use as cover", "cover")];
                if i > 0 {
                    options.push(change("Move up", "up"))
                }
                if i + 1 < keys.len() {
                    options.push(change("Move down", "down"))
                }
                options.push(change("Remove from collection", "remove"));
                edits.push(folder(text(&item["title"]), options));
            }
            rows.push(folder("Edit titles", edits));
        }
        rows.push(add(
            update("Rename", "name"),
            json!({"ask":"Collection name"}),
        ));
        rows.push(add(
            update("Edit description", "description"),
            json!({"ask":"Description"}),
        ));
        if api.adult() {
            let shared = list["shared"] == true;
            let mut share = update(
                if shared {
                    "Make private"
                } else {
                    "Share with other profiles"
                },
                "shared",
            );
            share["run"]["value"] = json!(!shared);
            rows.push(share);
        }
        rows.push(add(update("Delete collection","delete"),json!({"confirm":format!("Delete “{name}”? All media files will stay in your library.")})));
    }
    let cover = contents
        .iter()
        .find(|i| identity(i) == list["cover"])
        .or_else(|| contents.first())
        .copied()
        .unwrap_or(&Value::Null);
    Ok(
        json!({"title":name,"rows":rows,"header":{"eyebrow":if list["rule"].is_object(){"SMART COLLECTION"}else{"COLLECTION"},
        "poster":cover["poster"],"backdrop":cover["backdrop"],
        "caption":line!(format!("{} titles",keys.len()),if list["shared"]==true{"Shared"}else{"Private"}),"overview":list["description"]},
        "hint":"Add titles from a movie, show or episode’s Library options."}),
    )
}
