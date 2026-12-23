use super::*;
use rand::seq::SliceRandom;
fn same(a: &Value, b: &Value) -> bool {
    a["type"] == b["type"] && a["id"] == b["id"]
}
fn track_key(t: &Value) -> String {
    format!("{}-{}", text(&t["type"]), t["id"])
}
fn queue_key(t: &Value) -> String {
    if t["type"] == "episode" {
        track_key(t)
    } else {
        t["key"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| track_key(t))
    }
}
pub(super) fn enqueue(key: &str) -> Value {
    folder(
        "Add to queue",
        vec![
            action("Play next", "queue.add", json!({"keys":[key],"front":true})),
            action("Add to end", "queue.add", json!({"keys":[key]})),
        ],
    )
}
fn play(item: &Value, rest: &[Value]) -> Value {
    let mut play = item.clone();
    play["queue"] = json!(rest.get(..1).unwrap_or_default());
    json!({"play":play})
}

pub(super) fn menu(api: &dyn TvApi, input: &Value) -> Result {
    let view = text(&input["view"]);
    let observe = view == "queue.observe";
    let sync = api.get(
        "/sync",
        if observe {
            json!({"since":short(&input["since"]),"queueRevision":short(&input["queueRevision"])})
        } else {
            json!({})
        },
    )?;
    if sync.is_null() {
        return Ok(json!({"unchanged":true}));
    }
    let queue = array(&sync["queue"]);
    let version = &sync["queueRevision"];
    let save = |items: &[Value]| {
        let mut seen = HashSet::new();
        let keys = items
            .iter()
            .filter(|t| seen.insert(track_key(t)))
            .map(queue_key)
            .collect::<Vec<_>>();
        api.post(
            "/sync",
            json!({"changes":{"queue":keys},"expectedQueueRevision":version}),
        )
    };
    if observe {
        let result = if input["start"] == true && queue.iter().any(|t| same(t, input)) {
            save(
                &queue
                    .iter()
                    .filter(|t| !same(t, input))
                    .cloned()
                    .collect::<Vec<_>>(),
            )?
        } else {
            sync
        };
        let queue = array(&result["queue"]);
        return Ok(
            json!({"revision":result["revision"],"queueRevision":result["queueRevision"],
            "queue":&queue[..queue.len().min(80)],"count":queue.len()}),
        );
    }
    require(
        input["version"].is_null() || version == &input["version"],
        409,
        "Queue changed on another device. Refresh and try again.",
    )?;
    if matches!(view, "queue.add" | "queue.play") {
        let keys = array(&input["keys"]);
        let mut query = json!({"keys":&keys[..keys.len().min(10_000)]});
        if matches!(text(&input["episodes"]), "all" | "watched" | "unwatched") {
            query["episodes"] = input["episodes"].clone()
        }
        if input["season"].is_number() {
            query["season"] = input["season"].clone()
        }
        let found = api.post("/shelves/queue", json!({"query":query}))?;
        let mut tracks = array(&found).to_vec();
        require(
            !tracks.is_empty(),
            404,
            "No playable titles in this selection",
        )?;
        if input["shuffle"] == true {
            tracks.shuffle(&mut rand::thread_rng())
        }
        if view == "queue.play" {
            save(&tracks[1..])?;
            return Ok(play(&tracks[0], &tracks[1..]));
        }
        let ids = tracks.iter().map(track_key).collect::<HashSet<_>>();
        let mut rest = queue
            .iter()
            .filter(|t| !ids.contains(&track_key(t)))
            .cloned()
            .collect::<Vec<_>>();
        if input["front"] == true {
            tracks.extend(rest);
            save(&tracks)?;
            return Ok(refresh("Playing next", false));
        }
        rest.extend(tracks);
        save(&rest)?;
        return Ok(refresh("Added to queue", false));
    }
    if view == "queue.edit" {
        let mut items = queue.to_vec();
        match text(&input["move"]) {
            "clear" => items.clear(),
            "shuffle" => items.shuffle(&mut rand::thread_rng()),
            op => {
                let n = input["index"]
                    .as_u64()
                    .and_then(|i| usize::try_from(i).ok())
                    .filter(|&i| items.get(i).is_some_and(|t| same(t, input)))
                    .ok_or_else(|| Error::new(409, "Choose this title again"))?;
                let item = items.remove(n);
                match op {
                    "play" => {
                        save(&items)?;
                        return Ok(play(&item, &items));
                    }
                    "first" => items.insert(0, item),
                    "up" => items.insert(n.saturating_sub(1), item),
                    "down" => items.insert((n + 1).min(items.len()), item),
                    "remove" => {}
                    _ => return Err(Error::bad("Unknown queue action")),
                }
            }
        }
        save(&items)?;
        return Ok(refresh("Queue updated", false));
    }
    require(view == "queue.home", 400, "Unknown queue view")?;
    let start = offset(input).min(queue.len().saturating_sub(1) / 80 * 80);
    let mut rows = vec![];
    let move_item = |label: &str, index: usize, mode: &str| {
        action(
            label,
            "queue.edit",
            json!({"version":version,
        "index":index,"type":queue[index]["type"],"id":queue[index]["id"],"move":mode}),
        )
    };
    if queue.is_empty() {
        rows.push(json!({"label":"Queue is empty","info":"Open a title or episode and choose Library options to add it here."}))
    } else {
        rows.push(move_item("Play queue", 0, "play"))
    }
    if queue.len() > 1 {
        rows.push(action(
            "Shuffle queue",
            "queue.edit",
            json!({"move":"shuffle","version":version}),
        ))
    }
    if start > 0 {
        rows.push(link(
            "Previous page",
            "queue.home",
            json!({"offset":start.saturating_sub(80)}),
        ))
    }
    for (i, t) in queue.iter().enumerate().skip(start).take(80) {
        let mut opts = vec![move_item("Play now", i, "play")];
        if i > 0 {
            opts.extend([
                move_item("Play next", i, "first"),
                move_item("Move up", i, "up"),
            ])
        }
        if i + 1 < queue.len() {
            opts.push(move_item("Move down", i, "down"))
        }
        opts.push(move_item("Remove from queue", i, "remove"));
        rows.push(folder(line!(i + 1, t["label"]), opts))
    }
    if start + 80 < queue.len() {
        rows.push(link("Next page", "queue.home", json!({"offset":start+80})))
    }
    if !queue.is_empty() {
        rows.push(add(
            action(
                "Clear queue",
                "queue.edit",
                json!({"move":"clear","version":version}),
            ),
            json!({"confirm":"Clear the queue on all devices for this profile?"}),
        ))
    }
    Ok(
        json!({"title":line!("Queue",queue.len().to_string()),"rows":rows,"hint":"✱   Refresh from your other devices"}),
    )
}
