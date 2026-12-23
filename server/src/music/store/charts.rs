use super::*;

const FEEDS: &str = "https://rss.marketingtools.apple.com/api/v2";
const MARKETS: &[&str] = &[
    "us", "gb", "ca", "au", "de", "mx", "jp", "fr", "br", "kr", "za", "ie", "es", "in", "it", "nz",
    "se", "nl", "ng", "ph", "tw", "ar", "pl", "th", "co", "id", "no", "cl", "dk", "fi", "pt", "be",
];

pub(super) fn genre_names(v: &Value) -> Vec<String> {
    list(&v["genres"])
        .iter()
        .filter_map(|g| {
            let genre = match id(&g["genreId"]) {
                5 => "Classical",
                6 => "Country",
                7 => "Electronic",
                8 => "Holiday",
                10 => "Singer/Songwriter",
                11 => "Jazz",
                12 => "Latin",
                14 => "Pop",
                15 => "R&B/Soul",
                16 => "Soundtrack",
                17 => "Dance",
                18 => "Hip-Hop/Rap",
                20 => "Alternative",
                21 => "Rock",
                27 => "J-Pop",
                51 => "K-Pop",
                34 => return None,
                _ => text(&g["name"]).trim(),
            };
            (!genre.is_empty() && genre != "Music").then(|| genre.to_owned())
        })
        .collect()
}

fn chart(h: &dyn Provider, market: &str, kind: &str, seconds: u64) -> Result {
    timed(
        h,
        &format!("{FEEDS}/{market}/music/most-played/100/{kind}.json"),
        false,
        seconds,
    )
}

fn feed_albums(data: &Value) -> Vec<Value> {
    unique(
        list(&data["feed"]["results"])
            .iter()
            .enumerate()
            .filter_map(|(i, v)| album(v, Some(i + 1))),
    )
}

pub(super) fn albums(h: &dyn Provider, market: &str) -> Result<Vec<Value>> {
    let values = feed_albums(&chart(h, market, "albums", 8)?);
    require(
        !values.is_empty(),
        503,
        "Apple Music’s album chart couldn’t be reached.",
    )?;
    Ok(values)
}
pub(super) fn songs(h: &dyn Provider, market: &str) -> Result<Vec<Value>> {
    let data = chart(h, market, "songs", 8)?;
    let songs=list(&data["feed"]["results"]).iter().enumerate().filter_map(|(i,v)|{
        let album=re!(r"/(?:id)?([0-9]+)(?:\?|$)").captures(text(&v["url"]))?;
        Some(json!({"id":string(&v["id"])?,"rank":i+1,"title":string(&v["name"])?,"artist":string(&v["artistName"])?,
            "albumId":album[1],"cover":cover(v,100)}))
    }).collect::<Vec<_>>();
    require(
        !songs.is_empty(),
        503,
        "Apple Music’s song chart couldn’t be reached.",
    )?;
    Ok(songs)
}
pub(super) fn more(h: &dyn Provider, source: &str) -> Result {
    let (kind, param) = source.split_once(':').ok_or_else(|| Error::status(400))?;
    match kind {
        "songs" if MARKETS.contains(&param) => {
            let mut songs = songs(h, param)?;
            for v in &mut songs {
                v["market"] = json!(param);
            }
            Ok(json!({"songs":songs,"albums":[]}))
        }
        "albums" if MARKETS.contains(&param) => Ok(json!({"songs":[],"albums":albums(h,param)?})),
        "artists" if param.split(',').count() <= 8 && param.split(',').all(valid_id) => {
            let data = browse(
                h,
                &format!(
                    "{API}/lookup?id={param}&entity=album&limit=12&country={}",
                    h.market()
                ),
                false,
            )?;
            let values = unique(
                list(&data["results"])
                    .iter()
                    .filter(|v| v["wrapperType"] == "collection")
                    .filter_map(|v| album(v, None)),
            );
            Ok(json!({"songs":[],"albums":values}))
        }
        _ => Err(Error::bad("Unknown music source.")),
    }
}

pub(super) fn pool(h: &dyn Provider) -> Result {
    let mut markets = vec![h.market()];
    for cc in ["us", "gb", "ca", "au"] {
        if cc != h.market() {
            markets.push(cc);
        }
    }
    let feeds = std::thread::scope(|scope| {
        let mut jobs = vec![];
        for market in markets {
            let albums = scope.spawn(move || chart(h, market, "albums", 4));
            let songs = scope.spawn(move || chart(h, market, "songs", 4));
            jobs.push((market, albums, songs));
        }
        jobs.into_iter()
            .map(|(cc, albums, songs)| {
                let albums = albums.join().ok().and_then(Result::ok).unwrap_or_default();
                let songs = songs.join().ok().and_then(Result::ok).unwrap_or_default();
                (cc, feed_albums(&albums), songs)
            })
            .collect::<Vec<_>>()
    });
    let mut known = vec![];
    let mut ids = HashSet::<String>::new();
    let mut song_ids = vec![];
    let mut score = HashMap::<String, f64>::new();
    let mut genres = HashMap::<String, Vec<String>>::new();
    for (cc, albums, songs) in feeds {
        let mut points = HashMap::<String, f64>::new();
        let mut add = |key: &str, rank: usize, names: Vec<String>, scale: f64| {
            let value = (101 - rank.min(100)) as f64 * scale;
            let best = points.entry(key.into()).or_default();
            *best = best.max(value);
            let current = genres.entry(key.into()).or_default();
            for name in names {
                if !current.contains(&name) {
                    current.push(name);
                }
            }
        };
        let mut listed = HashSet::new();
        for v in albums {
            let key = text(&v["id"]);
            listed.insert(key.to_owned());
            add(
                key,
                id(&v["chartRank"]) as usize,
                list(&v["genres"]).iter().filter_map(string).collect(),
                1.,
            );
            if ids.insert(key.into()) {
                known.push(v);
            }
        }
        let mut both = HashSet::new();
        let mut i = 0;
        for v in list(&songs["feed"]["results"]) {
            let Some(hit) = re!(r"/album/[^/]*/([0-9]+)").captures(text(&v["url"])) else {
                continue;
            };
            let key = &hit[1];
            if !valid_id(key) {
                continue;
            }
            i += 1;
            add(key, i, genre_names(v), 0.65);
            if listed.contains(key) {
                both.insert(key.to_owned());
            }
            song_ids.push(key.to_owned());
        }
        for (key, value) in points {
            let bonus = if both.contains(&key) { 12. } else { 0. };
            *score.entry(key).or_default() +=
                (value + bonus) * if cc == h.market() { 3. } else { 1. };
        }
    }
    let mut missing = HashSet::new();
    song_ids.retain(|key| !ids.contains(key) && missing.insert(key.clone()));
    song_ids.sort_by(|a, b| score[b].total_cmp(&score[a]));
    song_ids.truncate(200);
    let answers = std::thread::scope(|scope| {
        let jobs = song_ids
            .chunks(50)
            .map(|batch| {
                scope.spawn(move || {
                    timed(
                        h,
                        &format!("{API}/lookup?id={}&country={}", batch.join(","), h.market()),
                        false,
                        8,
                    )
                })
            })
            .collect::<Vec<_>>();
        jobs.into_iter()
            .filter_map(|j| j.join().ok()?.ok())
            .collect::<Vec<_>>()
    });
    for data in answers {
        for v in list(&data["results"])
            .iter()
            .filter(|v| v["wrapperType"] == "collection")
            .filter_map(|v| album(v, None))
        {
            if ids.insert(text(&v["id"]).into()) {
                known.push(v);
            }
        }
    }
    for v in &mut known {
        let mut names = genres.remove(text(&v["id"])).unwrap_or_default();
        for name in list(&v["genres"]).iter().filter_map(string) {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        v["genres"] = json!(names);
    }
    let points = |v: &Value| score.get(text(&v["id"])).copied().unwrap_or_default();
    known.sort_by(|a, b| points(b).total_cmp(&points(a)));
    require(
        !known.is_empty(),
        503,
        "Apple Music’s albums couldn’t be loaded.",
    )?;
    Ok(Value::Array(unique(known)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_and_clean_releases_share_rank() {
        let feed = json!({"feed":{"results":[
            {"id":"21","name":"Sky (Clean)","artistName":"Clouds","genres":[{"genreId":"21","name":"Localized"}]},
            {"id":"22","name":"Sky","artistName":"Clouds","contentAdvisoryRating":"Explicit","genres":[{"genreId":"21","name":"Localized"}]}
        ]}});
        let rows = feed_albums(&feed);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "22");
        assert_eq!(rows[0]["chartRank"], 1);
        assert_eq!(rows[0]["genres"][0], "Rock");
    }
}
