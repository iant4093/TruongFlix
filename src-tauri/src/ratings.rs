use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

#[derive(Default, Serialize)]
pub struct Scores {
    rt: Option<u8>,
    metacritic: Option<u8>,
    letterboxd: Option<f64>,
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

async fn read(client: &reqwest::Client, url: String) -> Option<Vec<u8>> {
    let mut res = client.get(url).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if buf.len() + chunk.len() > 3_000_000 {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    Some(buf)
}

#[tauri::command]
pub async fn public_scores(entity: String, movie: bool, tmdb: u32) -> Option<Scores> {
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
    let mut scores = parse_claims(claims);
    let (media, rt_prefix, mc_prefix) = if movie {
        ("Movie", "m/", "movie/")
    } else {
        ("TVSeries", "tv/", "tv/")
    };
    let rt = identifier(claims, "P1258", rt_prefix)
        .filter(|_| scores.rt.is_none())
        .map(|slug| format!("https://www.rottentomatoes.com/{rt_prefix}{slug}"));
    let mc = identifier(claims, "P1712", mc_prefix)
        .filter(|_| scores.metacritic.is_none())
        .map(|slug| format!("https://www.metacritic.com/{mc_prefix}{slug}/"));
    let lb = identifier(claims, "P6127", "").filter(|_| movie);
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
