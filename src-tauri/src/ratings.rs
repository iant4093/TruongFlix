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

// Read only the published movie aggregate, never individual review ratings.
fn aggregate(html: &str) -> Option<f64> {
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
        if data["@type"] == "Movie" && rating["bestRating"].as_f64() == Some(5.0) {
            return rating["ratingValue"]
                .as_f64()
                .filter(|v| *v > 0.0 && *v <= 5.0);
        }
    }
    None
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
    let client = reqwest::Client::builder()
        .user_agent("TruongFlix/3 (https://github.com/iant4093/TruongFlix)")
        .timeout(Duration::from_secs(9))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let raw = read(
        &client,
        format!("https://www.wikidata.org/wiki/Special:EntityData/{entity}.json"),
    )
    .await?;
    let data: Value = serde_json::from_slice(&raw).ok()?;
    let claims = &data["entities"][&entity]["claims"];
    if !claims.is_object() {
        return None;
    }
    let mut scores = parse_claims(claims);
    if movie {
        if let Some(slug) = claim(&claims["P6127"][0]).filter(|s| {
            !s.is_empty()
                && s.len() <= 200
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        }) {
            if let Some(raw) = read(&client, format!("https://letterboxd.com/film/{slug}/")).await {
                let html = String::from_utf8_lossy(&raw);
                if html.contains(&format!("themoviedb.org/movie/{tmdb}\""))
                    || html.contains(&format!("themoviedb.org/movie/{tmdb}/"))
                {
                    scores.letterboxd = aggregate(&html);
                }
            }
        }
    }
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
                r#"<script type="application/ld+json">/* <![CDATA[ */{"@type":"Movie","aggregateRating":{"bestRating":5,"ratingValue":4.46}}/* ]]> */</script>"#
            ),
            Some(4.46)
        );
        assert_eq!(
            aggregate(
                r#"<script type="application/ld+json">{"@type":"Review","ratingValue":3}</script>"#
            ),
            None
        );
    }
}
