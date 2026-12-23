use super::{id, json, num, text, HashSet, Title, Value};
use std::cmp::Ordering;

fn resolution(file: &Value) -> u8 {
    match text(&file["resolution"]) {
        "4K" => 3,
        "HD" => 2,
        "720p" => 1,
        _ => 0,
    }
}
pub(super) fn quality(file: &Value) -> f64 {
    let hdr = match text(&file["hdr_format"]) {
        "Dolby Vision" => 3,
        "" => 0,
        _ => 2,
    };
    f64::from(resolution(file) * 10 + hdr) + num(&file["file_size"]) / 1e13
}

pub(super) struct Tech<'a> {
    pub resolution: &'a str,
    pub hdr: &'a str,
    pub audio: &'a str,
    pub video: &'a str,
}

pub(super) fn technology(title: &Title) -> Tech<'_> {
    let r = title.row();
    let (mut picture, mut hdr, mut audio) = (
        text(&r["resolution"]),
        text(&r["hdr_format"]),
        text(&r["audio_codec"]),
    );
    let mut video = r["video_codec"].as_str();
    if !title.movie() {
        let mut best = 0;
        for f in &title.files {
            if resolution(f) > best {
                best = resolution(f);
                picture = text(&f["resolution"]);
            }
            if hdr.is_empty() || f["hdr_format"] == "Dolby Vision" {
                hdr = text(&f["hdr_format"])
            }
            let codec = text(&f["audio_codec"]);
            if codec.len() > audio.len() {
                audio = codec
            }
            video = video.or_else(|| f["video_codec"].as_str());
        }
    }
    Tech {
        resolution: picture,
        hdr,
        audio,
        video: video.unwrap_or_default(),
    }
}

pub(super) fn badges(title: &Title) -> Vec<&str> {
    let tech = technology(title);
    [tech.resolution, tech.hdr]
        .into_iter()
        .chain(tech.audio.split(',').map(str::trim))
        .filter(|s| !s.is_empty())
        .collect()
}

pub(super) fn duration(file: &Value) -> f64 {
    [
        num(&file["ps_duration"]),
        num(&file["probe_duration"]).round(),
        num(&file["runtime"]) * 60.,
    ]
    .into_iter()
    .find(|n| *n > 0.)
    .unwrap_or_default()
}
pub(super) fn progress(file: &Value, movie: bool) -> Value {
    let watched = file["ps_watched"] == 1;
    let probe = num(&file["probe_duration"]);
    let length = if movie && probe > 0. {
        probe
    } else {
        duration(file)
    };
    let fraction = if watched {
        1.
    } else if length > 0. {
        num(&file["ps_progress"]) / length
    } else {
        0.
    };
    json!({"id":file["id"],"progress":fraction,"watched":watched})
}
pub(super) fn episode_label(file: &Value) -> String {
    format!(
        "S{}:E{}",
        id(&file["season_number"]),
        id(&file["episode_number"])
    )
}

pub(super) fn movie_copy(files: &[Value]) -> usize {
    let mut chosen = 0;
    for (i, f) in files.iter().enumerate().skip(1) {
        let previous = &files[chosen];
        let order = (previous["blocked"] == true)
            .cmp(&(f["blocked"] == true))
            .then_with(|| text(&f["ps_last"]).cmp(text(&previous["ps_last"])))
            .then_with(|| quality(f).total_cmp(&quality(previous)));
        if order.is_gt() {
            chosen = i
        }
    }
    chosen
}

fn episode_copy(copies: &[Value], ready: bool) -> &Value {
    fn changed(v: &Value) -> &str {
        v["ps_changed"]
            .as_str()
            .or_else(|| v["ps_last"].as_str())
            .unwrap_or_default()
    }
    copies
        .iter()
        .reduce(|a, b| {
            let order = if ready {
                (a["blocked"] == true).cmp(&(b["blocked"] == true))
            } else {
                Ordering::Equal
            }
            .then_with(|| changed(b).cmp(changed(a)))
            .then_with(|| (b["ps_watched"] == 1).cmp(&(a["ps_watched"] == 1)))
            .then_with(|| (num(&b["ps_progress"]) != 0.).cmp(&(num(&a["ps_progress"]) != 0.)))
            .then_with(|| quality(b).total_cmp(&quality(a)));
            if order.is_gt() {
                b
            } else {
                a
            }
        })
        .expect("non-empty episode group")
}

pub(super) struct Episode<'a> {
    pub file: &'a Value,
    pub copies: &'a [Value],
}
pub(super) struct Selection<'a> {
    pub episodes: Vec<Episode<'a>>,
    pub watched: bool,
    pub current: Option<&'a Value>,
    pub play: Option<&'a Value>,
}

fn next_up<'a>(episodes: &[Episode<'a>]) -> Option<&'a Value> {
    // A finished special does not move the regular season cursor. If several
    // episodes were marked watched at once, continue after the latest one.
    let recent = |regular: bool| {
        episodes
            .iter()
            .map(|e| e.file)
            .filter(|f| {
                !text(&f["ps_last"]).is_empty() && (!regular || id(&f["season_number"]) > 0)
            })
            .reduce(|a, b| match text(&b["ps_last"]).cmp(text(&a["ps_last"])) {
                Ordering::Greater => b,
                Ordering::Equal if a["ps_watched"] == 1 && b["ps_watched"] == 1 => b,
                _ => a,
            })
    };
    let last = recent(false)?;
    if last["ps_watched"] != 1 {
        return (num(&last["ps_progress"]) > 0.).then_some(last);
    }
    let base = if id(&last["season_number"]) == 0 {
        recent(true)?
    } else {
        last
    };
    if base["ps_watched"] != 1 && num(&base["ps_progress"]) > 0. {
        return Some(base);
    }
    let number = |f: &Value| (id(&f["season_number"]), id(&f["episode_number"]));
    episodes
        .iter()
        .map(|e| e.file)
        .find(|f| number(f) > number(base) && f["ps_watched"] != 1)
}

impl<'a> Selection<'a> {
    pub fn new(t: &'a Title) -> Self {
        if t.movie() {
            let f = t.row();
            let watched = f["ps_watched"] == 1;
            return Self {
                episodes: vec![],
                watched,
                current: (!watched && num(&f["ps_progress"]) > 0.).then_some(f),
                play: (!text(&f["file_path"]).is_empty()).then_some(f),
            };
        }
        let mut episodes = Vec::new();
        let mut watched = !t.files.is_empty();
        for copies in t.files.chunk_by(|a, b| {
            a["season_number"] == b["season_number"] && a["episode_number"] == b["episode_number"]
        }) {
            let file = episode_copy(copies, true);
            if watched {
                let preferred = if copies.len() > 1 && copies.iter().any(|f| f["blocked"] == true) {
                    episode_copy(copies, false)
                } else {
                    file
                };
                watched = preferred["ps_watched"] == 1;
            }
            episodes.push(Episode { file, copies });
        }
        let current = next_up(&episodes);
        let mut regular = episodes
            .iter()
            .map(|e| e.file)
            .filter(|f| id(&f["season_number"]) > 0);
        let play = current
            .or_else(|| regular.clone().find(|f| f["ps_watched"] != 1))
            .or_else(|| regular.next())
            .or_else(|| episodes.first().map(|e| e.file));
        Self {
            episodes,
            watched,
            current,
            play,
        }
    }

    pub fn seasons(&self) -> usize {
        self.episodes
            .iter()
            .map(|e| id(&e.file["season_number"]))
            .collect::<HashSet<_>>()
            .len()
    }
}
