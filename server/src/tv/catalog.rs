use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{io::Cursor, sync::LazyLock};

const CATEGORIES: &[(&str, &str)] = &[
    ("trending", "Trending"),
    ("popular", "Popular"),
    ("top", "Top rated"),
    ("new", "New releases"),
    ("upcoming", "Coming soon"),
];
fn badge(i: &Value) -> &'static str {
    if i["kind"] == "movie" {
        "Movie"
    } else {
        "TV show"
    }
}
fn metadata(i: &Value) -> String {
    let average = num(&i["voteAverage"]);
    line!(
        badge(i),
        i["year"],
        (average > 0.).then(|| format!("{average:.1} / 10"))
    )
}
fn reference(i: &Value) -> Value {
    json!({"kind":i["kind"],"id":i["id"]})
}
fn row(i: &Value) -> Value {
    add(
        link(text(&i["title"]), "catalog.title", reference(i)),
        json!({"poster":if present(&i["poster"]){&i["poster"]}else{&i["backdrop"]},"badge":line!(badge(i),i["year"]),"note":metadata(i)}),
    )
}
fn same(i: &Value, target: &Value) -> bool {
    i["kind"] == target["kind"] && i["id"] == target["id"]
}
fn follow_actions(target: &Value, state: &Value) -> Value {
    let rule = array(&state["rules"])
        .iter()
        .find(|r| same(r, target))
        .unwrap_or(&Value::Null);
    let follow = |label: &str, op: &str, args: Value| {
        action(
            label,
            "catalog.follow",
            add(add(target.clone(), json!({"operation":op})), args),
        )
    };
    let mut rows = vec![];
    if !rule.is_null() {
        if present(&rule["status"]) {
            rows.push(json!({"label":rule["status"],"info":line!(rule["status"],rule["quality"],rule["mode"])}))
        }
        rows.push(follow(
            if rule["pin"] == true {
                "Unpin"
            } else {
                "Pin to Home"
            },
            "pin",
            json!({}),
        ));
        rows.push(follow("Check now", "refresh", json!({})));
        if present(&rule["skipped"]) {
            rows.push(follow("Retry missed releases", "retry", json!({})))
        }
        let upcoming = array(&rule["upcoming"])
            .iter()
            .map(|s| {
                let label = line!(s["date"], s["name"]);
                json!({"label":label,"info":label})
            })
            .collect::<Vec<_>>();
        if !upcoming.is_empty() {
            rows.push(folder("Upcoming", upcoming))
        }
        rows.push(add(
            follow("Stop following", "unfollow", json!({})),
            json!({"confirm":"Stop following this title?"}),
        ));
    }
    rows.push(follow(
        &current("Notify me when available", rule["mode"] == "notify"),
        "follow",
        json!({}),
    ));
    let can = array(&state["can"]).contains(&target["kind"]);
    if can || state["approvals"] == true {
        let prefix = if can { "Download" } else { "Request" };
        for quality in ["Auto", "1080p", "4K"] {
            let selected =
                rule["mode"] != "notify" && rule["backfill"] != true && rule["quality"] == quality;
            rows.push(follow(
                &current(line!(format!("{prefix} new releases"), quality), selected),
                "follow",
                json!({"download":true,"quality":quality}),
            ));
        }
        if target["kind"] == "tv" {
            rows.push(add(
                follow(
                    &format!("{prefix} missing and future episodes"),
                    "follow",
                    json!({"download":true,"backfill":true}),
                ),
                json!({"confirm":format!("{prefix} all missing episodes too?")}),
            ));
        }
    }
    folder(
        if rule.is_null() {
            "Follow"
        } else {
            "Following"
        },
        rows,
    )
}
fn following(api: &dyn TvApi) -> Result {
    let state = api.get("/catalog/following", json!({}))?;
    let mut rows = vec![];
    for rule in array(&state["rules"]) {
        let mut item = link(
            line!(rule["title"], rule["status"]),
            "catalog.title",
            reference(rule),
        );
        if let Some(name) = rule["upcoming"][0].get("name") {
            item["note"] = name.clone()
        }
        rows.push(item);
    }
    for r in array(&state["requests"]) {
        let mut choices = vec![];
        for (label, op) in [("Approve", "approve"), ("Decline", "deny")] {
            choices.push(action(
                label,
                "catalog.follow",
                add(
                    reference(r),
                    json!({"owner":r["owner"],"revision":r["revision"],"operation":op}),
                ),
            ));
        }
        rows.push(folder(
            line!(r["title"], r["requester"], "Requested"),
            choices,
        ));
    }
    let mut result = json!({"title":"Following","rows":rows});
    if state["paused"] == true {
        result["hint"] = json!("Automatic checks are paused on the server.")
    }
    Ok(result)
}

fn person(api: &dyn TvApi, input: &Value) -> Result {
    let key = valid_id(&input["id"])?;
    let name = short(&input["name"]);
    let data = api.get("/catalog/person", json!({"id":key,"name":name}))?;
    let p = &data["person"];
    if input["view"] == "catalog.favorite" {
        require(p["id"] == key, 404, "Person unavailable")?;
        api.post("/shelves/change",json!({"change":{"action":"favorite","person":{"id":key,"name":p["name"],"profile":p["profile"]},"add":input["add"]==true}}))?;
        return Ok(refresh("Favorite people updated", true));
    }
    let mut rows = vec![link("Filmography", "catalog.credits", json!({"id":key}))];
    if present(&p["biography"]) {
        rows.push(json!({"label":"Biography","info":p["biography"]}))
    }
    let prefs = api.get("/shelves", json!({}))?;
    let favorite = array(&prefs["people"]).iter().any(|v| v["id"] == key);
    if !p.is_null() {
        rows.push(action(
            if favorite {
                "Remove from favorite people"
            } else {
                "Add to favorite people"
            },
            "catalog.favorite",
            json!({"id":key,"name":p["name"],"add":!favorite}),
        ))
    }
    let credits=array(&data["credits"]).iter().map(|c|{
        let i=&c["item"];
        json!({"label":i["title"],"local":i["key"],"poster":i["poster"],"badge":display(&i["year"]),"note":c["role"]})
    }).collect::<Vec<_>>();
    if !credits.is_empty() {
        rows.push(json!({"label":"In your library","group":grid("In your library",credits,"")}))
    }
    Ok(
        json!({"title":p["name"].as_str().filter(|s|!s.is_empty()).unwrap_or(&name),"rows":rows,
        "header":{"poster":p["profile"],"caption":line!(p["birthday"],p["place_of_birth"]),"overview":p["biography"],
            "eyebrow":p["known_for"].as_str().filter(|s|!s.is_empty()).unwrap_or("Cast and crew")}}),
    )
}
fn search(api: &dyn TvApi, input: &Value) -> Result {
    let q = trim(&input["text"], 120);
    require(!q.is_empty(), 400, "Enter a title")?;
    let mut matches = vec![];
    for kind in ["movie", "tv"] {
        let data = api.get("/catalog", json!({"kind":kind,"q":q}))?;
        matches.extend_from_slice(array(&data["items"]));
    }
    let normalized = q.to_lowercase();
    let exact = |i: &Value| text(&i["title"]).to_lowercase() == normalized;
    matches.sort_by(|a, b| {
        exact(b)
            .cmp(&exact(a))
            .then_with(|| num(&b["popularity"]).total_cmp(&num(&a["popularity"])))
    });
    Ok(grid(
        format!("Results for “{q}”"),
        matches.iter().map(row).collect(),
        "",
    ))
}

/// Roku reads this GIF from local storage. Only the provider verification code
/// obtained from the host can appear in the fragment, never the session key.
fn verification_image(origin: &str, code: &str) -> Result<String> {
    static VALID: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i-u)^https?://([a-z0-9.-]+|\[[a-f0-9:]+\])(:[0-9]{1,5})?$").unwrap()
    });
    require(
        VALID.is_match(origin) && url::Url::parse(origin).is_ok(),
        400,
        "Use a valid server address",
    )?;
    let url = format!("{origin}/#verify={code}");
    let qr = qrcode::QrCode::with_error_correction_level(url.as_bytes(), qrcode::EcLevel::M)
        .map_err(|_| Error::bad("Verification code unavailable"))?;
    let image = qr
        .render::<image::Luma<u8>>()
        .module_dimensions(6, 6)
        .build();
    let mut buffer = Cursor::new(Vec::new());
    image::DynamicImage::ImageLuma8(image)
        .to_rgb8()
        .write_to(&mut buffer, image::ImageFormat::Gif)
        .map_err(|_| Error::status(500))?;
    Ok(STANDARD.encode(buffer.into_inner()))
}
fn monitor(api: &dyn TvApi, input: &Value) -> Result {
    let request = trim(&input["request"], 80);
    let status = if input["stream"] == true {
        api.post("/catalog/stream/status", json!({"request":request}))?
    } else {
        api.get("/catalog/status", json!({}))?["job"].take()
    };
    if status.is_null() || status.get("id").is_some_and(|id| id != &request) {
        return Ok(json!({"state":"done"}));
    }
    let message = &status["message"];
    if present(&status["verification"]) {
        let image =
            verification_image(&trim(&input["origin"], 300), text(&status["verification"]))?;
        return Ok(json!({"message":message,"state":"verify","image":image}));
    }
    let state = if status["done"] == true {
        "done"
    } else if status["confirm"] == true {
        "confirm"
    } else {
        "pending"
    };
    Ok(json!({"message":message,"state":state}))
}
fn jobs(api: &dyn TvApi) -> Result {
    let status = api.get("/catalog/status", json!({}))?;
    let job = &status["job"];
    let active = job.is_object() && job["done"] != true;
    let mut rows = vec![json!({"label":"Refresh","command":"refresh"})];
    if active {
        if job["confirm"] == true {
            rows.push(add(
                action(
                    "Confirm download",
                    "catalog.decision",
                    json!({"request":job["id"],"accept":true}),
                ),
                json!({"confirm":job["message"]}),
            ))
        }
        rows.push(action(
            "Cancel request",
            "catalog.decision",
            json!({"request":job["id"],"accept":false}),
        ))
    }
    let transfers = array(&status["transfers"]);
    for t in transfers {
        rows.push(link(
            line!(
                t["title"],
                t["status"],
                format!("{}%", display(&t["percent"]))
            ),
            "catalog.title",
            json!({"id":t["tmdbId"],"kind":t["kind"]}),
        ))
    }
    let mut result = json!({"title":"Server downloads","rows":rows,"hint":job["message"].as_str().unwrap_or(if transfers.is_empty(){"No current downloads."}else{""})});
    if active && job["confirm"] != true {
        result["monitor"] = job["id"].clone()
    }
    Ok(result)
}

fn kind_menu(kind: &str, title: &str) -> Value {
    let mut rows = vec![link("For you", "catalog.feed", json!({"kind":kind}))];
    for &(list, name) in CATEGORIES {
        rows.push(link(name, "catalog.list", json!({"kind":kind,"list":list})))
    }
    rows.push(folder(
        "Genres",
        crate::metadata::catalog_genres(kind)
            .into_iter()
            .map(|genre| {
                link(
                    genre,
                    "catalog.list",
                    json!({"kind":kind,"genre":genre,"list":"discover"}),
                )
            })
            .collect(),
    ));
    rows.push(prompt(
        "Release year",
        "catalog.list",
        json!({"kind":kind,"list":"discover","filter":"year"}),
    ));
    rows.push(folder(
        "Minimum rating",
        (5..=9)
            .rev()
            .map(|rating| {
                link(
                    format!("{rating} / 10 and up"),
                    "catalog.list",
                    json!({"kind":kind,"rating":rating,"list":"discover"}),
                )
            })
            .collect(),
    ));
    rows.push(folder(
        "Original language",
        [
            ("en", "English"),
            ("fr", "French"),
            ("es", "Spanish"),
            ("zh", "Chinese"),
            ("ja", "Japanese"),
            ("ko", "Korean"),
            ("de", "German"),
            ("hi", "Hindi"),
            ("pt", "Portuguese"),
            ("it", "Italian"),
            ("vi", "Vietnamese"),
        ]
        .into_iter()
        .map(|(language, label)| {
            link(
                label,
                "catalog.list",
                json!({"kind":kind,"language":language,"list":"discover"}),
            )
        })
        .collect(),
    ));
    if kind == "tv" {
        rows.push(link(
            "Limited series",
            "catalog.list",
            json!({"kind":kind,"list":"discover","limited":"1"}),
        ))
    }
    json!({"title":title,"rows":rows})
}

fn feed(api: &dyn TvApi, kind: &str, title: &str) -> Result {
    let feed = api.get("/catalog/discover", json!({"kind":kind}))?;
    if array(&feed).is_empty() {
        let data = api.get("/catalog", json!({"kind":kind,"list":"popular"}))?;
        return Ok(grid(
            format!("{title} · Popular"),
            array(&data["items"]).iter().map(row).collect(),
            "",
        ));
    }
    let rows = array(&feed)
        .iter()
        .take(20)
        .map(|s| {
            json!({"label":s["title"],
        "group":grid(text(&s["title"]),array(&s["items"]).iter().map(row).collect(),"")})
        })
        .collect::<Vec<_>>();
    Ok(json!({"title":"For you","rows":rows}))
}
fn list(api: &dyn TvApi, input: &Value, kind: &str, title: &str) -> Result {
    let n = if input["number"].is_null() {
        1
    } else {
        valid_id(&input["number"])?
    };
    let list = short(&input["list"]);
    let genre = short(&input["genre"]);
    let mut filters = json!({"kind":kind,"list":list,"genre":genre,"language":short(&input["language"]),
        "limited":short(&input["limited"]),"page":n});
    if input["filter"] == "year" {
        let year = id(&input["text"]);
        require(
            (1880..=2100).contains(&year),
            400,
            "Choose a year between 1880 and 2100",
        )?;
        filters["year"] = json!(year);
    }
    for k in ["rating", "similar"] {
        if present(&input[k]) {
            filters[k] = json!(id(&input[k]))
        }
    }
    let data = api.get("/catalog", filters)?;
    let name = if !genre.is_empty() {
        &genre
    } else if present(&input["similar"]) {
        "More like this"
    } else {
        CATEGORIES
            .iter()
            .find_map(|(key, label)| (*key == list).then_some(*label))
            .unwrap_or(title)
    };
    let mut result = grid(
        line!(name, format!("Page {n}")),
        array(&data["items"]).iter().map(row).collect(),
        "",
    );
    if n < id(&data["pages"]) {
        result["next"] = add(input.clone(), json!({"number":n+1}))
    }
    if n > 1 {
        result["previous"] = add(input.clone(), json!({"number":n-1}))
    }
    Ok(result)
}
fn title_menu(api: &dyn TvApi, input: &Value, target: &Value) -> Result {
    let mut q = target.clone();
    if let Some(season) = input.get("season") {
        q["season"] = season.clone()
    }
    let data = api.get("/catalog/title", q)?;
    let library = api.get("/library", json!({}))?;
    let saved = api.get("/catalog/saved", json!({}))?;
    let ratings = api.get("/catalog/ratings", json!({}))?;
    let following = api.get("/catalog/following", json!({}))?;
    let d = &data["detail"];
    let mut rows = vec![];
    if let Some(owned) = array(&library["all"])
        .iter()
        .find(|i| i["kind"] == target["kind"] && i["tmdbId"] == target["id"])
    {
        rows.push(json!({"label":"Open in your library","local":owned["key"]}))
    }
    let can_request = present(&d["imdbId"])
        && data["upcoming"] != true
        && ["allowed", "enabled", "configured"]
            .iter()
            .all(|k| data[*k] == true);
    if can_request || target["kind"] == "tv" {
        let quality = |season: Option<&Value>, episode: Option<&Value>, pack: bool| {
            let mut picks = vec![];
            for res in ["1080p", "4K"] {
                let mut selection = add(target.clone(), json!({"quality":res}));
                if let Some(season) = season {
                    selection["season"] = season.clone()
                }
                if let Some(episode) = episode {
                    selection["episode"] = episode.clone()
                }
                if pack {
                    selection["pack"] = json!(true)
                } else {
                    picks.push(action(
                        format!("Stream    {res}"),
                        "catalog.request",
                        add(selection.clone(), json!({"stream":true})),
                    ))
                }
                picks.push(add(action(format!("Download on server    {res}"),"catalog.request",selection),
                    json!({"confirm":format!("Download {} in {res} on the server?",text(&d["title"]))})))
            }
            picks
        };
        if target["kind"] == "movie" {
            rows.push(folder("Stream or download", quality(None, None, false)))
        } else {
            let season = &data["season"];
            if array(&d["seasons"]).len() > 1 {
                rows.push(folder(
                    "Seasons",
                    array(&d["seasons"])
                        .iter()
                        .map(|s| {
                            link(
                                current(text(&s["name"]), &s["number"] == season),
                                "catalog.title",
                                add(target.clone(), json!({"season":s["number"]})),
                            )
                        })
                        .collect(),
                ));
            }
            let mut episodes = vec![];
            if can_request && data["complete"] == true {
                episodes.push(folder("Download season", quality(Some(season), None, true)))
            }
            for ep in array(&data["episodes"]) {
                let label = line!(
                    format!("E{}", ep["episode_number"]),
                    ep["title"],
                    ep["air_date"]
                );
                episodes.push(if can_request {
                    folder(
                        label,
                        quality(Some(season), Some(&ep["episode_number"]), false),
                    )
                } else {
                    json!({"label":label,"info":line!(ep["title"],ep["air_date"],ep["overview"])})
                })
            }
            if !episodes.is_empty() {
                rows.push(folder(format!("Season {season}"), episodes))
            }
        }
    }
    let listed = array(&saved).iter().any(|i| same(i, target));
    let rating = array(&ratings)
        .iter()
        .find(|i| same(&i["item"], target))
        .map_or("", |i| text(&i["value"]));
    rows.push(action("Watch trailer", "catalog.trailer", target.clone()));
    rows.push(action(
        if listed {
            "Remove from My List"
        } else {
            "Add to My List"
        },
        "catalog.save",
        add(target.clone(), json!({"value":!listed})),
    ));
    rows.push(folder(
        "Rate this title",
        [
            ("love", "Love it"),
            ("like", "Like"),
            ("dislike", "Dislike"),
            ("hide", "Hide from suggestions"),
            ("clear", "Clear rating"),
        ]
        .into_iter()
        .map(|(value, label)| {
            action(
                current(label, rating == value),
                "catalog.rate",
                add(
                    target.clone(),
                    json!({"value":(value!="clear").then_some(value)}),
                ),
            )
        })
        .collect(),
    ));
    rows.push(follow_actions(target, &following));
    rows.push(link(
        "More like this",
        "catalog.list",
        add(target.clone(), json!({"similar":target["id"]})),
    ));
    if !array(&d["cast"]).is_empty() {
        rows.push(folder(
            "Cast and crew",
            array(&d["cast"])
                .iter()
                .filter(|c| present(&c["id"]))
                .map(|c| {
                    link(
                        line!(
                            c["name"],
                            if present(&c["job"]) {
                                &c["job"]
                            } else {
                                &c["character"]
                            }
                        ),
                        "catalog.person",
                        json!({"id":c["id"],"name":c["name"]}),
                    )
                })
                .collect(),
        ));
    }
    if present(&d["overview"]) {
        let info = [
            display(&d["tagline"]),
            display(&d["overview"]),
            line!(d["language"], d["status"], d["releaseDate"]),
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
        rows.push(json!({"label":"About this title","info":info}))
    }
    Ok(
        json!({"title":d["title"],"header":{"poster":d["poster"],"backdrop":d["backdrop"],
        "caption":line!(metadata(d),d["certification"],present(&d["runtime"]).then(||format!("{} min",display(&d["runtime"])))),
        "eyebrow":join(array(&d["genres"])),"overview":d["overview"]},"rows":rows}),
    )
}

pub(super) fn menu(api: &dyn TvApi, input: &Value) -> Result {
    require(api.adult(), 403, "Catalog unavailable for this profile")?;
    let view = text(&input["view"]);
    match view {
        "catalog.home" => {
            return Ok(json!({"title":"Discover","rows":[
            link("Movies","catalog.kind",json!({"kind":"movie"})),link("TV shows","catalog.kind",json!({"kind":"tv"})),
            prompt("Search movies and TV shows","catalog.search",json!({})),prompt("Find an actor or filmmaker","catalog.people",json!({})),
            link("My List","catalog.saved",json!({})),link("Following","catalog.following",json!({})),
            link("My ratings","catalog.ratings",json!({})),link("Server downloads","catalog.jobs",json!({}))]}))
        }
        "catalog.saved" | "catalog.credits" => {
            let (name, items) = if view == "catalog.credits" {
                (
                    "Filmography",
                    api.get("/catalog/credits", json!({"id":valid_id(&input["id"])?}))?,
                )
            } else {
                ("My List", api.get("/catalog/saved", json!({}))?)
            };
            return Ok(grid(
                name,
                array(&items).iter().take(500).map(row).collect(),
                "",
            ));
        }
        "catalog.ratings" => {
            let signals = api.get("/catalog/ratings", json!({}))?;
            let rows = array(&signals)
                .iter()
                .take(500)
                .map(|s| {
                    let badge = match text(&s["value"]) {
                        "like" => "Liked",
                        "love" => "Loved",
                        "dislike" => "Disliked",
                        "hide" => "Hidden",
                        _ => "",
                    };
                    add(row(&s["item"]), json!({"badge":badge}))
                })
                .collect();
            return Ok(grid("My ratings", rows, ""));
        }
        "catalog.people" => {
            let people = api.get("/catalog/people", json!({"q":trim(&input["text"],100)}))?;
            let rows=array(&people).iter().map(|p|add(link(text(&p["name"]),"catalog.person",json!({"id":p["id"],"name":p["name"]})),
                json!({"poster":p["profile"],"badge":p["department"].as_str().unwrap_or("Person")}))).collect();
            return Ok(grid("People", rows, ""));
        }
        "catalog.person" | "catalog.favorite" => return person(api, input),
        "catalog.search" => return search(api, input),
        "catalog.following" => return following(api),
        "catalog.monitor" => return monitor(api, input),
        "catalog.jobs" => return jobs(api),
        "catalog.decision" => {
            api.post(
                "/catalog/decision",
                json!({"request":short(&input["request"]),"accept":input["accept"]==true}),
            )?;
            return Ok(refresh("Download request updated", false));
        }
        _ => {}
    }
    let kind = text(&input["kind"]);
    let title = match kind {
        "movie" => "Movies",
        "tv" => "TV shows",
        _ => return Err(Error::bad("Choose movies or TV shows")),
    };
    match view {
        "catalog.kind" => return Ok(kind_menu(kind, title)),
        "catalog.feed" => return feed(api, kind, title),
        "catalog.list" => return list(api, input, kind, title),
        _ => {}
    }
    let mut target = entry(input)?;
    match view {
        "catalog.save" => {
            api.post(
                "/catalog/saved",
                add(target, json!({"value":input["value"]==true})),
            )?;
            Ok(refresh("My List updated", true))
        }
        "catalog.rate" => {
            api.post(
                "/catalog/ratings",
                add(target, json!({"value":input["value"]})),
            )?;
            Ok(json!({"back":true,"message":"Rating updated"}))
        }
        "catalog.follow" => {
            let quality = short(&input["quality"]);
            merge(
                &mut target,
                &json!({"action":short(&input["operation"]),"download":input["download"]==true,
                "quality":if quality.is_empty(){"Auto"}else{&quality},"backfill":input["backfill"]==true}),
            );
            for k in ["owner", "revision"] {
                if let Some(v) = input.get(k) {
                    target[k] = v.clone()
                }
            }
            api.post("/catalog/following", json!({"change":target}))?;
            Ok(json!({"back":true,"changed":true,"message":"Following updated"}))
        }
        "catalog.trailer" => {
            let source = api.post("/catalog/trailer", add(target, json!({"progressive":true})))?;
            require(
                !present(&source["audioUrl"]) && text(&source["videoUrl"]).starts_with("/trailer/"),
                404,
                "A compatible trailer is unavailable",
            )?;
            Ok(json!({"trailer":source["videoUrl"]}))
        }
        "catalog.request" => {
            target["fullSeason"] = json!(input["pack"] == true);
            for k in ["season", "episode", "quality"] {
                if let Some(v) = input.get(k) {
                    target[k] = v.clone()
                }
            }
            if input["stream"] == true {
                let request = trim(&input["request"], 80);
                target["request"] = json!(if request.is_empty() {
                    crate::random()
                } else {
                    request
                });
                return Ok(json!({"play":api.post("/catalog/stream",target)?}));
            }
            api.post("/catalog/request", target)?;
            Ok(
                json!({"redirect":page("catalog.jobs",json!({})),"message":"Request sent to server"}),
            )
        }
        "catalog.title" => title_menu(api, input, &target),
        _ => Err(Error::bad("Unknown catalog action")),
    }
}
