//! Public metadata reads share one parser and query builder. Only the cache
//! and network transport differ between the desktop and standalone hosts.
use super::*;
use std::io::Read;
use unicode_normalization::UnicodeNormalization;

mod charts;

const API: &str = "https://itunes.apple.com";
const UNAVAILABLE: &str = "Could not reach the music catalog.";

#[derive(Default)]
pub(crate) struct Catalog {
    pending: catalog::Pending,
    cached: Mutex<VecDeque<(String, i64, Value)>>,
}

pub(crate) fn country() -> &'static str {
    static MARKET: OnceLock<String> = OnceLock::new();
    MARKET.get_or_init(|| {
        for env in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(locale) = std::env::var(env) {
                if let Some(cc) = locale
                    .split(['.', '@'])
                    .next()
                    .unwrap_or_default()
                    .split(['-', '_'])
                    .skip(1)
                    .find(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_alphabetic()))
                {
                    return cc.to_ascii_lowercase();
                }
            }
        }
        "us".into()
    })
}

pub(crate) fn valid_id(s: &str) -> bool {
    (1..=16).contains(&s.len()) && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit())
}

fn valid_url(url: &url::Url, redirect: bool) -> bool {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let path = url.path();
    match url.host_str() {
        Some("itunes.apple.com") => matches!(path, "/lookup" | "/search"),
        Some("rss.marketingtools.apple.com") => path.starts_with("/api/v2/"),
        Some("music.apple.com") if redirect => {
            re!(r"^/[a-z]{2}/artist/(?:[^/]+/)?[0-9]+/?$").is_match(path)
        }
        Some("music.apple.com") => re!(r"^/[a-z]{2}/artist/[0-9]+$").is_match(path),
        Some("lrclib.net") => path == "/api/get",
        _ => false,
    }
}

fn fetch(h: &Host, mut url: url::Url, seconds: u64) -> Result {
    let photo = url.host_str() == Some("music.apple.com");
    let start = std::time::Instant::now();
    for _ in 0..4 {
        let timeout = Duration::from_secs(seconds).saturating_sub(start.elapsed());
        require(!h.stopped() && !timeout.is_zero(), 503, UNAVAILABLE)?;
        let response = h
            .request("GET", url.as_str())
            .timeout(timeout)
            .header("User-Agent", "TruongFlix/3.0")
            .send()
            .map_err(|_| Error::new(503, UNAVAILABLE))?;
        if response.status().is_redirection() {
            let next = response
                .headers()
                .get(http::header::LOCATION)
                .and_then(|s| s.to_str().ok())
                .and_then(|s| url.join(s).ok())
                .filter(|next| valid_url(next, true) && next.host_str() == url.host_str())
                .ok_or_else(|| Error::new(503, UNAVAILABLE))?;
            url = next;
            continue;
        }
        require(response.status().is_success(), 503, UNAVAILABLE)?;
        let mut bytes = vec![];
        response.take(5_000_001).read_to_end(&mut bytes)?;
        require(bytes.len() <= 5_000_000, 503, UNAVAILABLE)?;
        if photo {
            let html = String::from_utf8_lossy(&bytes);
            return Ok(json!(re!(r#"(?i)<meta\s+property="og:image"\s+content="(https://[\w.-]+\.mzstatic\.com/[^"]+)""#)
                .captures(&html).and_then(|m|m.get(1)).map(|s|s.as_str())));
        }
        return serde_json::from_slice(&bytes).map_err(|_| Error::new(503, UNAVAILABLE));
    }
    Err(Error::new(503, UNAVAILABLE))
}

pub(crate) trait Provider: Sync {
    fn market(&self) -> &str;
    fn pending(&self) -> &catalog::Pending;
    fn load(&self, url: url::Url, refresh: bool, seconds: u64) -> Result;
}

impl Provider for Host {
    fn market(&self) -> &str {
        country()
    }
    fn pending(&self) -> &catalog::Pending {
        &self.music.catalog.pending
    }
    fn load(&self, url: url::Url, refresh: bool, seconds: u64) -> Result {
        let input = url.as_str();
        let catalog = &self.music.catalog;
        {
            let mut cache = catalog.cached.lock();
            cache.retain(|(u, expiry, _)| *expiry > now() && !(refresh && u == input));
            if let Some((_, _, v)) = cache.iter().find(|(u, _, _)| u == input) {
                return Ok(v.clone());
            }
        }
        let input = input.to_owned();
        let v = fetch(self, url, seconds)?;
        let mut cache = catalog.cached.lock();
        if cache.len() >= 100 {
            cache.pop_front();
        }
        cache.push_back((input, now() + 1_800_000, v.clone()));
        Ok(v)
    }
}

fn timed(h: &dyn Provider, input: &str, refresh: bool, seconds: u64) -> Result {
    let url = url::Url::parse(input).map_err(|_| Error::status(400))?;
    check(valid_url(&url, false))?;
    h.pending().run(
        input,
        16,
        "Too many requests. Try again in a moment.",
        || h.load(url, refresh, seconds),
    )
}

pub(super) fn browse(h: &dyn Provider, input: &str, refresh: bool) -> Result {
    timed(h, input, refresh, 12)
}

fn string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().into()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}
fn number(v: &Value) -> Option<i64> {
    v.as_i64()
}
fn cover(item: &Value, size: i64) -> Option<String> {
    let src = string(&item["artworkUrl100"])?;
    let pattern = re!(r"/\d+x\d+(bb|cw|cc)\.(png|jpe?g|webp)$");
    Some(
        pattern
            .replace(&src, |cap: &regex::Captures<'_>| {
                let crop = if &cap[1] == "cw" { "cc" } else { &cap[1] };
                format!("/{size}x{size}{crop}.jpg")
            })
            .into_owned(),
    )
}
fn norm(input: &str) -> String {
    let s = input
        .to_lowercase()
        .nfkd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .collect::<String>();
    let clean = re!(r"[(\[](?:explicit|clean)(?: version)?[)\]]").replace_all(&s, "");
    re!(r"[^\p{L}\p{N}\p{M}]+")
        .replace_all(&clean, " ")
        .trim()
        .to_owned()
}
fn unique(albums: impl IntoIterator<Item = Value>) -> Vec<Value> {
    let mut out = vec![];
    let mut seen = HashMap::<String, usize>::new();
    for mut album in albums {
        let key = format!(
            "{}|{}",
            norm(text(&album["title"])),
            norm(text(&album["artist"]))
        );
        if let Some(&i) = seen.get(&key) {
            let old: &Value = &out[i];
            if album["explicit"] == true && old["explicit"] != true {
                if old.get("chartRank").is_some() {
                    album["chartRank"] = old["chartRank"].clone();
                }
                out[i] = album;
            }
        } else {
            seen.insert(key, out.len());
            out.push(album);
        }
    }
    out
}

fn album(v: &Value, rank: Option<usize>) -> Option<Value> {
    let chart = rank.is_some();
    let id = string(&v[if chart { "id" } else { "collectionId" }])?;
    let name = string(&v[if chart { "name" } else { "collectionName" }])?;
    let (title, kind) = if let Some(m) = re!(r"(?i)^(.*?)\s+-\s+(EP|Single)$").captures(&name) {
        (
            m[1].to_owned(),
            if m[2].eq_ignore_ascii_case("EP") {
                "EP"
            } else {
                "Single"
            },
        )
    } else {
        (
            name,
            if !chart && number(&v["trackCount"]).is_some_and(|n| n <= 2) {
                "Single"
            } else {
                "Album"
            },
        )
    };
    let released = string(&v["releaseDate"]).map(|date| date.chars().take(10).collect::<String>());
    let year = released
        .as_ref()
        .and_then(|s| s.get(..4)?.parse::<i64>().ok())
        .filter(|y| *y > 1000);
    let genres = if chart {
        charts::genre_names(v)
    } else {
        string(&v["primaryGenreName"]).into_iter().collect()
    };
    let explicit = if chart {
        matches!(text(&v["contentAdvisoryRating"]), "Explict" | "Explicit")
    } else {
        v["collectionExplicitness"] == "explicit"
    };
    let mut album = json!({"id":id,"title":title,"type":kind,"artist":string(&v["artistName"]).unwrap_or_else(||"Unknown artist".into()),
        "artistId":string(&v["artistId"]),"cover":cover(v,600),"released":released,"year":year,"genres":genres,"explicit":explicit});
    if let Some(rank) = rank {
        album["chartRank"] = json!(rank);
    }
    Some(album)
}

fn release_from(data: &Value) -> Result {
    let rows = list(&data["results"]);
    let (collection, mut release) = rows
        .iter()
        .find(|r| r["wrapperType"] == "collection")
        .and_then(|r| Some((r, album(r, None)?)))
        .ok_or_else(|| Error::new(404, "This album isn’t in the store any more."))?;
    let mut tracks = vec![];
    for r in rows
        .iter()
        .filter(|r| r["wrapperType"] == "track" && (r["kind"].is_null() || r["kind"] == "song"))
    {
        let Some(position) = number(&r["trackNumber"]).filter(|v| *v > 0) else {
            continue;
        };
        let mut t = json!({"title":string(&r["trackName"]).unwrap_or_else(||"Untitled".into()),
            "artist":string(&r["artistName"]).unwrap_or_else(||text(&release["artist"]).into()),
            "position":position,"disc":number(&r["discNumber"]).unwrap_or(1),"lengthMs":number(&r["trackTimeMillis"])});
        if let Some(track) = string(&r["trackId"]) {
            t["id"] = json!(track);
        }
        tracks.push(t);
    }
    require(
        !tracks.is_empty(),
        404,
        "The store doesn’t list this album’s songs, so it can’t be downloaded.",
    )?;
    tracks.sort_by_key(|r| (id(&r["disc"]), id(&r["position"])));
    let raw = text(&collection["copyright"]).trim();
    let label = re!(r"^(?:[℗©]|\([cCpP]\))\s*").replace(raw, "");
    let label = re!(r"^\d{4}(?:\s*[-,]\s*\d{4})*\s*").replace(&label, "");
    let label = label.trim();
    release["label"] = json!((!label.is_empty()).then_some(label));
    release["tracks"] = Value::Array(tracks);
    release["id"] = json!(format!("itunes:{}", text(&release["id"])));
    release["date"] = release
        .as_object_mut()
        .unwrap()
        .remove("released")
        .unwrap_or_default();
    if release["genres"][0] == "Music" {
        release["genres"] = json!([]);
    }
    Ok(release)
}
pub(crate) fn release(h: &dyn Provider, album: &str) -> Result {
    check(valid_id(album))?;
    release_from(&browse(
        h,
        &format!(
            "{API}/lookup?id={album}&entity=song&limit=200&country={}",
            h.market()
        ),
        false,
    )?)
}

fn encode(s: &str) -> String {
    // Match the desktop's previous encodeURIComponent URLs so existing disk
    // entries remain available offline, including for punctuation in names.
    const COMPONENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(s, COMPONENT).to_string()
}
fn search(h: &dyn Provider, query: &str, expanded: bool) -> Result {
    let term = encode(query);
    let get = |entity: &str, limit: usize| {
        browse(
            h,
            &format!(
                "{API}/search?term={term}&media=music&entity={entity}&limit={}&country={}",
                if expanded { 200 } else { limit },
                h.market()
            ),
            false,
        )
    };
    let (albums, songs) = std::thread::scope(|scope| -> Result<_> {
        let albums = scope.spawn(|| get("album", 50));
        let songs = get("song", 40)?;
        Ok((albums.join().map_err(|_| Error::status(503))??, songs))
    })?;
    let album_rows = list(&albums["results"]);
    let song_rows = list(&songs["results"])
        .iter()
        .filter(|r| r["wrapperType"] == "track" && r["kind"] == "song")
        .collect::<Vec<_>>();
    let albums = unique(album_rows.iter().filter_map(|r| album(r, None)));
    let mut seen = HashSet::new();
    let songs=song_rows.iter().filter_map(|r|{
        let id=string(&r["trackId"])?;
        let title=string(&r["trackName"])?;
        let artist=string(&r["artistName"]).unwrap_or_else(||"Unknown artist".into());
        if !seen.insert((title.to_lowercase(),artist.to_lowercase())){return None;}
        Some(json!({"id":id,"title":title,"artist":artist,"lengthMs":number(&r["trackTimeMillis"]),"album":album(r,None)}))
    }).collect::<Vec<_>>();
    let words = norm(query);
    let mut artists = vec![];
    let mut ids = HashSet::new();
    for r in album_rows.iter().chain(song_rows.iter().copied()) {
        let (Some(id), Some(name)) = (string(&r["artistId"]), string(&r["artistName"])) else {
            continue;
        };
        if words.is_empty() || name.eq_ignore_ascii_case("various artists") || ids.contains(&id) {
            continue;
        }
        let candidate = norm(&name);
        if words
            .split_whitespace()
            .all(|w| candidate.split_whitespace().any(|part| part.starts_with(w)))
        {
            let mut artist = json!({"id":id,"name":name});
            if let Some(detail) = string(&r["primaryGenreName"]) {
                artist["detail"] = json!(detail);
            }
            ids.insert(id);
            artists.push(artist);
            if artists.len() >= if expanded { 30 } else { 10 } {
                break;
            }
        }
    }
    Ok(
        json!({"albums":albums,"songs":songs,"artists":artists,"hasMore":!expanded && (album_rows.len()>=50 || song_rows.len()>=40)}),
    )
}

fn artist(h: &dyn Provider, n: &str, name: &str) -> Result {
    let data = browse(
        h,
        &format!(
            "{API}/lookup?id={n}&entity=album&limit=200&country={}",
            h.market()
        ),
        false,
    )?;
    let rows = list(&data["results"]);
    let info = rows
        .iter()
        .find(|r| r["wrapperType"] == "artist")
        .unwrap_or(&Value::Null);
    let all = unique(
        rows.iter()
            .filter(|r| r["wrapperType"] == "collection")
            .filter_map(|r| album(r, None)),
    );
    let popular = all
        .iter()
        .filter(|r| r["type"] != "Single")
        .take(12)
        .collect::<Vec<_>>();
    let by_date = |kind: &str| {
        let mut matches = all.iter().filter(|v| v["type"] == kind).collect::<Vec<_>>();
        matches.sort_by(|a, b| text(&b["released"]).cmp(text(&a["released"])));
        matches
    };
    Ok(
        json!({"artist":{"id":n,"name":string(&info["artistName"]).unwrap_or_else(||name.into()),"genre":string(&info["primaryGenreName"])},
        "popular":popular,"albums":by_date("Album"),"eps":by_date("EP"),"singles":by_date("Single")}),
    )
}

pub(crate) fn discover(h: &dyn Provider, q: &Value) -> Result {
    let who = || {
        let n = text(&q["id"]);
        check(valid_id(n))?;
        Ok::<_, Error>(n)
    };
    let term = || {
        let s = text(&q["q"]);
        check(!s.trim().is_empty() && s.encode_utf16().count() <= 150)?;
        Ok::<_, Error>(s.trim())
    };
    match text(&q["view"]) {
        "songs" => Ok(Value::Array(charts::songs(h, h.market())?)),
        "albums" => Ok(Value::Array(charts::albums(h, h.market())?)),
        "pool" => h.pending().run(
            &format!("chart-pool:{}", h.market()),
            16,
            "Too many requests. Try again in a moment.",
            || charts::pool(h),
        ),
        "more" => charts::more(h, term()?),
        "search" | "search-more" => search(h, term()?, q["view"] == "search-more"),
        "artist" => artist(h, who()?, term()?),
        "photo" => {
            let url = format!("https://music.apple.com/{}/artist/{}", h.market(), who()?);
            Ok(browse(h, &url, false).unwrap_or_default())
        }
        "artist-albums" => {
            let name = term()?;
            let data=browse(h,&format!("{API}/search?term={}&media=music&entity=album&attribute=artistTerm&limit=200&country={}",encode(name),h.market()),false)?;
            let name = norm(name);
            Ok(Value::Array(unique(
                list(&data["results"])
                    .iter()
                    .filter_map(|r| album(r, None))
                    .filter(|a| norm(text(&a["artist"])) == name),
            )))
        }
        "album" => release(h, who()?),
        _ => Err(Error::bad("Unknown music page")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn album_metadata_is_stable_and_ordered() {
        let data = json!({"results":[
            {"wrapperType":"collection","collectionId":42,"collectionName":"Sky - EP","artistName":"Clouds","copyright":"℗ 2019 Test Label"},
            {"wrapperType":"track","trackNumber":1,"discNumber":2,"trackName":"Blue","trackId":2},
            {"wrapperType":"track","trackNumber":3,"discNumber":1,"trackName":"Red","trackId":1}
        ]});
        let release = release_from(&data).unwrap();
        assert_eq!(release["id"], "itunes:42");
        assert_eq!(release["label"], "Test Label");
        assert_eq!(release["type"], "EP");
        assert_eq!(release["tracks"][0]["id"], "1");
        assert_eq!(release["tracks"][1]["artist"], "Clouds");
        assert_eq!(norm("SKÝ (Explicit Version)"), "sky");
        assert_eq!(
            encode("SKÝ (Band) & Guest!"),
            "SK%C3%9D%20(Band)%20%26%20Guest!"
        );
        assert!(!valid_id("01"));
        assert!(!valid_id("../1"));
    }
}
