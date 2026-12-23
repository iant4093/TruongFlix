//! Select tracks using the client's 1-based IDs, keeping local paths private.
use super::{num, plan::Plan, subtitles, text};
use crate::{check, index, json, require, Result, Value};
use std::{collections::HashMap, path::PathBuf};

const LANGUAGES: &[(&str, &str, &[&str])] = &[
    ("en", "English", &["eng"]),
    ("es", "Spanish", &["spa"]),
    ("fr", "French", &["fre", "fra"]),
    ("de", "German", &["ger", "deu"]),
    ("it", "Italian", &["ita"]),
    ("pt-pt", "Portuguese", &["por", "pt"]),
    ("pt-br", "Portuguese (Brazil)", &["pob"]),
    ("nl", "Dutch", &["dut", "nld"]),
    ("sv", "Swedish", &["swe"]),
    ("no", "Norwegian", &["nor"]),
    ("da", "Danish", &["dan"]),
    ("fi", "Finnish", &["fin"]),
    ("pl", "Polish", &["pol"]),
    ("cs", "Czech", &["cze", "ces"]),
    ("hu", "Hungarian", &["hun"]),
    ("ro", "Romanian", &["rum", "ron"]),
    ("el", "Greek", &["gre", "ell"]),
    ("tr", "Turkish", &["tur"]),
    ("ru", "Russian", &["rus"]),
    ("uk", "Ukrainian", &["ukr"]),
    ("ar", "Arabic", &["ara"]),
    ("he", "Hebrew", &["heb"]),
    ("hi", "Hindi", &["hin"]),
    ("th", "Thai", &["tha"]),
    ("vi", "Vietnamese", &["vie"]),
    ("id", "Indonesian", &["ind"]),
    ("ja", "Japanese", &["jpn"]),
    ("ko", "Korean", &["kor"]),
    ("zh-cn", "Chinese (Simplified)", &["chi", "zho", "zh"]),
    ("zh-tw", "Chinese (Traditional)", &[]),
];

pub(super) fn languages() -> Vec<Value> {
    LANGUAGES
        .iter()
        .map(|(code, name, _)| json!({"code":code,"name":name}))
        .collect()
}
pub(super) fn valid(code: &str) -> bool {
    LANGUAGES.iter().any(|l| l.0 == code)
}
fn language(lang: &str) -> (&str, &str) {
    LANGUAGES
        .iter()
        .find(|(code, _, aliases)| {
            code.eq_ignore_ascii_case(lang) || aliases.iter().any(|s| s.eq_ignore_ascii_case(lang))
        })
        .map(|t| (t.0, t.1))
        .unwrap_or((lang, ""))
}
fn matches(track: &Value, requested: &Value) -> bool {
    let lang = text(&track["lang"]);
    !lang.is_empty()
        && language(lang)
            .0
            .eq_ignore_ascii_case(language(text(requested)).0)
}
fn label(t: &Value) -> String {
    let lang = text(&t["lang"]);
    if !lang.is_empty() && lang != "und" {
        let name = language(lang).1;
        return if name.is_empty() {
            lang.to_uppercase()
        } else {
            name.into()
        };
    }
    t["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Track {}", t["id"]))
}
fn descriptors(tracks: &[Value], selected: &Value) -> Vec<Value> {
    tracks.iter().map(|t|{
        let name=label(t);
        let title=text(&t["title"]);
        let mut parts=Vec::new();
        if !title.is_empty() && name!=title {parts.push(title.to_owned());}
        if t["forced"]==true {parts.push("Forced".to_owned());}
        if t["note"]==true {parts.push("SDH".to_owned());}
        if !t["download"].is_null(){parts.push("Downloaded".to_owned());}
        else if let Some(codec)=t["codec"].as_str(){parts.push(codec.to_uppercase());}
        if num(&t["channels"])>0. {parts.push(format!("{} ch",t["channels"]));}
        json!({"id":t["id"],"label":name,"lang":t["lang"],"detail":parts.join(" · "),"selected":t["id"]==selected["id"]})
    }).collect()
}

pub(super) type Sidecars = HashMap<String, (PathBuf, String)>;
fn sidecar(track: &Value) -> Option<(String, PathBuf, String)> {
    let file = PathBuf::from(track["file"].as_str()?);
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "srt" | "ass" | "ssa" | "vtt") {
        return None;
    }
    let meta = file.symlink_metadata().ok()?;
    if !meta.is_file() || !(1..=subtitles::MAX_BYTES).contains(&meta.len()) {
        return None;
    }
    Some((
        format!("sub-{}.{ext}", track["id"]),
        file,
        index::fingerprint(&meta),
    ))
}
pub(super) struct Tracks {
    audio: Vec<Value>,
    subs: Vec<Value>,
    default: Option<usize>,
    chosen: Option<usize>,
    sub: Option<usize>,
    pub style: Value,
    pub scope: Option<String>,
}
impl Tracks {
    pub fn choose(
        f: &Value,
        source: &Value,
        prefs: &Value,
        input: &Value,
        download: bool,
        saved: Vec<Value>,
    ) -> Result<Self> {
        let media = &source["info"]["info"];
        let audio = media["audio"].as_array().cloned().unwrap_or_default();
        let default = audio
            .iter()
            .position(|a| a["default"] == true)
            .or_else(|| audio.iter().position(|a| a["selected"] == true))
            .or_else(|| (!audio.is_empty()).then_some(0));
        let scope = (source["extra"] != true).then(|| {
            if f["type"] == "movie" {
                "movies".to_owned()
            } else {
                text(&f["key"]).to_owned()
            }
        });
        let pref = scope
            .as_ref()
            .map(|k| &prefs["languages"][k])
            .unwrap_or(&Value::Null);
        let mut subs = media["subs"].as_array().cloned().unwrap_or_default();
        let external = source["subs"].as_array().into_iter().flatten().cloned();
        for mut track in external {
            track["id"] = json!(subs.len() + 1);
            subs.push(track);
        }
        // Saved captions are newest-first and shared by all viewers. Indexing
        // them by menu position could switch an existing viewer to another
        // language after a download or eviction. Keep the file's regular
        // track numbers, then address downloads by their persistent IDs.
        let regular = subs.len() as i64;
        for mut track in saved {
            let download = crate::id(&track["download"]);
            if !(1..=i32::MAX as i64 - regular).contains(&download) {
                continue;
            }
            track["id"] = json!(regular + download);
            subs.push(track);
        }
        let chosen = if num(&input["aid"]) > 0. {
            let n = audio.iter().position(|t| t["id"] == input["aid"]);
            require(n.is_some(), 404, "Audio track unavailable.")?;
            n
        } else if download {
            default
        } else {
            audio
                .iter()
                .position(|a| matches(a, &pref["audio"]))
                .or(default)
        };
        let requested = if num(&input["subtitleId"]) != 0. {
            let n = subs
                .iter()
                .position(|t| t["download"] == input["subtitleId"]);
            require(n.is_some(), 404, "Subtitle unavailable.")?;
            n
        } else {
            None
        };
        let saved = subs.iter().position(|s| s["saved"] == true);
        let sub = if download {
            saved
                .or_else(|| {
                    subs.iter().position(|s| {
                        s["forced"] == true && (s["default"] == true || s["selected"] == true)
                    })
                })
                .or_else(|| subs.iter().position(|s| s["forced"] == true))
        } else if !input["sid"].is_null() {
            subs.iter().position(|t| t["id"] == input["sid"])
        } else if requested.is_some()
            || (pref["sub"] == "off" && scope.as_deref() != Some("movies"))
        {
            requested
        } else {
            subs.iter()
                .position(|s| matches(s, &pref["sub"]))
                .or(saved)
                .or_else(|| {
                    subs.iter()
                        .position(|s| s["forced"] == true || s["default"] == true)
                })
                .or_else(|| subs.iter().position(|s| s["selected"] == true))
        };
        require(
            num(&input["sid"]) <= 0. || sub.is_some(),
            404,
            "Subtitle unavailable.",
        )?;
        let style = if !input["subStyle"].is_null() {
            let style = &input["subStyle"];
            check(
                style.as_object().is_some_and(|o| o.len() == 2)
                    && serde_json::from_value::<crate::models::RemoteSubStyle>(style.clone())
                        .is_ok(),
            )?;
            style.clone()
        } else if !prefs["subStyle"].is_null() {
            prefs["subStyle"].clone()
        } else {
            json!({"size":"medium","background":"none"})
        };
        Ok(Self {
            audio,
            subs,
            default,
            chosen,
            sub,
            style,
            scope,
        })
    }
    pub fn audio(&self) -> &Value {
        self.chosen.map(|i| &self.audio[i]).unwrap_or(&Value::Null)
    }
    pub fn default_audio(&self) -> &Value {
        self.default.map(|i| &self.audio[i]).unwrap_or(&Value::Null)
    }
    pub fn subtitle(&self) -> &Value {
        self.sub.map(|i| &self.subs[i]).unwrap_or(&Value::Null)
    }
    pub fn native_subtitle(&self) -> bool {
        let sub = self.subtitle();
        sub["canAttach"] != false && (sub["file"].is_null() || sidecar(sub).is_some())
    }
    pub fn audio_tracks(&self) -> Vec<Value> {
        descriptors(&self.audio, self.audio())
    }
    pub fn sub_tracks(&self, native: bool, token: &str) -> (Vec<Value>, Sidecars) {
        let mut tracks = descriptors(&self.subs, self.subtitle());
        let mut sidecars = HashMap::new();
        if native {
            // Reserve one of the desktop bridge's 16 grants for a chosen
            // sidecar, without changing the order or IDs in the track menu.
            let others = (0..self.subs.len()).filter(|&i| self.sub != Some(i));
            for i in self.sub.into_iter().chain(others) {
                if sidecars.len() >= 16 {
                    break;
                }
                let (sub, public) = (&self.subs[i], &mut tracks[i]);
                let Some((key, file, fingerprint)) = sidecar(sub) else {
                    continue;
                };
                public["url"] = json!(format!("/stream/{token}/{key}"));
                sidecars.insert(key, (file, fingerprint));
            }
        }
        (tracks, sidecars)
    }
}

fn audio_info(a: &Value) -> String {
    let profile = text(&a["profile"]).to_uppercase();
    let title = text(&a["title"]);
    let codec = text(&a["codec"]);
    let mut name = match codec {
        "truehd" => "TrueHD".into(),
        "eac3" => "Dolby Digital+".into(),
        "ac3" => "Dolby Digital".into(),
        "opus" => "Opus".into(),
        _ => codec.to_uppercase(),
    };
    let atmos = title.to_uppercase().contains("ATMOS");
    if atmos || profile.contains("ATMOS") {
        name.push_str(" Atmos");
    } else if profile.contains("DTS-HD MA") {
        name = "DTS-HD MA".into();
    } else if profile.contains("DTS:X") {
        name = "DTS:X".into();
    }
    let channels = match a["channels"].as_u64().unwrap_or_default() {
        0 => String::new(),
        1 => "Mono".into(),
        2 => "Stereo".into(),
        8.. => "7.1".into(),
        6.. => "5.1".into(),
        n => format!("{n}ch"),
    };
    [
        text(&a["lang"]).to_uppercase(),
        name,
        channels,
        if atmos { String::new() } else { title.into() },
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join(" · ")
}
pub(super) fn details(source: &Value, plan: &Plan, reason: &str) -> Value {
    let tech = &source["info"]["tech"];
    let info = &source["info"]["info"];
    let video = if info.is_null() || !info["error"].is_null() {
        [text(&tech["resolution"]), text(&tech["video_codec"])]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" · ")
    } else {
        let codec = match text(&info["video_codec"]) {
            "h264" => "H.264",
            "hevc" => "HEVC",
            "av1" => "AV1",
            "vp9" => "VP9",
            "mpeg2video" => "MPEG-2",
            "vc1" => "VC-1",
            "" => "Unknown",
            other => other,
        };
        let profile = text(&info["video_profile"]);
        let hdr = if !info["dv_profile"].is_null() {
            format!("Dolby Vision (profile {})", info["dv_profile"])
        } else {
            match text(&info["gamma"]) {
                "pq" => "HDR10",
                "hlg" => "HLG",
                _ => "SDR",
            }
            .into()
        };
        format!(
            "{}×{} · {}{}{} · {hdr}",
            info["width"],
            info["height"],
            codec,
            if profile.is_empty() { "" } else { " " },
            profile
        )
    };
    let size = info["size"]
        .as_f64()
        .unwrap_or_else(|| num(&source["bytes"]));
    let duration = num(&info["duration"]);
    let rate = if size > 0. && duration > 0. {
        format!("{:.1} Mbps average", 8. * size / duration / 1e6)
    } else {
        String::new()
    };
    let audio = info["audio"]
        .as_array()
        .into_iter()
        .flatten()
        .map(audio_info)
        .collect::<Vec<_>>()
        .join(" / ");
    let subs = info["subs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| {
            ["lang", "title", "codec"]
                .iter()
                .find_map(|k| s[k].as_str().filter(|v| !v.is_empty()))
        })
        .collect::<Vec<_>>()
        .join(", ");
    json!({
        "Playback":plan.method(false),"Reason":reason,"Video":video,"Source bitrate":rate,
        "Audio":if audio.is_empty(){text(&tech["audio_codec"])}else{&audio},"Subtitles":subs,
        "Selected audio":if plan.audio.is_null(){"Default".into()}else{label(&plan.audio)},
        "Selected subtitles":if plan.sub.is_null(){"Off".into()}else{label(&plan.sub)}
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selected_sidecars_have_priority_without_changing_the_track_menu() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut subs = vec![];
        for i in 1..=21 {
            let file = dir.path().join(format!("title.{i}.srt"));
            std::fs::write(&file, b"1\n00:00:03,000 --> 00:00:06,000\nCaption\n")?;
            subs.push(json!({"file":file}));
        }
        subs.push(json!({"file":dir.path().join("title.sub")}));
        let f = json!({"type":"movie","subs":subs});
        let select = |sid| Tracks::choose(&f, &f, &Value::Null, &json!({"sid":sid}), false, vec![]);
        let selected = select(21)?;
        assert!(selected.native_subtitle());
        let (labels, assets) = selected.sub_tracks(true, "test");
        assert_eq!(labels[0]["id"], 1);
        assert_eq!(labels[20]["url"], "/stream/test/sub-21.srt");
        assert_eq!(assets.len(), 16);
        assert!(assets.contains_key("sub-21.srt"));
        assert!(!select(22)?.native_subtitle());
        assert!(select(0)?.native_subtitle());
        Ok(())
    }

    #[test]
    fn preferences_sidecars_and_downloaded_tracks_share_one_numbering_scheme() {
        let file = json!({
            "key":"show","type":"episode","subs":[{"lang":"deu","file":"/private/name.de.srt"}],
            "info":{"info":{"audio":[{"id":1,"lang":"eng"},{"id":2,"lang":"fra","default":true}],
            "subs":[{"id":1,"lang":"jpn","forced":true}]}}
        });
        let prefs = json!({"languages":{"show":{"audio":"en","sub":"de"}}});
        let choose = |input: Value, download: bool| {
            Tracks::choose(
                &file,
                &file,
                &prefs,
                &input,
                download,
                vec![json!({"download":45,"lang":"por","file":"/private/saved.srt"})],
            )
        };
        let normal = choose(json!({}), false).unwrap();
        assert_eq!(normal.audio()["id"], 1);
        assert_eq!(normal.default_audio()["id"], 2);
        assert_eq!(normal.subtitle()["id"], 2);
        let selected = choose(json!({"subtitleId":45}), false).unwrap();
        assert_eq!(selected.subtitle()["id"], 2 + 45);
        let (labels, sidecars) = selected.sub_tracks(false, "token");
        assert!(sidecars.is_empty());
        assert_eq!(labels[2]["label"], "Portuguese");
        assert_eq!(labels[2]["detail"], "Downloaded");
        assert_eq!(labels[2]["selected"], true);
        assert!(!json!(labels).to_string().contains("/private/"));
        assert!(choose(json!({"sid":0}), false)
            .unwrap()
            .subtitle()
            .is_null());
        let offline = choose(json!({}), true).unwrap();
        assert_eq!(offline.audio()["id"], 2);
        assert_eq!(offline.subtitle()["id"], 1);
        for request in [json!({"aid":3}), json!({"sid":4}), json!({"subtitleId":46})] {
            assert_eq!(choose(request, false).err().unwrap().status, 404);
        }
        assert_eq!(
            choose(
                json!({"subStyle":{"size":"large","background":"none","path":"/private/"}}),
                false
            )
            .err()
            .unwrap()
            .status,
            400
        );
    }

    #[test]
    fn saved_subtitle_ids_survive_new_downloads_and_never_select_an_evicted_track() {
        let file = json!({"type":"movie","subs":[{"file":"sidecar.srt"}]});
        let saved = |downloads: &[u32], input: Value| {
            let tracks = downloads.iter().map(|id| json!({"download":id})).collect();
            Tracks::choose(&file, &file, &Value::Null, &input, false, tracks)
        };
        let original = saved(&[10, 5], json!({"subtitleId":10})).unwrap();
        let sid = &original.subtitle()["id"];
        let newer = saved(&[11, 10], json!({"sid":sid})).unwrap();
        assert_eq!(newer.subtitle()["download"], 10);
        let (menu, _) = newer.sub_tracks(false, "");
        assert_eq!(menu[1]["selected"], false);
        assert_eq!(menu[2]["id"], *sid);
        assert_eq!(menu[2]["selected"], true);
        let off = saved(&[11, 10], json!({"sid":0,"subtitleId":10})).unwrap();
        assert!(off.subtitle().is_null());
        let missing = saved(&[30, 22], json!({"sid":sid})).err().unwrap();
        assert_eq!(missing.status, 404);
    }
}
