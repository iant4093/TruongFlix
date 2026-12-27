//! Read the running desktop's database without rescanning files or importing
//! them into the standalone server. Only the explicit card and detail fields
//! below are safe to return to a remote device.
use crate::library::{array, num, recent_first, remaining, text, unique, version_label};
use crate::*;
use rand::seq::SliceRandom;
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};

pub(super) mod preferences;
pub(super) mod queue;
mod read;
mod selectors;
pub(super) mod technical;
use read::{load, Projection};
use selectors::{badges, duration, episode_label, progress, Selection};

#[cfg(test)]
mod tests;

struct Title {
    show: Option<Value>,
    files: Vec<Value>,
    selected: usize,
}

impl Title {
    fn movie(&self) -> bool {
        self.show.is_none()
    }
    fn row(&self) -> &Value {
        self.show
            .as_ref()
            .unwrap_or_else(|| &self.files[self.selected])
    }
    fn kind(&self) -> &'static str {
        if self.movie() {
            "movie"
        } else {
            "tv"
        }
    }
    fn key(&self) -> String {
        format!("{}-{}", self.kind(), id(&self.row()["id"]))
    }
    fn identity(&self) -> String {
        let tmdb = id(&self.row()["tmdb_id"]);
        if tmdb > 0 {
            format!("{}:{tmdb}", self.kind())
        } else {
            self.key()
        }
    }
    fn track(&self, file: &Value) -> Value {
        let name = text(&self.row()["title"]);
        let label = if self.movie() {
            name.to_owned()
        } else {
            format!(
                "{name} · {} “{}”",
                episode_label(file),
                text(&file["title"])
            )
        };
        json!({"type":if self.movie() {"movie"}else{"episode"},"id":file["id"],"label":label,
            "resume":if file["ps_watched"]==1 {0.}else{num(&file["ps_progress"])}})
    }
    fn matches(&self, kind: &str, media: i64) -> bool {
        kind == self.kind()
            && if self.movie() {
                self.files.iter().any(|f| id(&f["id"]) == media)
            } else {
                id(&self.row()["id"]) == media
            }
    }
}

/// Match the same visible copies as the movie card, including when a
/// connected client selected a different edition from the current default.
pub(super) fn movie_editions(
    db: &Connection,
    p: &Value,
    settings: &Value,
    media: i64,
) -> Result<Vec<i64>> {
    let key = format!("movie-{media}");
    let titles = load(db, p, settings, Projection::Queue(&[&key]))?;
    let title = titles
        .iter()
        .find(|t| t.matches("movie", media))
        .ok_or_else(|| Error::new(404, "Not found"))?;
    if id(&title.row()["tmdb_id"]) <= 0 {
        return Ok(vec![media]);
    }
    Ok(title.files.iter().map(|f| id(&f["id"])).collect())
}

pub fn visible(
    db: &Connection,
    p: &Value,
    settings: &Value,
) -> Result<HashMap<(String, i64), String>> {
    let titles = load(db, p, settings, Projection::History)?;
    let mut keys = HashMap::new();
    for title in titles {
        let key = title.key();
        let kind = if title.movie() { "movie" } else { "episode" };
        for file in &title.files {
            keys.insert((kind.into(), id(&file["id"])), key.clone());
        }
    }
    Ok(keys)
}

fn parsed(value: &Value) -> Value {
    value
        .as_str()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default()
}

fn next_air(show: &Value) -> Option<String> {
    let episode = parsed(&show["next_episode"]);
    let date = chrono::NaiveDate::parse_from_str(text(&episode["air_date"]), "%Y-%m-%d").ok()?;
    (date >= chrono::Local::now().date_naive()).then(|| {
        format!(
            "S{}:E{} · {}",
            id(&episode["season"]),
            id(&episode["episode"]),
            date.format("%b %-d")
        )
    })
}

struct Card<'a> {
    item: Value,
    title: &'a Title,
    genres: Vec<String>,
    selection: Selection<'a>,
}

impl<'a> Card<'a> {
    fn new(title: &'a Title) -> Self {
        let r = title.row();
        let movie = title.movie();
        let selection = Selection::new(title);
        let rated = |key: &str| r[key].as_str().filter(|v| !v.is_empty());
        let genres = wrapped::video_genres(&r["genres"]);
        let names = unique(
            title
                .files
                .iter()
                .flat_map(|f| array(&f["libraries"]).iter().cloned()),
        );
        let mut item = json!({
            "key": title.key(),"kind":title.kind(),"lastWatchedAt":r["ps_last"],"libraries":names,
            "tmdbId": (movie||id(&r["tmdb_id"])>0).then_some(&r["tmdb_id"]),
            "title": r["title"],"year": r["year"],"overview":text(&r["overview"]),
            "poster":r["poster_path"],"logo":r["logo_path"],
            "backdrop":r["backdrop_path"].as_str().map(|s|s.replacen("/t/p/original/","/t/p/w1280/",1)),
            "certification":rated("certification"),"imdbId":rated("imdb_id"),
            "imdbRating": r["imdb_rating"],"imdbVotes":r["imdb_votes"],
            "rtScore":r["rt_score"],"metacritic":r["metacritic"],
            "stinger":rated("stinger").filter(|s|matches!(*s,"during"|"after"|"both")),
            "runtime":r["runtime"],"seasonCount":selection.seasons(),
            "genres":array(&parsed(&r["genres"])),"tagline":r["tagline"],
            "myList":if movie { title.files.iter().any(|v|v["listed"]==1) }else{ r["listed"]==1 },
            "watched":selection.watched,"badges":badges(title),
            "status":r["tmdb_status"],"nextAir":next_air(r)
        });
        if let Some(edit) = r.get("metadata") {
            item["metadata"] = edit.clone()
        }
        Self {
            item,
            title,
            genres,
            selection,
        }
    }

    fn continuing(&self) -> Option<Value> {
        if text(&self.item["lastWatchedAt"]).is_empty() {
            return None;
        }
        let file = self.selection.current?;
        let elapsed = num(&file["ps_progress"]);
        let length = duration(file);
        let mut hints = Vec::new();
        if !self.title.movie() {
            hints.push(episode_label(file));
        }
        if elapsed <= 0. {
            hints.push("Next Up".into());
        } else {
            let left = remaining(length - elapsed);
            if !left.is_empty() {
                hints.push(left)
            }
        }
        let mut item = self.item.clone();
        item["progress"] = json!(if length > 0. {
            (elapsed / length).clamp(0., 1.)
        } else {
            0.
        });
        item["hint"] = json!(hints.join(" · "));
        Some(item)
    }

    fn related(&self) -> Value {
        let mut item = self.item.clone();
        item["myList"] = json!(false);
        item["watched"] = json!(false);
        item
    }
    fn votes(&self) -> f64 {
        num(&self.title.row()["vote_average"])
    }
}

pub fn home(db: &Connection, p: &Value, settings: &Value) -> Result {
    let titles = load(db, p, settings, Projection::Home)?;
    let cards = titles.iter().map(Card::new).collect::<Vec<_>>();
    let mut newest = cards.iter().collect::<Vec<_>>();
    newest
        .sort_by(|a, b| text(&b.title.row()["created_at"]).cmp(text(&a.title.row()["created_at"])));
    let mut rows = vec![];
    let mut push = |title: &str, items: Vec<Value>| {
        if !items.is_empty() {
            let mut row = json!({"title":title});
            row["items"] = Value::Array(items);
            rows.push(row);
        }
    };
    let active = cards
        .iter()
        .filter_map(Card::continuing)
        .collect::<Vec<_>>();
    push("Continue Watching", recent_first(active));
    push(
        "My List",
        cards
            .iter()
            .filter(|c| c.item["myList"] == true)
            .map(|c| c.item.clone())
            .collect(),
    );
    push(
        "Recently Added",
        newest.iter().take(24).map(|c| c.item.clone()).collect(),
    );
    for (label, movie) in [("TV Shows", false), ("Movies", true)] {
        push(
            label,
            newest
                .iter()
                .filter(|c| c.title.movie() == movie)
                .take(40)
                .map(|c| c.item.clone())
                .collect(),
        );
    }
    let mut groups: Vec<(&str, Vec<&Card>)> = vec![];
    for card in &cards {
        for genre in &card.genres {
            if let Some((_, list)) = groups.iter_mut().find(|(name, _)| *name == genre) {
                list.push(card);
            } else {
                groups.push((genre, vec![card]))
            }
        }
    }
    groups.sort_by_key(|(_, list)| std::cmp::Reverse(list.len()));
    for (genre, mut list) in groups.into_iter().take(6) {
        list.sort_by(|a, b| b.votes().total_cmp(&a.votes()));
        push(
            genre,
            list.into_iter().take(40).map(|c| c.item.clone()).collect(),
        );
    }
    let featured = cards
        .iter()
        .filter(|c| !text(&c.item["backdrop"]).is_empty() && !text(&c.item["overview"]).is_empty())
        .collect::<Vec<_>>()
        .choose(&mut rand::thread_rng())
        .map(|c| c.item.clone());
    let mut result = json!({"featured":featured});
    result["rows"] = Value::Array(rows);
    result["all"] = Value::Array(cards.into_iter().map(|c| c.item).collect());
    Ok(result)
}

fn version(file: &Value, movie: bool) -> Value {
    let mut item = progress(file, movie);
    item["label"] = json!(version_label(file, id(&file["file_size"])));
    item
}

fn related_titles(card: &Card, candidates: &[Title]) -> (Vec<Value>, Value) {
    let mut similar = vec![];
    let mut parts = vec![];
    let target = card.title.row();
    let collection = id(&target["collection_id"]);
    for other in candidates {
        let row = other.row();
        if collection > 0 && other.movie() && id(&row["collection_id"]) == collection {
            parts.push(other);
        }
        if std::ptr::eq(card.title, other)
            || row["tmdb_id"].is_null()
            || (!other.movie() && id(&row["tmdb_id"]) <= 0)
            || card.genres.is_empty()
        {
            continue;
        }
        let common = wrapped::video_genres(&row["genres"])
            .iter()
            .filter(|g| card.genres.contains(*g))
            .count();
        if common == 0 {
            continue;
        }
        let bonus = if other.movie() == card.title.movie() {
            3.
        } else {
            0.
        };
        let score = 10. * common as f64 + bonus + num(&row["vote_average"]) / 2.;
        similar.push((score, other));
    }
    similar.sort_by(|a, b| b.0.total_cmp(&a.0));
    let similar = similar
        .into_iter()
        .take(9)
        .map(|(_, t)| Card::new(t).related())
        .collect();
    let collection = if parts.len() > 1 {
        parts.sort_by_key(|t| id(&t.row()["year"]));
        json!({"name":target["collection_name"].as_str().unwrap_or("Collection"),
            "items":parts.into_iter().take(24).map(|t|Card::new(t).related()).collect::<Vec<_>>()})
    } else {
        Value::Null
    };
    (similar, collection)
}

pub fn title(db: &Connection, p: &Value, settings: &Value, key: &str) -> Result {
    let missing = || Error::new(404, "Not found");
    let (kind, number) = key.split_once('-').ok_or_else(missing)?;
    if !matches!(kind, "movie" | "tv") || !number.bytes().all(|c| c.is_ascii_digit()) {
        return Err(missing());
    }
    let media = number.parse::<i64>().map_err(|_| missing())?;
    let projection = if kind == "movie" {
        Projection::Movie(media)
    } else {
        Projection::Series(media)
    };
    let titles = load(db, p, settings, projection)?;
    let selected = titles
        .iter()
        .find(|t| t.matches(kind, media))
        .ok_or_else(missing)?;
    let card = Card::new(selected);
    let row = card.title.row();
    let movie = card.title.movie();
    let play = card.selection.play.map(|file| card.title.track(file));
    let episodes=card.selection.episodes.iter().map(|e|{
        let f=e.file;
        let mut value=progress(f,false);
        crate::library::merge(&mut value,&json!({"season":f["season_number"],"episode":f["episode_number"],
            "title":f["title"],"overview":f["overview"],"still":f["still_path"],"runtime":f["runtime"]}));
        if e.copies.len()>1 {
            value["versions"]=Value::Array(e.copies.iter().map(|f|version(f,false)).collect());
        }
        value
    }).collect::<Vec<_>>();
    let roster = parsed(&row["cast_crew"]);
    let cast = array(&roster).iter().filter(|c| text(&c["job"]).is_empty());
    let people=cast.clone().take(16).map(|c|{
        let mut person=json!({"name":c["name"],"role":c["character"].as_str().filter(|s|!s.is_empty()),"photo":c["profile_path"]});
        if let Some(identifier)=c.get("id"){person["id"]=identifier.clone()}
        person
    }).collect::<Vec<_>>();
    let crew = array(&roster)
        .iter()
        .filter(|c| matches!(text(&c["job"]), "Director" | "Creator"))
        .map(|c| json!({"name":c["name"],"role":c["job"],"photo":c["profile_path"]}))
        .collect::<Vec<_>>();
    let mut ratings = json!({});
    if let Some(seasons) = parsed(&row["imdb_season_ratings"]).as_object() {
        for (name, season) in seasons {
            if let Ok(n) = name.parse::<i32>() {
                if num(&season["rating"]) > 0. {
                    ratings[n.to_string()] = season["rating"].clone()
                }
            }
        }
    }
    let (similar, collection) = related_titles(&card, &titles);
    let mut result = json!({"item":card.item,"cast":cast.take(6).map(|c|&c["name"]).collect::<Vec<_>>(),
        "play":play,"people":people,"crew":crew,"seasonRatings":ratings,"similar":similar,"collection":collection});
    result["episodes"] = Value::Array(episodes);
    if movie && card.title.files.len() > 1 {
        let mut versions = card
            .title
            .files
            .iter()
            .filter(|f| f["blocked"] != true)
            .collect::<Vec<_>>();
        versions.sort_by(|a, b| selectors::quality(b).total_cmp(&selectors::quality(a)));
        result["versions"] = Value::Array(versions.into_iter().map(|f| version(f, true)).collect());
    }
    Ok(result)
}
