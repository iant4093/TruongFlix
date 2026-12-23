//! FFprobe output is normalized to the same media_info payload used in
//! existing databases. Missing tools leave direct playback available.
use super::current_file;
use crate::{intros, json, playback::process::capture_until, Result, Value};
use std::{process::Command, time::Duration};

fn num(v: &Value) -> f64 {
    v.as_f64()
        .or_else(|| v.as_str()?.parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .unwrap_or(0.)
}

fn tracks(streams: &[Value]) -> Vec<Value> {
    streams
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let mut track = json!({
                "id":i+1,"default":s["disposition"]["default"]==1,
                "forced":s["disposition"]["forced"]==1,
                "note":s["disposition"]["hearing_impaired"]==1,
                "title":s["tags"]["title"].as_str().map(|s|s.chars().take(200).collect::<String>()),
                "codec":s["codec_name"], "lang":s["tags"]["language"],
            });
            for field in ["profile", "channels"] {
                if !s[field].is_null() {
                    track[field] = s[field].clone();
                }
            }
            track
        })
        .collect()
}

pub fn tech(info: &Value) -> Value {
    let (w, h) = (num(&info["width"]), num(&info["height"]));
    let resolution = if w == 0. || h == 0. {
        Value::Null
    } else if w >= 3200. || h >= 1900. {
        json!("4K")
    } else if w >= 1800. || h >= 1000. {
        json!("HD")
    } else if w >= 1200. || h >= 700. {
        json!("720p")
    } else {
        json!("SD")
    };
    let code = info["video_codec"].as_str().unwrap_or("");
    let format = match code {
        "h264" => "H.264",
        "mpeg2video" => "MPEG-2",
        "vc1" => "VC-1",
        _ => code,
    };
    let hdr = if !info["dv_profile"].is_null() {
        json!("Dolby Vision")
    } else {
        match info["gamma"].as_str() {
            Some("pq") => json!("HDR10"),
            Some("hlg") => json!("HLG"),
            _ => Value::Null,
        }
    };
    let tracks = info["audio"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut sound = vec![];
    if let Some(t) = tracks
        .iter()
        .find(|t| t["default"] == true)
        .or_else(|| tracks.first())
    {
        let name = format!("{} {}", t["profile"], t["title"]).to_lowercase();
        let codec = t["codec"].as_str().unwrap_or("");
        if name.contains("atmos") {
            sound.push("Atmos")
        } else if matches!(codec, "truehd" | "flac")
            || codec.starts_with("pcm")
            || name.contains("dts-hd ma")
            || name.contains("dts:x")
        {
            sound.push("Lossless Audio")
        }
        match t["channels"].as_u64() {
            Some(8..) => sound.push("7.1"),
            Some(6..) => sound.push("5.1"),
            _ => {}
        }
    }
    json!({"resolution":resolution,"video_codec":format.to_uppercase(),"hdr_format":hdr,"audio_codec":(!sound.is_empty()).then(||sound.join(", "))})
}

fn normalized(data: &Value, is_music: bool) -> Value {
    let format = &data["format"];
    let duration = num(&format["duration"]);
    let streams = data["streams"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let filter = |kind: &str| {
        streams
            .iter()
            .filter(|s| s["codec_type"] == kind)
            .cloned()
            .collect::<Vec<_>>()
    };
    let audio = filter("audio");
    if is_music {
        let Some(main) = audio.first() else {
            return Value::Null;
        };
        let mut tags = json!({});
        if let Some(map) = format["tags"].as_object() {
            for (key, v) in map {
                let k = key.to_lowercase();
                let max = if k.contains("lyrics") { 128000 } else { 500 };
                if let Some(text) = v.as_str() {
                    tags[&k] = json!(text.chars().take(max).collect::<String>())
                }
            }
        }
        let bitrate = main.get("bit_rate").unwrap_or(&format["bit_rate"]);
        return json!({"duration":duration,"codec":main["codec_name"],"rate":num(&main["sample_rate"]),
            "depth":num(&main["bits_per_raw_sample"]),"bitrate":num(bitrate),"tags":tags,
            "cover":streams.iter().any(|s|s["disposition"]["attached_pic"]==1)});
    }
    let Some(main) = streams
        .iter()
        .find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"] != 1)
    else {
        return Value::Null;
    };
    let chapters = data["chapters"]
        .as_array()
        .into_iter()
        .flatten()
        .take(2000)
        .enumerate()
        .map(|(i, ch)| {
            let title = ch["tags"]["title"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(300).collect::<String>())
                .unwrap_or_else(|| format!("Chapter {}", i + 1));
            json!({"time":num(&ch["start_time"]),"title":title})
        })
        .collect::<Vec<_>>();
    let audio = tracks(&audio);
    let subs = tracks(&filter("subtitle"));
    let mut info = json!({"duration":duration,"width":main["width"],"height":main["height"],
        "video_codec":main["codec_name"],"video_profile":main["profile"],
        "audio":audio,"subs":subs,"chapters":chapters});
    if let Some(gamma) = match main["color_transfer"].as_str() {
        Some("smpte2084") => Some("pq"),
        Some("arib-std-b67") => Some("hlg"),
        _ => None,
    } {
        info["gamma"] = json!(gamma);
    }
    if let Some(dv) = main["side_data_list"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|s| s.get("dv_profile"))
    {
        info["dv_profile"] = dv.clone();
    }
    let badges = tech(&info);
    let mut sound: Vec<String> = badges["audio_codec"]
        .as_str()
        .into_iter()
        .flat_map(|s| s.split(", "))
        .map(str::to_owned)
        .collect();
    let mut languages = Vec::new();
    let mut subtitles = Vec::new();
    for a in &audio {
        if let Some(s) = a["codec"].as_str() {
            let s = s.to_uppercase();
            if !sound.contains(&s) {
                sound.push(s)
            }
        }
        if let Some(lang) = a["lang"].as_str() {
            if !languages.contains(&lang) {
                languages.push(lang)
            }
        }
    }
    for s in &subs {
        if s["forced"] == true {
            continue;
        }
        let lang = s["lang"].as_str().unwrap_or("und");
        if !subtitles.contains(&lang) {
            subtitles.push(lang)
        }
    }
    json!({"duration":duration,"fps":main["avg_frame_rate"],"info":info,"tech":badges,"segments":intros::chapters(&info),
           "width":main["width"],"resolution":badges["resolution"],"video":badges["video_codec"],
           "hdr":badges["hdr_format"],"sound":sound,"audio":languages,"subtitles":subtitles})
}

pub fn probe(file: &Value) -> Result<Value> {
    probe_until(file, || false)
}

pub(super) fn probe_until(file: &Value, cancelled: impl Fn() -> bool) -> Result<Value> {
    let full = file["full"].as_str().unwrap_or("");
    if !current_file(full, file["fingerprint"].as_str()) || cancelled() {
        return Ok(Value::Null);
    }
    let music = file["type"] == "track";
    let mut fields=concat!(
        "format=duration,bit_rate:",
        "stream=codec_type,codec_name,width,height,avg_frame_rate,color_transfer,channels,profile,sample_rate,bits_per_raw_sample,bit_rate:",
        "stream_disposition=attached_pic,default,forced,hearing_impaired:",
        "stream_tags=language,title:stream_side_data=dv_profile:chapter=start_time:chapter_tags=title"
    ).to_owned();
    if music {
        fields.push_str(":format_tags=title,artist,album_artist,album,track,disc,genre,date,year,lyrics,syncedlyrics")
    }
    let mut cmd = Command::new("ffprobe");
    cmd.args(["-v", "error", "-protocol_whitelist", "file"]);
    if file["importing"] == true {
        cmd.args([
            "-format_whitelist",
            "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,flac,ogg",
        ]);
    }
    cmd.args(["-show_entries", &fields, "-of", "json", full]);
    let out = capture_until(
        &mut cmd,
        Duration::from_secs(12),
        2 * 1024 * 1024,
        cancelled,
    )?;
    Ok(normalized(&serde_json::from_slice(&out)?, music))
}
