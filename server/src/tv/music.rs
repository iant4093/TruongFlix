use super::*;
use std::sync::LazyLock;

fn cover(v: &Value) -> Value {
    json!(v
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| format!("/music-art/{s}")))
}
fn edit(label: &str, view: &str, args: Value) -> Value {
    add(action(label, view, args), json!({"ask":label}))
}
fn play(label: &str, tracks: &[Value], shuffle: bool) -> Value {
    json!({"label":label,"command":"songs","data":{"tracks":tracks,"shuffle":shuffle}})
}
fn count(n: usize) -> String {
    format!("{n} {}", if n == 1 { "song" } else { "songs" })
}
fn track(t: &Value) -> Value {
    add(
        link(
            line!(t["title"], t["artist"]),
            "music.song",
            json!({"id":t["id"]}),
        ),
        json!({"note":line!(t["album"],t["year"],t["genre"])}),
    )
}
fn playlist(t: &Value) -> Value {
    link(
        line!(t["name"], count(array(&t["trackIds"]).len())),
        "music.playlist",
        json!({"id":t["id"]}),
    )
}
fn pin(lib: &Value, kind: &str, key: i64) -> Value {
    let pinned = array(&lib["pins"])
        .iter()
        .any(|p| p["kind"] == kind && p["id"] == key);
    action(
        if pinned {
            "Unpin from Listen Now"
        } else {
            "Pin to Listen Now"
        },
        "music.pin",
        json!({"id":key,"kind":kind,"value":!pinned}),
    )
}
fn album_tile(t: &Value) -> Value {
    add(
        link(text(&t["title"]), "music.release", json!({"id":t["id"]})),
        json!({"poster":t["cover"],"badge":t["artist"],"note":line!(t["artist"],t["year"])}),
    )
}
fn albums(label: &str, items: &Value) -> Value {
    json!({"label":label,"group":grid(label,array(items).iter().map(album_tile).collect(),"")})
}

/// Convert the current library's LRC sidecar into the line-only TV format.
/// The TV player doesn't render word highlights, so discard embedded timing.
fn lyrics(words: &Value) -> Value {
    static TIME: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^\[([0-9]{1,3}):([0-9]{1,2})(?:[.:]([0-9]{1,3}))?\]").unwrap()
    });
    static WORD: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"<[0-9]{1,3}:[0-9]{1,2}(?:[.:][0-9]{1,3})?>").unwrap());
    static META: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^\[([a-zA-Z#]+):(.*)\]$").unwrap());
    if !present(&words["text"]) || words["instrumental"] == true {
        return json!({"lines":[],"synced":false,"message":if words["instrumental"]==true{"Instrumental"}else{"No lyrics available"}});
    }
    let mut timed = vec![];
    let mut plain = vec![];
    let mut offset = 0.;
    for raw in text(&words["text"]).trim_start_matches('\u{feff}').lines() {
        let mut row = raw.trim();
        let mut times = vec![];
        while let Some(m) = TIME.captures(row) {
            let f = m.get(3).map_or(0., |s| {
                s.as_str().parse::<f64>().unwrap_or_default() / 10f64.powi(s.len() as i32)
            });
            times.push(
                m[1].parse::<f64>().unwrap_or_default() * 60.
                    + m[2].parse::<f64>().unwrap_or_default()
                    + f,
            );
            row = &row[m[0].len()..];
        }
        if times.is_empty() {
            if let Some(tag) = META.captures(row) {
                if tag[1].eq_ignore_ascii_case("offset") {
                    offset = tag[2]
                        .trim()
                        .parse::<f64>()
                        .ok()
                        .filter(|n| n.is_finite())
                        .unwrap_or_default()
                        / 1000.
                }
            } else if !plain.is_empty() || !row.is_empty() {
                plain.push(row);
            }
        } else {
            let line = if WORD.is_match(row) {
                WORD.replace_all(row, "")
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            } else {
                row.trim().to_owned()
            };
            let line = line.chars().take(300).collect::<String>();
            timed.extend(times.into_iter().map(|t| (t, line.clone())));
        }
    }
    let synced = !timed.is_empty();
    let lines = if synced {
        timed.sort_by(|a, b| a.0.total_cmp(&b.0));
        timed
            .into_iter()
            .take(1500)
            .map(|(t, s)| json!({"seconds":(t-offset).max(0.),"text":s}))
            .collect::<Vec<_>>()
    } else {
        while plain.last() == Some(&"") {
            plain.pop();
        }
        plain
            .into_iter()
            .take(1500)
            .map(|s| json!({"seconds":0,"text":s.chars().take(300).collect::<String>()}))
            .collect()
    };
    json!({"synced":synced,"lines":lines})
}

fn listen(lib: &Value) -> Value {
    let mut rows = vec![];
    for p in array(&lib["pins"]) {
        if p["kind"] == "album" {
            if let Some(a) = array(&lib["albums"]).iter().find(|a| a["id"] == p["id"]) {
                rows.push(link(
                    line!(a["title"], a["artist"]),
                    "music.album",
                    json!({"id":a["id"]}),
                ))
            }
        } else if let Some(list) = array(&lib["playlists"]).iter().find(|l| l["id"] == p["id"]) {
            rows.push(playlist(list))
        }
    }
    for (field, title) in [
        ("lastPlayed", "Recently played"),
        ("addedAt", "Recently added"),
        ("plays", "Most played"),
    ] {
        let mut tracks = array(&lib["tracks"])
            .iter()
            .filter(|t| present(&t[field]))
            .collect::<Vec<_>>();
        tracks.sort_by(|a, b| num(&b[field]).total_cmp(&num(&a[field])));
        tracks.truncate(80);
        if !tracks.is_empty() {
            let ids = tracks.iter().map(|t| t["id"].clone()).collect::<Vec<_>>();
            let mut list = vec![play("Play all", &ids, false)];
            list.extend(tracks.into_iter().map(track));
            rows.push(folder(title, list));
        }
    }
    let mut genres = array(&lib["tracks"])
        .iter()
        .map(|t| text(&t["genre"]))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    genres.sort_unstable();
    genres.dedup();
    if !genres.is_empty() {
        rows.push(folder(
            "Genres",
            genres
                .iter()
                .map(|&g| link(g, "music.genre", json!({"genre":g})))
                .collect(),
        ))
    }
    rows.push(link("Manage playlists", "music.playlists", json!({})));
    json!({"title":"Listen Now","rows":rows})
}

fn local(api: &dyn TvApi, input: &Value, lib: &Value) -> Result {
    let view = text(&input["view"]);
    let lists = array(&lib["playlists"]);
    let tracks = array(&lib["tracks"]);
    let mut rows = vec![];
    match view {
        "music.listen" => return Ok(listen(lib)),
        "music.genre" => {
            let tracks = tracks
                .iter()
                .filter(|t| t["genre"] == input["genre"])
                .collect::<Vec<_>>();
            let ids = tracks.iter().map(|t| t["id"].clone()).collect::<Vec<_>>();
            rows.extend([play("Play all", &ids, false), play("Shuffle", &ids, true)]);
            rows.extend(tracks.into_iter().map(track));
            return Ok(json!({"title":short(&input["genre"]),"rows":rows}));
        }
        "music.playlists" => {
            rows.push(edit("Create a playlist", "music.create", json!({})));
            rows.extend(lists.iter().map(playlist));
            return Ok(json!({"title":"Playlists","rows":rows}));
        }
        _ => {}
    }
    let key = valid_id(&input["id"])?;
    let songs = tracks
        .iter()
        .map(|t| (id(&t["id"]), t))
        .collect::<HashMap<_, _>>();
    if view == "music.song" {
        let s = songs
            .get(&key)
            .ok_or_else(|| Error::new(404, "This song is no longer available"))?;
        let mut opts = vec![edit("New playlist", "music.create", json!({"track":key}))];
        opts.extend(lists.iter().map(|l| {
            action(
                text(&l["name"]),
                "music.add",
                json!({"track":key,"id":l["id"]}),
            )
        }));
        rows.extend([
            play("Play", &[json!(key)], false),
            folder("Add to playlist", opts),
        ]);
        if present(&s["albumId"]) {
            rows.push(link(
                "Go to album",
                "music.album",
                json!({"id":s["albumId"]}),
            ))
        }
        let unit = |k: &str, u: &str| present(&s[k]).then(|| format!("{} {u}", display(&s[k])));
        rows.push(json!({"label":"Song details","info":line!(s["genre"],s["year"],text(&s["codec"]).to_uppercase(),
            unit("bitrate","kbps"),unit("bitDepth","bit"),unit("sampleRate","Hz"),format!("{} plays",id(&s["plays"])))}));
        return Ok(
            json!({"title":s["title"],"rows":rows,"header":{"poster":cover(&s["art"]),"eyebrow":s["artist"],"caption":line!(s["album"],s["year"])}}),
        );
    }
    if view == "music.album" {
        let a = array(&lib["albums"])
            .iter()
            .find(|a| a["id"] == key)
            .ok_or_else(|| Error::new(404, "Album unavailable"))?;
        let ids = array(&a["trackIds"]);
        rows.extend([
            play("Play album", ids, false),
            play("Shuffle album", ids, true),
            pin(lib, "album", key),
        ]);
        rows.extend(
            ids.iter()
                .filter_map(|n| songs.get(&id(n)))
                .map(|t| track(t)),
        );
        return Ok(
            json!({"title":a["title"],"rows":rows,"header":{"poster":cover(&a["art"]),"eyebrow":a["artist"],
            "caption":line!(count(ids.len()),a["genre"],a["year"])}}),
        );
    }
    let list = lists
        .iter()
        .find(|l| l["id"] == key)
        .ok_or_else(|| Error::new(404, "Playlist unavailable"))?;
    let ids = array(&list["trackIds"]);
    if matches!(view, "music.reorder" | "music.from") {
        let from = input["index"]
            .as_u64()
            .and_then(|i| usize::try_from(i).ok())
            .filter(|&i| {
                ids.get(i) == Some(&input["track"]) && list["updatedAt"] == input["version"]
            })
            .ok_or_else(|| Error::new(409, "Playlist changed. Open it again."))?;
        if view == "music.from" {
            return Ok(json!({"songs":&ids[from..],"title":list["name"]}));
        }
        let mut next = ids.to_vec();
        let song = next.remove(from);
        match text(&input["move"]) {
            "up" => next.insert(from.saturating_sub(1), song),
            "down" => next.insert((from + 1).min(next.len()), song),
            "remove" => {}
            _ => return Err(Error::bad("Unknown playlist operation")),
        }
        api.post(
            "/music/playlists/tracks",
            json!({"id":key,"trackIds":next,"expected":ids}),
        )?;
        return Ok(json!({"back":true,"changed":true,"message":"Playlist updated"}));
    }
    require(view == "music.playlist", 400, "Unknown music action")?;
    if !ids.is_empty() {
        rows.extend([play("Play all", ids, false), play("Shuffle", ids, true)])
    }
    rows.extend([
        pin(lib, "playlist", key),
        edit("Rename playlist", "music.rename", json!({"id":key})),
        edit("Edit description", "music.description", json!({"id":key})),
        add(
            action("Delete playlist", "music.delete", json!({"id":key})),
            json!({"confirm":"Delete this playlist? Your songs will stay in the library."}),
        ),
    ]);
    for (index, n) in ids.iter().enumerate() {
        let Some(s) = songs.get(&id(n)) else { continue };
        let args = json!({"id":key,"track":n,"index":index,"version":list["updatedAt"]});
        let change = |label: &str, op: &str| {
            action(
                label,
                "music.reorder",
                add(args.clone(), json!({"move":op})),
            )
        };
        let mut opts = vec![action("Play from here", "music.from", args.clone())];
        if index > 0 {
            opts.push(change("Move up", "up"))
        }
        if index + 1 < ids.len() {
            opts.push(change("Move down", "down"))
        }
        opts.push(change("Remove from playlist", "remove"));
        rows.push(folder(line!(index + 1, s["title"], s["artist"]), opts))
    }
    let image = if present(&list["cover"]) {
        &list["cover"]
    } else {
        ids.first()
            .and_then(|n| songs.get(&id(n)))
            .map_or(&Value::Null, |s| &s["art"])
    };
    Ok(
        json!({"title":list["name"],"rows":rows,"header":{"caption":count(ids.len()),"poster":cover(image),
        "eyebrow":"Playlist","overview":list["description"]}}),
    )
}

fn store(api: &dyn TvApi, input: &Value) -> Result {
    require(
        api.adult(),
        403,
        "Music discovery is unavailable for this profile",
    )?;
    let view = text(&input["view"]);
    let mut rows = vec![];
    let release = trim(&input["id"], 24);
    match view {
        "music.store" => {
            rows.push(prompt("Search music", "music.store.search", json!({})));
            for (label, page) in [
                ("Top songs", "music.store.songs"),
                ("Top albums", "music.store.albums"),
                ("New releases", "music.store.new"),
                ("Saved albums", "music.store.saved"),
                ("Server downloads", "music.store.jobs"),
            ] {
                rows.push(link(label, page, json!({})))
            }
            return Ok(json!({"title":"Discover music","rows":rows}));
        }
        "music.store.search" => {
            let data = api.get(
                "/music/catalog",
                json!({"view":"search","q":trim(&input["text"],150)}),
            )?;
            rows.push(albums("Albums", &data["albums"]));
            rows.push(folder(
                "Artists",
                array(&data["artists"])
                    .iter()
                    .map(|a| {
                        link(
                            text(&a["name"]),
                            "music.artist",
                            json!({"id":a["id"],"name":a["name"]}),
                        )
                    })
                    .collect(),
            ));
            rows.push(folder(
                "Songs",
                array(&data["songs"])
                    .iter()
                    .filter(|s| s["album"].is_object())
                    .map(|s| {
                        link(
                            line!(s["title"], s["artist"]),
                            "music.release",
                            json!({"id":s["album"]["id"]}),
                        )
                    })
                    .collect(),
            ));
            return Ok(json!({"title":"Music search","rows":rows}));
        }
        "music.artist" => {
            let a = api.get(
                "/music/catalog",
                json!({"view":"artist","q":short(&input["name"]),"id":short(&input["id"])}),
            )?;
            return Ok(
                json!({"title":a["artist"]["name"],"rows":[albums("Popular",&a["popular"]),albums("Albums",&a["albums"]),albums("EPs",&a["eps"]),albums("Singles",&a["singles"])]}),
            );
        }
        "music.store.songs" => {
            let data = api.get("/music/catalog", json!({"view":"songs"}))?;
            rows.extend(array(&data).iter().map(|s|
                add(link(text(&s["title"]),"music.release",json!({"id":s["albumId"]})),json!({"poster":s["cover"],"badge":s["artist"],"note":line!(s["rank"],s["artist"])}))));
            return Ok(grid("Top songs", rows, ""));
        }
        "music.store.albums" | "music.store.new" => {
            let mut data = api.get("/music/catalog", json!({"view":"albums"}))?;
            let newest = view == "music.store.new";
            if newest {
                let date = |i: &Value| {
                    if present(&i["released"]) {
                        display(&i["released"])
                    } else {
                        display(&i["year"])
                    }
                };
                if let Some(items) = data.as_array_mut() {
                    items.sort_by_cached_key(|i| std::cmp::Reverse(date(i)))
                }
            }
            return Ok(grid(
                if newest {
                    "Newest chart releases"
                } else {
                    "Top albums"
                },
                array(&data).iter().map(album_tile).collect(),
                "",
            ));
        }
        "music.store.jobs" => {
            let status = api.get("/music/downloads", json!({}))?;
            rows.push(json!({"label":"Refresh","command":"refresh"}));
            for j in array(&status["jobs"]) {
                let percent = (num(&j["total"]) > 0.)
                    .then(|| format!("{}%", (100. * num(&j["bytes"]) / num(&j["total"])).floor()));
                let label = line!(j["album"], j["artist"], j["state"], percent);
                if matches!(text(&j["state"]), "done" | "cancelled" | "failed") {
                    rows.push(json!({"label":label,"info":label}))
                } else {
                    rows.push(add(
                        action(label, "music.cancel", json!({"id":j["id"]})),
                        json!({"confirm":"Cancel this download?"}),
                    ))
                }
            }
            let mut result = json!({"title":"Music downloads","rows":rows});
            if rows.len() == 1 {
                result["hint"] = json!("No current downloads.")
            }
            return Ok(result);
        }
        "music.cancel" => {
            api.post("/music/cancel", json!({"id":short(&input["id"])}))?;
            return Ok(refresh("Download cancelled", false));
        }
        "music.download" => {
            let mut req = json!({"id":release,"quality":input["quality"]});
            if let Some(track) = input.get("track") {
                req["track"] = track.clone()
            }
            api.post("/music/download", req)?;
            return Ok(json!({"redirect":page("music.store.jobs",json!({}))}));
        }
        _ => {}
    }
    let sync = api.get("/sync", json!({}))?;
    let saved = array(&sync["choices"]["albums"]);
    if view == "music.store.saved" {
        return Ok(grid(
            "Saved albums",
            saved.iter().map(album_tile).collect(),
            "",
        ));
    }
    require(
        matches!(view, "music.release" | "music.save"),
        400,
        "Unknown music action",
    )?;
    let data = api.get("/music/catalog", json!({"view":"album","id":release}))?;
    if view == "music.save" {
        let mut albums = vec![];
        if input["save"] == true {
            let mut album = json!({"id":release});
            for key in ["artist", "artistId", "cover", "title", "year", "type"] {
                if let Some(v) = data.get(key) {
                    album[key] = v.clone()
                }
            }
            albums.push(album);
        }
        albums.extend(saved.iter().filter(|a| a["id"] != release).cloned());
        albums.truncate(2000);
        api.post("/sync", json!({"changes":{"albums":albums}}))?;
        return Ok(refresh("Saved albums updated", false));
    }
    let status = api.get("/music/downloads", json!({}))?;
    let can = ["enabled", "allowed", "configured"]
        .iter()
        .all(|key| status[*key] == true);
    let keep = !saved.iter().any(|a| a["id"] == release);
    let choices = |name: &str, track: Option<&Value>| {
        [
            ("lossless", "Lossless"),
            ("mp3", "MP3"),
            ("any", "Any available quality"),
        ]
        .into_iter()
        .map(|(quality, label)| {
            let mut req = json!({"id":release,"quality":quality});
            if let Some(track) = track {
                req["track"] = track.clone()
            }
            add(
                action(label, "music.download", req),
                json!({"confirm":format!("Download {name} on the server?")}),
            )
        })
        .collect()
    };
    rows.push(action(
        if keep {
            "Save album"
        } else {
            "Remove from saved albums"
        },
        "music.save",
        json!({"id":release,"save":keep}),
    ));
    if can {
        rows.push(folder(
            "Download album",
            choices(text(&data["title"]), None),
        ))
    }
    if present(&data["artistId"]) {
        rows.push(link(
            format!("More from {}", text(&data["artist"])),
            "music.artist",
            json!({"id":data["artistId"],"name":data["artist"]}),
        ))
    }
    for t in array(&data["tracks"]) {
        let label = line!(t["position"], t["title"]);
        rows.push(if can && present(&t["id"]) {
            folder(label, choices(text(&t["title"]), Some(&t["id"])))
        } else {
            json!({"label":label,"info":line!(t["title"],t["artist"],data["label"])})
        });
    }
    Ok(
        json!({"title":data["title"],"rows":rows,"header":{"poster":data["cover"],
        "caption":line!(data["type"],data["year"],count(array(&data["tracks"]).len())),"eyebrow":data["artist"],"overview":join(array(&data["genres"]))}}),
    )
}

pub(super) fn menu(api: &dyn TvApi, input: &Value) -> Result {
    let view = text(&input["view"]);
    match view {
        "music.lyrics" => Ok(lyrics(
            &api.get("/music/lyrics", json!({"id":valid_id(&input["id"])?}))?,
        )),
        "music.create" => {
            let tracks = if present(&input["track"]) {
                vec![valid_id(&input["track"])?]
            } else {
                vec![]
            };
            api.post(
                "/music/playlists/create",
                json!({"name":trim(&input["text"],100),"trackIds":tracks}),
            )?;
            Ok(refresh("Playlist created", true))
        }
        "music.add" => {
            api.post(
                "/music/playlists/add",
                json!({"id":valid_id(&input["id"])?,"trackIds":[valid_id(&input["track"])?]}),
            )?;
            Ok(json!({"back":true,"message":"Added to playlist","changed":true}))
        }
        "music.pin" => {
            api.post("/music/pin",json!({"kind":input["kind"],"id":valid_id(&input["id"])?,"value":input["value"]==true}))?;
            Ok(refresh("Pins updated", true))
        }
        "music.rename" | "music.description" | "music.delete" => {
            let key = valid_id(&input["id"])?;
            match view {
                "music.delete" => {
                    api.post("/music/playlists/delete", json!({"id":key}))?;
                    return Ok(json!({"back":true,"message":"Playlist deleted","changed":true}));
                }
                "music.rename" => api.post(
                    "/music/playlists/rename",
                    json!({"id":key,"name":trim(&input["text"],100)}),
                )?,
                _ => api.post(
                    "/music/playlists/description",
                    json!({"id":key,"description":trim(&input["text"],500)}),
                )?,
            };
            Ok(refresh("Playlist updated", true))
        }
        v if v.starts_with("music.store")
            || matches!(
                v,
                "music.artist" | "music.release" | "music.download" | "music.cancel" | "music.save"
            ) =>
        {
            store(api, input)
        }
        _ => local(api, input, &api.get("/music/library", json!({}))?),
    }
}
