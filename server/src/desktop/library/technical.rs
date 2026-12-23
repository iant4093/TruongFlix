//! Profile-visible facts for the library filters and collection cards. File
//! paths and raw probe data are internal to the adapter.
use super::{duration, load, parsed, selectors::technology, Projection, Selection, Title};
use crate::desktop::{inside, rows};
use crate::library::{array, num, text, unique};
use crate::shelves::admin;
use crate::*;
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};

#[derive(serde::Deserialize)]
struct RequiredEpisode {
    episode_number: i64,
}

struct References {
    external: HashMap<(bool, i64), Vec<Value>>,
    seasons: HashMap<(i64, i64), Vec<RequiredEpisode>>,
    studios: HashMap<String, Value>,
}

impl References {
    fn read(db: &Connection) -> Result<Self> {
        let mut external = HashMap::<_, Vec<Value>>::new();
        for r in rows(db, "SELECT media_type,media_id,language FROM subtitles", [])? {
            external
                .entry((r["media_type"] == "movie", id(&r["media_id"])))
                .or_default()
                .push(r["language"].clone());
        }
        // Only the episode numbers are needed. Read each cached guide in turn
        // so plots and artwork for the whole library don't stay in memory.
        let mut seasons = HashMap::new();
        let mut stmt = db.prepare_cached(
            "SELECT c.series_tmdb_id,c.season_number,c.episodes
            FROM season_cache c JOIN tv_series s ON s.tmdb_id=c.series_tmdb_id
            WHERE c.season_number>0 AND lower(s.tmdb_status) IN ('ended','canceled')",
        )?;
        let mut cursor = stmt.query([])?;
        while let Some(r) = cursor.next()? {
            let guide = r
                .get_ref(2)?
                .as_str()
                .ok()
                .and_then(|s| serde_json::from_str(s).ok());
            if let Some(guide) = guide {
                seasons.insert((r.get(0)?, r.get(1)?), guide);
            }
        }
        let studios = rows(db, "SELECT item,studios FROM library_studios", [])?
            .into_iter()
            .filter_map(|r| {
                let names = parsed(&r["studios"]);
                names
                    .is_array()
                    .then(|| (text(&r["item"]).to_owned(), names))
            })
            .collect();
        Ok(Self {
            external,
            seasons,
            studios,
        })
    }

    fn complete(&self, show: &Value, selection: &Selection<'_>) -> bool {
        let tmdb = id(&show["tmdb_id"]);
        let count = id(&show["number_of_seasons"]);
        if tmdb <= 0 || count <= 0 || count > selection.episodes.len() as i64 {
            return false;
        }
        let available = selection
            .episodes
            .iter()
            .map(|e| (id(&e.file["season_number"]), id(&e.file["episode_number"])))
            .collect::<HashSet<_>>();
        (1..=count).all(|season| {
            self.seasons.get(&(tmdb, season)).is_some_and(|guide| {
                !guide.is_empty()
                    && guide
                        .iter()
                        .all(|e| available.contains(&(season, e.episode_number)))
            })
        })
    }
}

fn locations(title: &Title, roots: &[Value]) -> Vec<Value> {
    unique(title.files.iter().filter_map(|file| {
        let n = roots
            .iter()
            .position(|root| inside(text(&file["file_path"]), text(root)))?;
        let name = text(&roots[n])
            .rsplit(['/', '\\'])
            .find(|s| !s.is_empty())?;
        Some(json!(format!("Folder {} · {name}", n + 1)))
    }))
}

fn facts(title: &Title, key: &str, refs: &References, settings: &Value, owner: bool) -> Value {
    let row = title.row();
    let selection = Selection::new(title);
    let tech = technology(title);
    let movie = title.movie();
    let selected = movie
        .then_some(row)
        .into_iter()
        .chain(selection.episodes.iter().map(|ep| ep.file));
    let mut sound = tech
        .audio
        .split(", ")
        .map(|codec| json!(codec))
        .collect::<Vec<_>>();
    let mut audio = vec![];
    let mut subtitles = vec![];
    let mut missing = false;
    let mut partial = false;
    let mut total = 0.;
    let mut remaining = 0.;
    for file in selected {
        let minutes = if num(&file["runtime"]) > 0. {
            num(&file["runtime"])
        } else {
            (duration(file) / 60.).round()
        };
        total += minutes;
        if file["ps_watched"] != 1 {
            let progress = num(&file["ps_progress"]);
            partial |= progress > 0.;
            remaining += (minutes - progress / 60.).max(0.);
        }
        let tracks = parsed(&file["tracks"]);
        for track in array(&tracks[0]) {
            sound.push(json!(text(&track["codec"]).to_uppercase()));
            audio.push(track["lang"].clone());
        }
        let start = subtitles.len();
        for track in array(&tracks[1]).iter().filter(|s| s["forced"] != true) {
            subtitles.push(json!(track["lang"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("und")));
        }
        if let Some(extra) = refs.external.get(&(movie, id(&file["id"]))) {
            subtitles.extend_from_slice(extra);
        }
        missing |= !tracks.is_null() && start == subtitles.len();
    }
    let cast = parsed(&row["cast_crew"]);
    let people = |crew: bool| {
        array(&cast)
            .iter()
            .filter(|c| text(&c["job"]).is_empty() != crew)
            .filter_map(|c| c["name"].as_str())
            .collect::<Vec<_>>()
    };
    let libraries = unique(
        title
            .files
            .iter()
            .flat_map(|file| array(&file["libraries"]).iter().cloned()),
    );
    let score = if settings["imdbEnabled"] == true && row["imdb_rating"].is_number() {
        num(&row["imdb_rating"])
    } else {
        num(&row["vote_average"])
    };
    let bytes = title
        .files
        .iter()
        .fold(0_i64, |n, f| n.saturating_add(id(&f["file_size"])));
    let mut result = json!({
        "added":text(&row["created_at"]), "library":libraries, "score":score,
        "minutes":total, "left":remaining.round(), "bytes":bytes,
        "people":people(false), "directors":people(true),
        "sound":unique(sound), "audio":unique(audio), "subtitles":unique(subtitles),
    });
    if owner {
        result["locations"] = json!(locations(title, array(&settings["mediaDirectories"])));
    }
    for (field, value) in [
        ("resolution", tech.resolution),
        ("hdr", tech.hdr),
        ("video", tech.video),
        ("last", text(&row["ps_last"])),
        ("franchise", text(&row["collection_name"])),
    ] {
        if !value.is_empty() {
            result[field] = json!(value);
        }
    }
    for field in ["tags", "edition", "sortTitle"] {
        if let Some(value) = row["metadata"].get(field) {
            result[field] = value.clone();
        }
    }
    for (field, flag) in [
        ("partial", partial && !selection.watched),
        (
            "copies",
            title.files.len() > selection.episodes.len().max(1),
        ),
        ("missingSubs", missing),
        ("bad", title.files.iter().all(|f| f["blocked"] == true)),
        ("complete", !movie && refs.complete(row, &selection)),
    ] {
        if flag {
            result[field] = json!(true);
        }
    }
    if !selection.episodes.is_empty() {
        result["episodes"] = json!(selection.episodes.len());
    }
    if let Some(studios) = refs.studios.get(key) {
        result["studios"] = studios.clone();
    }
    if id(&row["collection_id"]) > 0 {
        result["collection"] = row["collection_id"].clone();
    }
    result
}

pub(crate) fn index(db: &Connection, p: &Value, settings: &Value) -> Result {
    let snapshot = db
        .is_autocommit()
        .then(|| db.unchecked_transaction())
        .transpose()?;
    let titles = load(db, p, settings, Projection::Technical)?;
    let refs = References::read(db)?;
    let owner = admin(p);
    let unrestricted = owner || (p["maturity"] == "all" && text(&p["video_access"]).is_empty());
    let collections = rows(
        db,
        if unrestricted {
            "SELECT id,name,backdrop_path,parts FROM collections"
        } else {
            "SELECT id,name FROM collections"
        },
        [],
    )?;
    if let Some(snapshot) = snapshot {
        snapshot.commit()?;
    }
    let mut all = json!({});
    let mut groups = HashSet::new();
    for title in &titles {
        let key = title.identity();
        let facts = facts(title, &key, &refs, settings, owner);
        if let Some(collection) = facts["collection"].as_i64() {
            groups.insert(collection);
        }
        all[key] = facts;
    }
    let franchises = collections
        .into_iter()
        .filter(|r| groups.contains(&id(&r["id"])))
        .map(|r| {
            let mut group = json!({"id":r["id"],"name":r["name"],"parts":[]});
            if unrestricted {
                group["art"] = r["backdrop_path"].clone();
                let parts = parsed(&r["parts"]);
                if parts.is_array() {
                    group["parts"] = parts;
                }
            }
            group
        })
        .collect();
    let mut result = json!({});
    result["facts"] = all;
    result["franchises"] = Value::Array(franchises);
    Ok(result)
}
