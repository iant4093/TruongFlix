//! Provider responses are projected onto public catalog fields before use.
//! Never forward arbitrary provider state, a caller's session or saved picks.
use super::*;
use std::collections::{BTreeMap, HashSet};

const SHARED_GENRES: &[(i64, &str)] = &[
    (16, "Animation"),
    (35, "Comedy"),
    (80, "Crime"),
    (99, "Documentary"),
    (18, "Drama"),
    (10751, "Family"),
    (9648, "Mystery"),
    (37, "Western"),
];
const MOVIE_GENRES: &[(i64, &str)] = &[
    (28, "Action"),
    (12, "Adventure"),
    (14, "Fantasy"),
    (36, "History"),
    (27, "Horror"),
    (10402, "Music"),
    (10749, "Romance"),
    (878, "Science Fiction"),
    (10770, "TV Movie"),
    (53, "Thriller"),
    (10752, "War"),
];
const TV_GENRES: &[(i64, &str)] = &[
    (10759, "Action & Adventure"),
    (10762, "Kids"),
    (10763, "News"),
    (10764, "Reality"),
    (10765, "Sci-Fi & Fantasy"),
    (10766, "Soap"),
    (10767, "Talk"),
    (10768, "War & Politics"),
];
fn genres(typ: &str) -> impl Iterator<Item = &'static (i64, &'static str)> {
    SHARED_GENRES.iter().chain(if typ == "movie" {
        MOVIE_GENRES
    } else {
        TV_GENRES
    })
}
pub(crate) fn catalog_genres(typ: &str) -> Vec<&'static str> {
    let mut names = genres(typ).map(|(_, name)| *name).collect::<Vec<_>>();
    names.sort_unstable();
    names
}

fn ranked_logo(logos: &Value) -> Value {
    let mut choices = array(logos)
        .iter()
        .filter(|v| string(&v["file_path"]).to_lowercase().ends_with(".png"))
        .collect::<Vec<_>>();
    choices.sort_by(|a, b| {
        let rank = |v: &Value| match v["iso_639_1"].as_str() {
            Some("en") => 0,
            None => 1,
            _ => 2,
        };
        rank(a)
            .cmp(&rank(b))
            .then(
                b["vote_average"]
                    .as_f64()
                    .unwrap_or_default()
                    .total_cmp(&a["vote_average"].as_f64().unwrap_or_default()),
            )
            .then(id(&b["vote_count"]).cmp(&id(&a["vote_count"])))
    });
    choices
        .first()
        .map_or(Value::Null, |v| img(&v["file_path"], "w500"))
}

fn cast(d: &Value) -> Vec<Value> {
    let mut credits = vec![];
    for (group, job, limit) in [
        (&d["credits"]["cast"], "", 10),
        (&d["credits"]["crew"], "Director", 2),
        (&d["created_by"], "Creator", 2),
    ] {
        for person in array(group)
            .iter()
            .filter(|p| job != "Director" || p["job"] == job)
            .take(limit)
        {
            let mut entry = json!({"id":person["id"],"name":person["name"],"profile_path":img(&person["profile_path"],"w185")});
            if job.is_empty() {
                entry["character"] = person["character"].clone()
            } else {
                entry["job"] = json!(job)
            }
            credits.push(entry)
        }
    }
    credits
}

fn certification(d: &Value, movie: bool) -> String {
    if !movie {
        return array(&d["content_ratings"]["results"])
            .iter()
            .find(|v| v["iso_3166_1"] == "US")
            .map_or("", |v| string(&v["rating"]))
            .to_owned();
    }
    array(&d["release_dates"]["results"])
        .iter()
        .find(|v| v["iso_3166_1"] == "US")
        .into_iter()
        .flat_map(|v| array(&v["release_dates"]))
        .filter(|v| !string(&v["certification"]).is_empty())
        .min_by_key(|v| v["type"] != 3)
        .map_or("", |v| string(&v["certification"]))
        .to_owned()
}

pub(super) fn detail_fields(d: &Value, item: &Value) -> Value {
    let movie = item["kind"] == "movie";
    let cast = cast(d);
    let date = &d[if movie {
        "release_date"
    } else {
        "first_air_date"
    }];
    let runtime = if movie {
        &d["runtime"]
    } else {
        &d["episode_run_time"][0]
    };
    let imdb = if movie {
        &d["imdb_id"]
    } else {
        &d["external_ids"]["imdb_id"]
    };
    let seasons=array(&d["seasons"]).iter().filter(|v|id(&v["season_number"])>0)
        .map(|v|json!({"number":v["season_number"],"name":v["name"],"count":v["episode_count"],"airDate":v["air_date"]})).collect::<Vec<_>>();
    let mut detail = json!({
        "kind":item["kind"],"id":item["id"],"votes":or(&d["vote_count"],&item["votes"]),"popularity":or(&d["popularity"],&item["popularity"]),
        "people":cast.iter().map(|c|&c["name"]).collect::<Vec<_>>(),
        "keywords":names(&d["keywords"][if movie{"keywords"}else{"results"}]),
        "title":d[if movie{"title"}else{"name"}],"year":year(date),"overview":string(&d["overview"]),
        "poster":img(&d["poster_path"],"w500"),"backdrop":img(&d["backdrop_path"],"w1280"),
        "voteAverage":or(&d["vote_average"],&item["voteAverage"]),"imdbId":string(imdb),
        "certification":certification(d,movie),"genres":names(&d["genres"]),"runtime":(id(runtime)>0).then_some(runtime),
        "logo":ranked_logo(&d["images"]["logos"]),"tagline":string(&d["tagline"]),"cast":cast,"language":string(&d["original_language"]),
        "releaseDate":date,"status":string(&d["status"]),"seasons":seasons,
        "nextSeason":d["next_episode_to_air"]["season_number"],"lastSeason":d["last_episode_to_air"]["season_number"],
        "lastEpisode":d["last_episode_to_air"]["episode_number"]
    });
    if movie {
        detail["homeRelease"] = json!(array(&d["release_dates"]["results"])
            .iter()
            .flat_map(|c| array(&c["release_dates"]))
            .filter(|v| v["type"] == 4 || v["type"] == 5)
            .filter_map(|v| string(&v["release_date"]).get(..10))
            .min());
    } else {
        detail["totalEpisodes"] = d["number_of_episodes"].clone();
        detail["networks"] = names(&d["networks"]);
    }
    detail
}

pub(super) fn external(h: &Host, typ: &str, num: i64) -> Result {
    request(
        h,
        &format!("/{typ}/{num}/external_ids"),
        Value::Null,
        21_600_000,
    )
}
pub fn wikidata_id(h: &Host, typ: &str, num: i64) -> Result {
    Ok(external(h, typ, num)?["wikidata_id"].clone())
}
pub fn imdb_id(h: &Host, typ: &str, num: i64) -> Result {
    match external(h, typ, num) {
        Err(e) if e.status == 404 => Ok(json!("")),
        value => Ok(json!(string(&value?["imdb_id"]))),
    }
}

pub fn trailer_candidates(h: &Host, typ: &str, num: i64) -> Result {
    let data = request(h, &format!("/{typ}/{num}/videos"), Value::Null, 1_800_000)?;
    let mut videos = array(&data["results"])
        .iter()
        .filter(|v| {
            let key = string(&v["key"]);
            v["site"] == "YouTube"
                && matches!(string(&v["type"]), "Trailer" | "Teaser")
                && key.len() == 11
                && key
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        })
        .collect::<Vec<_>>();
    videos.sort_by(|a, b| {
        let rank = |v: &Value| {
            (
                2 * (v["type"] == "Trailer") as i32
                    + 2 * (v["official"] == true) as i32
                    + (v["iso_639_1"] == "en") as i32,
                id(&v["size"]).min(1080),
            )
        };
        rank(b)
            .cmp(&rank(a))
            .then(string(&b["published_at"]).cmp(string(&a["published_at"])))
    });
    let mut seen = HashSet::new();
    Ok(Value::Array(
        videos
            .into_iter()
            .filter(|v| seen.insert(string(&v["key"])))
            .map(|v| v["key"].clone())
            .collect(),
    ))
}

fn titles(typ: &str, hits: &[Value]) -> Vec<Value> {
    let movie = typ == "movie";
    hits.iter().filter(|h|h["adult"]!=true&&id(&h["id"])>0).map(|v|{
        let date=&v[if movie{"release_date"}else{"first_air_date"}];
        let title=string(&v[if movie{"title"}else{"name"}]);
        let names:Vec<_>=array(&v["genre_ids"]).iter().filter_map(|n|genres(typ).find(|(k,_)|*k==id(n)).map(|(_,v)|*v)).collect();
        json!({"id":v["id"],"kind":typ,"title":if title.is_empty(){"Untitled"}else{title},"year":year(date),
            "releaseDate":date,"overview":string(&v["overview"]),"poster":img(&v["poster_path"],"w342"),
            "backdrop":img(&v["backdrop_path"],"w1280"),"voteAverage":or(&v["vote_average"],&json!(0)),
            "genres":names,"language":v["original_language"],"votes":v["vote_count"],"popularity":v["popularity"]})
    }).collect()
}

pub fn catalog(h: &Host, typ: &str, list: &str, page: i64, query: &str, filters: &Value) -> Result {
    let movie = typ == "movie";
    let genre = genres(typ)
        .find(|(_, name)| *name == string(&filters["genre"]))
        .map(|(n, _)| *n);
    let limited = !movie && filters["limited"] == true;
    let home = movie && list == "new";
    let mut args = json!({"page":page,"include_adult":false,"language":"en-US"});
    if movie {
        args["region"] = json!("US")
    }
    args[if movie {
        "primary_release_year"
    } else {
        "first_air_date_year"
    }] = filters["year"].clone();
    let path = if !query.trim().is_empty() {
        args["query"] = json!(query.trim());
        format!("/search/{typ}")
    } else if home
        || matches!(list, "discover" | "upcoming")
        || genre.is_some()
        || limited
        || ["language", "year", "rating", "minVotes", "maxVotes"]
            .iter()
            .any(|k| !filters[*k].is_null() && filters[*k] != "")
    {
        let date = if movie {
            "primary_release_date"
        } else {
            "first_air_date"
        };
        if home {
            args["with_release_type"] = json!("4|5");
        }
        if limited {
            args["with_type"] = json!(2);
        }
        args["with_genres"] = json!(genre);
        args["with_original_language"] = filters["language"].clone();
        args["vote_average.gte"] = filters["rating"].clone();
        args["vote_count.gte"] = filters["minVotes"].clone();
        args["vote_count.lte"] = filters["maxVotes"].clone();
        if list == "top" && args["vote_count.gte"].is_null() {
            args["vote_count.gte"] = json!(100)
        }
        args["sort_by"] = match list {
            "new" => json!(format!("{date}.desc")),
            "top" => json!("vote_average.desc"),
            _ => json!("popularity.desc"),
        };
        if list == "upcoming" {
            args[format!("{date}.gte")] = json!((chrono::Local::now() + chrono::Duration::days(1))
                .format("%Y-%m-%d")
                .to_string())
        }
        if list == "new" {
            args[if home {
                "release_date.lte".to_owned()
            } else {
                format!("{date}.lte")
            }] = json!(day());
        }
        format!("/discover/{typ}")
    } else if list == "trending" {
        format!("/trending/{typ}/week")
    } else {
        format!(
            "/{typ}/{}",
            match list {
                "new" => "on_the_air",
                "top" => "top_rated",
                _ => "popular",
            }
        )
    };
    let data = request(h, &path, args, 90000)?;
    let mut items = titles(typ, array(&data["results"]));
    if !query.trim().is_empty() {
        items.retain(|v| {
            (genre.is_none() || array(&v["genres"]).contains(&filters["genre"]))
                && (string(&filters["language"]).is_empty() || v["language"] == filters["language"])
                && v["voteAverage"].as_f64().unwrap_or_default()
                    >= filters["rating"].as_f64().unwrap_or_default()
        });
    }
    Ok(json!({"pages":id(&data["total_pages"]).clamp(1,500),"items":items}))
}

pub fn recommendations(h: &Host, typ: &str, num: i64, page: i64) -> Result {
    let data = request(
        h,
        &format!("/{typ}/{num}/recommendations"),
        json!({"page":page,"language":"en-US"}),
        600000,
    )?;
    let mut items = titles(typ, array(&data["results"]));
    items.retain(|v| id(&v["id"]) != num);
    Ok(json!({"pages":id(&data["total_pages"]).clamp(1,500),"items":items}))
}

pub fn catalog_detail(h: &Host, item: &Value) -> Result {
    let typ = string(&item["kind"]);
    let number = id(&item["id"]);
    let fields = if typ == "movie" {
        "credits,images,release_dates,keywords"
    } else {
        "external_ids,content_ratings,credits,images,keywords"
    };
    let data = request(
        h,
        &format!("/{typ}/{number}"),
        json!({"append_to_response":fields,"include_image_language":"en,null"}),
        900000,
    )?;
    Ok(detail_fields(&data, item))
}
pub fn catalog_logo(h: &Host, typ: &str, num: i64) -> Result {
    let data = request(
        h,
        &format!("/{typ}/{num}/images"),
        json!({"include_image_language":"en,null"}),
        900000,
    )?;
    Ok(ranked_logo(&data["logos"]))
}

pub(super) fn episodes(h: &Host, tv: i64, season: i64) -> Result<Vec<Value>> {
    let data = match request(h, &format!("/tv/{tv}/season/{season}"), Value::Null, 0) {
        Err(e) if e.status == 404 => return Ok(vec![]),
        data => data?,
    };
    let mut map = BTreeMap::new();
    for e in array(&data["episodes"]) {
        let n = id(&e["episode_number"]);
        let title = string(&e["name"]);
        map.insert(n,json!({"tmdb_episode_id":e["id"],"season_number":season,"episode_number":n,
            "title":if title.is_empty(){format!("Episode {n}")}else{title.to_owned()},
            "overview":e["overview"],"still_path":img(&e["still_path"],"w500"),"air_date":e["air_date"],"runtime":e["runtime"]}));
    }
    Ok(map.into_values().collect())
}

pub fn catalog_season(h: &Host, detail: &Value, season: i64) -> Result {
    let mut episodes = episodes(h, id(&detail["id"]), season)?;
    schedule::merge(h, id(&detail["id"]), season, &mut episodes);
    let declared = array(&detail["seasons"])
        .iter()
        .find(|s| id(&s["number"]) == season)
        .map_or(0, |s| id(&s["count"]));
    let closed = matches!(string(&detail["status"]), "Ended" | "Canceled")
        || id(&detail["nextSeason"]) > season
        || id(&detail["lastSeason"]) > season;
    let today = day();
    let complete = closed
        && declared > 0
        && declared == episodes.len() as i64
        && episodes
            .iter()
            .all(|e| !string(&e["air_date"]).is_empty() && string(&e["air_date"]) < today.as_str());
    Ok(json!({"episodes":episodes,"complete":complete}))
}

fn raw_people(h: &Host, term: &str) -> Result {
    request(
        h,
        "/search/person",
        json!({"query":term.trim(),"include_adult":false}),
        90000,
    )
}
pub fn search_people(h: &Host, term: &str) -> Result {
    let data = raw_people(h, term)?;
    Ok(Value::Array(array(&data["results"]).iter().filter(|v|v["adult"]!=true&&id(&v["id"])>0 && !string(&v["name"]).is_empty()).take(8)
        .map(|v|json!({"id":v["id"],"name":v["name"],"profile":img(&v["profile_path"],"w185"),"department":v["known_for_department"]})).collect()))
}
pub fn person(h: &Host, person: &Value) -> Result {
    let mut n = id(&person["id"]);
    if n == 0 {
        let name = string(&person["name"]);
        let data = raw_people(h, name)?;
        let rows = array(&data["results"]);
        let Some(hit) = rows
            .iter()
            .find(|v| string(&v["name"]).eq_ignore_ascii_case(name))
            .or_else(|| rows.first())
        else {
            return Ok(Value::Null);
        };
        n = id(&hit["id"]);
    }
    let data = request(h, &format!("/person/{n}"), Value::Null, 900000)?;
    Ok(
        json!({"id":data["id"],"name":data["name"],"biography":string(&data["biography"]),"birthday":data["birthday"],
        "place_of_birth":data["place_of_birth"],"profile":img(&data["profile_path"],"w500"),"known_for":data["known_for_department"]}),
    )
}
pub fn person_titles(h: &Host, typ: &str, person: &Value) -> Result {
    let name = person.as_str().unwrap_or_else(|| string(&person["name"]));
    let mut n = id(&person["id"]);
    if n == 0 {
        if name.trim().is_empty() {
            return Ok(json!([]));
        }
        let data = raw_people(h, name)?;
        let hits: Vec<_> = array(&data["results"])
            .iter()
            .filter(|v| v["adult"] != true && string(&v["name"]).eq_ignore_ascii_case(name))
            .collect();
        if hits.len() != 1 {
            return Ok(json!([]));
        }
        n = id(&hits[0]["id"]);
    }
    let data = request(
        h,
        &format!("/person/{n}/{typ}_credits"),
        json!({"language":"en-US"}),
        900000,
    )?;
    let mut seen = HashSet::new();
    let mut hits: Vec<_> = array(&data["cast"])
        .iter()
        .chain(
            array(&data["crew"])
                .iter()
                .filter(|v| matches!(string(&v["job"]), "Creator" | "Director")),
        )
        .filter(|v| v["adult"] != true && seen.insert(id(&v["id"])))
        .cloned()
        .collect();
    hits.sort_by(|a, b| {
        b["popularity"]
            .as_f64()
            .unwrap_or_default()
            .total_cmp(&a["popularity"].as_f64().unwrap_or_default())
    });
    let mut items = titles(typ, &hits);
    for t in &mut items {
        t["people"] = json!([name]);
    }
    Ok(Value::Array(items))
}
