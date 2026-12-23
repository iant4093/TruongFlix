//! Year-in-review statistics for a single profile's visible history.
//! Preserve input order on tied rankings, as the clients do.
use crate::{id, json, music::matching, Value};
use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveDateTime, TimeZone, Timelike};
use indexmap::IndexMap;
use std::{
    cmp::Ordering,
    collections::{BTreeSet, HashMap, HashSet},
};
use unicode_normalization::UnicodeNormalization;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default()
}

#[derive(Default)]
struct Day {
    seconds: f64,
    plays: usize,
}

#[derive(Default)]
struct Calendar {
    days: IndexMap<NaiveDate, Day>,
    parts: IndexMap<&'static str, f64>,
    months: [f64; 12],
    weekdays: [f64; 7],
    seconds: f64,
    entries: usize,
}
impl Calendar {
    fn record(&mut self, day: NaiveDate, seconds: f64, hour: Option<u32>) {
        self.entries += 1;
        self.seconds += seconds;
        self.months[day.month0() as usize] += seconds;
        self.weekdays[day.weekday().num_days_from_sunday() as usize] += seconds;
        let entry = self.days.entry(day).or_default();
        entry.seconds += seconds;
        entry.plays += 1;
        if let Some(hour) = hour {
            let part = match hour {
                5..=11 => "morning",
                12..=16 => "afternoon",
                17..=21 => "evening",
                _ => "night",
            };
            *self.parts.entry(part).or_default() += seconds;
        }
    }
    fn time_of_day(&self) -> Option<Value> {
        if self.entries < 3 || self.seconds <= 0. {
            return None;
        }
        let (part, seconds) = self.parts.iter().min_by(|a, b| b.1.total_cmp(a.1))?;
        Some(json!({"part":part,"share":seconds/self.seconds}))
    }
    fn months(&self) -> Option<[f64; 12]> {
        (self.months.iter().filter(|&&seconds| seconds > 0.).count() >= 2).then_some(self.months)
    }
    fn busiest(&self, first_date: bool) -> Option<(NaiveDate, &Day)> {
        self.days
            .iter()
            .min_by(|a, b| {
                b.1.seconds.total_cmp(&a.1.seconds).then_with(|| {
                    if first_date {
                        a.0.cmp(b.0)
                    } else {
                        Ordering::Equal
                    }
                })
            })
            .map(|(date, day)| (*date, day))
    }
    fn longest(&self, minimum: usize) -> Option<Value> {
        // Consecutive calendar dates can be 23 or 25 hours apart.
        let mut dates = self.days.keys().copied().collect::<Vec<_>>();
        dates.sort_unstable();
        let mut best = (0, 0);
        let mut start = 0;
        for i in 0..dates.len() {
            if i > 0 && dates[i - 1].succ_opt() != Some(dates[i]) {
                start = i;
            }
            let length = i - start + 1;
            if length > best.1 {
                best = (start, length);
            }
        }
        let (start, len) = best;
        (len>=minimum).then(||json!({"days":len,"from":dates[start].to_string(),"to":dates[start+len-1].to_string()}))
    }
}

#[derive(Default)]
struct Genres(IndexMap<String, (String, f64)>);
impl Genres {
    fn add<'a>(&mut self, names: impl IntoIterator<Item = &'a str>, seconds: f64) {
        let mut seen = HashSet::new();
        for name in names
            .into_iter()
            .map(str::trim)
            .filter(|s| !s.is_empty() && seen.insert(*s))
        {
            let key = name.to_lowercase();
            let (display, total) = self
                .0
                .entry(key.clone())
                .or_insert_with(|| (name.into(), 0.));
            if *display == key && name != key {
                *display = name.into();
            }
            *total += seconds;
        }
    }
    fn top(self) -> Vec<Value> {
        let mut list = self.0.into_values().collect::<Vec<_>>();
        list.sort_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase()))
        });
        list.into_iter()
            .take(5)
            .map(|(name, seconds)| json!({"name":name,"seconds":seconds}))
            .collect()
    }
}

pub(crate) fn video_genres(genres: &Value) -> Vec<String> {
    let names: Vec<String> = serde_json::from_str(text(genres)).unwrap_or_default();
    let mut buckets = Vec::new();
    for genre in names {
        let label = match genre.as_str() {
            "Action" | "Adventure" => "Action & Adventure",
            "Sci-Fi & Fantasy" => {
                if !buckets.iter().any(|s| s == "Sci-Fi") {
                    buckets.push("Sci-Fi".to_owned());
                }
                "Fantasy"
            }
            "Science Fiction" => "Sci-Fi",
            "War & Politics" => "War",
            _ => &genre,
        };
        if !buckets.iter().any(|s| s == label) {
            buckets.push(label.to_string());
        }
    }
    buckets
}

// After a re-import a title can have a new local row ID. Bridge snapshots
// without a catalog ID only when the title and optional year are unambiguous.
fn title_keys(rows: &[(&Value, NaiveDate)]) -> Vec<String> {
    let mut aliases: HashMap<String, Option<String>> = HashMap::new();
    fn register(aliases: &mut HashMap<String, Option<String>>, alias: &str, key: &str) {
        aliases
            .entry(alias.into())
            .and_modify(|prior| {
                if prior.as_deref() != Some(key) {
                    *prior = None;
                }
            })
            .or_insert_with(|| Some(key.into()));
    }
    let titles = rows
        .iter()
        .map(|(r, _)| {
            let movie = r["media_type"] == "movie";
            let title = if movie {
                &r["title"]
            } else {
                &r["series_title"]
            };
            let name = text(title)
                .nfkc()
                .collect::<String>()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            let base = if name.is_empty() {
                format!(
                    "local:{}",
                    if movie {
                        &r["media_id"]
                    } else {
                        &r["series_id"]
                    }
                )
            } else {
                json!([r["media_type"], name]).to_string()
            };
            let dated = if id(&r["release_year"]) > 0 {
                format!("{base}:{}", id(&r["release_year"]))
            } else {
                base.clone()
            };
            let catalog = (id(&r["tmdb_id"]) > 0).then(|| format!("tmdb:{}", id(&r["tmdb_id"])));
            if dated != base {
                if let Some(key) = &catalog {
                    register(&mut aliases, &dated, key);
                }
            }
            (base, dated, catalog)
        })
        .collect::<Vec<_>>();
    for (base, dated, catalog) in &titles {
        if catalog.is_some() || dated != base {
            let key = catalog
                .clone()
                .or_else(|| aliases.get(dated).cloned().flatten())
                .unwrap_or_else(|| dated.clone());
            register(&mut aliases, base, &key);
        }
    }
    titles
        .into_iter()
        .map(|(_, dated, catalog)| {
            catalog
                .or_else(|| aliases.get(&dated).cloned().flatten())
                .unwrap_or(dated)
        })
        .collect()
}

struct Video<'a> {
    id: &'a Value,
    title: &'a str,
    poster: &'a Value,
    seconds: f64,
    episodes: usize,
}
impl Video<'_> {
    fn top(entries: IndexMap<String, Self>, show: bool) -> Vec<Value> {
        let mut list = entries.into_values().collect::<Vec<_>>();
        list.sort_by(|a, b| b.seconds.total_cmp(&a.seconds));
        list.into_iter()
            .take(5)
            .map(|v| {
                let mut row =
                    json!({"id":v.id,"title":v.title,"poster":v.poster,"seconds":v.seconds});
                if show {
                    row["episodes"] = json!(v.episodes);
                }
                row
            })
            .collect()
    }
}

fn video(year: i32, rows: &[(&Value, NaiveDate)]) -> Value {
    let mut calendar = Calendar::default();
    let mut shows = IndexMap::new();
    let mut movies = IndexMap::new();
    let mut genres = IndexMap::<String, f64>::new();
    let mut episodes = HashSet::new();
    let mut daily = HashMap::<(String, NaiveDate), f64>::new();
    let mut binges = IndexMap::new();
    for ((r, day), key) in rows.iter().copied().zip(title_keys(rows)) {
        let seconds = num(&r["seconds"]);
        calendar.record(day, seconds, None);
        for name in video_genres(&r["genres"]) {
            *genres.entry(name).or_default() += seconds;
        }
        let movie = r["media_type"] == "movie";
        if !movie && r["series_id"].is_null() {
            continue;
        }
        let records = if movie { &mut movies } else { &mut shows };
        let entry = records.entry(key.clone()).or_insert_with(|| Video {
            id: if movie {
                &r["media_id"]
            } else {
                &r["series_id"]
            },
            title: if movie {
                &r["title"]
            } else {
                &r["series_title"]
            }
            .as_str()
            .unwrap_or("Unknown"),
            poster: &r["poster"],
            seconds: 0.,
            episodes: 0,
        });
        entry.seconds += seconds;
        if entry.poster.is_null() {
            entry.poster = &r["poster"];
        }
        if movie {
            continue;
        }
        let episode = if !r["season_number"].is_null() && !r["episode_number"].is_null() {
            format!("{key}|s{}e{}", r["season_number"], r["episode_number"])
        } else {
            format!("{key}|file:{}", r["media_id"])
        };
        if episodes.insert(episode.clone()) {
            entry.episodes += 1;
        }
        let previous = daily.entry((episode, day)).or_default();
        if *previous < 300. && *previous + seconds >= 300. {
            let binge = binges
                .entry((key, day))
                .or_insert((entry.title, entry.poster, 0usize));
            binge.2 += 1;
        }
        *previous += seconds;
    }
    let binge=binges.into_iter().min_by_key(|(_,v)|std::cmp::Reverse(v.2))
        .filter(|(_,v)|v.2>=2).map(|((_,day),(title,poster,episodes))|
            json!({"day":day.to_string(),"title":title,"poster":poster,"episodes":episodes}));
    let busiest = calendar
        .busiest(false)
        .map(|(day, v)| json!({"day":day.to_string(),"seconds":v.seconds}));
    let mut genres = genres.into_iter().collect::<Vec<_>>();
    genres.sort_by(|a, b| b.1.total_cmp(&a.1));
    let top_genres = genres
        .into_iter()
        .take(5)
        .map(|(name, seconds)| json!({"name":name,"seconds":seconds}))
        .collect::<Vec<_>>();
    json!({
        "year":year,"seconds":calendar.seconds,"days":calendar.days.len(),
        "movies":movies.len(),"episodes":episodes.len(),"shows":shows.len(),
        "topGenres":top_genres,"topShows":Video::top(shows,true),"topMovies":Video::top(movies,false),
        "binge":binge,"longestStreak":calendar.longest(1),"months":calendar.months,
        "weekdays":calendar.weekdays,"busiestDay":busiest
    })
}

struct Game<'a> {
    title: &'a Value,
    cover: &'a Value,
    seconds: f64,
    sessions: usize,
    last: &'a str,
}

fn games(rows: &[(&Value, NaiveDateTime)]) -> Option<Value> {
    let mut games = IndexMap::new();
    let mut calendar = Calendar::default();
    let mut genres = Genres::default();
    let mut seconds = 0.;
    let mut shared = false;
    let mut longest = 0.;
    let mut session = Value::Null;
    for &(row, start) in rows {
        let played = num(&row["seconds"]);
        let stamp = text(&row["startedAt"]);
        seconds += played;
        shared |= row["profileId"].is_null();
        let game = games.entry(text(&row["slug"])).or_insert_with(|| Game {
            title: &row["title"],
            cover: &row["cover"],
            seconds: 0.,
            sessions: 0,
            last: "",
        });
        game.seconds += played;
        if stamp >= game.last {
            game.title = &row["title"];
            if !row["cover"].is_null() {
                game.cover = &row["cover"];
            }
            game.last = stamp;
        }
        genres.add(
            row["genres"].as_array().into_iter().flatten().map(text),
            played,
        );
        // Estimated imports have no known start date or session length.
        if row["estimated"] == true {
            continue;
        }
        game.sessions += 1;
        calendar.record(start.date(), played, Some(start.hour()));
        if played > longest {
            longest = played;
            session = json!({"title":row["title"],"cover":row["cover"],"seconds":played,"day":start.date().to_string()});
        }
    }
    if seconds < 60. {
        return None;
    }
    let mut games = games.into_iter().collect::<Vec<_>>();
    games.sort_by(|a, b| {
        b.1.seconds.total_cmp(&a.1.seconds).then_with(|| {
            text(a.1.title)
                .to_lowercase()
                .cmp(&text(b.1.title).to_lowercase())
        })
    });
    let top=games.iter().take(5).map(|(slug,game)|json!({
        "slug":slug,"title":game.title,"cover":game.cover,"seconds":game.seconds,"sessions":game.sessions,
    })).collect::<Vec<_>>();
    let busiest = calendar
        .busiest(true)
        .filter(|(_, v)| v.seconds > longest)
        .map(|(day, v)| json!({"day":day.to_string(),"seconds":v.seconds}));
    let average = (calendar.entries >= 2)
        .then(|| calendar.seconds / calendar.entries as f64)
        .filter(|n| *n >= 60.);
    Some(json!({
        "seconds":seconds,"games":games.len(),"sessions":calendar.entries,"days":calendar.days.len(),
        "topGames":top,"longestSession":session,"busiestDay":busiest,"averageSession":average,
        "longestStreak":calendar.longest(2),"topGenres":genres.top(),"timeOfDay":calendar.time_of_day(),
        "months":calendar.months(),"shared":shared,
    }))
}

struct Record<'a> {
    title: &'a Value,
    artist: &'a Value,
    art: &'a Value,
    plays: usize,
    seconds: f64,
}
impl Record<'_> {
    fn top(records: IndexMap<i64, Self>) -> Vec<Value> {
        let mut list = records.into_iter().collect::<Vec<_>>();
        list.sort_by(|a, b| {
            b.1.plays
                .cmp(&a.1.plays)
                .then_with(|| b.1.seconds.total_cmp(&a.1.seconds))
        });
        list.into_iter().take(5).map(|(id,r)|json!({
            "id":id,"title":r.title,"artist":r.artist,"art":r.art,"plays":r.plays,"seconds":r.seconds
        })).collect()
    }
}
#[derive(Default)]
struct Artist<'a> {
    name: String,
    plays: usize,
    seconds: f64,
    ids: HashSet<i64>,
    art: IndexMap<&'a str, usize>,
}
impl Artist<'_> {
    fn top(artists: IndexMap<String, Self>) -> Vec<Value> {
        let mut artists = artists.into_iter().collect::<Vec<_>>();
        artists.sort_by(|a, b| {
            b.1.seconds
                .total_cmp(&a.1.seconds)
                .then_with(|| b.1.plays.cmp(&a.1.plays))
                .then_with(|| a.1.name.to_lowercase().cmp(&b.1.name.to_lowercase()))
        });
        artists.into_iter().take(5).map(|(key,a)|{
            let art=a.art.into_iter().min_by_key(|(_,n)|std::cmp::Reverse(*n)).map(|(art,_)|art);
            json!({"key":key,"name":a.name,"art":art,"plays":a.plays,"seconds":a.seconds,"songs":a.ids.len()})
        }).collect()
    }
}

fn music(rows: &[(&Value, NaiveDateTime)]) -> Option<Value> {
    let mut calendar = Calendar::default();
    let mut genres = Genres::default();
    let mut songs = IndexMap::new();
    let mut artists = IndexMap::new();
    let mut albums = IndexMap::new();
    let mut repeats = IndexMap::new();
    for &(row, start) in rows {
        let seconds = row["seconds"]
            .as_f64()
            .unwrap_or_else(|| num(&row["duration"]))
            .max(0.);
        let day = start.date();
        calendar.record(day, seconds, Some(start.hour()));
        let track = id(&row["trackId"]);
        let song = songs.entry(track).or_insert_with(|| Record {
            title: &row["title"],
            artist: &row["artist"],
            art: &row["art"],
            seconds: 0.,
            plays: 0,
        });
        song.plays += 1;
        song.seconds += seconds;
        let album = albums.entry(id(&row["albumId"])).or_insert_with(|| Record {
            title: &row["album"],
            artist: &row["albumArtist"],
            art: &row["art"],
            seconds: 0.,
            plays: 0,
        });
        album.plays += 1;
        album.seconds += seconds;
        if album.art.is_null() {
            album.art = &row["art"];
        }
        let mut name = matching::primary(text(&row["artist"]));
        if name.is_empty() {
            name = text(&row["artist"]).into();
        }
        let mut key = matching::name_key(&name);
        if key.is_empty() {
            key = name.to_lowercase();
        }
        let artist = artists.entry(key).or_insert_with(|| Artist {
            name,
            ..Default::default()
        });
        artist.plays += 1;
        artist.seconds += seconds;
        artist.ids.insert(track);
        if let Some(art) = row["art"].as_str().filter(|s| !s.is_empty()) {
            *artist.art.entry(art).or_default() += 1;
        }
        genres.add(text(&row["genre"]).split([';', ',', '\0']), seconds);
        repeats.entry((track, day)).or_insert((row, 0usize)).1 += 1;
    }
    if calendar.seconds < 60. {
        return None;
    }
    let busiest = calendar
        .busiest(true)
        .filter(|_| calendar.days.len() >= 2)
        .map(|(day, v)| json!({"day":day.to_string(),"seconds":v.seconds,"plays":v.plays}));
    let repeated=repeats.into_iter().min_by_key(|((_,day),(_,count))|(std::cmp::Reverse(*count),*day))
        .filter(|(_,(_,count))|*count>=3).map(|((_,day),(row,count))|json!({
            "day":day.to_string(),"title":row["title"],"artist":row["artist"],"art":row["art"],"plays":count
        }));
    let first = rows.first().filter(|_| songs.len() >= 2).map(|(r, start)| {
        json!({
            "day":start.date().to_string(),"title":r["title"],"artist":r["artist"],"art":r["art"]
        })
    });
    Some(json!({
        "seconds":calendar.seconds,"plays":rows.len(),"songs":songs.len(),"artists":artists.len(),
        "albums":albums.len(),"days":calendar.days.len(),"topSongs":Record::top(songs),
        "topArtists":Artist::top(artists),"topAlbums":Record::top(albums),"topGenres":genres.top(),
        "longestStreak":calendar.longest(2),"busiestDay":busiest,"onRepeat":repeated,
        "timeOfDay":calendar.time_of_day(),"firstSong":first,"months":calendar.months(),
    }))
}

fn local_time(s: &str) -> Option<NaiveDateTime> {
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&Local).naive_local());
    }
    NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f")
        .ok()
        .or_else(|| NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f").ok())
        .or_else(|| {
            NaiveDate::parse_from_str(s, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
        })
}

/// The caller supplies only records visible to the selected profile. Game
/// sessions with no profile ID are historical records shared on this PC.
pub fn summary(year: i32, rows: &[Value], plays: &[Value], sessions: &[Value]) -> Value {
    let mut years = BTreeSet::from([year]);
    let watched = rows
        .iter()
        .filter_map(|r| {
            let day = NaiveDate::parse_from_str(text(&r["day"]), "%Y-%m-%d").ok()?;
            years.insert(day.year());
            (day.year() == year && num(&r["seconds"]) >= 1.).then_some((r, day))
        })
        .collect::<Vec<_>>();
    let mut songs = plays
        .iter()
        .filter_map(|r| {
            let stamp = r["playedAt"].as_f64()? as i64;
            let start = Local.timestamp_millis_opt(stamp).single()?.naive_local();
            years.insert(start.year());
            (start.year() == year).then_some((r, start))
        })
        .collect::<Vec<_>>();
    songs.sort_by_key(|(r, _)| num(&r["playedAt"]) as i64);
    let played = sessions
        .iter()
        .filter_map(|r| {
            if num(&r["seconds"]) <= 0. {
                return None;
            }
            let start = local_time(text(&r["startedAt"]))?;
            years.insert(start.year());
            (start.year() == year).then_some((r, start))
        })
        .collect::<Vec<_>>();
    json!({"year":year,"years":years.into_iter().rev().collect::<Vec<_>>(),"stats":video(year,&watched),
        "musicStats":music(&songs),"gameStats":games(&played)})
}

#[cfg(test)]
mod tests;
