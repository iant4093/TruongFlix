use super::{parsed, selectors::movie_copy, Title};
use crate::desktop::{allowed, inside, permits, rows};
use crate::library::{array, text};
use crate::*;
use rusqlite::{types::Value as Parameter, Connection};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Projection<'a> {
    History,
    Queue(&'a [&'a str]),
    Home,
    Shelves,
    Technical,
    Movie(i64),
    Series(i64),
}

// Never select legacy progress columns from the media tables. These fields
// belong to the profile, including on databases upgraded from a single user.
const TITLE: &str = "m.id, m.tmdb_id, m.certification, ps.last_watched_at AS ps_last";
const CARD: &str = ",m.title,m.overview,m.year,m.genres,m.poster_path,m.backdrop_path,m.logo_path,
        m.vote_average,m.created_at,m.imdb_id,m.imdb_rating,m.imdb_votes,m.rt_score,m.metacritic";
const TECH: &str = ",m.file_path,m.resolution,m.hdr_format,m.file_size";
// Extract track data only. Chapter lists can be large and aren't needed for filtering.
const TRACKS: &str = ",CASE WHEN json_valid(m.media_info) THEN
        json_extract(m.media_info,'$.audio','$.subs') END AS tracks";
const STATE: &str = ",ps.progress_seconds AS ps_progress,
        ps.watched AS ps_watched,ps.watch_changed_at AS ps_changed";
const FILE: &str = ",m.audio_codec,m.video_codec,m.runtime,ps.duration_seconds AS ps_duration,
        CASE WHEN json_valid(m.media_info) THEN json_extract(m.media_info,'$.duration') END AS probe_duration";

fn title_rows(
    db: &Connection,
    profile: i64,
    kind: &str,
    projection: Projection<'_>,
) -> Result<Vec<Value>> {
    let mut columns = TITLE.to_string();
    // Related cards need everyone's summary, but the full cast and guide
    // can be large. Load those only for the requested title and its copies.
    let mut args = vec![Parameter::Integer(profile)];
    let cards = !matches!(projection, Projection::History | Projection::Queue(_));
    let (table, predicate) = if kind == "movie" {
        columns.push_str(TECH);
        if projection != Projection::History {
            columns.push_str(STATE);
        }
        if cards {
            columns.push_str(FILE);
            columns.push_str(",m.tagline,m.stinger,m.collection_id,m.collection_name");
        }
        if projection == Projection::Technical {
            columns.push_str(TRACKS);
        }
        if let Projection::Movie(key) = projection {
            args.push(Parameter::Integer(key));
            columns.push_str(
                ",CASE WHEN m.id=?2 OR m.tmdb_id=(SELECT tmdb_id FROM movies WHERE id=?2)
                THEN m.cast_crew END AS cast_crew",
            );
        }
        ("movies", "m.awaiting_download=0")
    } else {
        if cards {
            columns.push_str(",m.tmdb_status,m.next_episode");
        }
        if projection == Projection::Technical {
            columns.push_str(",m.number_of_seasons");
        }
        if let Projection::Series(key) = projection {
            args.push(Parameter::Integer(key));
            columns.push_str(
                ",CASE WHEN m.id=?2 THEN m.imdb_season_ratings END AS imdb_season_ratings,
                CASE WHEN m.id=?2 THEN m.cast_crew END AS cast_crew",
            );
        }
        (
            "tv_series",
            "NOT EXISTS(SELECT 1 FROM episodes WHERE series_id=m.id AND awaiting_download=1)
          OR EXISTS(SELECT 1 FROM episodes WHERE series_id=m.id AND awaiting_download=0)",
        )
    };
    if matches!(projection, Projection::Shelves | Projection::Technical) {
        columns.push_str(",m.cast_crew");
    }
    let subset = if let Projection::Queue(keys) = projection {
        // Bind IDs as arrays so a long queue never exceeds SQLite's parameter
        // limit. Keep *all* versions of a requested movie for copy selection.
        let ids = |prefix: &str| -> Parameter {
            let ids = keys
                .iter()
                .filter_map(|key| key.strip_prefix(prefix)?.parse::<i64>().ok())
                .collect::<Vec<_>>();
            Parameter::Text(json!(ids).to_string())
        };
        columns.push_str(",m.title");
        if kind == "movie" {
            args.extend([ids("movie-"), ids("movie:")]);
            "AND (m.id IN (SELECT value FROM json_each(?2)) OR
             m.tmdb_id IN (SELECT value FROM json_each(?3)
               UNION SELECT tmdb_id FROM movies WHERE id IN (SELECT value FROM json_each(?2))))"
        } else {
            args.extend([ids("tv-"), ids("tv:"), ids("episode-")]);
            "AND m.id IN (SELECT value FROM json_each(?2)
              UNION SELECT id FROM tv_series WHERE tmdb_id IN (SELECT value FROM json_each(?3))
              UNION SELECT series_id FROM episodes WHERE id IN (SELECT value FROM json_each(?4)))"
        }
    } else {
        ""
    };
    if cards {
        columns.push_str(CARD);
        columns.push_str(&format!(",CASE WHEN ps.my_list=1 OR EXISTS(
            SELECT 1 FROM browse_saved b WHERE b.profile_id=?1 AND b.kind='{kind}' AND b.tmdb_id=m.tmdb_id)
            THEN 1 ELSE 0 END AS listed"));
    }
    rows(db,&format!("SELECT {columns} FROM {table} m
         LEFT JOIN profile_state ps ON ps.profile_id=?1 AND ps.media_type='{kind}' AND ps.media_id=m.id
         WHERE ({predicate}) {subset} ORDER BY m.id"),rusqlite::params_from_iter(args))
}

fn episode_rows(
    db: &Connection,
    profile: i64,
    projection: Projection<'_>,
    shows: &[Value],
) -> Result<Vec<Value>> {
    if shows.is_empty() {
        return Ok(vec![]);
    }
    if projection == Projection::History {
        return rows(
            db,
            "SELECT id,series_id,file_path FROM episodes WHERE awaiting_download=0",
            [],
        );
    }
    let mut args = vec![Parameter::Integer(profile)];
    let tracks = if projection == Projection::Technical {
        TRACKS
    } else {
        ""
    };
    let queue = matches!(projection, Projection::Queue(_));
    let file = if queue { "" } else { FILE };
    let subset = if queue {
        let ids = shows.iter().map(|row| id(&row["id"])).collect::<Vec<_>>();
        args.push(Parameter::Text(json!(ids).to_string()));
        "AND m.series_id IN (SELECT value FROM json_each(?2))"
    } else {
        ""
    };
    let detail = if queue {
        ",m.title"
    } else if matches!(projection, Projection::Shelves | Projection::Technical) {
        ",m.title,m.overview,m.still_path"
    } else if let Projection::Series(key) = projection {
        args.push(Parameter::Integer(key));
        ",CASE WHEN m.series_id=?2 THEN m.title END AS title,
          CASE WHEN m.series_id=?2 THEN m.overview END AS overview,
          CASE WHEN m.series_id=?2 THEN m.still_path END AS still_path"
    } else {
        ""
    };
    rows(db,&format!("SELECT m.id,m.series_id,m.season_number,m.episode_number,ps.last_watched_at AS ps_last
        {TECH}{STATE}{file}{tracks}{detail} FROM episodes m
        LEFT JOIN profile_state ps ON ps.profile_id=?1 AND ps.media_type='episode' AND ps.media_id=m.id
        WHERE m.awaiting_download=0 {subset} ORDER BY m.series_id,m.season_number,m.episode_number,m.id"),rusqlite::params_from_iter(args))
}

fn overrides(db: &Connection, sql: &str) -> Result<HashMap<String, Value>> {
    Ok(rows(db, sql, [])?
        .into_iter()
        .filter_map(|r| {
            let value = parsed(&r["data"]);
            value
                .is_object()
                .then(|| (text(&r["item"]).to_owned(), value))
        })
        .collect())
}

fn apply_overrides(
    row: &mut Value,
    kind: &str,
    edits: &HashMap<String, Value>,
    art: &HashMap<String, Value>,
) {
    let tmdb = id(&row["tmdb_id"]);
    let key = if tmdb > 0 {
        format!("{kind}:{tmdb}")
    } else {
        format!("{kind}-{}", id(&row["id"]))
    };
    if let Some(edit) = edits.get(&key) {
        for field in ["title", "overview"] {
            if !text(&edit[field]).is_empty() {
                row[field] = edit[field].clone()
            }
        }
        if id(&edit["year"]) > 0 {
            row["year"] = edit["year"].clone()
        }
        if edit["genres"].is_array() {
            row["genres"] = json!(edit["genres"].to_string())
        }
        row["metadata"] = edit.clone();
    }
    if let Some(paths) = art.get(&key) {
        for field in ["poster", "backdrop", "logo"] {
            if !text(&paths[field]).is_empty() {
                row[format!("{field}_path")] = paths[field].clone()
            }
        }
    }
}

pub(super) fn load(
    db: &Connection,
    p: &Value,
    settings: &Value,
    projection: Projection<'_>,
) -> Result<Vec<Title>> {
    let owner = id(&p["id"]);
    let blocked = array(&settings["incompleteFiles"])
        .iter()
        .filter_map(Value::as_str)
        .collect::<HashSet<_>>();
    // Take one snapshot even if the app is scanning or saving progress.
    let snapshot = db
        .is_autocommit()
        .then(|| db.unchecked_transaction())
        .transpose()?;
    let movies = title_rows(db, owner, "movie", projection)?;
    let shows = title_rows(db, owner, "tv", projection)?;
    let episodes = episode_rows(db, owner, projection, &shows)?;
    let (folders, edits, art) = if projection == Projection::History {
        (vec![], HashMap::new(), HashMap::new())
    } else if matches!(projection, Projection::Queue(_)) {
        (
            vec![],
            overrides(db, "SELECT item,data FROM metadata_overrides")?,
            HashMap::new(),
        )
    } else {
        (
            rows(db, "SELECT root,name FROM video_libraries", [])?,
            overrides(db, "SELECT item,data FROM metadata_overrides")?,
            overrides(db, "SELECT item,data FROM artwork_overrides")?,
        )
    };
    if let Some(snapshot) = snapshot {
        snapshot.commit()?;
    }
    let prepare = |mut file: Value| -> Option<Value> {
        let path = text(&file["file_path"]);
        if !permits(p, path) {
            return None;
        }
        let incomplete = blocked.contains(path);
        if !folders.is_empty() {
            let names = folders
                .iter()
                .filter(|r| inside(path, text(&r["root"])))
                .map(|r| r["name"].clone())
                .collect();
            file["libraries"] = Value::Array(names);
        }
        if incomplete {
            file["blocked"] = json!(true)
        }
        Some(file)
    };
    let mut groups = Vec::<Vec<Value>>::new();
    let mut matched = HashMap::new();
    let mut singles = Vec::new();
    for file in movies.into_iter().filter_map(prepare) {
        if let Some(tmdb) = file["tmdb_id"].as_i64() {
            let i = *matched.entry(tmdb).or_insert_with(|| {
                groups.push(vec![]);
                groups.len() - 1
            });
            groups[i].push(file);
        } else {
            singles.push(vec![file])
        }
    }
    let mut titles = Vec::with_capacity(groups.len() + singles.len() + shows.len());
    for mut files in groups.into_iter().chain(singles) {
        let selected = movie_copy(&files);
        let row = &mut files[selected];
        if !allowed(p, text(&row["file_path"]), &row["certification"]) {
            continue;
        }
        apply_overrides(row, "movie", &edits, &art);
        titles.push(Title {
            show: None,
            files,
            selected,
        });
    }
    let mut by_series = HashMap::<i64, Vec<Value>>::new();
    for file in episodes.into_iter().filter_map(prepare) {
        by_series
            .entry(id(&file["series_id"]))
            .or_default()
            .push(file);
    }
    for mut show in shows {
        let files = by_series.remove(&id(&show["id"])).unwrap_or_default();
        let path = files.first().map_or("", |file| text(&file["file_path"]));
        if !allowed(p, path, &show["certification"]) {
            continue;
        }
        apply_overrides(&mut show, "tv", &edits, &art);
        titles.push(Title {
            show: Some(show),
            files,
            selected: 0,
        });
    }
    Ok(titles)
}
