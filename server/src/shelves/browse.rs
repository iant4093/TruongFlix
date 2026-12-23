use super::*;
use rand::seq::SliceRandom;
use std::cmp::Ordering;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

pub(crate) const SORTS: &[&str] = &[
    "Title",
    "Date added",
    "Release year",
    "Last watched",
    "IMDb",
    "Rotten Tomatoes",
    "Metacritic",
    "Runtime",
    "File size",
    "Resolution",
];
pub(crate) const STATUSES: &[&str] =
    &["Unwatched", "Watched", "In progress", "My List", "4K & HDR"];
pub(crate) const MODES: &[&str] = &[
    "Anything",
    "Random movie",
    "Under 90 minutes",
    "Highly rated & unwatched",
    "From My List",
    "Watch again",
    "Random episode",
];

#[derive(Clone, Copy)]
pub(super) struct Entry<'a> {
    pub item: &'a Value,
    pub facts: &'a Value,
}
impl<'a> Entry<'a> {
    pub fn new(item: &'a Value, index: &'a Value) -> Self {
        Self {
            item,
            facts: &index["facts"][identity(item)],
        }
    }
    pub fn key(&self) -> &'a str {
        text(&self.item["key"])
    }
    pub fn in_section(&self, section: &str) -> bool {
        match section {
            "movies" => self.item["kind"] == "movie",
            "tv" => self.item["kind"] == "tv",
            _ => true,
        }
    }
    pub fn ultra(&self) -> bool {
        !text(&self.facts["hdr"]).is_empty()
            || self.facts["resolution"] == "4K"
            || array(&self.item["badges"]).iter().any(|v| {
                let b = text(v).to_ascii_lowercase();
                b.contains("4k") || b.contains("hdr") || b.contains("dolby vision")
            })
    }
    pub fn score(&self) -> f64 {
        self.facts["score"]
            .as_f64()
            .unwrap_or_else(|| num(&self.item["imdbRating"]))
    }
    fn matches(&self, f: &Value) -> bool {
        let (i, a) = (self.item, self.facts);
        if !text(&f["kind"]).is_empty() && f["kind"] != i["kind"] {
            return false;
        }
        let status = match text(&f["status"]) {
            "Watched" => i["watched"] == true,
            "Unwatched" => i["watched"] != true,
            "In progress" => {
                a["partial"] == true || (num(&i["progress"]) > 0. && num(&i["progress"]) < 1.)
            }
            "My List" => i["myList"] == true,
            "4K & HDR" => self.ultra(),
            _ => true,
        };
        if !status {
            return false;
        }
        let query = text(&f["query"]).trim();
        if !query.is_empty() {
            let terms = [text(&i["title"]), text(&a["edition"])]
                .into_iter()
                .chain(array(&a["tags"]).iter().map(text))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            if !fold(&terms).contains(&fold(query)) {
                return false;
            }
        }
        if !array(&f["genres"]).is_empty()
            && !array(&f["genres"])
                .iter()
                .any(|g| array(&i["genres"]).contains(g))
        {
            return false;
        }
        let year = num(&i["year"]);
        let minutes = i["runtime"].as_f64().unwrap_or_else(|| num(&a["minutes"]));
        for (value, min, max) in [(year, "from", "to"), (minutes, "min", "max")] {
            if value < num(&f[min]) || (num(&f[max]) > 0. && (value <= 0. || value > num(&f[max])))
            {
                return false;
            }
        }
        if num(&i["imdbRating"]) < num(&f["rating"])
            || num(&a["bytes"]) < num(&f["size"]) * 1_073_741_824.
        {
            return false;
        }
        let quality = text(&f["quality"]);
        if !quality.is_empty()
            && !(if quality == "HDR" {
                !text(&a["hdr"]).is_empty()
            } else {
                quality == a["resolution"] || quality == a["hdr"]
            })
        {
            return false;
        }
        for (field, source) in [
            ("sound", "sound"),
            ("audio", "audio"),
            ("subtitles", "subtitles"),
            ("library", "library"),
            ("tag", "tags"),
            ("location", "locations"),
            ("studio", "studios"),
            ("person", "people"),
            ("director", "directors"),
        ] {
            if !text(&f[field]).is_empty() && !array(&a[source]).contains(&f[field]) {
                return false;
            }
        }
        (text(&f["video"]).is_empty() || f["video"] == a["video"])
            && (f["copies"] != true || a["copies"] == true)
            && (f["missingSubs"] != true || a["missingSubs"] == true)
            && (f["unmatched"] != true || id(&i["tmdbId"]) <= 0)
    }
    fn eligible(&self, mode: &str) -> bool {
        let item = self.item;
        self.facts["bad"] != true
            && match mode {
                "Random movie" => item["kind"] == "movie",
                "Under 90 minutes" => {
                    item["kind"] == "movie"
                        && num(&item["runtime"]) > 0.
                        && num(&item["runtime"]) < 90.
                }
                "Highly rated & unwatched" => {
                    item["watched"] != true && num(&item["imdbRating"]) >= 8.
                }
                "From My List" => item["myList"] == true,
                "Watch again" => item["watched"] == true,
                "Random episode" => item["kind"] == "tv",
                _ => true,
            }
    }
}

fn fold(v: &str) -> String {
    v.nfkd()
        .filter(|&c| !is_combining_mark(c))
        .flat_map(char::to_lowercase)
        .collect()
}
/// Compare runs of digits by numeric value, including numbers too long to
/// parse into integer types. Inputs are already case- and accent-folded.
fn natural(mut a: &str, mut b: &str) -> Ordering {
    while !a.is_empty() && !b.is_empty() {
        if a.as_bytes()[0].is_ascii_digit() && b.as_bytes()[0].is_ascii_digit() {
            let (nx, ny) = (
                a.bytes().take_while(u8::is_ascii_digit).count(),
                b.bytes().take_while(u8::is_ascii_digit).count(),
            );
            let (x, y) = (
                a[..nx].trim_start_matches('0'),
                b[..ny].trim_start_matches('0'),
            );
            let cmp = x.len().cmp(&y.len()).then_with(|| x.cmp(y));
            if !cmp.is_eq() {
                return cmp;
            }
            a = &a[nx..];
            b = &b[ny..];
        } else {
            let (x, y) = (a.chars().next().unwrap(), b.chars().next().unwrap());
            if x != y {
                return x.cmp(&y);
            }
            a = &a[x.len_utf8()..];
            b = &b[y.len_utf8()..];
        }
    }
    a.len().cmp(&b.len())
}

fn sort_value(entry: &Entry, sort: &str) -> Value {
    let (i, a) = (entry.item, entry.facts);
    let v = match sort {
        "Date added" => &a["added"],
        "Release year" => &i["year"],
        "Last watched" => &a["last"],
        "IMDb" => &i["imdbRating"],
        "Rotten Tomatoes" => &i["rtScore"],
        "Metacritic" => &i["metacritic"],
        "Runtime" => {
            if i["runtime"].is_null() {
                &a["minutes"]
            } else {
                &i["runtime"]
            }
        }
        "File size" => &a["bytes"],
        "Resolution" => {
            return match text(&a["resolution"]) {
                "4K" => json!(2160),
                "HD" => json!(1080),
                s => json!(s
                    .trim_end_matches(|c: char| !c.is_ascii_digit())
                    .parse::<u32>()
                    .ok()
                    .filter(|n| *n > 0)),
            }
        }
        _ => {
            if text(&a["sortTitle"]).is_empty() {
                &i["title"]
            } else {
                &a["sortTitle"]
            }
        }
    };
    if let Some(s) = v.as_str() {
        Value::String(fold(s))
    } else {
        v.clone()
    }
}
pub(super) fn results<'a>(items: &[Entry<'a>], rule: &Value) -> Vec<Entry<'a>> {
    let desc = rule["desc"] == true;
    let mut matched = items
        .iter()
        .filter(|i| i.matches(&rule["filter"]))
        .map(|i| {
            (
                *i,
                sort_value(i, text(&rule["sort"])),
                fold(text(&i.item["title"])),
            )
        })
        .collect::<Vec<_>>();
    matched.sort_by(|(_, x, a), (_, y, b)| {
        if x.is_null() || y.is_null() {
            return x.is_null().cmp(&y.is_null()).then_with(|| natural(a, b));
        }
        let cmp = if let (Some(x), Some(y)) = (x.as_f64(), y.as_f64()) {
            x.total_cmp(&y)
        } else {
            natural(text(x), text(y))
        };
        (if desc { cmp.reverse() } else { cmp }).then_with(|| natural(a, b))
    });
    matched.into_iter().map(|(e, _, _)| e).collect()
}

pub(super) struct Group<'a> {
    pub key: String,
    pub title: String,
    pub list: Option<i64>,
    pub items: Vec<Entry<'a>>,
}
pub(super) fn groups<'a>(
    entries: &[Entry<'a>],
    prefs: &'a Value,
    index: &'a Value,
    section: &str,
) -> Vec<Group<'a>> {
    let clips = array(&prefs["clips"])
        .iter()
        .map(|item| Entry::new(item, index))
        .filter(|e| e.in_section(section));
    let lookup = entries
        .iter()
        .copied()
        .chain(clips)
        .map(|e| (identity(e.item), e))
        .collect::<HashMap<_, _>>();
    let mut groups = vec![];
    for list in array(&prefs["lists"]) {
        let items = if !list["rule"].is_null() {
            results(entries, &list["rule"])
        } else {
            array(&list["members"])
                .iter()
                .filter_map(|k| lookup.get(text(k)).copied())
                .collect()
        };
        groups.push(Group {
            key: format!("list-{}", list["id"]),
            title: text(&list["name"]).to_owned(),
            list: Some(id(&list["id"])),
            items,
        });
    }
    let mut series = Vec::<(i64, Vec<Entry<'a>>)>::new();
    let mut positions = HashMap::new();
    for entry in entries {
        let n = id(&entry.facts["collection"]);
        if n == 0 {
            continue;
        }
        let pos = positions.entry(n).or_insert_with(|| {
            series.push((n, vec![]));
            series.len() - 1
        });
        series[*pos].1.push(*entry);
    }
    let meta = array(&index["franchises"])
        .iter()
        .map(|f| (id(&f["id"]), f))
        .collect::<HashMap<_, _>>();
    for (n, mut items) in series {
        let f = meta.get(&n).copied().unwrap_or(&Value::Null);
        let name = f["name"]
            .as_str()
            .or_else(|| items[0].facts["franchise"].as_str())
            .unwrap_or("Collection");
        let order = array(&f["parts"])
            .iter()
            .enumerate()
            .map(|(i, p)| (id(&p["tmdb_id"]), i))
            .collect::<HashMap<_, _>>();
        items.sort_by_key(|i| {
            (
                order
                    .get(&id(&i.item["tmdbId"]))
                    .copied()
                    .unwrap_or(usize::MAX),
                id(&i.item["year"]),
            )
        });
        groups.push(Group {
            key: format!("series-{n}"),
            title: name.to_string(),
            list: None,
            items,
        });
    }
    groups
}

pub fn collection_rows(items: &[Value], prefs: &Value, index: &Value) -> Value {
    let entries = items
        .iter()
        .map(|i| Entry::new(i, index))
        .collect::<Vec<_>>();
    let groups = groups(&entries, prefs, index, "home")
        .into_iter()
        .map(|g| json!({"title":g.title,"keys":g.items.iter().map(Entry::key).collect::<Vec<_>>()}))
        .collect::<Vec<_>>();
    let clips = array(&prefs["clips"])
        .iter()
        .map(|clip| {
            let mut row = json!({"kind":"tv"});
            for k in [
                "key",
                "title",
                "episodeRef",
                "poster",
                "backdrop",
                "year",
                "progress",
            ] {
                if let Some(v) = clip.get(k) {
                    row[k] = v.clone()
                }
            }
            row
        })
        .collect::<Vec<_>>();
    json!({"groups":groups,"clips":clips})
}

fn options(values: &[&str]) -> Vec<String> {
    values.iter().map(|s| s.to_string()).collect()
}
fn sorted(values: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut values = values
        .filter(|v| !v.is_empty() && seen.insert(v.clone()))
        .map(|s| (fold(&s), s))
        .collect::<Vec<_>>();
    values.sort_by(|a, b| natural(&a.0, &b.0));
    values.into_iter().map(|(_, s)| s).collect()
}
fn facet(v: &Value) -> impl Iterator<Item = String> + '_ {
    v.as_str()
        .into_iter()
        .chain(array(v).iter().filter_map(Value::as_str))
        .map(str::to_owned)
}
/// The TV client applies only options from the current profile's visible facets.
/// Results and surprise picks contain compact keys, never paths or file records.
pub fn tv_browse(
    items: &[Value],
    index: &Value,
    query: &Value,
    queue: impl Fn(&Value) -> Result,
) -> Result {
    let section = match text(&query["section"]) {
        "tv" => "tv",
        "movies" => "movies",
        _ => "home",
    };
    let allowed = query["keys"]
        .as_array()
        .map(|keys| keys.iter().map(text).collect::<HashSet<_>>());
    let entries = items
        .iter()
        .map(|i| Entry::new(i, index))
        .filter(|i| i.in_section(section) && allowed.as_ref().is_none_or(|s| s.contains(i.key())))
        .collect::<Vec<_>>();
    let mut fields = vec![];
    let mut filter = json!({});
    let mut menu = |key: &str, label: &str, options: Vec<String>| {
        let mut seen = HashSet::new();
        let values = options
            .into_iter()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 200 && seen.insert(s.clone()))
            .collect::<Vec<_>>();
        let selected = text(&query["selections"][key]);
        let selected = if seen.contains(selected) {
            selected
        } else {
            ""
        };
        if !values.is_empty() {
            fields.push(json!({"key":key,"label":label,"values":values,"selected":selected}))
        }
        selected.to_owned()
    };
    let mut sort = menu("sort", "Sort by", options(SORTS));
    if sort.is_empty() {
        sort = "Title".into()
    }
    let desc = menu("order", "Order", options(&["Ascending", "Descending"])) == "Descending";
    let status = menu("status", "Show", options(STATUSES));
    if !status.is_empty() {
        filter["status"] = json!(status)
    }
    if section == "home" {
        let kind = menu("kind", "Type", options(&["Movies", "TV shows"]));
        if !kind.is_empty() {
            filter["kind"] = json!(if kind == "Movies" { "movie" } else { "tv" })
        }
    }
    let genre = menu(
        "genre",
        "Genre",
        sorted(entries.iter().flat_map(|e| facet(&e.item["genres"]))),
    );
    if !genre.is_empty() {
        filter["genres"] = json!([genre])
    }
    let mut years = entries
        .iter()
        .map(|e| id(&e.item["year"]))
        .filter(|n| *n > 0)
        .collect::<Vec<_>>();
    years.sort_unstable_by(|a, b| b.cmp(a));
    years.dedup();
    let years = years.into_iter().map(|n| n.to_string()).collect::<Vec<_>>();
    let minutes = options(&["30", "60", "90", "120", "150", "180", "240"]);
    for (key, label, values) in [
        ("from", "From year", years.clone()),
        ("to", "Through year", years),
        ("min", "Minimum minutes", minutes.clone()),
        ("max", "Maximum minutes", minutes),
        (
            "rating",
            "Minimum IMDb rating",
            options(&["5", "6", "7", "8", "9"]),
        ),
        (
            "size",
            "Minimum size in GB",
            options(&["1", "2", "5", "10", "20", "40", "80"]),
        ),
    ] {
        if let Ok(n) = menu(key, label, values).parse::<i64>() {
            filter[key] = json!(n)
        }
    }
    for (key, label, field) in [
        ("library", "Library", "library"),
        ("quality", "Quality", "resolution"),
        ("video", "Video", "video"),
        ("audio", "Audio language", "audio"),
        ("sound", "Sound", "sound"),
        ("subtitles", "Subtitle language", "subtitles"),
        ("tag", "Tag", "tags"),
        ("director", "Director", "directors"),
        ("person", "Cast", "people"),
        ("studio", "Studio", "studios"),
    ] {
        let values = entries.iter().flat_map(|e| facet(&e.facts[field]));
        let hdr = entries
            .iter()
            .filter(|_| key == "quality")
            .flat_map(|e| facet(&e.facts["hdr"]));
        let selected = menu(key, label, sorted(values.chain(hdr)));
        if !selected.is_empty() {
            filter[key] = json!(selected)
        }
    }
    for (key, label) in [
        ("copies", "Multiple versions"),
        ("missingSubs", "Missing subtitles"),
        ("unmatched", "Unmatched"),
    ] {
        if !menu(key, label, options(&["Only"])).is_empty() {
            filter[key] = json!(true)
        }
    }
    let rule = json!({"filter":filter,"sort":sort,"desc":desc});
    let sorted = if query["person"].is_string() {
        entries
            .into_iter()
            .filter(|e| {
                array(&e.facts["people"]).contains(&query["person"])
                    || array(&e.facts["directors"]).contains(&query["person"])
            })
            .collect()
    } else {
        results(&entries, &rule)
    };
    if query["pick"].is_null() || query["pick"] == false || query["pick"] == "" {
        return Ok(
            json!({"fields":fields,"rule":rule,"keys":sorted.iter().map(Entry::key).collect::<Vec<_>>()}),
        );
    }
    let modes = MODES
        .iter()
        .copied()
        .filter(|m| sorted.iter().any(|e| e.eligible(m)))
        .collect::<Vec<_>>();
    let mode = modes
        .iter()
        .copied()
        .find(|m| *m == query["pick"])
        .or(modes.first().copied())
        .unwrap_or("Anything");
    let mut pool = sorted
        .into_iter()
        .filter(|e| e.eligible(mode))
        .collect::<Vec<_>>();
    let seen = array(&query["seen"])
        .iter()
        .map(text)
        .collect::<HashSet<_>>();
    pool.shuffle(&mut rand::thread_rng());
    pool.sort_by_key(|i| seen.contains(i.key()));
    let mut result = json!({"modes":modes,"mode":mode});
    for batch in pool.chunks(64) {
        let mut request =
            json!({"keys":batch.iter().map(|e|identity(e.item)).collect::<Vec<_>>(),"first":true});
        if mode == "Random episode" {
            request["episodes"] = json!("one")
        }
        let tracks = queue(&request)?;
        if let Some(track) = array(&tracks).first() {
            let matched = batch
                .iter()
                .find(|i| identity(i.item) == track["key"] || i.item["key"] == track["key"])
                .unwrap_or(&batch[0]);
            let mut item = matched.item.clone();
            if let Some(m) = item.as_object_mut() {
                m.remove("facts");
            }
            result["track"] = track.clone();
            result["item"] = item;
            break;
        }
    }
    Ok(result)
}
