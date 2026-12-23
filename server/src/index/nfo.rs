//! Local metadata is declarative. Never load document types or embedded URLs.
use crate::{json, Value};
use quick_xml::{escape::resolve_predefined_entity, events::Event, Reader};
use std::collections::HashMap;

#[derive(Default)]
struct Node {
    name: String,
    attrs: HashMap<String, String>,
    text: String,
}

pub fn parse(xml: &str) -> Option<Value> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().expand_empty_elements = true;
    let mut stack: Vec<Node> = Vec::new();
    let mut tags: HashMap<String, Vec<String>> = HashMap::new();
    let mut result = json!({});
    let mut actor = json!({});
    let mut actors = Vec::new();
    let mut started = false;
    loop {
        match reader.read_event().ok()? {
            Event::Start(e) => {
                let name = e.name().0.to_ascii_lowercase();
                if stack.len() >= 64 {
                    return None;
                }
                if stack.is_empty() {
                    if started || !matches!(name.as_str(), "movie" | "tvshow" | "episodedetails") {
                        return None;
                    }
                    started = true;
                }
                if stack.len() == 1 && name == "actor" {
                    actor = json!({});
                }
                let mut node = Node {
                    name,
                    ..Node::default()
                };
                for attr in e.attributes() {
                    let attr = attr.ok()?;
                    node.attrs
                        .insert(attr.key.0.to_ascii_lowercase(), attr.value.into_owned());
                }
                stack.push(node);
            }
            Event::Text(v) => {
                if let Some(node) = stack.last_mut() {
                    node.text.push_str(&v)
                } else if !v.trim().trim_start_matches('\u{feff}').is_empty() {
                    return None;
                }
            }
            Event::CData(v) => stack.last_mut()?.text.push_str(&v),
            Event::GeneralRef(v) => {
                let node = stack.last_mut()?;
                if let Some(c) = v.resolve_char_ref().ok()? {
                    node.text.push(c)
                } else {
                    node.text.push_str(resolve_predefined_entity(&v)?);
                }
            }
            Event::End(_) => {
                let node = stack.pop()?;
                let value = node.text.trim();
                if stack.len() == 2
                    && stack[1].name == "actor"
                    && matches!(node.name.as_str(), "name" | "role")
                {
                    actor[&node.name] = json!(value.chars().take(200).collect::<String>());
                }
                if stack.len() == 3
                    && stack[1].name == "ratings"
                    && stack[2].name == "rating"
                    && node.name == "value"
                {
                    let attrs = &stack[2].attrs;
                    let max = attrs
                        .get("max")
                        .map_or(Some(10.), |v| v.parse::<f64>().ok());
                    if let (Some(name), Some(scale), Ok(rating)) =
                        (attrs.get("name"), max, value.parse::<f64>())
                    {
                        if scale > 0. && rating >= 0. && rating <= scale {
                            let scaled = (rating * 100. / scale).round();
                            match name.to_ascii_lowercase().as_str() {
                                "imdb" => result["imdbRating"] = json!(scaled / 10.),
                                "rottentomatoes" | "tomatometerallcritics" => {
                                    result["rtScore"] = json!(scaled as i64)
                                }
                                "metacritic" => result["metacritic"] = json!(scaled as i64),
                                _ => {}
                            }
                        }
                    }
                }
                if stack.len() != 1 {
                    continue;
                }
                if node.name == "actor"
                    && actors.len() < 100
                    && actor["name"].as_str().is_some_and(|s| !s.is_empty())
                {
                    actors.push(actor.take());
                }
                if value.is_empty() {
                    continue;
                }
                let key = match (
                    node.name.as_str(),
                    node.attrs.get("type").map(String::as_str),
                ) {
                    ("uniqueid", Some("imdb")) => "imdbid",
                    ("uniqueid", Some("tmdb")) => "tmdbid",
                    (tag, _) => tag,
                };
                let list = tags.entry(key.to_string()).or_default();
                if list.len() < 100 {
                    list.push(
                        value
                            .chars()
                            .take(if key == "plot" { 12000 } else { 300 })
                            .collect(),
                    )
                }
            }
            Event::DocType(_) => return None,
            Event::Eof => break,
            _ => {}
        }
    }
    if !started || !stack.is_empty() {
        return None;
    }
    let one = |key: &str| tags.get(key).and_then(|t| t.first());
    for (tag, key) in [
        ("title", "title"),
        ("sorttitle", "sortTitle"),
        ("edition", "edition"),
        ("plot", "overview"),
        ("tagline", "tagline"),
    ] {
        if let Some(v) = one(tag) {
            result[key] = json!(v);
        }
    }
    for (tag, key) in [("genre", "genres"), ("tag", "tags"), ("studio", "studios")] {
        if let Some(v) = tags.get(tag) {
            result[key] = json!(v);
        }
    }
    for (tag, key, range) in [
        ("year", "year", 1800..3000),
        ("tmdbid", "tmdbId", 1..2147483648i64),
    ] {
        if let Some(v) = one(tag)
            .and_then(|s| s.parse::<i64>().ok())
            .filter(|n| range.contains(n))
        {
            result[key] = json!(v)
        }
    }
    if let Some(cert) = one("mpaa") {
        result["certification"] = json!(re!(r"(?i)^(rated |us:)").replace(cert, ""))
    }
    if let Some(imdb) = one("imdbid").filter(|s| re!(r"^tt[0-9]+$").is_match(s)) {
        result["imdbId"] = json!(imdb)
    }
    if !actors.is_empty() {
        result["people"] = json!(actors)
    }
    if let Some(directors) = tags.get("director") {
        result["crew"] = Value::Array(
            directors
                .iter()
                .map(|n| json!({"name":n,"role":"Director"}))
                .collect(),
        )
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_metadata() {
        let v=parse(r#"<movie><title>Night &amp; Day</title><actor><name>J</name><role>A</role></actor><uniqueid type="tmdb">42</uniqueid><mpaa>Rated PG</mpaa><ratings><rating name="imdb"><value>8.3</value></rating></ratings></movie>"#).unwrap();
        assert_eq!(
            v,
            json!({"title":"Night & Day","people":[{"name":"J","role":"A"}],"tmdbId":42,"certification":"PG","imdbRating":8.3})
        );
        assert!(parse("<!DOCTYPE movie><movie/>").is_none());
        assert!(parse("<movie><title>foo").is_none());
    }
}
