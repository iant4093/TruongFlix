//! Adapt the desktop's mpv probe to the same track and quality selector used
//! for standalone FFmpeg. File paths and the actual mpv commands stay local.
use super::{
    num,
    plan::{self, Format},
    text,
    tracks::Tracks,
};
use crate::{check, id, json, Result, Value};

/// Media scans record tracks in container order. A fresh mpv probe also
/// includes sidecars and carries the IDs the encoder must actually use.
fn track_list(input: &Value, key: &str) -> Vec<Value> {
    let scanned = input["media"][key].as_array();
    let probed = input["probe"][key].as_array();
    let mut tracks = probed.or(scanned).cloned().unwrap_or_default();
    tracks.retain(Value::is_object);
    for (index, t) in tracks.iter_mut().enumerate() {
        if id(&t["id"]) <= 0 {
            t["id"] = json!(index + 1);
        }
        // A decoder may know the language but not the original audio codec.
        if key == "audio" {
            if let Some(source) = scanned.and_then(|s| s.get((id(&t["id"]) - 1) as usize)) {
                for k in ["codec", "channels", "lang", "default"] {
                    if t[k].is_null() {
                        t[k] = source[k].clone();
                    }
                }
            }
        }
    }
    tracks
}

pub fn video_plan(input: &Value) -> Result {
    let client = text(&input["client"]);
    let cast = matches!(client, "chromecast" | "dlna" | "dlna-compat");
    let download = client == "download";
    check(cast || download || client == "browser")?;
    let mut media = input["media"].clone();
    if !media.is_object() {
        media = json!({});
    }
    let mut subs = if cast {
        vec![]
    } else {
        track_list(input, "subs")
    };
    let saved = &input["saved"];
    if saved.is_object() {
        if let Some(sub) = subs.iter_mut().find(|s| s["id"] == saved["id"]) {
            sub["saved"] = json!(true);
        } else {
            subs.push(
                json!({"id":saved["id"],"lang":saved["lang"],"canAttach":saved["canAttach"],
                "saved":true,"download":saved["id"]}),
            );
        }
    }
    // A stale scan must not bypass tone mapping when the actual frame is HDR.
    if matches!(text(&input["probe"]["colour"]), "hdr" | "dolbyvision") {
        media["gamma"] = json!("pq");
    }
    let audio = track_list(input, "audio");
    // Preserve the distinction between a known video-only source and missing
    // sound metadata. Only the former can play directly without an audio codec.
    if input["media"]["audio"].is_array() || !audio.is_empty() {
        media["audio"] = json!(audio);
    }
    media["subs"] = json!(subs);
    let scope = if input["movie"] == true {
        "movies"
    } else {
        "series"
    };
    let mut prefs = json!({});
    prefs["languages"][scope] = input["language"].clone();
    let source = json!({
        "type": if scope == "movies" {"movie"} else {"episode"},
        "key":scope, "full":format!("video.{}",text(&input["extension"])),
        "extra":input["extra"],"partial":input["partial"],"bytes":input["bytes"],
        "duration":input["duration"],
        "info":{"info":media,"tech":{"hdr_format":input["hdr"]}}
    });
    let tracks = Tracks::choose(&source, &source, &prefs, input, download, vec![])?;
    let s = plan::select(
        &source,
        &tracks,
        input,
        &prefs,
        download,
        input["alternate"] != true,
    );
    let p = &s.plan;
    let direct = match client {
        "dlna" => true,
        "dlna-compat" => false,
        // Chromecast uses the legacy format set, with no browser capability
        // negotiation. DLNA's compatibility retry always requires MPEG-TS.
        "chromecast" => {
            !p.tone_map
                && num(&media["dv_profile"]) == 0.
                && s.video_format.as_deref().is_some_and(|fmt| {
                    let mut parts = fmt.split(':');
                    matches!(parts.next(), Some("mp4" | "webm"))
                        && matches!(parts.next(), Some("h264" | "vp9" | "av1"))
                        && matches!(parts.next(), None | Some("aac" | "mp3" | "opus" | "vorbis"))
                        && parts.next().is_none()
                })
        }
        _ => p.format == Format::Direct,
    };
    let mut options = json!({"format":"direct","width":0,"height":0,"tone_map":false,
        "aid":null,"sid":null,"sub_style":[]});
    if !direct {
        let format = if download {
            "mp4"
        } else if client == "dlna-compat" {
            "ts"
        } else {
            "hls"
        };
        options["format"] = json!(format);
        options["tone_map"] = json!(p.tone_map);
        if media["dv_profile"] == 5 {
            options["reshape_dv"] = json!(true);
        }
        if cast {
            let (w, h) = plan::cast_size(&media);
            options["width"] = json!(w);
            options["height"] = json!(h);
        } else {
            options["width"] = json!(p.width);
            options["height"] = json!(p.height);
            options["bitrate"] = json!(p.bitrate);
            options["maxrate"] = json!(p.bitrate * 3 / 2);
            if !download {
                options["aid"] = p.audio["id"].clone();
            }
            options["sid"] = p.sub["id"].clone();
            if let Some(mode) = p.remux {
                options["remux"] = json!(mode);
            }
            if p.no_b_frames || p.speed != 1. {
                options["no_b_frames"] = json!(true);
            }
            if p.speed != 1. {
                options["hls_speed"] = json!(p.speed);
            }
            if p.audio_delay != 0. {
                options["audio_delay"] = json!(p.audio_delay);
            }
            if p.sub_delay != 0. {
                options["sub_delay"] = json!(p.sub_delay);
            }
        }
    }
    let estimate = if direct {
        input["bytes"].clone()
    } else {
        plan::estimate(p.bitrate, num(&input["duration"]))
    };
    Ok(
        json!({"options":options, "quality":s.quality,"choices":s.choices,"default":s.default,"native":s.native,
        "method":p.method(download),"reason":s.reason,"videoFormat":s.video_format,"estimate":estimate,
        "nextId":crate::episodes::initial(&input["current"]),
        "aid":p.audio["id"],"sid":id(&p.sub["id"]),"subStyle":tracks.style,
        "audioTracks":tracks.audio_tracks(),"subTracks":tracks.sub_tracks(false,"").0,
        "audioDelay":p.audio_delay,"subDelay":p.sub_delay,"renderedSpeed":p.speed}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_and_index_apply_the_same_language_quality_and_timing_rules() -> Result<()> {
        let media = json!({
            "video_codec":"h264","width":1920,"height":1080,
            "audio":[{"id":1,"lang":"eng","codec":"aac","default":true},{"id":2,"lang":"fra","codec":"ac3"}],
            "subs":[{"id":1,"lang":"jpn","forced":true},{"id":2,"lang":"ger","default":true}]
        });
        let source =
            json!({"full":"title.mkv","type":"episode","key":"episode","info":{"info":media}});
        for (language, input) in [
            (json!({"audio":"en","sub":"off"}), json!({})),
            (json!({"audio":"fre","sub":"deu"}), json!({})),
            (json!({"audio":"fr","sub":"off"}), json!({})),
            (
                json!({"audio":"fr","sub":"off"}),
                json!({"aid":1,"sid":2,"subDelay":18,"quality":{"res":"720","level":"medium"}}),
            ),
            (json!({}), json!({"audioDelay":-30,"serverSpeed":1.25})),
            (json!({}), json!({"native":true})),
            (json!({}), json!({"native":true,"forceConversion":true})),
        ] {
            let prefs = json!({"languages":{"episode":language}});
            let t = Tracks::choose(&source, &source, &prefs, &input, false, vec![])?;
            let indexed = plan::select(&source, &t, &input, &prefs, false, true);
            let mut args = input;
            args["client"] = json!("browser");
            args["extension"] = json!("mkv");
            args["media"] = media.clone();
            args["language"] = language;
            args["probe"] = json!({"audio":media["audio"],"subs":media["subs"]});
            let desktop = video_plan(&args)?;
            assert_eq!(desktop["aid"], indexed.plan.audio["id"]);
            assert_eq!(desktop["sid"], id(&indexed.plan.sub["id"]));
            assert_eq!(desktop["quality"], indexed.quality);
            assert_eq!(desktop["choices"], indexed.choices);
            assert_eq!(desktop["native"], indexed.native);
            assert_eq!(desktop["method"], indexed.plan.method(false));
            assert_eq!(desktop["options"]["remux"], json!(indexed.plan.remux));
            assert_eq!(desktop["subDelay"], indexed.plan.sub_delay);
            assert_eq!(desktop["audioDelay"], indexed.plan.audio_delay);
        }
        Ok(())
    }

    #[test]
    fn explicit_tracks_and_saved_files_survive_mpv_numbering_and_language_defaults() -> Result<()> {
        let mut input = json!({"client":"browser","extension":"mkv",
            "media":{"video_codec":"h264","audio":[{"codec":"aac"},{"codec":"ac3"}]},
            "probe":{"audio":[{"id":1,"lang":"ENG"},{"id":2,"lang":"fra"}],"subs":[
                {"id":8,"lang":"eng","selected":true},
                {"id":15,"lang":"es","default":true},
                {"id":21,"lang":"fre","forced":true}
            ]}, "language":{"audio":"fr","sub":"fra"}});
        let language = video_plan(&input)?;
        assert_eq!(language["aid"], 2);
        assert_eq!(language["sid"], 21);
        input["language"] = json!({});
        assert_eq!(video_plan(&input)?["sid"], 15);
        input["saved"] = json!({"id":2147483647});
        assert_eq!(video_plan(&input)?["sid"], 2147483647);
        input["language"] = json!({"sub":"off"});
        assert_eq!(video_plan(&input)?["sid"], 0);
        input["sid"] = json!(8);
        assert_eq!(video_plan(&input)?["sid"], 8);
        input["sid"] = Value::Null;
        input["client"] = json!("download");
        assert_eq!(video_plan(&input)?["sid"], 2147483647);
        input["saved"] = Value::Null;
        assert_eq!(video_plan(&input)?["sid"], 21);
        Ok(())
    }
}
