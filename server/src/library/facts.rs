use super::*;

fn size(bytes: i64) -> String {
    if bytes <= 0 {
        return String::new();
    }
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while unit < units.len() - 1 && (value >= 1024. || (unit < 3 && value.round() >= 1024.)) {
        value /= 1024.;
        unit += 1
    }
    if unit < 3 {
        format!("{} {}", value.round(), units[unit])
    } else {
        format!("{value:.1} {}", units[unit])
    }
}
pub(crate) fn version_label(tech: &Value, bytes: i64) -> String {
    let resolution = match text(&tech["resolution"]) {
        "HD" => "1080p",
        "" => "Unknown quality",
        v => v,
    };
    let bytes = size(bytes);
    [
        resolution,
        text(&tech["hdr_format"]),
        text(&tech["video_codec"]),
        &bytes,
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join(" · ")
}
pub(super) fn version(f: &Value) -> Value {
    let label = version_label(&f["info"]["tech"], id(&f["bytes"]));
    json!({"id":f["id"],"progress":fraction(f),"watched":f["watched"],"label":label})
}

pub(super) fn facts_for(t: &Value, p: &Value, subtitles: &HashMap<String, Value>) -> Value {
    let files = array(&t["files"]);
    let ordered: Vec<_> = ordered(t).collect();
    let item = &t["item"];
    let details = &t["details"];
    let tech = &files
        .iter()
        .min_by(|a, b| best(a, b))
        .expect("title has file")["info"];
    let tracks = |k: &str| {
        unique(
            files
                .iter()
                .flat_map(|f| array(&f["info"][k]).iter().cloned()),
        )
    };
    let mut sub = vec![];
    let mut missing = false;
    for f in files {
        let start = sub.len();
        sub.extend_from_slice(array(&f["info"]["subtitles"]));
        sub.extend(
            array(&f["subs"])
                .iter()
                .filter(|s| s["forced"] != true)
                .map(|s| s["lang"].clone()),
        );
        if let Some(more) = subtitles.get(&f["id"].to_string()) {
            sub.extend(
                array(more)
                    .iter()
                    .filter(|s| s["fingerprint"] == index::edition(f))
                    .map(|s| s["language"].clone()),
            )
        }
        if !f["info"].is_null() && sub.len() == start {
            missing = true
        }
    }
    let total = id(&details["totalEpisodes"]);
    let mut facts = json!({
        "added":files.iter().map(|f|&f["added"]).max_by(|a,b|text(a).cmp(text(b))),
        "last":item["lastWatchedAt"],"library":item["libraries"],
        "partial":ordered.iter().any(|f|f["watched"]!=true&&num(&f["resume"])>0.),
        "minutes":ordered.iter().map(|f|num(&f["duration"])).sum::<f64>()/60.,
        "left":ordered.iter().filter(|f|f["watched"]!=true).map(|f|(num(&f["duration"])-num(&f["resume"])).max(0.)).sum::<f64>()/60.,
        "copies":files.len()>ordered.len(),"bytes":files.iter().map(|f|id(&f["bytes"])).sum::<i64>(),
        "audio":tracks("audio"),"sound":tracks("sound"),"subtitles":unique(sub),"missingSubs":missing,
        "people":array(&t["people"]).iter().map(|n|&n["name"]).collect::<Vec<_>>(),
        "directors":array(&t["crew"]).iter().map(|n|&n["name"]).collect::<Vec<_>>(),
        "complete":total>0&&ordered.iter().filter(|f|id(&f["season"])>0).count()>=total as usize&&matches!(text(&item["status"]).to_ascii_lowercase().as_str(),"ended"|"canceled")
    });
    if item["kind"] == "tv" {
        facts["episodes"] = json!(ordered.len())
    }
    if p["role"] == "admin" {
        facts["locations"] = item["libraries"].clone()
    }
    for k in ["resolution", "video", "hdr"] {
        if let Some(v) = tech.get(k) {
            facts[k] = v.clone()
        }
    }
    for k in ["tags", "edition", "sortTitle"] {
        let v = or(&item["metadata"][k], &details[k]);
        if !v.is_null() {
            facts[k] = v
        }
    }
    let score = or(&item["imdbRating"], &details["voteAverage"]);
    if !score.is_null() {
        facts["score"] = score
    }
    if !details["studios"].is_null() {
        facts["studios"] = details["studios"].clone()
    }
    if !details["collection"]["id"].is_null() {
        facts["collection"] = details["collection"]["id"].clone()
    }
    facts
}
