//! Interpret a relative library path. Identity comes from the display title,
//! first folder and optional year, never a guessed episode name.
use regex::Captures;
use std::path::Path;

#[derive(Default, Debug)]
pub struct Parsed {
    pub title: String,
    pub year: Option<i64>,
    pub season: Option<i64>,
    pub episodes: Vec<i64>,
    pub date: Option<String>,
    pub suffix: String,
}

pub fn clean_title(raw: &str) -> String {
    let clean = re!(r"\[[^\]]*\]|\{[^}]*\}").replace_all(raw, " ");
    let clean = re!(r"\([^)]*\)").replace_all(&clean, |m: &Captures| {
        if re!(r"^\(([12][0-9]{3}|US|UK|AU|CA|NZ|IE)\)$").is_match(&m[0]) {
            m[0].to_owned()
        } else {
            " ".into()
        }
    });
    let clean = clean.replace('_', ".");
    let clean = re!(r"(?ix)\b(?:2160p|1080[pi]|720p|576p|480p|4k|uhd|8k|
        blu-?ray|bdrip|brrip|bdremux|remux|web-?dl|web-?rip|hdtv|dvdrip|dvd|hdrip|amzn|nf|dsnp|hmax|atvp|hulu|pcok|
        [xh]\.?26[45]|hevc|avc|av1|xvid|divx|10-?bit|8-?bit|hdr10\+?|hdr|dv|dovi|dolby[. ]?vision|sdr|hlg|
        aac(?:2\.0)?|ac3|eac3|ddp?(?:5\.1|7\.1|2\.0)?|dts(?:-?hd)?(?:[.-]?ma)?|truehd|atmos|flac|opus|mp3|lpcm|
        [257]\.[01]|proper|repack|extended|unrated|remastered|directors[.]?cut|imax|internal|limited|multi|dubbed|subbed)\b").replace_all(&clean," ");
    let clean = clean.replace('.', " ");
    let clean = re!(r"\s-\s*[A-Za-z0-9]+$").replace(&clean, " ");
    clean
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches([' ', '-', '–', ':'])
        .into()
}

fn name(raw: &str) -> (String, Option<i64>) {
    let title = clean_title(raw);
    if let Some(c) = re!(r"^(.+?)(?:\s+|\s*\()((?:19|20)[0-9]{2})\)?(?:\s+.*)?$").captures(&title) {
        let text = c[1].trim_end_matches([' ', '-', '(']);
        if !text.is_empty() {
            return (text.into(), c[2].parse().ok());
        }
    }
    (title, None)
}
pub fn season(name: &str) -> Option<i64> {
    if re!(r"(?i)^specials?$").is_match(name.trim()) {
        return Some(0);
    }
    let c = re!(
        r"(?i)^(?:season|series|staffel|saison|temporada)[ ._-]*([0-9]{1,4})\b|^s([0-9]{1,2})$"
    )
    .captures(name.trim())?;
    c.get(1).or_else(|| c.get(2))?.as_str().parse().ok()
}
fn folder_name(raw: &str) -> (String, Option<i64>) {
    if raw.is_empty() || re!(r"(?i)^(?:movies?|films?|tv|tv shows|tvshows|shows|series|downloads?|completed?|videos?|media|plex|jellyfin|emby|library|4k|uhd|hd|new|torrents|volumes|users|desktop|documents|home|public|share|nas)$").is_match(raw.trim()){return (String::new(),None)}
    let title = re!(r"(?i)[ ._-](?:S[0-9]{1,2}(?:[ ._-]|E[0-9]|$)|Season[ ._-]?[0-9])")
        .split(raw)
        .next()
        .unwrap_or(raw);
    name(title)
}
fn generic(s: &str) -> bool {
    s.chars().count() < 2 || re!(r"(?i)^(?:s[0-9]+|season|episode|ep|e[0-9]+|[0-9]+)$").is_match(s)
}
fn obscured(s: &str) -> bool {
    s.chars().count() <= 2
        || re!(r"(?i)^[a-z0-9]{1,5}-|-$").is_match(s)
        || (!s.contains(' ') && re!(r"[a-z][0-9]|[0-9][a-z]").is_match(s) && s == s.to_lowercase())
}
fn folded(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

pub fn legacy(stem: &str) -> Option<Captures<'_>> {
    re!(r"(?i)^(.*?)[ ._-]*s([0-9]{1,3})e([0-9]{1,4})(.*)$").captures(stem)
}
pub fn legacy_title(stem: &str, parent: &str) -> Option<String> {
    let parts = legacy(stem)?;
    let before = if parts[1].is_empty() {
        parent
    } else {
        &parts[1]
    };
    let cut = re!(r"(?:^|[ (._])(?:19|20)[0-9]{2}\b")
        .split(before)
        .next()?;
    let name = cut.replace(['.', '_'], " ");
    Some(if name.trim().is_empty() {
        stem.to_lowercase()
    } else {
        name.trim().to_lowercase()
    })
}
fn number(c: &Captures<'_>, i: usize) -> i64 {
    c[i].parse().unwrap_or_default()
}
fn episode(stem: &str, parent: &str, grandparent: &str) -> Option<Parsed> {
    let folder = season(parent);
    let mut parsed = Parsed::default();
    let mut from_name = "";
    let mut suffix = "";
    if let Some(c)=re!(r"(?i)(?:^|[^a-z0-9])S([0-9]{1,3})[ ._-]?E([0-9]{1,4})((?:[ ._-]?-?[ ._-]?E[0-9]{1,4}|-[0-9]{1,4})*)").captures(stem){
        let m=c.get(0)?;
        from_name=&stem[..m.start()];
        suffix=&stem[m.end()..];
        parsed.season=Some(number(&c,1));
        let first=number(&c,2);
        parsed.episodes.push(first);
        let more:Vec<i64>=re!(r"[0-9]+").find_iter(&c[3]).filter_map(|s| s.as_str().parse().ok()).collect();
        if !suffix.starts_with('p') || c[3].contains(['E','e']) {
            if more.len()==1 && c[3].contains('-') && more[0]>first && more[0]-first<10 {
                parsed.episodes.extend(first+1..=more[0]);
            } else {parsed.episodes.extend(more)}
        }
    }else if let Some(c)=re!(r"(?i)(?:^|[^a-z0-9])([0-9]{1,2})x([0-9]{2,3})(?:[^a-z0-9]|$)").captures(stem)
        .or_else(||re!(r"(?i)\bseason[ ._-]*([0-9]{1,2})[ ._-]*episode[ ._-]*([0-9]{1,3})\b").captures(stem)){
        from_name=&stem[..c.get(0)?.start()];
        suffix=&stem[c.get(2)?.end()..];
        parsed.season=Some(number(&c,1));
        parsed.episodes.push(number(&c,2));
    }else if let Some(c)=re!(r"(?i)^\[[^\]]+\][ ._]*(.+?)[ ._]+-[ ._]+([0-9]{1,4})(?:v[0-9])?(?:[ ._\[(]|$)").captures(stem){
        from_name=c.get(1)?.as_str();
        parsed.episodes.push(number(&c,2));
    }else if let Some(c)=re!(r"(?:^|[ ._-])((?:19|20)[0-9]{2})[-. ](0[1-9]|1[0-2])[-. ](0[1-9]|[12][0-9]|3[01])(?:$|[ ._-])").captures(stem).filter(|m|m.get(0).unwrap().start()>1){
        from_name=&stem[..c.get(0)?.start()];
        parsed.date=Some(format!("{}-{}-{}",&c[1],&c[2],&c[3]));
        parsed.season=folder.or_else(||Some(number(&c,1)));
        parsed.episodes.push(number(&c,2)*100+number(&c,3));
    }else if let Some(n)=folder {
        let c=re!(r"[ ._]-[ ._]+([0-9]{1,4})(?:v[0-9])?(?:[ ._\[(]|$)").captures(stem)
            .or_else(||re!(r"(?i)(?:^|[^a-z0-9])(?:e|ep|episode|part)[ ._-]*([0-9]{1,3})(?:[^0-9]|$)").captures(stem))
            .or_else(||re!(r"^([0-9]{1,3})(?:[ ._-]|$|of)").captures(stem))
            .or_else(||re!(r"(?:^|[._ -])[0-9]{1,2}([0-9]{2})(?:[ ._-]|$)").captures(stem))?;
        parsed.season=Some(n);
        parsed.episodes.push(number(&c,1));
    }else{return None}
    let (mut title, mut year) = name(from_name);
    let (dir, dir_year) = folder_name(if folder.is_some() {
        grandparent
    } else {
        parent
    });
    let numeric = folder.is_some() && re!(r"^[0-9]{2,4}$").is_match(&dir);
    let usable = (!generic(&dir) || numeric) && season(&dir).is_none();
    if usable && (generic(&title) || obscured(&title)) {
        title = dir;
        year = dir_year.or(year);
    } else if usable && year.is_none() && folded(&title) == folded(&dir) {
        year = dir_year
    }
    if generic(&title) && !numeric {
        return None;
    }
    parsed.season = Some(parsed.season.or(folder).unwrap_or(1));
    parsed.episodes.sort_unstable();
    parsed.episodes.dedup();
    parsed.year = year;
    parsed.title = title;
    if parsed.episodes.len() == 1 && suffix.starts_with([' ', '.', '_', '-']) {
        parsed.suffix = clean_title(suffix);
    }
    Some(parsed)
}
pub fn parse(path: &Path) -> Parsed {
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let parent = path.parent().unwrap_or_else(|| Path::new(""));
    let folder = parent.file_name().unwrap_or_default().to_string_lossy();
    let grandparent = parent
        .parent()
        .and_then(Path::file_name)
        .unwrap_or_default()
        .to_string_lossy();
    if let Some(ep) = episode(&stem, &folder, &grandparent) {
        return ep;
    }
    if let Some(c) = legacy(&stem) {
        let raw = if c[1].is_empty() { &folder } else { &c[1] };
        return Parsed {
            title: clean_title(raw),
            season: Some(number(&c, 2)),
            episodes: vec![number(&c, 3)],
            suffix: clean_title(&c[4]),
            ..Default::default()
        };
    }
    let (mut title, mut year) = name(&stem);
    let (dir, dir_year) = folder_name(&folder);
    if !obscured(&dir)
        && (obscured(&title)
            || (dir_year.is_some()
                && (year.is_none() || (year == dir_year && dir.len() > title.len() + 3))))
    {
        title = dir;
        year = dir_year.or(year)
    }
    if title.is_empty() {
        title = stem.into_owned()
    }
    Parsed {
        title,
        year,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn episodes_and_films() {
        for (name, title, season, episodes) in [
            ("TV/North/Season 01/S01E01.mkv", "North", 1, vec![1]),
            ("TV/North/Specials/S00E01.mkv", "North", 0, vec![1]),
            ("North.2x02.Flight.mp4", "North", 2, vec![2]),
            ("North.S02E04E05.mkv", "North", 2, vec![4, 5]),
            ("North.S02E04-E06.mkv", "North", 2, vec![4, 5, 6]),
            (
                "Daily.Theater.2025.03.03.mp4",
                "Daily Theater",
                2025,
                vec![303],
            ),
            ("[Team] North - 1085 (1080p).mkv", "North", 1, vec![1085]),
        ] {
            let p = parse(Path::new(name));
            assert_eq!(
                (p.title.as_str(), p.season, p.episodes),
                (title, Some(season), episodes)
            );
        }
        let p = parse(Path::new("Dune.2021.1080p.BluRay.mp4"));
        assert_eq!((p.title, p.year), ("Dune".to_owned(), Some(2021)));
    }
}
