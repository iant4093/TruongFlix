use super::*;
pub(super) fn menu(api: &dyn TvApi, input: &Value) -> Result {
    require(
        !api.standalone(),
        404,
        "Connect to a desktop to control playback",
    )?;
    let view = text(&input["view"]);
    if matches!(view, "pc.play" | "pc.control") {
        require(
            matches!(text(&input["type"]), "movie" | "episode"),
            400,
            "Unknown title",
        )?;
        let target = json!({"id":valid_id(&input["id"])?,"type":input["type"]});
        if view == "pc.play" {
            api.post("/remote/play", target)?;
            return Ok(json!({"redirect":{"view":"pc.state"}}));
        }
        let mut command = json!({"action":input["action"],"expect":target});
        if let Some(value) = input.get("value") {
            command["value"] = value.clone()
        }
        api.post("/remote/command", command)?;
        return Ok(refresh("Sent to computer", false));
    }
    require(view == "pc.state", 400, "Unknown playback option")?;
    let s = api.get("/remote/state", json!({}))?;
    let pc = s["pc"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("Computer");
    let update = json!({"label":"Refresh","command":"refresh"});
    if s["active"] != true || s["type"] == "live" {
        return Ok(
            json!({"title":pc,"rows":[update],"hint":"Choose Play on computer from a movie or episode."}),
        );
    }
    let send = |label: &str, name: &str, value: Value| {
        let mut args = json!({"type":s["type"],"id":s["id"],"action":name});
        if !value.is_null() {
            args["value"] = value
        }
        action(label, "pc.control", args)
    };
    let paused = s["paused"] == true;
    let can = &s["can"];
    let mut rows = vec![if paused {
        send("Play", "play", Value::Null)
    } else {
        send("Pause", "pause", Value::Null)
    }];
    if can["skip"] == true {
        rows.extend([
            send("Back 10 seconds", "skip", json!(-10)),
            send("Forward 30 seconds", "skip", json!(30)),
        ])
    }
    if can["next"] == true {
        rows.push(send(&line!("Next", s["next"]), "next", Value::Null))
    }
    if can["volume"] == true {
        let v = s["volume"].as_f64().unwrap_or(50.);
        rows.push(folder(
            line!("Volume", format!("{v}%")),
            vec![
                send("Louder", "volume", json!(v + 5.)),
                send("Quieter", "volume", json!(v - 5.)),
                send(
                    if s["muted"] == true { "Unmute" } else { "Mute" },
                    "mute",
                    json!(s["muted"] != true),
                ),
            ],
        ));
    }
    if can["tracks"] == true {
        for (key, label, mode) in [
            ("audioTracks", "Audio", "audio"),
            ("subTracks", "Subtitles", "subtitle"),
        ] {
            if array(&s[key]).is_empty() {
                continue;
            }
            let mut opts = if mode == "subtitle" {
                vec![send("Off", mode, json!(0))]
            } else {
                vec![]
            };
            for t in array(&s[key]) {
                opts.push(send(
                    &current(line!(t["label"], t["detail"]), t["selected"] == true),
                    mode,
                    t["id"].clone(),
                ));
            }
            rows.push(folder(label, opts));
        }
    }
    if can["fullscreen"] == true {
        rows.push(send(
            if s["fullscreen"] == true {
                "Exit full screen"
            } else {
                "Full screen"
            },
            "fullscreen",
            Value::Null,
        ))
    }
    rows.extend([send("Stop", "stop", Value::Null), update]);
    Ok(
        json!({"title":s["title"].as_str().filter(|s|!s.is_empty()).unwrap_or(pc),"rows":rows,
        "hint":s["prompt"].as_str().filter(|s|!s.is_empty()).unwrap_or("✱   Refresh"),
        "header":{"eyebrow":format!("PLAYING ON {}",pc.to_uppercase()),"poster":s["poster"],"backdrop":s["art"],
        "caption":line!(s["subtitle"],if paused{"Paused"}else{"Playing"},format!("{} min",(num(&s["time"])/60.).floor()))}}),
    )
}
