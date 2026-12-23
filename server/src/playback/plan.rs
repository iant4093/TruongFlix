//! Match the desktop and browser quality picker. The original file, copying
//! compatible streams into HLS, and converting at full size are distinct.
use super::{num, text, tracks::Tracks};
use crate::{json, Value};
use std::path::Path;

const HLS_FORMAT: &str = "mp4:h264:aac";
pub(crate) const AUDIO_KBPS: u32 = 192;
const STEPS: [(u32, [u32; 3]); 4] = [
    (2160, [12000, 20000, 35000]),
    (1080, [4000, 6000, 10000]),
    (720, [2000, 3000, 5000]),
    (480, [800, 1200, 2000]),
];
const LEVELS: [&str; 3] = ["low", "medium", "high"];

#[cfg(test)]
pub(crate) fn bitrates() -> Value {
    let mut result = json!({});
    for (step, rates) in STEPS {
        for (index, level) in LEVELS.iter().enumerate() {
            result[step.to_string()][*level] = json!(rates[index]);
        }
    }
    result
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Format {
    Direct,
    Hls,
    Mp4,
}

#[derive(Clone)]
pub(super) struct Plan {
    pub format: Format,
    pub remux: Option<&'static str>,
    pub width: u32,
    pub height: u32,
    pub bitrate: u32,
    pub tone_map: bool,
    pub no_b_frames: bool,
    pub audio_preroll: bool,
    pub audio: Value,
    pub sub: Value,
    pub style: Value,
    pub speed: f64,
    pub audio_delay: f64,
    pub sub_delay: f64,
}

impl Plan {
    pub fn method(&self, download: bool) -> &'static str {
        match (self.format, self.remux) {
            (Format::Direct, _) if download => "Original file",
            (Format::Direct, _) => "Direct play",
            (Format::Mp4, _) => "Converted MP4",
            (Format::Hls, Some("copy")) => "Remux · HLS",
            (Format::Hls, Some(_)) => "Audio conversion · HLS",
            (Format::Hls, None) => "Converted · HLS",
        }
    }

    pub fn optimized(source: &Value, height: i64) -> Self {
        let media = &source["info"]["info"];
        let quality = quality(&json!({"res":height.to_string()}), media, ORIGINAL);
        let (width, height) = size(media, quality);
        Self {
            format: Format::Mp4,
            width,
            height,
            bitrate: bitrate(media, quality),
            remux: None,
            tone_map: hdr(&source["info"]),
            no_b_frames: false,
            audio_preroll: false,
            audio: Value::Null,
            sub: Value::Null,
            style: Value::Null,
            speed: 1.,
            audio_delay: 0.,
            sub_delay: 0.,
        }
    }
}

pub(super) struct Selection {
    pub plan: Plan,
    pub quality: Value,
    pub choices: Value,
    pub default: Value,
    pub native: bool,
    pub supports_hls: bool,
    pub reason: &'static str,
    pub video_format: Option<String>,
}

#[derive(Clone, Copy)]
struct Quality {
    // Index into STEPS. None means original quality.
    step: Option<usize>,
    level: usize,
}
const ORIGINAL: Quality = Quality {
    step: None,
    level: 2,
};

impl Quality {
    fn json(self) -> Value {
        let res = self
            .step
            .map(|i| STEPS[i].0.to_string())
            .unwrap_or_else(|| "original".into());
        json!({"res": res, "level":LEVELS[self.level]})
    }
}

fn lines(media: &Value) -> Option<f64> {
    let w = num(&media["width"]);
    let h = num(&media["height"]);
    (w > 0. && h > 0.).then(|| h.max(w * 9. / 16.))
}
fn size(media: &Value, q: Quality) -> (u32, u32) {
    let Some(lines) = lines(media) else {
        return if let Some(i) = q.step {
            let h = STEPS[i].0.min(1080);
            ((h as f64 * 8. / 9.).round() as u32 * 2, h)
        } else {
            (0, 0)
        };
    };
    let bound = q.step.map(|i| f64::from(STEPS[i].0)).unwrap_or(2160.);
    let scale = (bound / lines).min(1.);
    let even = |v: &Value| ((num(v) * scale / 2.).round() as u32).max(1) * 2;
    (even(&media["width"]), even(&media["height"]))
}
/// The cast bridge retains its 1080p maximum and encoder-selected bitrate.
pub(super) fn cast_size(media: &Value) -> (u32, u32) {
    size(
        media,
        Quality {
            step: Some(1),
            level: 2,
        },
    )
}
fn steps(media: &Value) -> impl Iterator<Item = usize> {
    let height = lines(media).unwrap_or(1080.);
    (0..STEPS.len()).filter(move |i| f64::from(STEPS[*i].0) * 0.95 <= height)
}
fn bitrate(media: &Value, q: Quality) -> u32 {
    let step = q.step.or_else(|| steps(media).next()).unwrap_or(3);
    STEPS[step].1[q.level]
}
pub(super) fn estimate(kbps: u32, duration: f64) -> Value {
    if duration > 0. {
        json!(((kbps + AUDIO_KBPS) as f64 * 125. * duration).round() as u64)
    } else {
        Value::Null
    }
}
fn quality(request: &Value, media: &Value, default: Quality) -> Quality {
    let res = text(&request["res"]);
    if res == "original" {
        return ORIGINAL;
    }
    let Some(index) = STEPS.iter().position(|s| s.0.to_string() == res) else {
        return default;
    };
    let Some(step) = steps(media).find(|&i| i >= index) else {
        return ORIGINAL;
    };
    let level = LEVELS
        .iter()
        .position(|&l| l == text(&request["level"]))
        .unwrap_or(2);
    Quality {
        step: Some(step),
        level,
    }
}
fn qualities(source: &Value, as_is: bool) -> Value {
    let media = &source["info"]["info"];
    let duration = media["duration"]
        .as_f64()
        .filter(|&v| v > 0.)
        .unwrap_or_else(|| num(&source["duration"]));
    let bytes = if as_is {
        source["bytes"]
            .as_u64()
            .filter(|b| *b > 0)
            .map(Value::from)
            .unwrap_or_default()
    } else {
        estimate(bitrate(media, ORIGINAL), duration)
    };
    let mut options =
        vec![json!({"res":"original","label":"Original","asIs":as_is,"sizes":{"high":bytes}})];
    for i in steps(media) {
        let (res, rates) = STEPS[i];
        let label = if res == 2160 {
            "4K".into()
        } else {
            format!("{res}p")
        };
        let mut sizes = json!({});
        for (j, level) in LEVELS.iter().enumerate() {
            sizes[*level] = estimate(rates[j], duration);
        }
        options.push(json!({"res":res.to_string(),"label":label,"sizes":sizes}));
    }
    Value::Array(options)
}

fn hdr(info: &Value) -> bool {
    let media = &info["info"];
    let gamma = text(&media["gamma"]).to_ascii_lowercase();
    let badge = text(&info["tech"]["hdr_format"]).to_ascii_lowercase();
    matches!(
        gamma.as_str(),
        "pq" | "hlg" | "st2084" | "smpte2084" | "arib-std-b67"
    ) || (gamma.is_empty()
        && ["hdr", "hlg", "dv", "dolby vision"]
            .iter()
            .any(|s| badge.starts_with(s)))
        || matches!(media["dv_profile"].as_i64(), Some(5 | 7))
        || (gamma.is_empty() && media["dv_profile"] == 8)
}
fn supports(formats: &Value, format: &str) -> bool {
    let mut p = format.split(':');
    if !matches!(p.next(), Some("mkv" | "mp4" | "webm"))
        || !matches!(p.next(), Some("h264" | "hevc" | "vp9" | "av1"))
        || !matches!(
            p.next(),
            None | Some("aac" | "mp3" | "opus" | "vorbis" | "ac3" | "eac3" | "flac")
        )
        || p.next().is_some()
    {
        return false;
    }
    match formats {
        Value::String(raw) => raw.split(',').any(|f| f == format),
        Value::Array(raw) => raw.iter().any(|f| f == format),
        _ => matches!(format, "mp4:h264" | HLS_FORMAT | "mp4:h264:mp3"),
    }
}

pub(super) fn select(
    source: &Value,
    tracks: &Tracks,
    input: &Value,
    prefs: &Value,
    download: bool,
    original: bool,
) -> Selection {
    let info = &source["info"];
    let media = &info["info"];
    let audio = tracks.audio();
    let sub = tracks.subtitle();
    let alternate_audio = audio["id"] != tracks.default_audio()["id"];
    let extra = source["extra"] == true;
    let partial = source["partial"] == true;
    let native = !download
        && input["native"] == true
        && !partial
        && tracks.native_subtitle()
        && input["forceConversion"] != true;
    let audio_delay = if !download && !audio.is_null() {
        num(&input["audioDelay"]).clamp(-10., 10.)
    } else {
        0.
    };
    let sub_delay = if !download && !sub.is_null() {
        num(&input["subDelay"]).clamp(-10., 10.)
    } else {
        0.
    };
    let speed = if download || native {
        1.
    } else {
        let value = if input["serverSpeed"] == "profile" {
            &prefs["speed"]
        } else {
            &input["serverSpeed"]
        };
        value
            .as_f64()
            .filter(|v| [0.5, 0.75, 1., 1.25, 1.5, 1.75, 2.].contains(v))
            .unwrap_or(1.)
    };
    let force =
        speed != 1. || audio_delay != 0. || sub_delay != 0. || input["forceConversion"] == true;
    let tone_map = hdr(info);
    let formats = &input["formats"];
    let supports_hls = supports(formats, HLS_FORMAT);
    let mut ext = Path::new(text(&source["full"]))
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if ext == "m4v" {
        ext = "mp4".into();
    }
    let codec = text(&media["video_codec"]);
    let profile = text(&media["video_profile"])
        .to_ascii_lowercase()
        .replace(' ', "");
    let high_bit_depth =
        codec == "h264" && (profile.contains("high10") || profile.contains("high4:"));
    let normal = tracks.default_audio();
    let video_format = if !codec.is_empty() && media["audio"].is_array() && !high_bit_depth {
        if normal.is_null() {
            Some(format!("{ext}:{codec}"))
        } else {
            normal["codec"]
                .as_str()
                .map(|a| format!("{ext}:{codec}:{a}"))
        }
    } else if media.is_null() && ext == "mp4" {
        Some(HLS_FORMAT.to_owned())
    } else {
        None
    };
    let dv = num(&media["dv_profile"]) > 0.;
    // Older direct-play configurations may have no ffprobe metadata.
    let fallback = media.is_null() && matches!(ext.as_str(), "mp4" | "webm");
    let as_is = native
        || (!force
            && sub.is_null()
            && !alternate_audio
            && (fallback
                || (!tone_map
                    && !dv
                    && video_format
                        .as_deref()
                        .is_some_and(|fmt| supports(formats, fmt)))));
    let remux = if !as_is
        && !download
        && original
        && !extra
        && !partial
        && !force
        && sub.is_null()
        && input["noBFrames"] != true
        && matches!(ext.as_str(), "mp4" | "mkv")
        && supports_hls
        && codec == "h264"
        && !tone_map
        && !dv
        && !high_bit_depth
        && !profile.contains("intra")
        && !profile.contains("predictive")
        && media["audio"].is_array()
        && media["error"].is_null()
        && media["tail_ok"] != false
    {
        Some(
            if audio.is_null() || (audio["codec"] == "aac" && num(&audio["channels"]) <= 2.) {
                "copy"
            } else {
                "audio"
            },
        )
    } else {
        None
    };
    let default = if as_is || remux.is_some() {
        ORIGINAL
    } else {
        let step = steps(media).find(|&i| i >= 1);
        Quality { step, level: 2 }
    };
    let requested = if !input["quality"].is_null() {
        &input["quality"]
    } else if download {
        &prefs["downloadQuality"]
    } else {
        &prefs["playQuality"]
    };
    let q = if native {
        ORIGINAL
    } else {
        quality(requested, media, default)
    };
    let format = if as_is && q.step.is_none() {
        Format::Direct
    } else if download {
        Format::Mp4
    } else {
        Format::Hls
    };
    let remux = remux.filter(|_| format == Format::Hls && q.step.is_none());
    let (width, height) = size(media, q);
    let reason = if format == Format::Direct {
        ""
    } else if remux == Some("copy") {
        "Original video and audio"
    } else if remux == Some("audio") {
        "Original video, AAC audio"
    } else if audio_delay != 0. || sub_delay != 0. {
        "Playback timing"
    } else if speed != 1. {
        "Playback speed"
    } else if !sub.is_null() {
        "Rendered subtitles"
    } else if alternate_audio {
        "Alternate audio"
    } else if tone_map {
        "HDR conversion"
    } else if force {
        "Device requested conversion"
    } else if as_is {
        "Selected quality"
    } else {
        "Unsupported source format"
    };
    Selection {
        plan: Plan {
            format,
            remux,
            width,
            height,
            bitrate: bitrate(media, q),
            tone_map,
            no_b_frames: input["noBFrames"] == true,
            audio_preroll: format == Format::Hls
                && input["forceConversion"] == true
                && input["audioPreroll"] == true
                && !audio.is_null(),
            audio: audio.clone(),
            sub: sub.clone(),
            style: tracks.style.clone(),
            speed,
            audio_delay,
            sub_delay,
        },
        quality: q.json(),
        choices: qualities(source, as_is),
        default: default.json(),
        native,
        supports_hls,
        reason,
        video_format,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source() -> Value {
        json!({"type":"episode","key":"series-1","full":"episode.mkv","bytes":1_000_000,
            "info":{"duration":1800,"info":{"width":3840,"height":1600,"duration":1800,"video_codec":"h264","video_profile":"High",
                "audio":[{"id":1,"lang":"eng","default":true,"codec":"aac","channels":2},{"id":2,"lang":"fra","codec":"ac3","channels":6}],
                "subs":[{"id":1,"lang":"spa","codec":"subrip"}]}}})
    }
    fn pick(file: &Value, input: &Value, prefs: &Value, download: bool) -> Selection {
        let tracks = Tracks::choose(file, file, prefs, input, download, vec![]).unwrap();
        select(file, &tracks, input, prefs, download, true)
    }

    #[test]
    fn only_retry_conversions_with_audio_use_preroll() {
        let mut file = source();
        let mut input = json!({"audioPreroll":true});
        assert!(!pick(&file, &input, &Value::Null, false).plan.audio_preroll);
        input["forceConversion"] = json!(true);
        let retry = pick(&file, &input, &Value::Null, false);
        assert!(retry.plan.audio_preroll && retry.plan.remux.is_none());
        assert!(!pick(&file, &input, &Value::Null, true).plan.audio_preroll);
        file["info"]["info"]["audio"] = json!([]);
        assert!(!pick(&file, &input, &Value::Null, false).plan.audio_preroll);
    }

    #[test]
    fn remux_only_when_compatible_and_unmodified() {
        let file = source();
        let original = pick(&file, &json!({}), &Value::Null, false);
        assert_eq!(original.plan.remux, Some("copy"));
        assert_eq!(original.default["res"], "original");
        assert_eq!(original.choices[0]["asIs"], false);
        assert_eq!(original.choices[1]["res"], "2160");
        assert_eq!(original.choices[1]["label"], "4K");
        assert_eq!(
            original.choices[2]["sizes"]["medium"],
            estimate(6000, 1800.)
        );
        let other = pick(&file, &json!({"aid":2}), &Value::Null, false);
        assert_eq!(other.plan.remux, Some("audio"));
        assert_eq!(other.plan.audio["id"], 2);
        for input in [
            json!({"forceConversion":true}),
            json!({"sid":1}),
            json!({"audioDelay":1}),
            json!({"serverSpeed":1.5}),
            json!({"noBFrames":true}),
            json!({"quality":{"res":"720"}}),
        ] {
            let s = pick(&file, &input, &Value::Null, false);
            assert_eq!(s.plan.remux, None);
            assert!(s.plan.format == Format::Hls);
        }
        let mut hdr = file.clone();
        hdr["info"]["info"]["gamma"] = json!("pq");
        let s = pick(
            &hdr,
            &json!({"formats":["mkv:h264:aac","mp4:h264:aac"]}),
            &Value::Null,
            false,
        );
        assert!(s.plan.tone_map && s.plan.remux.is_none() && s.plan.format == Format::Hls);
        assert_eq!(s.default["res"], "1080");
        assert_eq!((s.plan.width, s.plan.height), (1920, 800));
    }

    #[test]
    fn device_capabilities_and_native_playback_control_delivery() {
        let mut file = source();
        let direct = pick(
            &file,
            &json!({"formats":"mkv:h264:aac,mp4:h264:aac"}),
            &Value::Null,
            false,
        );
        assert!(direct.plan.format == Format::Direct);
        assert_eq!(direct.choices[0]["sizes"]["high"], file["bytes"]);
        let prefs = json!({"languages":{"series-1":{"audio":"fr","sub":"es"}},"speed":1.25});
        let native = pick(
            &file,
            &json!({"native":true,"audioDelay":45,"subDelay":-20,"serverSpeed":"profile"}),
            &prefs,
            false,
        );
        assert!(native.native && native.plan.format == Format::Direct);
        assert_eq!(native.plan.speed, 1.);
        assert_eq!(native.plan.audio["id"], 2);
        assert_eq!(native.plan.sub["id"], 1);
        assert_eq!(native.plan.audio_delay, 10.);
        assert_eq!(native.plan.sub_delay, -10.);
        let retry = pick(
            &file,
            &json!({"native":true,"forceConversion":true}),
            &Value::Null,
            false,
        );
        assert!(!retry.native && retry.plan.remux.is_none() && retry.plan.format == Format::Hls);
        file["partial"] = json!(true);
        let partial = pick(&file, &json!({"native":true}), &Value::Null, false);
        assert!(!partial.native && partial.plan.remux.is_none());
        let download = pick(&file, &json!({"native":true}), &prefs, true);
        assert!(!download.native && download.plan.format == Format::Mp4);
        assert_eq!(download.plan.audio["id"], 1);
        assert!(download.plan.sub.is_null());
    }
}
