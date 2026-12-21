use serde::Serialize;
use serde_json::Value;
use std::{io::Read, time::Duration};

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scores {
    rt: Option<u8>,
    metacritic: Option<u8>,
    letterboxd: Option<f64>,
    rt_slug: Option<String>,
    metacritic_slug: Option<String>,
    letterboxd_slug: Option<String>,
}

fn claim(statement: &Value) -> Option<&str> {
    statement.pointer("/mainsnak/datavalue/value")?.as_str()
}

fn parse_claims(claims: &Value) -> Scores {
    let mut scores = Scores::default();
    for s in claims["P444"].as_array().into_iter().flatten() {
        if s["rank"] == "deprecated" {
            continue;
        }
        let Some(value) = claim(s) else { continue };
        let site = s
            .pointer("/qualifiers/P447/0/datavalue/value/id")
            .and_then(Value::as_str);
        let (field, suffix) = match site {
            Some("Q105584") => (&mut scores.rt, "%"),
            Some("Q150248") => (&mut scores.metacritic, "/100"),
            _ => continue,
        };
        if let Some(n) = value
            .strip_suffix(suffix)
            .and_then(|v| v.trim().parse::<u8>().ok())
            .filter(|n| *n <= 100)
        {
            if field.is_none() || s["rank"] == "preferred" {
                *field = Some(n);
            }
        }
    }
    scores
}

// Prefer current identifiers. An obsolete slug can redirect to another film.
fn identifier<'a>(claims: &'a Value, property: &str, prefix: &str) -> Option<&'a str> {
    claims[property]
        .as_array()?
        .iter()
        .filter(|s| s["rank"] != "deprecated")
        .filter_map(|s| {
            let slug = claim(s)?.strip_prefix(prefix)?;
            if slug.is_empty()
                || slug.len() > 200
                || !slug
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return None;
            }
            Some((s["rank"] == "preferred", slug))
        })
        .max_by_key(|(preferred, _)| *preferred)
        .map(|(_, slug)| slug)
}

fn number(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| value.as_str()?.parse().ok())
}

fn aggregate(html: &str, media: &str, scale: f64) -> Option<f64> {
    for script in html.split("application/ld+json").skip(1) {
        let Some((body, _)) = script.split_once("</script>") else {
            continue;
        };
        let (Some(start), Some(end)) = (body.find('{'), body.rfind('}')) else {
            continue;
        };
        let Some(json) = body.get(start..=end) else {
            continue;
        };
        let Ok(data) = serde_json::from_str::<Value>(json) else {
            continue;
        };
        let rating = &data["aggregateRating"];
        if data["@type"] != media || number(&rating["bestRating"]) != Some(scale) {
            continue;
        }
        if scale == 100.0
            && (rating["name"] != "Metascore"
                && !rating["description"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("Tomatometer"))
        {
            continue;
        }
        if let Some(score) = number(&rating["ratingValue"]).filter(|v| *v >= 0.0 && *v <= scale) {
            return Some(score);
        }
    }
    None
}

async fn critic(client: &reqwest::Client, url: Option<String>, media: &str) -> Option<u8> {
    let raw = read(client, url?).await?;
    aggregate(&String::from_utf8_lossy(&raw), media, 100.0).map(|n| n.round() as u8)
}

async fn film_rating(client: &reqwest::Client, slug: Option<&str>, tmdb: u32) -> Option<f64> {
    let slug = slug?;
    let raw = read(client, format!("https://letterboxd.com/film/{slug}/")).await?;
    let html = String::from_utf8_lossy(&raw);
    if !html.contains(&format!("themoviedb.org/movie/{tmdb}\""))
        && !html.contains(&format!("themoviedb.org/movie/{tmdb}/"))
    {
        return None;
    }
    aggregate(&html, "Movie", 5.0).filter(|n| *n > 0.0)
}

const MAX_BODY: usize = 3_000_000;

// Limit both the wire response and the decoded document. Keep compression
// local to ratings requests, without changing media streams or downloads.
fn decode_gzip(buf: &[u8]) -> Option<Vec<u8>> {
    let mut decoded = Vec::new();
    flate2::read::GzDecoder::new(buf)
        .take(MAX_BODY as u64 + 1)
        .read_to_end(&mut decoded)
        .ok()?;
    (decoded.len() <= MAX_BODY).then_some(decoded)
}

async fn read(client: &reqwest::Client, url: String) -> Option<Vec<u8>> {
    let mut res = client
        .get(url)
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .send()
        .await
        .ok()?;
    let compressed = res
        .headers()
        .get(reqwest::header::CONTENT_ENCODING)
        .is_some_and(|v| v == "gzip");
    if !res.status().is_success() {
        return None;
    }
    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if buf.len() + chunk.len() > MAX_BODY {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    if compressed {
        decode_gzip(&buf)
    } else {
        Some(buf)
    }
}

// Keep identifiers separate from the score. Wikidata often has both, so
// a clickable badge doesn't have to wait for a second visit to that site.
fn title_scores(claims: &Value, movie: bool) -> Scores {
    let mut scores = parse_claims(claims);
    scores.rt_slug =
        identifier(claims, "P1258", if movie { "m/" } else { "tv/" }).map(str::to_owned);
    scores.metacritic_slug =
        identifier(claims, "P1712", if movie { "movie/" } else { "tv/" }).map(str::to_owned);
    if movie {
        scores.letterboxd_slug = identifier(claims, "P6127", "").map(str::to_owned);
    }
    scores
}

#[tauri::command]
pub async fn public_scores(
    entity: String,
    movie: bool,
    tmdb: u32,
    only: Option<Vec<String>>,
) -> Option<Scores> {
    if !(2..=14).contains(&entity.len())
        || !entity.starts_with('Q')
        || !entity[1..].bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    static CLIENT: std::sync::OnceLock<Option<reqwest::Client>> = std::sync::OnceLock::new();
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _permit = SLOTS.acquire().await.ok()?;
    let client = CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .user_agent("TruongFlix/3 (https://github.com/iant4093/TruongFlix)")
                .timeout(Duration::from_secs(9))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .ok()
        })
        .as_ref()?;
    let raw = read(
        client,
        format!("https://www.wikidata.org/wiki/Special:EntityData/{entity}.json"),
    )
    .await?;
    let data: Value = serde_json::from_slice(&raw).ok()?;
    let claims = &data["entities"][&entity]["claims"];
    if !claims.is_object() {
        return None;
    }
    let mut scores = title_scores(claims, movie);
    let requested = |source: &str| {
        only.as_ref()
            .is_none_or(|sites| sites.iter().any(|s| s == source))
    };
    let (media, rt_prefix, mc_prefix) = if movie {
        ("Movie", "m/", "movie/")
    } else {
        ("TVSeries", "tv/", "tv/")
    };
    let rt = scores
        .rt_slug
        .as_deref()
        .filter(|_| scores.rt.is_none() && requested("rt"))
        .map(|slug| format!("https://www.rottentomatoes.com/{rt_prefix}{slug}"));
    let mc = scores
        .metacritic_slug
        .as_deref()
        .filter(|_| scores.metacritic.is_none() && requested("metacritic"))
        .map(|slug| format!("https://www.metacritic.com/{mc_prefix}{slug}/"));
    let lb = scores
        .letterboxd_slug
        .as_deref()
        .filter(|_| requested("letterboxd"));
    let (tomatoes, meta, film) = tokio::join!(
        critic(client, rt, media),
        critic(client, mc, media),
        film_rating(client, lb, tmdb)
    );
    scores.rt = scores.rt.or(tomatoes);
    scores.metacritic = scores.metacritic.or(meta);
    scores.letterboxd = film;
    Some(scores)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn uses_critic_percentage_not_average_and_five_star_movie_aggregate() {
        let scores = parse_claims(&serde_json::json!({"P444":[
          {"mainsnak":{"datavalue":{"value":"7/10"}},"qualifiers":{"P447":[{"datavalue":{"value":{"id":"Q105584"}}}]}},
          {"mainsnak":{"datavalue":{"value":"83%"}},"qualifiers":{"P447":[{"datavalue":{"value":{"id":"Q105584"}}}]}},
          {"mainsnak":{"datavalue":{"value":"74/100"}},"qualifiers":{"P447":[{"datavalue":{"value":{"id":"Q150248"}}}]}}
        ]}));
        assert_eq!((scores.rt, scores.metacritic), (Some(83), Some(74)));
        assert_eq!(
            aggregate(
                r#"<script type="application/ld+json">/* <![CDATA[ */{"@type":"Movie","aggregateRating":{"bestRating":5,"ratingValue":4.46}}/* ]]> */</script>"#,
                "Movie",
                5.0
            ),
            Some(4.46)
        );
        assert_eq!(
            aggregate(
                r#"<script type="application/ld+json">{"@type":"Review","ratingValue":3}</script>"#,
                "Movie",
                5.0
            ),
            None
        );
    }

    #[test]
    fn exposes_matching_title_slugs_even_for_scores_already_in_wikidata() {
        let claims = serde_json::json!({
          "P444":[{"mainsnak":{"datavalue":{"value":"87%"}},"qualifiers":{"P447":[{"datavalue":{"value":{"id":"Q105584"}}}]}}],
          "P1258":[{"mainsnak":{"datavalue":{"value":"m/the_film_2023"}}}],
          "P1712":[{"mainsnak":{"datavalue":{"value":"movie/the-film"}}}],
          "P6127":[{"mainsnak":{"datavalue":{"value":"the-film-2023"}}}]
        });
        let scores = serde_json::to_value(title_scores(&claims, true)).unwrap();
        assert_eq!(scores["rt"], 87);
        assert_eq!(scores["rtSlug"], "the_film_2023");
        assert_eq!(scores["metacriticSlug"], "the-film");
        assert_eq!(scores["letterboxdSlug"], "the-film-2023");
        let tv = title_scores(&claims, false);
        assert!(
            tv.rt_slug.is_none() && tv.metacritic_slug.is_none() && tv.letterboxd_slug.is_none()
        );
    }

    #[test]
    fn decodes_compressed_scores_with_a_hard_size_limit() {
        use flate2::{write::GzEncoder, Compression};
        use std::io::Write;
        for size in [200, MAX_BODY + 1] {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
            encoder.write_all(&vec![b'x'; size]).unwrap();
            let bytes = encoder.finish().unwrap();
            assert_eq!(
                decode_gzip(&bytes).map(|d| d.len()),
                (size <= MAX_BODY).then_some(size)
            );
        }
        assert!(decode_gzip(b"invalid").is_none());
    }

    #[test]
    fn current_identifiers_and_critic_aggregates_only() {
        let claims = serde_json::json!({"P6127":[
          {"rank":"preferred","mainsnak":{"datavalue":{"value":"wildwood-2026"}}},
          {"rank":"deprecated","mainsnak":{"datavalue":{"value":"wildwood-1"}}}],
          "P1258":[{"mainsnak":{"datavalue":{"value":"tv/show/s01"}}}]});
        assert_eq!(identifier(&claims, "P6127", ""), Some("wildwood-2026"));
        assert_eq!(identifier(&claims, "P1258", "tv/"), None);
        let page = r#"<script type="application/ld+json">{"@type":"TVSeries","aggregateRating":{"description":"The Tomatometer rating","ratingValue":"90","bestRating":"100"}}</script>"#;
        assert_eq!(aggregate(page, "TVSeries", 100.0), Some(90.0));
        assert_eq!(aggregate(page, "Movie", 100.0), None);
        assert_eq!(
            aggregate(&page.replace("Tomatometer", "audience"), "TVSeries", 100.0),
            None
        );
    }
}
