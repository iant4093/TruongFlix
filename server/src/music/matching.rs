//! Preserve artist and album identity across upgrades, including untagged
//! files and multi-disc releases. These names feed the SQLite file ID table.
use super::*;
use unicode_normalization::UnicodeNormalization;

fn tidy(s: &str) -> String {
    let plain: String = s
        .nfkc()
        .map(|c| match c {
            '‘' | '’' | '‛' | '′' => '\'',
            '“' | '”' => '"',
            '‐'..='―' => '-',
            _ => c,
        })
        .collect();
    plain.split_whitespace().collect::<Vec<_>>().join(" ")
}
pub fn album_key(s: &str) -> String {
    let folded = tidy(s).nfkd().collect::<String>();
    re!(r"\p{M}").replace_all(&folded, "").to_lowercase()
}
pub fn name_key(s: &str) -> String {
    let key = album_key(s);
    key.strip_prefix("the ").unwrap_or(&key).into()
}
pub fn primary(s: &str) -> String {
    let artist = tidy(s);
    let first = artist.split([';', '\0']).next().unwrap_or_default().trim();
    let name = re!(r"(?i)\s*[(\[]?\s*\b(?:feat\.?|ft\.?|featuring)\s+")
        .split(first)
        .next()
        .unwrap_or_default();
    let trimmed = name.trim_end_matches(['(', '[', ' ']);
    if trimmed.is_empty() {
        first.to_owned()
    } else {
        tidy(trimmed)
    }
}
pub fn settle(names: &[String]) -> String {
    let mut counts = HashMap::<String, (String, usize)>::new();
    let mut total = 0;
    for artist in names {
        let name = primary(artist);
        if name.is_empty() {
            continue;
        }
        let key = name_key(&name);
        counts.entry(key).or_insert((name, 0)).1 += 1;
        total += 1;
    }
    if total == 0 {
        return "Unknown Artist".into();
    }
    counts
        .into_values()
        .find(|(_, count)| *count * 2 > total)
        .map_or_else(|| "Various Artists".into(), |(s, _)| s)
}

fn number(value: &Value) -> Option<i64> {
    let n = value.as_i64().or_else(|| {
        re!(r"^[+-]?[0-9]+")
            .find(text(value).trim_start())?
            .as_str()
            .parse()
            .ok()
    })?;
    (n != 0).then_some(n)
}

fn folder(input: &str) -> (String, Option<i64>) {
    let name = input.replace('_', " ");
    let year = re!(r"[(\[]\s*((?:19|20)[0-9]{2})\s*[)\]]")
        .captures(&name)
        .and_then(|c| c[1].parse().ok());
    let plain = re!(r"[(\[{][^)\]}]*[)\]}]").replace_all(&name, " ");
    let plain=re!(r"(?i)\b(?:flac|mp3|aac|alac|ogg|opus|wav|web|cd|vinyl|lossless|hi-?res|\d{2,3}\s?kbps|\d{2}-\d{2,3}|24bit|16bit|v0|v2|320)\b").replace_all(&plain," ");
    (tidy(&plain).trim_matches(['-', '–', ' ', '.']).into(), year)
}

pub struct Tags {
    pub data: Value,
    pub group: String,
}

pub fn resolve(f: &Value) -> Tags {
    let tags = &f["info"]["tags"];
    let path = text(&f["relative"]);
    let mut parts = path
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    let file = parts.pop().unwrap_or(path);
    let raw = tidy(
        &file
            .rsplit_once('.')
            .map_or(file, |(stem, _)| stem)
            .replace('_', " "),
    );
    let (mut stem, mut disc, mut track) = (raw.as_str(), None, None);
    if let Some(m) = re!(r"^([0-9]{1,2})[-.]([0-9]{1,3})(?:\s*[-.]\s*|\s+)(.+)$")
        .captures(&raw)
        .filter(|c| c[1].parse::<usize>().unwrap_or(21) <= 20)
    {
        disc = m[1].parse::<i64>().ok();
        track = m[2].parse::<i64>().ok();
        stem = m.get(3).unwrap().as_str();
    } else if let Some(m) = re!(r"^([0-9]{1,3})(?:\s*[-.)]\s*|\s+)(.+)$").captures(&raw) {
        track = m[1].parse().ok();
        stem = m.get(2).unwrap().as_str();
    }
    let (file_artist, file_title) = stem.split_once(" - ").unwrap_or(("", stem));
    if let Some(m) = parts
        .last()
        .and_then(|part| re!(r"(?i)^(?:cd|disc|disk)\s*[-_.]?\s*([0-9]{1,2})$").captures(part))
    {
        disc = disc.or_else(|| m[1].parse().ok());
        parts.pop();
    }
    let directory = parts.join("/").to_lowercase();
    let (album_dir, year) = parts.pop().map(folder).unwrap_or_default();
    let folder_artist = parts.pop().map(folder).unwrap_or_default().0;
    let (artist_guess, album_guess) = album_dir
        .split_once(" - ")
        .unwrap_or((&folder_artist, &album_dir));
    let album_artist = tidy(text(&tags["album_artist"]));
    let choose = |choices: &[&str]| {
        choices
            .iter()
            .map(|s| tidy(s))
            .find(|s| !s.is_empty())
            .unwrap_or_default()
    };
    let artist = choose(&[
        text(&tags["artist"]),
        &album_artist,
        file_artist,
        artist_guess,
        "Unknown Artist",
    ]);
    let title = choose(&[text(&tags["title"]), file_title, "Untitled"]);
    let mut album = choose(&[text(&tags["album"]), album_guess, "Unknown Album"]);
    if let Some(m)=re!(r"(?i)\s*(?:[(\[]\s*)?(?:-\s*)?\b(?:cd|disc|disk)\s*([0-9]{1,2})(?:\s*(?:of|/)\s*[0-9]{1,2})?\s*[)\]]?\s*$").captures(&album){
        let pos=m.get(0).unwrap().start();
        if pos>0 {
            disc=m[1].parse().ok().filter(|n|*n!=0).or(disc);
            album=tidy(&album[..pos]);
        }
    }
    let group = format!("{directory}\0{}", album_key(&album));
    let data = json!({"title":title,"artist":artist,"album":album,"albumArtist":album_artist,"albumArtistTagged":!album_artist.is_empty(),
        "trackNo":number(&tags["track"]).or(track),"discNo":number(&tags["disc"]).or(disc),"year":number(&tags["date"]).or_else(||number(&tags["year"])).or(year)});
    Tags { data, group }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tags_and_folders_keep_album_ids_stable() {
        let first =
            resolve(&json!({"relative":"Music/The Band/Sky (2019) [FLAC]/CD1/03 - Sunrise.flac"}));
        let second = resolve(
            &json!({"relative":"Music/The Band/Sky (2019) [FLAC]/Disc 2/2-04 Sunset.flac",
            "info":{"tags":{"album":"Sky (Disc 2)","artist":"The Band feat. Friends","track":"4/12"}}}),
        );
        assert_eq!(first.group, second.group);
        assert_eq!(first.data["artist"], "The Band");
        assert_eq!(first.data["year"], 2019);
        assert_eq!(second.data["discNo"], 2);
        assert_eq!(second.data["trackNo"], 4);
        assert_eq!(primary(text(&second.data["artist"])), "The Band");
        assert_eq!(name_key("The Bánd"), "band");
        assert_eq!(settle(&["A".into(), "B".into()]), "Various Artists");
    }
}
