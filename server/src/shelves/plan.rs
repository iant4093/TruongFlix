//! Build the home rows once from the visible items, then send just references
//! for every occurrence of each title. User ordering wins over daily rotation.
use super::{
    browse::{groups, results, Entry, Group},
    *,
};
use chrono::{DateTime, Datelike, NaiveDateTime, Utc};

const ROTATIONS: &[&str] = &[
    "short",
    "unwatched",
    "gems",
    "weekend",
    "again",
    "decade",
    "showcase",
    "finished",
    "saved",
];
const DAY: i64 = 86_400_000;
struct Row<'a> {
    id: String,
    title: String,
    items: Vec<Entry<'a>>,
    group: bool,
}
impl<'a> Row<'a> {
    fn new(id: &str, title: &str, items: Vec<Entry<'a>>) -> Self {
        Self {
            id: id.to_string(),
            title: title.to_string(),
            items,
            group: false,
        }
    }
    fn group(g: &Group<'a>, hide: bool) -> Self {
        Self {
            id: g.key.clone(),
            title: g.title.clone(),
            items: g
                .items
                .iter()
                .copied()
                .filter(|i| !hide || i.item["watched"] != true)
                .collect(),
            group: true,
        }
    }
    fn brief(&self) -> Value {
        json!({"id":self.id,"title":self.title,"keys":self.items.iter().map(Entry::key).collect::<Vec<_>>()})
    }
}
fn stamp(v: &Value) -> Option<i64> {
    let date = text(v);
    DateTime::parse_from_rfc3339(date)
        .map(|d| d.timestamp_millis())
        .ok()
        .or_else(|| {
            NaiveDateTime::parse_from_str(date, "%Y-%m-%d %H:%M:%S%.f")
                .map(|d| d.and_utc().timestamp_millis())
                .ok()
        })
}
fn resume(item: &Value, settings: &Value, at: i64) -> bool {
    if array(&settings["dismissed"])
        .iter()
        .any(|v| v == &identity(item))
    {
        return false;
    }
    let days = id(&settings["resumeDays"]);
    let date = stamp(&item["facts"]["last"]).or_else(|| stamp(&item["lastWatchedAt"]));
    days <= 0 || date.is_none_or(|t| at.saturating_sub(t) <= days.saturating_mul(DAY))
}
fn select<'a>(items: &[Entry<'a>], condition: impl Fn(&Entry) -> bool) -> Vec<Entry<'a>> {
    items.iter().copied().filter(condition).collect()
}
fn date_sort<'a>(items: &[Entry<'a>], sort: &str) -> Vec<Entry<'a>> {
    results(items, &json!({"filter":{},"sort":sort,"desc":true}))
}

fn plan(
    section: &str,
    all: &[Entry],
    continuing: &[Entry],
    groups: &[Group],
    prefs: &Value,
    at: i64,
) -> (Vec<Value>, Vec<Value>) {
    let settings = &prefs["settings"];
    let hide = settings["hideWatched"] == true;
    let day = at.div_euclid(DAY);
    let pool = select(all, |i| !hide || i.item["watched"] != true);
    let mut rated = select(&pool, |i| i.score() > 0.);
    rated.sort_by(|a, b| b.score().total_cmp(&a.score()));
    let mut rows = vec![
        Row::new(
            "continue",
            "Continue Watching",
            select(continuing, |i| {
                i.in_section(section) && resume(i.item, settings, at)
            }),
        ),
        Row::new("recent", "Recently Added", date_sort(&pool, "Date added")),
        Row::new(
            "top",
            "Top 10 in Your Library",
            rated.iter().take(10).copied().collect(),
        ),
        Row::new(
            "mylist",
            "My List",
            select(&pool, |i| i.item["myList"] == true),
        ),
    ];
    for pin in array(&settings["pins"]) {
        if let Some(group) = groups.iter().find(|g| g.list == Some(id(pin))) {
            rows.push(Row::group(group, hide))
        }
    }
    let names = array(&prefs["people"])
        .iter()
        .map(|p| text(&p["name"]))
        .collect::<HashSet<_>>();
    let liked = |i: &Entry, k: &str| array(&i.facts[k]).iter().any(|n| names.contains(text(n)));
    rows.push(Row::new("people", "Favorite People", vec![]));
    rows.push(Row::new(
        "favorites",
        "Featuring Your Favorites",
        select(&pool, |i| liked(i, "people") || liked(i, "directors")),
    ));
    rows.push(Row::new(
        "directors",
        "From Your Favorite Directors",
        select(&pool, |i| liked(i, "directors")),
    ));
    let themed = |i: &Entry, words: &[&str]| {
        let name = text(&i.item["title"]).to_lowercase();
        words.iter().any(|word| name.contains(word))
    };
    match DateTime::<Utc>::from_timestamp_millis(at).map(|d| d.month()) {
        Some(10) => rows.push(Row::new(
            "seasonal",
            "Halloween Picks",
            select(&pool, |i| {
                array(&i.item["genres"]).contains(&json!("Horror"))
                    || themed(i, &["halloween", "ghost", "haunted"])
            }),
        )),
        Some(12) => rows.push(Row::new(
            "seasonal",
            "Holiday Picks",
            select(&pool, |i| {
                themed(
                    i,
                    &[
                        "christmas",
                        "santa",
                        "xmas",
                        "holiday",
                        "hanukkah",
                        "new year",
                    ],
                )
            }),
        )),
        Some(2) => rows.push(Row::new(
            "seasonal",
            "Valentine’s Picks",
            select(&pool, |i| {
                array(&i.item["genres"]).contains(&json!("Romance"))
            }),
        )),
        _ => {}
    }
    let films = select(&pool, |i| i.item["kind"] == "movie");
    let shows = select(&pool, |i| i.item["kind"] == "tv");
    if section == "home" {
        rows.push(Row::new("tv", "TV Shows", shows.clone()));
        rows.push(Row::new("movies", "Movies", films.clone()));
    }
    let recent = date_sort(
        &select(&pool, |i| {
            i.item["watched"] == true && !i.facts["last"].is_null()
        }),
        "Last watched",
    );
    let mut decades = films
        .iter()
        .map(|i| id(&i.item["year"]) / 10 * 10)
        .filter(|n| *n > 0)
        .collect::<Vec<_>>();
    decades.sort_unstable();
    decades.dedup();
    let decade = decades
        .get(day.rem_euclid(decades.len().max(1) as i64) as usize)
        .copied();
    let era = decade.map_or_else(
        || "Through the Decades".to_owned(),
        |n| format!("{n}s Movies"),
    );
    let mut smart = vec![
        Row::new(
            "short",
            "Something Short",
            select(&films, |i| {
                num(&i.item["runtime"]) > 0. && num(&i.item["runtime"]) < 100.
            }),
        ),
        Row::new(
            "unwatched",
            "Highly Rated & Unwatched",
            select(&rated, |i| i.item["watched"] != true && i.score() >= 8.),
        ),
        Row::new(
            "gems",
            "Hidden Gems",
            select(&rated, |i| {
                i.score() >= 7.5
                    && id(&i.item["imdbVotes"]) > 0
                    && id(&i.item["imdbVotes"]) < 50_000
            }),
        ),
        Row::new(
            "weekend",
            "Weekend Binges",
            select(&shows, |i| {
                i.facts["complete"] == true
                    && num(&i.facts["minutes"]) > 0.
                    && num(&i.facts["minutes"]) <= 960.
            }),
        ),
        Row::new(
            "again",
            "Worth Watching Again",
            select(&recent, |i| {
                stamp(&i.facts["last"]).is_some_and(|t| t < (day - 365) * DAY)
            }),
        ),
        Row::new(
            "decade",
            &era,
            select(&films, |i| Some(id(&i.item["year"]) / 10 * 10) == decade),
        ),
        Row::new(
            "showcase",
            "Home Theater Showcase",
            select(&pool, |i| {
                i.ultra() || array(&i.facts["sound"]).contains(&json!("Atmos"))
            }),
        ),
        Row::new("finished", "Recently Finished", recent),
        Row::new(
            "saved",
            "Unwatched in My List",
            select(&pool, |i| {
                i.item["myList"] == true && i.item["watched"] != true
            }),
        ),
    ];
    smart.rotate_left(day.rem_euclid(ROTATIONS.len() as i64) as usize);
    rows.extend(smart);
    rows.push(Row::new("uhd", "4K & HDR", select(&pool, |i| i.ultra())));
    rows.push(Row::new("franchises", "Movie franchises", vec![]));
    let mut genres = Vec::<Row>::new();
    let mut positions = HashMap::new();
    for &entry in &pool {
        for genre in array(&entry.item["genres"]).iter().map(text) {
            let pos = positions.entry(genre).or_insert_with(|| {
                genres.push(Row::new(&format!("genre-{genre}"), genre, vec![]));
                genres.len() - 1
            });
            genres[*pos].items.push(entry);
        }
    }
    genres.sort_by_key(|r| std::cmp::Reverse(r.items.len()));
    rows.extend(genres);
    rows.push(Row::new(
        "unknown",
        "Unidentified Files",
        select(&pool, |i| id(&i.item["tmdbId"]) <= 0),
    ));
    let order = array(&settings["order"])
        .iter()
        .enumerate()
        .map(|(n, v)| (text(v), n))
        .collect::<HashMap<_, _>>();
    let hidden = array(&settings["hidden"])
        .iter()
        .map(text)
        .collect::<HashSet<_>>();
    rows.sort_by_key(|r| order.get(r.id.as_str()).copied().unwrap_or(999));
    let shelves = rows
        .iter()
        .map(|r| json!({"id":r.id,"title":r.title}))
        .collect();
    let (mut visible, mut seen, mut auto_count, mut genre_count) = (vec![], HashSet::new(), 0, 0);
    let mut include = |row: &Row| {
        let key = row.id.as_str();
        let len = row.items.len();
        if len == 0 || (key == "top" && len < 3) {
            return;
        }
        let automatic = ROTATIONS.contains(&key) && !order.contains_key(key);
        if automatic && (auto_count >= 2 || len < 2) {
            return;
        }
        let genre = key.starts_with("genre-") && !order.contains_key(key);
        if genre && (genre_count >= 12 || (pool.len() > 30 && len < 3)) {
            return;
        }
        let mut signature = row
            .items
            .iter()
            .take(24)
            .map(|e| identity(e.item))
            .collect::<Vec<_>>();
        signature.sort();
        if !row.group && seen.contains(&signature) && (automatic || genre || key == "directors") {
            return;
        }
        if genre {
            genre_count += 1
        }
        if automatic {
            auto_count += 1
        }
        seen.insert(signature);
        visible.push(row.brief());
    };
    for row in rows {
        if hidden.contains(row.id.as_str()) {
            continue;
        }
        if row.id == "franchises" {
            let mut franchises = groups
                .iter()
                .filter(|g| g.list.is_none() && g.items.len() >= 2)
                .collect::<Vec<_>>();
            franchises.sort_by_key(|g| std::cmp::Reverse(g.items.len()));
            for g in franchises.into_iter().take(6) {
                include(&Row::group(g, hide))
            }
        } else {
            include(&row)
        }
    }
    (shelves, visible)
}

pub fn tv_home(
    items: &[Value],
    continuing: &[Value],
    index: &Value,
    prefs: &Value,
    featured: &Value,
    choices: &Value,
) -> Value {
    let at = now();
    let settings = &prefs["settings"];
    let watching = continuing
        .iter()
        .map(|i| (text(&i["key"]), i))
        .collect::<HashMap<_, _>>();
    let mut all = items.to_vec();
    for item in &mut all {
        merge(item, &prefs["art"][identity(item)]);
        if let Some(w) = watching
            .get(text(&item["key"]))
            .filter(|w| resume(w, settings, at))
        {
            item["progress"] = w["progress"].clone();
            if let Some(hint) = w.get("hint") {
                item["hint"] = hint.clone()
            }
        }
    }
    let entries = all.iter().map(|i| Entry::new(i, index)).collect::<Vec<_>>();
    let progress = continuing
        .iter()
        .map(|i| Entry::new(i, index))
        .collect::<Vec<_>>();
    let home = groups(&entries, prefs, index, "home");
    let (shelves, rows) = plan("home", &entries, &progress, &home, prefs, at);
    let pool = all
        .iter()
        .filter(|i| settings["hideWatched"] != true || i["watched"] != true)
        .collect::<Vec<_>>();
    let hero = if settings["noHero"] == true {
        None
    } else {
        pool.iter()
            .find(|i| i["key"] == featured["key"])
            .or_else(|| pool.iter().find(|i| !text(&i["backdrop"]).is_empty()))
            .or_else(|| pool.iter().find(|i| !text(&i["poster"]).is_empty()))
            .or_else(|| pool.first())
            .copied()
    };
    let mut sections = json!({});
    for section in ["home", "movies", "tv"] {
        let mode = text(&choices[format!("{section}Mode")]);
        if mode.is_empty() || (section == "home" && mode == "Shelves") {
            continue;
        }
        let list = select(&entries, |e| e.in_section(section));
        let mut data = json!({"mode":mode});
        if mode == "All titles" {
            let rule = &choices[format!("{section}Rule")];
            if !rule.is_null() {
                data["keys"] = json!(results(&list, rule)
                    .iter()
                    .map(Entry::key)
                    .collect::<Vec<_>>())
            }
        } else {
            let groups = groups(&list, prefs, index, section);
            let strips = if mode == "Collections" {
                groups
                    .iter()
                    .filter(|g| !g.items.is_empty())
                    .map(|g| Row::group(g, false).brief())
                    .collect()
            } else {
                if settings["noHero"] != true {
                    if let Some(i) = list.iter().find(|e| {
                        !text(&e.item["backdrop"]).is_empty()
                            && (settings["hideWatched"] != true || e.item["watched"] != true)
                    }) {
                        data["featured"] = json!(i.key())
                    }
                }
                plan(section, &list, &progress, &groups, prefs, at).1
            };
            data["rows"] = Value::Array(strips);
        }
        sections[section] = data;
    }
    let mut response = json!({"rows":rows,"sections":sections,"menus":true,"featured":hero,"shelves":shelves,"portrait":settings["portrait"]==true});
    response["all"] = Value::Array(all);
    if let Some(clips) = prefs.get("clips") {
        response["clips"] = clips.clone()
    }
    for k in ["layout", "density"] {
        if let Some(v) = choices.get(k) {
            response[k] = v.clone()
        }
    }
    response
}
