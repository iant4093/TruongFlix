//! Resolve critic scores via provider IDs, never by a fuzzy title match.
use crate::{
    catalog::{list, text},
    *,
};
use std::{io::Read, time::Duration};

fn current<'a>(claims: &'a Value, property: &str) -> Vec<&'a Value> {
    let mut rows = list(&claims[property])
        .iter()
        .filter(|r| r["rank"] != "deprecated")
        .collect::<Vec<_>>();
    rows.sort_by_key(|r| r["rank"] != "preferred");
    rows
}
fn percentage(s: &str, suffix: &str) -> Option<u32> {
    let raw = s.strip_suffix(suffix)?.trim_end();
    if raw == "100" || (raw.len() <= 2 && raw.bytes().all(|b| b.is_ascii_digit())) {
        raw.parse().ok()
    } else {
        None
    }
}
fn claims(data: &Value, movie: bool) -> Value {
    let mut out = json!({});
    for row in current(data, "P444") {
        let source = text(&row["qualifiers"]["P447"][0]["datavalue"]["value"]["id"]);
        let (key, suffix) = match source {
            "Q105584" => ("rt", "%"),
            "Q150248" => ("metacritic", "/100"),
            _ => continue,
        };
        if out[key].is_null() {
            if let Some(n) = percentage(text(&row["mainsnak"]["datavalue"]["value"]), suffix) {
                out[key] = json!(n);
            }
        }
    }
    for (site, property, prefix) in [
        ("rtSlug", "P1258", if movie { "m/" } else { "tv/" }),
        (
            "metacriticSlug",
            "P1712",
            if movie { "movie/" } else { "tv/" },
        ),
        ("letterboxdSlug", "P6127", ""),
    ] {
        if site == "letterboxdSlug" && !movie {
            continue;
        }
        if let Some(slug) = current(data, property)
            .into_iter()
            .filter_map(|r| text(&r["mainsnak"]["datavalue"]["value"]).strip_prefix(prefix))
            .find(|s| {
                (1..=200).contains(&s.len())
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            })
        {
            out[site] = json!(slug);
        }
    }
    out
}

fn number(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str()?.parse().ok())
}
fn aggregate(html: &str, kind: &str, site: &str, tmdb: i64) -> Option<Value> {
    let film = site == "letterboxd";
    if film
        && !html.contains(&format!("themoviedb.org/movie/{tmdb}\""))
        && !html.contains(&format!("themoviedb.org/movie/{tmdb}/"))
    {
        return None;
    }
    let max = if film { 5.0 } else { 100.0 };
    for script in html.split("application/ld+json").skip(1) {
        let block = script.split("</script>").next().unwrap_or_default();
        let Some(payload) = block
            .find('{')
            .and_then(|start| block.get(start..=block.rfind('}')?))
        else {
            continue;
        };
        let Ok(data) = serde_json::from_str::<Value>(payload) else {
            continue;
        };
        let r = &data["aggregateRating"];
        if data["@type"] != (if kind == "movie" { "Movie" } else { "TVSeries" })
            || number(&r["bestRating"]) != Some(max)
        {
            continue;
        }
        if !film && r["name"] != "Metascore" && !text(&r["description"]).contains("Tomatometer") {
            continue;
        }
        if let Some(n) = number(&r["ratingValue"]).filter(|n| (0.0..=max).contains(n)) {
            return Some(if film {
                json!(n)
            } else {
                json!(n.round() as i32)
            });
        }
    }
    None
}

fn read(h: &Host, url: &str) -> Result<String> {
    let response = h
        .request("GET", url)
        .timeout(Duration::from_secs(9))
        .header(
            "User-Agent",
            "TruongFlix/3 (https://github.com/iant4093/TruongFlix)",
        )
        .send()?;
    require(response.status().is_success(), 502, "Provider unavailable")?;
    let mut data = Vec::new();
    response.take(3_000_001).read_to_end(&mut data)?;
    check(data.len() <= 3_000_000)?;
    Ok(String::from_utf8_lossy(&data).into_owned())
}
fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())
}
fn public(h: &Host, kind: &str, tmdb: i64) -> Result {
    if !metadata::enabled(h) {
        return Ok(json!({}));
    }
    let entity = metadata::wikidata_id(h, kind, tmdb)?;
    let q = text(&entity);
    if q.len() > 14 || !q.strip_prefix('Q').is_some_and(digits) {
        return Ok(json!({}));
    }
    let data: Value = serde_json::from_str(&read(
        h,
        &format!("https://www.wikidata.org/wiki/Special:EntityData/{q}.json"),
    )?)?;
    let movie = kind == "movie";
    let mut scores = claims(&data["entities"][q]["claims"], movie);
    std::thread::scope(|scope| {
        let mut jobs = vec![];
        for site in ["rt", "metacritic", "letterboxd"] {
            if !scores[site].is_null() {
                continue;
            }
            let Some(slug) = scores[format!("{site}Slug")].as_str() else {
                continue;
            };
            let url = match site {
                "rt" => format!(
                    "https://www.rottentomatoes.com/{}/{slug}",
                    if movie { "m" } else { "tv" }
                ),
                "metacritic" => format!("https://www.metacritic.com/{kind}/{slug}/"),
                _ => format!("https://letterboxd.com/film/{slug}/"),
            };
            jobs.push((
                site,
                scope.spawn(move || aggregate(&read(h, &url).ok()?, kind, site, tmdb)),
            ));
        }
        for (site, job) in jobs {
            if let Ok(Some(result)) = job.join() {
                scores[site] = result;
            }
        }
    });
    Ok(scores)
}

fn imdb(h: &Host, kind: &str, tmdb: i64, item: &Value, key: &str) -> Result {
    let mut imdb = item["imdbId"].clone();
    if text(&imdb).is_empty() && metadata::enabled(h) {
        imdb = metadata::imdb_id(h, kind, tmdb)?;
    }
    if !text(&imdb).strip_prefix("tt").is_some_and(digits) {
        return Ok(json!({}));
    }
    let mut scores = json!({"imdbId":imdb});
    if key.is_empty() {
        return Ok(scores);
    }
    let params = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("i", text(&imdb))
        .append_pair("apikey", key)
        .finish();
    let data: Value = read(h, &format!("https://www.omdbapi.com/?{params}"))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    if data["Response"] == "True" {
        if let Some(n) = number(&data["imdbRating"]).filter(|n| *n > 0. && *n <= 10.) {
            scores["imdb"] = json!(n);
        }
        if let Some(n) = list(&data["Ratings"])
            .iter()
            .find(|v| v["Source"] == "Rotten Tomatoes")
            .and_then(|v| percentage(text(&v["Value"]), "%"))
        {
            scores["rt"] = json!(n);
        }
        if let Some(n) = percentage(text(&data["Metascore"]), "") {
            scores["metacritic"] = json!(n);
        }
    }
    Ok(scores)
}

pub fn lookup(h: &Host, kind: &str, tmdb: i64, item: &Value) -> Result {
    let api_key = text(&h.options["omdbKey"]);
    let key = format!(
        "{kind}:{tmdb}:{}:{}",
        text(&item["imdbId"]),
        !api_key.is_empty()
    );
    let mut out =
        json!({"imdb":item["imdbRating"],"rt":item["rtScore"],"metacritic":item["metacritic"]});
    if let Some(imdb) = item.get("imdbId") {
        out["imdbId"] = imdb.clone();
    }
    if !metadata::enabled(h) && api_key.is_empty() {
        return Ok(out);
    }
    let cached = h.db.read("scores", 0, &key);
    let extra = if id(&cached["until"]) > now() {
        cached["scores"].clone()
    } else {
        h.catalog
            .scores
            .run(&key, 6, "Too many requests.", || {
                let scores = std::thread::scope(|scope| {
                    let provider = scope.spawn(|| public(h, kind, tmdb));
                    let other = imdb(h, kind, tmdb, item, api_key).unwrap_or_default();
                    let mut scores = provider
                        .join()
                        .ok()
                        .and_then(|v| v.ok())
                        .unwrap_or_else(|| json!({}));
                    if let Some(m) = other.as_object() {
                        scores.as_object_mut().unwrap().extend(m.clone());
                    }
                    scores
                });
                let has_scores = scores
                    .as_object()
                    .is_some_and(|m| m.values().any(Value::is_number));
                let until = now() + if has_scores { 86_400_000 } else { 3_600_000 };
                if !h.stopped() {
                    h.db.put("scores", 0, &key, &json!({"scores":scores,"until":until}))?;
                    h.db.trim("scores", 0, 3000)?;
                }
                Ok(scores)
            })
            .unwrap_or_default()
    };
    if let Some(data) = extra.as_object() {
        out.as_object_mut().unwrap().extend(data.clone());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ignore_audience_scores_and_unsupported_slugs() {
        let data = json!({"P1258":[{"mainsnak":{"datavalue":{"value":"m/../bad"}}}],
            "P444":[{"rank":"deprecated","mainsnak":{"datavalue":{"value":"95%"}},"qualifiers":{"P447":[{"datavalue":{"value":{"id":"Q105584"}}}]}}]});
        assert_eq!(claims(&data, true), json!({}));
        let html = r#"application/ld+json">{"@type":"Movie","aggregateRating":{"ratingValue":91,"bestRating":100,"name":"Audience"}}</script>"#;
        assert_eq!(aggregate(html, "movie", "rt", 9), None);
        assert_eq!(percentage("101%", "%"), None);
    }
}
