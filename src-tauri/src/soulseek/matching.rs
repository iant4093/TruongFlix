//! Picks the shared folder that really is the album asked for. Search results are grouped by user
//! and folder; a folder only counts when every track of the album's tracklist can be paired
//! with one of its audio files (by title, track number and length), and only audio in the chosen
//! format is ever taken from it. Candidates are then ranked by quality and by how soon the person
//! sharing them is likely to send the files.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// What can be downloaded. Nothing outside these extensions is ever fetched.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    /// FLAC only.
    Lossless,
    /// MP3 at 256 kbps or better.
    Mp3,
    /// FLAC, MP3, M4A (AAC/ALAC), Ogg Vorbis or Opus, best first.
    Any,
}

pub const AUDIO: &[&str] = &["flac", "mp3", "m4a", "ogg", "opus"];

/// A track of the release, from the catalogue.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WantTrack {
    pub title: String,
    /// Position on its disc (1-based).
    pub position: u32,
    /// Disc number (1-based).
    pub disc: u32,
    pub length_ms: Option<u32>,
}

/// One shared file from a search result.
#[derive(Debug, Clone)]
pub struct Offer {
    pub user: String,
    pub path: String,
    pub size: u64,
    pub bitrate: Option<u32>,
    pub duration: Option<u32>,
    pub bit_depth: Option<u32>,
    pub free_slot: bool,
    pub speed: u32,
}

/// A folder that holds the whole album: which file plays each track, in tracklist order.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub user: String,
    pub folder: String,
    pub format: String,
    pub score: f64,
    #[serde(skip)]
    pub files: Vec<Offer>,
}

pub fn extension(path: &str) -> String {
    basename(path)
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default()
}

pub fn basename(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}

/// The song's length, when files can be held to it: a song from a DJ mix ("[Mixed]", "Rap, Vol.
/// 2 (DJ Mix)") is cut to fit the mix, and its length isn't the recording's people share. Used for
/// matching and for checking the downloaded file alike.
pub fn trusted_length(want: &WantSong) -> Option<u32> {
    let mixed = |text: &str| {
        let w = all_words(text);
        w.iter().any(|x| x == "mixed") || w.windows(2).any(|p| p[0] == "dj" && p[1] == "mix")
    };
    if mixed(&want.title) || want.album.as_deref().is_some_and(mixed) {
        None
    } else {
        want.length_ms
    }
}

/// Shared with the final audio check so an obviously wrong recording is
/// skipped before transferring it.
pub(super) fn duration_tolerance(ms: u32) -> f64 {
    (ms as f64 / 1000.0 * 0.03).max(7.0)
}

fn parent(path: &str) -> &str {
    path.rfind(['\\', '/']).map(|i| &path[..i]).unwrap_or("")
}

/// The disc number of a "CD1" / "Disc 2" / "CD1 (Remaster)" / "Disc 1 - Early Years" folder.
fn disc_folder(name: &str) -> Option<u32> {
    let name = name.trim().to_ascii_lowercase();
    ["cd", "disc", "disk"].iter().find_map(|p| {
        let rest = name
            .strip_prefix(p)?
            .trim_start_matches([' ', '_', '-', '.']);
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        let after = rest[digits.len()..].chars().next();
        // "CD12" is disc 12, but "Discography" isn't a disc.
        (!digits.is_empty() && digits.len() <= 2 && after.is_none_or(|c| !c.is_alphanumeric()))
            .then(|| digits.parse().ok())
            .flatten()
    })
}

/// The album's folder: a "CD1"/"Disc 2" subfolder belongs to the folder above it.
pub fn album_folder(path: &str) -> &str {
    let dir = parent(path);
    if disc_folder(basename(dir)).is_some() {
        parent(dir)
    } else {
        dir
    }
}

fn format_allowed(ext: &str, offer: &Offer, quality: Quality) -> bool {
    match quality {
        Quality::Lossless => ext == "flac",
        // Good VBR (V0) averages a little under 256 kbps.
        Quality::Mp3 => ext == "mp3" && offer.bitrate.is_none_or(|b| b >= 240),
        Quality::Any => AUDIO.contains(&ext),
    }
}

fn fold(c: char) -> char {
    match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' | 'ě' => 'e',
        'ì' | 'í' | 'î' | 'ï' | 'ī' | 'į' | 'ı' => 'i',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' => 'o',
        'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' | 'ű' | 'ų' => 'u',
        'ñ' | 'ń' | 'ň' => 'n',
        'ç' | 'ć' | 'č' => 'c',
        'ý' | 'ÿ' => 'y',
        'ś' | 'š' | 'ş' => 's',
        'ź' | 'ż' | 'ž' => 'z',
        'ř' => 'r',
        'ł' => 'l',
        'ď' => 'd',
        'ť' => 't',
        'ğ' => 'g',
        _ => c,
    }
}

/// Text as compared: lowercase, accents folded (combining marks dropped too, for names written
/// decomposed), apostrophes removed ("Don't" = "Dont"), "&" read as "and", ligatures spelt out.
fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars().flat_map(char::to_lowercase) {
        match c {
            '\'' | '’' | 'ʼ' | '`' | '´' => {}
            '&' => out.push_str(" and "),
            '$' => out.push('s'),
            'ß' => out.push_str("ss"),
            'æ' => out.push_str("ae"),
            'œ' => out.push_str("oe"),
            '\u{300}'..='\u{36f}' => {}
            c => out.push(fold(c)),
        }
    }
    out
}

/// Words stores print with asterisks in "clean" listings ("Sh*t", "P***y"). People's files spell
/// them out, so a masked word is read as the word it hides.
const MASKED: &[&str] = &[
    "shit",
    "shitty",
    "bullshit",
    "fuck",
    "fucked",
    "fucking",
    "fuckin",
    "fucks",
    "motherfucker",
    "motherfuckers",
    "motherfuckin",
    "bitch",
    "bitches",
    "pussy",
    "nigga",
    "niggas",
    "nigger",
    "ass",
    "asshole",
    "dick",
    "damn",
    "goddamn",
    "hoe",
    "hoes",
    "cock",
    "cunt",
    "bastard",
    "slut",
    "whore",
    "piss",
    "tits",
    "titties",
    "crap",
    "hell",
    "sex",
    "weed",
    "cocaine",
];

/// A title with its masked words spelt out where the hidden word is known ("P***y" = "Pussy": same
/// length, same letters showing); one that isn't known is left out (its letters would match
/// nothing).
pub fn unmask(text: &str) -> String {
    if !text.contains('*') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut word = String::new();
    let flush = |word: &mut String, out: &mut String| {
        if word.contains('*') && word.chars().any(char::is_alphanumeric) {
            let shown: Vec<char> = word.chars().flat_map(char::to_lowercase).collect();
            let fits = |candidate: &&str| {
                let c: Vec<char> = candidate.chars().collect();
                c.len() == shown.len() && c.iter().zip(&shown).all(|(a, b)| *b == '*' || a == b)
            };
            // Masks don't always keep the length ("F**k" and "F***"): then the letters at each end decide.
            let ends = |candidate: &&str| {
                let head: String = shown.iter().take_while(|c| **c != '*').collect();
                let tail: String = shown
                    .iter()
                    .rev()
                    .take_while(|c| **c != '*')
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                !head.is_empty()
                    && candidate.len() > head.len() + tail.len()
                    && candidate.starts_with(head.as_str())
                    && candidate.ends_with(tail.as_str())
            };
            // A star only at the end (or start) of a real word is styling ("wokeuplikethis*"), not
            // a mask: the word is kept without it.
            let bare = word.trim_matches('*');
            let styled =
                !bare.contains('*') && bare.chars().filter(|c| c.is_alphanumeric()).count() >= 3;
            let known = MASKED.iter().find(|c| fits(c));
            if known.is_none() && styled {
                out.push_str(bare);
            } else if let Some(found) = known.or_else(|| MASKED.iter().find(|c| ends(c))) {
                // Keeps a capital first letter.
                if word.chars().next().is_some_and(char::is_uppercase) {
                    let mut c = found.chars();
                    out.extend(c.next().map(|f| f.to_ascii_uppercase()));
                    out.push_str(c.as_str());
                } else {
                    out.push_str(found);
                }
            }
        } else {
            out.push_str(word);
        }
        word.clear();
    };
    for c in text.chars() {
        if c.is_alphanumeric() || c == '*' {
            word.push(c);
        } else {
            flush(&mut word, &mut out);
            out.push(c);
        }
    }
    flush(&mut word, &mut out);
    out
}

/// A file name or path with its masked words spelt out ("Sh_t", "P***y": "*" can't be in a Windows
/// file name, so "_" stands in). Only a mask that fits a known word letter for letter is read;
/// anything else ("Rich_Amiri_Ghetto") is left as it is.
fn unmask_name(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains(['*', '_']) {
        return text.into();
    }
    let mut out = String::with_capacity(text.len());
    let mut word = String::new();
    let flush = |word: &mut String, out: &mut String| {
        let chars: Vec<char> = word.chars().flat_map(char::to_lowercase).collect();
        let masked = |c: &char| *c == '*' || *c == '_';
        let inner = chars.first().is_some_and(|c| c.is_alphanumeric()) && chars.iter().any(masked);
        let found = inner.then(|| {
            MASKED.iter().find(|candidate| {
                // Every entry in MASKED is ASCII.
                candidate.len() == chars.len()
                    && candidate
                        .chars()
                        .zip(&chars)
                        .all(|(a, b)| masked(b) || a == *b)
            })
        });
        match found.flatten() {
            Some(found) => out.push_str(found),
            None => out.push_str(word),
        }
        word.clear();
    };
    for c in text.chars() {
        if c.is_alphanumeric() || c == '*' || c == '_' {
            word.push(c);
        } else {
            flush(&mut word, &mut out);
            out.push(c);
        }
    }
    flush(&mut word, &mut out);
    out.into()
}

/// Every word of a text (for file names and paths).
fn all_words(text: &str) -> Vec<String> {
    clean(text)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

/// A catalogue name's words, up to its "feat." credits.
pub fn words(text: &str) -> Vec<String> {
    all_words(text)
        .into_iter()
        .take_while(|w| !matches!(w.as_str(), "feat" | "ft" | "featuring"))
        .collect()
}

/// Words to type into Soulseek's search, split the way people's clients split file names
/// ("Don't" is "don" and "t"; "&" is left out), up to "feat." credits.
fn search_words(text: &str) -> Vec<String> {
    let lower: String = text
        .chars()
        .flat_map(char::to_lowercase)
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .map(|c| if c == '$' { 's' } else { fold(c) })
        .collect();
    lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .take_while(|w| !matches!(*w, "feat" | "ft" | "featuring"))
        .map(str::to_string)
        .collect()
}

/// Search words without one-letter ones ("t" from "Don't" matches almost anything), unless the
/// name is nothing but ("7", "U", "爱").
fn query_words(words: Vec<String>) -> Vec<String> {
    let long: Vec<String> = words
        .iter()
        .filter(|w| w.chars().count() > 1)
        .cloned()
        .collect();
    if long.is_empty() {
        words
    } else {
        long
    }
}

/// Words that make a recording a different version of a song. A file named with one is only
/// taken when the song's own title names it too.
const VERSIONS: &[&str] = &[
    "live",
    "remix",
    "remixed",
    "mix",
    "instrumental",
    "instrumentals",
    "karaoke",
    "acapella",
    "cappella",
    "acoustic",
    "demo",
    "cover",
    "covers",
    "sped",
    "slowed",
    "nightcore",
    "reverb",
    "8d",
    "unplugged",
    "remake",
    "tribute",
    "bootleg",
    "mashup",
    "rework",
    "vip",
    "extended",
    "orchestral",
    "piano",
    "rerecorded",
];

fn is_version(word: &str) -> bool {
    VERSIONS.contains(&word)
}

/// A re-recording ("Taylor's Version", "Re-Recorded") is another recording of the song.
fn re_recorded(words: &[String]) -> bool {
    words
        .windows(2)
        .any(|w| (w[0] == "taylors" && w[1] == "version") || (w[0] == "re" && w[1] == "recorded"))
        || words.iter().any(|w| w == "rerecorded")
}

/// The words inside a file name's brackets: "(Live)", "[Instrumental]".
fn bracket_words(stem: &str) -> Vec<String> {
    let mut inside = String::new();
    let mut depth = 0;
    for c in stem.chars() {
        match c {
            '(' | '[' => {
                depth += 1;
                inside.push(' ');
            }
            ')' | ']' => depth = (depth - 1).max(0),
            c if depth > 0 => inside.push(c),
            _ => {}
        }
    }
    all_words(&inside)
}

fn stem_of(path: &str) -> &str {
    let name = basename(path);
    name.rsplit_once('.').map(|(s, _)| s).unwrap_or(name)
}

/// The track number a file name starts with: "03 - x", "1-03 x", "103 x" (disc 1, track 3), "A3".
fn leading_number(name: &str) -> Option<(Option<u32>, u32)> {
    let name = name.trim_start();
    let digits: String = name.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    let rest = &name[digits.len()..];
    // "1-03" / "1.03": disc then track.
    if let Some(after) = rest.strip_prefix(['-', '.']) {
        let track: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !track.is_empty() && digits.len() <= 2 {
            return Some((digits.parse().ok(), track.parse().ok()?));
        }
    }
    let n: u32 = digits.parse().ok()?;
    if digits.len() == 3 && n >= 100 {
        return Some((Some(n / 100), n % 100));
    }
    (digits.len() <= 3).then_some((None, n))
}

/// Explicit titles can be stylised in a file even when the store masks the
/// spelling. Only fold known variants when the catalogue actually has a mask.
fn title_word(want: &str, found: &str, masked: bool) -> bool {
    want == found
        || masked
            && matches!(
                (want, found),
                ("fuck", "fukk" | "fuk" | "fucc")
                    | ("fucking", "fukking" | "fuking" | "fuccing")
                    | ("fuckin", "fukkin" | "fukin" | "fuccin")
                    | ("bitch", "bich" | "bih")
            )
}

/// Artist - Album - 03 - Title, as well as 03 - Title. Never interpret
/// a numeric title at the end as the track number.
fn track_number(stem: &str) -> Option<(Option<u32>, u32)> {
    if let Some(n) = stem.rsplit_once(" - ").and_then(|(prefix, _)| {
        let (_, part) = prefix.rsplit_once(" - ")?;
        let part = part.trim();
        if part.chars().all(|c| c.is_ascii_digit()) && part.len() <= 3 {
            leading_number(part)
        } else {
            None
        }
    }) {
        return Some(n);
    }
    leading_number(stem)
}

/// What's compared about a track (worked out once, not once per file).
struct TrackInfo<'a> {
    track: &'a WantTrack,
    title: Vec<String>,
    versions: Vec<String>,
    naming: Vec<String>,
    re_recorded: bool,
    masked: bool,
}

impl<'a> TrackInfo<'a> {
    fn new(track: &'a WantTrack, album_rerecorded: bool) -> Self {
        let named = unmask(&track.title);
        let (core, versions, naming) = song_parts(&named);
        let re_recorded = album_rerecorded || re_recorded(&all_words(&named));
        let title = if re_recorded { core } else { words(&named) };
        TrackInfo {
            re_recorded,
            track,
            title,
            versions,
            naming,
            masked: track.title.contains('*'),
        }
    }
}

/// What's compared about a shared file (worked out once, not once per track).
struct FileInfo {
    name: Vec<String>,
    brackets: Vec<String>,
    number: Option<(Option<u32>, u32)>,
    folder_disc: Option<u32>,
    duration: Option<u32>,
    re_recorded: bool,
}

impl FileInfo {
    fn new(offer: &Offer, folder_rerecorded: bool) -> Self {
        let stem = stem_of(&offer.path);
        let name = all_words(&unmask_name(stem));
        FileInfo {
            re_recorded: folder_rerecorded || re_recorded(&name),
            name,
            brackets: bracket_words(stem),
            number: track_number(stem),
            folder_disc: disc_folder(basename(parent(&offer.path))),
            duration: offer.duration,
        }
    }
}

/// How well a file plays `track` (0 = not at all). Needs the title in the name, or the track
/// number with a matching length; never another version of it. `strict` (a few songs of an
/// album, with no whole tracklist to check the folder against): the title must be in the name,
/// and the length closer.
fn pair_score(
    track: &TrackInfo,
    file: &FileInfo,
    multi_disc: bool,
    album: &[String],
    strict: bool,
) -> f64 {
    // A reprise can share the title and length of the song on another disc.
    if multi_disc
        && file
            .folder_disc
            .is_some_and(|disc| disc != track.track.disc)
    {
        return 0.0;
    }
    // A clearly different length is never the same recording.
    let length_gap = match (track.track.length_ms, file.duration) {
        (Some(ms), Some(s)) => {
            let gap = (ms as f64 / 1000.0 - s as f64).abs();
            // Search results only report whole seconds.
            let limit = if strict {
                7.0
            } else {
                (duration_tolerance(ms) + 1.0).min(12.0)
            };
            if gap > limit {
                return 0.0;
            }
            Some(gap)
        }
        _ => None,
    };
    let title = &track.title;
    // A remix or live take can have the same length and track number. Require
    // its name, and check suffixes even when the filename omits brackets.
    if track
        .versions
        .iter()
        .chain(&track.naming)
        .any(|w| !file.name.contains(w) && !album.contains(w))
        || file.re_recorded != track.re_recorded
    {
        return 0.0;
    }
    let unexpected =
        |w: &String| is_version(w) && !track.versions.contains(w) && !album.contains(w);
    let suffix = title
        .last()
        .and_then(|last| file.name.iter().position(|w| w == last));
    if file.brackets.iter().any(unexpected)
        || suffix.is_some_and(|i| {
            file.name[i + 1..]
                .iter()
                .any(|w| unexpected(w) && !title.contains(w))
        })
    {
        return 0.0;
    }
    let title_hit = if title.is_empty() {
        0.0
    } else {
        title
            .iter()
            .filter(|w| file.name.iter().any(|f| title_word(w, f, track.masked)))
            .count() as f64
            / title.len() as f64
    };
    let number_hit = track.track.position > 0
        && file.number.is_some_and(|(disc, n)| {
            n == track.track.position
                && (!multi_disc
                    || disc
                        .or(file.folder_disc)
                        .is_none_or(|d| d == track.track.disc))
        });
    let length_hit = length_gap.map(|gap| {
        if gap <= 3.0 {
            1.0
        } else if gap <= 7.0 {
            0.5
        } else {
            0.0
        }
    });
    let title_ok = title_hit >= 0.99 || (title.len() >= 3 && title_hit >= 0.75);
    // Number and length can rescue an anonymous rip, never an unrelated title.
    let number_ok = number_hit
        && length_hit.unwrap_or(0.0) >= 0.5
        && file
            .name
            .iter()
            .all(|word| word == "track" || word.chars().all(|c| c.is_ascii_digit()));
    if !title_ok && (strict || !number_ok) {
        return 0.0;
    }
    title_hit + if number_hit { 0.5 } else { 0.0 } + length_hit.unwrap_or(0.25)
}

/// Pairs each track with its own file (best pairs first): the file for each track, if any.
fn pairs(
    tracks: &[TrackInfo],
    files: &[FileInfo],
    album: &[String],
    strict: bool,
) -> (Vec<Option<usize>>, f64) {
    let multi_disc = tracks.iter().any(|t| t.track.disc > 1);
    let mut pairs = Vec::new();
    for (t, track) in tracks.iter().enumerate() {
        for (f, file) in files.iter().enumerate() {
            let score = pair_score(track, file, multi_disc, album, strict);
            if score > 0.0 {
                pairs.push((score, t, f));
            }
        }
    }
    pairs.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut owner = vec![None; files.len()];
    let mut chosen = vec![None; tracks.len()];
    for &(score, t, f) in &pairs {
        if chosen[t].is_none() && owner[f].is_none() {
            chosen[t] = Some((f, score));
            owner[f] = Some(t);
        }
    }

    // Greedy choices usually work. If two titles competed for the same file,
    // try to move the winner to another valid file. Never relax pair_score,
    // use a file twice, or move an existing match unless coverage improves.
    fn place(
        t: usize,
        choices: &[Vec<(usize, f64)>],
        seen: &mut [bool],
        owner: &mut [Option<usize>],
        chosen: &mut [Option<(usize, f64)>],
    ) -> bool {
        for &(f, score) in &choices[t] {
            if std::mem::replace(&mut seen[f], true) {
                continue;
            }
            if let Some(other) = owner[f] {
                if !place(other, choices, seen, owner, chosen) {
                    continue;
                }
            }
            owner[f] = Some(t);
            chosen[t] = Some((f, score));
            return true;
        }
        false
    }
    if pairs.iter().any(|&(_, t, _)| chosen[t].is_none()) {
        let mut choices = vec![Vec::new(); tracks.len()];
        for (score, t, f) in pairs {
            choices[t].push((f, score));
        }
        let mut seen = vec![false; files.len()];
        for t in 0..tracks.len() {
            if chosen[t].is_none() && !choices[t].is_empty() {
                seen.fill(false);
                place(t, &choices, &mut seen, &mut owner, &mut chosen);
            }
        }
    }
    let total = chosen.iter().flatten().map(|(_, score)| score).sum::<f64>();
    (
        chosen
            .into_iter()
            .map(|pair| pair.map(|(f, _)| f))
            .collect(),
        total / tracks.len().max(1) as f64,
    )
}

/// Pairs every track with its own file; None unless every track has one.
fn assign(tracks: &[TrackInfo], files: &[FileInfo], album: &[String]) -> Option<(Vec<usize>, f64)> {
    let (chosen, fit) = pairs(tracks, files, album, false);
    chosen
        .into_iter()
        .collect::<Option<Vec<_>>>()
        .map(|c| (c, fit))
}

/// Prepare the catalogue once for the entire results list, even for a
/// common album with thousands of folders.
pub(super) struct Coverage<'a> {
    tracks: Vec<TrackInfo<'a>>,
    album: Vec<String>,
}

impl<'a> Coverage<'a> {
    pub(super) fn new(tracks: &'a [WantTrack], album: &str) -> Self {
        let album = all_words(album);
        let rerecorded = re_recorded(&album);
        Self {
            tracks: tracks
                .iter()
                .map(|t| TrackInfo::new(t, rerecorded))
                .collect(),
            album,
        }
    }

    /// The indices still unmatched in the best single format. Never count
    /// two copies of one track or combine different encodings for coverage.
    pub(super) fn missing(&self, files: &[Offer]) -> Vec<usize> {
        let folder = files
            .first()
            .map(|f| all_words(basename(album_folder(&f.path))))
            .unwrap_or_default();
        let rerecorded = re_recorded(&folder);
        if folder
            .iter()
            .any(|w| is_version(w) && !self.album.contains(w))
        {
            return (0..self.tracks.len()).collect();
        }
        let mut by_ext: std::collections::BTreeMap<String, Vec<FileInfo>> = Default::default();
        for f in files {
            let ext = extension(&f.path);
            if AUDIO.contains(&ext.as_str()) {
                by_ext
                    .entry(ext)
                    .or_default()
                    .push(FileInfo::new(f, rerecorded));
            }
        }
        by_ext
            .values()
            .map(|group| {
                pairs(&self.tracks, group, &self.album, false)
                    .0
                    .iter()
                    .enumerate()
                    .filter_map(|(i, file)| file.is_none().then_some(i))
                    .collect::<Vec<_>>()
            })
            .min_by_key(Vec::len)
            .unwrap_or_else(|| (0..self.tracks.len()).collect())
    }
}

#[cfg(test)]
fn coverage(tracks: &[WantTrack], files: &[Offer]) -> usize {
    tracks.len() - Coverage::new(tracks, "").missing(files).len()
}

/// How good a copy is to download, from one of its files: its quality, and how soon and how fast
/// its sharer is likely to send it.
fn copy_score(ext: &str, sample: &Offer) -> f64 {
    let quality = match ext {
        "flac" => {
            30.0 + if sample.bit_depth.is_some_and(|d| d >= 24) {
                3.0
            } else {
                0.0
            }
        }
        "mp3" => match sample.bitrate {
            Some(b) if b >= 320 => 22.0,
            Some(b) if b >= 240 => 15.0,
            Some(_) => 5.0,
            None => 12.0,
        },
        _ => 10.0,
    };
    quality
        + if sample.free_slot { 20.0 } else { 0.0 }
        + (1.0 + sample.speed as f64 / 250_000.0).log2().min(6.0) * 3.0
}

/// Search results by folder: (user, album folder, extension) → its files in an allowed format.
/// Formats are never mixed within one copy.
fn folders(offers: &[Offer], quality: Quality) -> HashMap<(&str, &str, String), Vec<&Offer>> {
    let mut groups: HashMap<(&str, &str, String), Vec<&Offer>> = HashMap::new();
    for offer in offers {
        let ext = extension(&offer.path);
        if !format_allowed(&ext, offer, quality) || offer.size == 0 {
            continue;
        }
        groups
            .entry((offer.user.as_str(), album_folder(&offer.path), ext))
            .or_default()
            .push(offer);
    }
    groups
}

/// Every folder that holds the whole album in an allowed format, best first.
pub fn rank(
    tracks: &[WantTrack],
    album: &str,
    offers: &[Offer],
    quality: Quality,
) -> Vec<Candidate> {
    if tracks.is_empty() {
        return Vec::new();
    }
    let groups = folders(offers, quality);
    let album_words = words(album);
    let all_album_words = all_words(album);
    let album_rerecorded = re_recorded(&all_album_words);
    let track_infos: Vec<TrackInfo> = tracks
        .iter()
        .map(|track| TrackInfo::new(track, album_rerecorded))
        .collect();
    let mut out = Vec::new();
    for ((user, folder, ext), mut files) in groups {
        // A folder of hundreds of songs is a dump, not this album.
        if files.len() < tracks.len() || files.len() > tracks.len() * 2 + 4 {
            continue;
        }
        // "OK Computer (Instrumentals)", "… Live at …": another album, unless this one's name says so.
        let folder_words = all_words(basename(folder));
        if folder_words
            .iter()
            .any(|w| is_version(w) && !all_album_words.contains(w))
        {
            continue;
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let folder_rerecorded = re_recorded(&folder_words);
        let infos: Vec<FileInfo> = files
            .iter()
            .map(|f| FileInfo::new(f, folder_rerecorded))
            .collect();
        let Some((chosen, fit)) = assign(&track_infos, &infos, &all_album_words) else {
            continue;
        };
        let sample = files[chosen[0]];
        let mut score = fit * 40.0 + copy_score(&ext, sample);
        if !album_words.is_empty() && album_words.iter().all(|w| folder_words.contains(w)) {
            score += 8.0;
        }
        // Extra songs (bonus tracks, another edition) are left behind, but fewer is better.
        score -= (files.len() - tracks.len()) as f64 * 1.5;
        out.push(Candidate {
            user: user.to_string(),
            folder: folder.to_string(),
            format: ext,
            score,
            files: chosen.into_iter().map(|f| files[f].clone()).collect(),
        });
    }
    out.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.user.cmp(&b.user))
    });
    out
}

/// A folder holding some of the songs wanted from one album (the few of it a playlist has).
#[derive(Debug, Clone)]
pub struct PartialCandidate {
    pub user: String,
    pub folder: String,
    pub format: String,
    pub score: f64,
    /// The file that plays each wanted song, in the order asked (None where the folder lacks it).
    pub files: Vec<Option<Offer>>,
}

impl PartialCandidate {
    /// How many of the wanted songs it has.
    pub fn count(&self) -> usize {
        self.files.iter().flatten().count()
    }
}

/// Most files in one format an album's folder holds (a deluxe edition's, a box set's discs); a
/// folder with more is someone's whole collection, not the album.
const ALBUM_FOLDER_MAX: usize = 80;

/// Every folder holding at least `min` of `tracks` (songs of one album, not necessarily all of
/// it) in an allowed format: the most songs first, then the best copy. A song is only paired
/// with a file named for it and of its length.
pub fn rank_some(
    tracks: &[WantTrack],
    album: &str,
    offers: &[Offer],
    quality: Quality,
    min: usize,
) -> Vec<PartialCandidate> {
    if tracks.is_empty() {
        return Vec::new();
    }
    let album_words = words(album);
    let all_album_words = all_words(album);
    let album_rerecorded = re_recorded(&all_album_words);
    let track_infos: Vec<TrackInfo> = tracks
        .iter()
        .map(|track| TrackInfo::new(track, album_rerecorded))
        .collect();
    let mut out = Vec::new();
    for ((user, folder, ext), mut files) in folders(offers, quality) {
        if files.len() < min || files.len() > ALBUM_FOLDER_MAX.max(tracks.len() * 2 + 4) {
            continue;
        }
        // "EVOL (Instrumentals)", "… Live at …": another album, unless this one's name says so.
        let folder_words = all_words(basename(folder));
        if folder_words
            .iter()
            .any(|w| is_version(w) && !all_album_words.contains(w))
        {
            continue;
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let folder_rerecorded = re_recorded(&folder_words);
        let infos: Vec<FileInfo> = files
            .iter()
            .map(|f| FileInfo::new(f, folder_rerecorded))
            .collect();
        let (chosen, fit) = pairs(&track_infos, &infos, &all_album_words, true);
        let count = chosen.iter().flatten().count();
        let Some(&first) = chosen.iter().flatten().next() else {
            continue;
        };
        if count < min.max(1) {
            continue;
        }
        // How well the songs it has fit, on average (`fit` averages over every song wanted).
        let mut score =
            fit * tracks.len() as f64 / count as f64 * 40.0 + copy_score(&ext, files[first]);
        if !album_words.is_empty() && album_words.iter().all(|w| folder_words.contains(w)) {
            score += 8.0;
        }
        out.push(PartialCandidate {
            user: user.to_string(),
            folder: folder.to_string(),
            format: ext,
            score,
            files: chosen
                .into_iter()
                .map(|f| f.map(|f| files[f].clone()))
                .collect(),
        });
    }
    out.sort_by(|a, b| {
        b.count()
            .cmp(&a.count())
            .then_with(|| b.score.total_cmp(&a.score))
            .then_with(|| a.user.cmp(&b.user))
    });
    out
}

/// The album's name as shared folders spell it: no "(Deluxe Edition)", "[Remastered]",
/// " - EP" or " - Single"; a name that starts with brackets keeps them
/// ("(What's the Story) Morning Glory?").
fn plain_album(album: &str) -> String {
    let base = album.split(['(', '[']).next().unwrap_or(album).trim();
    let base = if base.is_empty() {
        album.replace(['(', ')', '[', ']'], " ")
    } else {
        base.to_string()
    };
    for suffix in [" - EP", " - Single"] {
        if let Some(stripped) = base.trim().strip_suffix(suffix) {
            return stripped.trim().to_string();
        }
    }
    base.trim().to_string()
}

/// "Various Artists" and the like: never part of a shared folder's name.
pub fn various(artist: &str) -> bool {
    matches!(
        words(artist).join(" ").as_str(),
        "various artists" | "various" | "va" | "verschiedene interpreten" | "artistes divers"
    )
}

/// What to type into Soulseek's search, all run at once: artist and album words, and the
/// album on its own when its name is distinctive enough to stand alone.
pub fn queries(artist: &str, album: &str) -> Vec<String> {
    let mut artist_words = if various(artist) {
        Vec::new()
    } else {
        query_words(search_words(artist))
    };
    // "The Weeknd" is shared as "Weeknd, The" as often as not.
    if artist_words.len() > 1 && artist_words[0] == "the" {
        artist_words.remove(0);
    }
    let album_words = query_words(search_words(&plain_album(album)));
    let mut out = Vec::new();
    if !artist_words.is_empty() && !album_words.is_empty() {
        out.push(
            artist_words
                .iter()
                .chain(album_words.iter())
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(" "),
        );
    }
    // The album alone too: Soulseek's server silently ignores searches naming some big artists
    // (The Weeknd, Frank Ocean), so "weeknd starboy" gets no answers while "starboy" does. Not a
    // short common name, though ("blonde", "red"): thousands of strangers answer those and crowd
    // out the right folders. Every folder is still checked against the tracklist.
    let letters: usize = album_words.iter().map(|w| w.chars().count()).sum();
    if (album_words.len() >= 2 || letters >= 7 || artist_words.is_empty())
        && !album_words.is_empty()
    {
        out.push(album_words.join(" "));
    }
    out.dedup();
    out
}

// ---------------------------------------------------------------------------
// Single songs (playlist imports)
// ---------------------------------------------------------------------------

/// One song to find on its own, as a playlist lists it.
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WantSong {
    pub title: String,
    /// Credited artists, main artist first.
    pub artists: Vec<String>,
    #[serde(default)]
    pub album: Option<String>,
    /// Unknown (or not trusted, like a music video's) when absent.
    #[serde(default)]
    pub length_ms: Option<u32>,
}

/// Words in a title's brackets or after its dash that don't name the recording ("Remastered",
/// "Radio Edit", "feat. …", years).
const NOT_A_VERSION: &[&str] = &[
    "feat",
    "ft",
    "featuring",
    "remaster",
    "remastered",
    "version",
    "edit",
    "radio",
    "original",
    "single",
    "album",
    "explicit",
    "clean",
    "mono",
    "stereo",
    "from",
    "the",
    "and",
    "of",
    "in",
    "at",
    "with",
    "on",
    "for",
    "deluxe",
    "bonus",
    "track",
    "edition",
    "anniversary",
    "expanded",
    "soundtrack",
    "motion",
    "picture",
    "ost",
    "score",
    "official",
    "audio",
    "video",
    "lyrics",
];

/// A song title's parts: its own words, the version words it names, and the other words naming
/// that version ("Song (Chromatics Remix)" → "song"; "remix"; "chromatics").
fn song_parts(title: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    let cut = title
        .find(['(', '['])
        .into_iter()
        .chain(title.find(" - "))
        .min()
        .unwrap_or(title.len());
    let (core, extras) = title.split_at(cut);
    let mut own = words(core);
    // "(I Can't Get No) Satisfaction": the brackets are the start of the name.
    if own.is_empty() {
        own = words(&title.replace(['(', ')', '[', ']'], " "));
    }
    let extra: Vec<String> = extras
        .split(['(', '[', ')', ']'])
        .flat_map(|part| part.split(" - "))
        .flat_map(words)
        .collect();
    let versions: Vec<String> = VERSIONS
        .iter()
        .filter(|v| extra.iter().any(|w| w == *v))
        .map(|v| v.to_string())
        .collect();
    // Only a version needs its own words to match ("Live at Wembley": "wembley").
    let naming = if versions.is_empty() {
        Vec::new()
    } else {
        extra
            .into_iter()
            .filter(|w| {
                w.chars().count() > 2
                    && !w.chars().all(|c| c.is_ascii_digit())
                    && !is_version(w)
                    && !NOT_A_VERSION.contains(&w.as_str())
                    && !own.contains(w)
            })
            .collect()
    };
    (own, versions, naming)
}

/// A song title's own words, and the version words it names: "Song (feat. X) - 2014 Remaster"
/// is "song"; "Song (Live at Wembley)" is "song" and "live".
pub fn song_words(title: &str) -> (Vec<String>, Vec<String>) {
    let (own, versions, _) = song_parts(title);
    (own, versions)
}

/// An artist's words, without a leading "The".
fn artist_words(artist: &str) -> Vec<String> {
    let mut w = words(artist);
    if w.len() > 1 && w[0] == "the" {
        w.remove(0);
    }
    w
}

/// Everything compared about a wanted song, worked out once for all the files checked.
pub struct SongMatcher {
    masked: bool,
    title: Vec<String>,
    needed: Vec<String>,
    printed: Vec<String>,
    versions: Vec<String>,
    naming: Vec<String>,
    artists: Vec<Vec<String>>,
    /// Artists spelt with punctuation ("AC/DC"), squashed: matched against the squashed path.
    squashed: Vec<String>,
    album: Vec<String>,
    re_recorded: bool,
    length_ms: Option<u32>,
}

impl SongMatcher {
    pub fn new(want: &WantSong) -> Self {
        let named = unmask(&want.title);
        let (title, versions, naming) = song_parts(&named);
        let squashed = want
            .artists
            .iter()
            .filter(|a| {
                a.chars()
                    .any(|c| !c.is_alphanumeric() && !c.is_whitespace())
            })
            .map(|a| {
                clean(a)
                    .chars()
                    .filter(|c| c.is_alphanumeric())
                    .collect::<String>()
            })
            .filter(|a| a.chars().count() >= 3)
            .collect();
        let printed = all_words(&named);
        SongMatcher {
            masked: want.title.contains('*'),
            re_recorded: re_recorded(&printed)
                || want
                    .album
                    .as_deref()
                    .is_some_and(|album| re_recorded(&all_words(album))),
            printed,
            artists: want
                .artists
                .iter()
                .map(|a| artist_words(a))
                .filter(|w| !w.is_empty())
                .collect(),
            album: want
                .album
                .as_deref()
                .map(|a| words(a.split(['(', '[']).next().unwrap_or(a)))
                .unwrap_or_default(),
            length_ms: trusted_length(want),
            needed: if title.iter().any(|w| w != "and") {
                title.iter().filter(|w| *w != "and").cloned().collect()
            } else {
                title.clone()
            },
            title,
            versions,
            naming,
            squashed,
        }
    }

    pub fn matches(&self, offer: &Offer) -> bool {
        AUDIO.contains(&extension(&offer.path).as_str()) && self.fit(offer).is_some()
    }

    /// How closely a file fits the song, or None when it isn't the song.
    fn fit(&self, offer: &Offer) -> Option<f64> {
        if offer.size < 300_000 || self.title.is_empty() {
            return None;
        }
        // Most album results are other tracks. Reject them before normalizing
        // the full remote path or inspecting artist and edition details.
        let gap = match (self.length_ms, offer.duration) {
            (Some(ms), Some(s)) => Some((ms as f64 / 1000.0 - s as f64).abs()),
            _ => None,
        };
        if gap.is_some_and(|g| g > 6.0) {
            return None;
        }
        let stem = stem_of(&offer.path);
        let name = all_words(&unmask_name(stem));
        let title = &self.title;
        // Match each word at most once and in order, allowing an omitted "&".
        let mut remaining = name.as_slice();
        let mut found = 0;
        for word in &self.needed {
            if let Some(i) = remaining
                .iter()
                .position(|w| title_word(word, w, self.masked))
            {
                found += 1;
                remaining = &remaining[i + 1..];
            }
        }
        if found < self.needed.len()
            && !(self.needed.len() >= 4
                && found + 1 == self.needed.len()
                && gap.is_some_and(|g| g <= 2.0))
        {
            return None;
        }
        let folders = all_words(&unmask_name(parent(&offer.path)));
        let in_path = |w: &String| name.contains(w) || folders.contains(w);
        // The version asked for, by name ("Chromatics Remix", not any remix).
        if self
            .versions
            .iter()
            .chain(self.naming.iter())
            .any(|v| !in_path(v))
        {
            return None;
        }
        // A live take, a remix or a karaoke track is another recording, in the folder (unless the
        // word is the song's, its artist's or its album's: Little Mix, "Live Forever")…
        let ours = |v: &str| {
            self.versions
                .iter()
                .chain(title.iter())
                .chain(self.album.iter())
                .chain(self.artists.iter().flatten())
                .any(|x| x == v)
        };
        if folders
            .iter()
            .chain(&name)
            .any(|w| is_version(w) && !ours(w))
        {
            return None;
        }
        // …or in the file's own brackets, whatever the title ("Live Forever (Live)").
        if bracket_words(stem)
            .iter()
            .any(|w| is_version(w) && !self.versions.contains(w))
            || (re_recorded(&name) || re_recorded(&folders)) != self.re_recorded
        {
            return None;
        }
        let artist_ok = self.artists.is_empty()
            || self.artists.iter().any(|a| a.iter().all(in_path))
            || (!self.squashed.is_empty() && {
                let squashed: String = clean(&offer.path)
                    .chars()
                    .filter(|c| c.is_alphanumeric())
                    .collect();
                self.squashed.iter().any(|a| squashed.contains(a.as_str()))
            });
        // A folder named for the album (not the file: a title track's file names the album too, and
        // an album that's only the title's words says nothing about whose file it is).
        let album_says_more = self.album.iter().any(|w| !title.contains(w));
        let album_ok = !self.album.is_empty()
            && album_says_more
            && self.album.iter().all(|w| folders.contains(w))
            && gap.is_some_and(|g| g <= 2.0);
        if !artist_ok && !album_ok {
            return None;
        }
        let mut score = match gap {
            Some(g) if g <= 2.0 => 10.0,
            Some(g) if g <= 4.0 => 6.0,
            Some(_) => 2.0,
            None => 4.0,
        };
        if found == self.needed.len() {
            score += 4.0;
        }
        // Words in the name that are neither the title, an artist nor a track number: likely another
        // edition or a mislabelled file.
        let known = |w: &String| {
            title.iter().any(|t| title_word(t, w, self.masked))
                || self.artists.iter().any(|a| a.contains(w))
                || w.chars().all(|c| c.is_ascii_digit())
                || matches!(
                    w.as_str(),
                    "feat" | "ft" | "featuring" | "the" | "and" | "x"
                )
        };
        // With no duration to disambiguate, a short title cannot merely be
        // part of another song ("Hello" vs "Hello Again", "3" vs "3 - Hello").
        if gap.is_none()
            && self.needed.len() <= 2
            && name
                .iter()
                .take_while(|w| !matches!(w.as_str(), "feat" | "ft" | "featuring"))
                .any(|w| {
                    !known(w)
                        && !self.album.contains(w)
                        && !self.printed.contains(w)
                        && !NOT_A_VERSION.contains(&w.as_str())
                        && !matches!(w.as_str(), "taylors" | "recorded" | "re")
                })
        {
            return None;
        }
        score -= name.iter().filter(|w| !known(w)).count().min(8) as f64;
        if !self.album.is_empty() && self.album.iter().all(|w| folders.contains(w)) {
            score += 6.0;
        }
        Some(score)
    }
}

/// Whether a shared file is this song (in any format): the title in its name, an artist of the
/// song somewhere in its path, no version the song doesn't name, and the right length.
#[cfg(test)]
pub fn song_matches(want: &WantSong, offer: &Offer) -> bool {
    SongMatcher::new(want).matches(offer)
}

/// Every file that is the song in an allowed format, best first.
pub fn rank_song(want: &WantSong, offers: &[Offer], quality: Quality) -> Vec<Offer> {
    let matcher = SongMatcher::new(want);
    let mut scored: Vec<(f64, &Offer)> = offers
        .iter()
        .filter_map(|o| {
            let ext = extension(&o.path);
            if !format_allowed(&ext, o, quality) {
                return None;
            }
            Some((matcher.fit(o)? + copy_score(&ext, o), o))
        })
        .collect();
    scored.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.user.cmp(&b.1.user)));
    let mut seen = std::collections::HashSet::new();
    scored
        .into_iter()
        .filter(|(_, o)| seen.insert((o.user.as_str(), o.path.as_str())))
        .map(|(_, o)| o.clone())
        .collect()
}

/// A song title's words to search for: its own name and the version it names.
fn song_search_words(title: &str) -> Vec<String> {
    let cut = title
        .find(['(', '['])
        .into_iter()
        .chain(title.find(" - "))
        .min()
        .unwrap_or(title.len());
    let core = &title[..cut];
    let mut own = search_words(core);
    if own.is_empty() {
        own = search_words(&title.replace(['(', ')', '[', ']'], " "));
    }
    let (_, versions) = song_words(title);
    query_words(own).into_iter().chain(versions).collect()
}

fn artist_search_words(artist: &str) -> Vec<String> {
    let mut w = query_words(search_words(artist));
    if w.len() > 1 && w[0] == "the" {
        w.remove(0);
    }
    w
}

/// What to search Soulseek for to find a song: its main artist and title (the title alone when
/// there's no artist).
pub fn song_queries(want: &WantSong) -> Vec<String> {
    let title = song_search_words(&unmask(&want.title));
    let artist = want
        .artists
        .first()
        .map(|a| artist_search_words(a))
        .unwrap_or_default();
    let mut out = Vec::new();
    if title.is_empty() {
        return out;
    }
    if !artist.is_empty() {
        out.push(
            artist
                .iter()
                .chain(title.iter())
                .cloned()
                .collect::<Vec<_>>()
                .join(" "),
        );
    }
    // The title alone only when there's no artist: "timeless" on its own is answered by thousands.
    if artist.is_empty() {
        out.push(title.join(" "));
    }
    out.dedup();
    out
}

/// Backup searches for a song whose first search finds nothing, in the order they're tried (one
/// at a time, each only if the last found nothing). Soulseek's server silently ignores searches
/// naming some big artists (The Weeknd, Frank Ocean, Lady Gaga, Rihanna), so these leave the
/// main artist out: other credited artists with the title; the title with its album; the album
/// alone (its folder holds the song) when it's two words or more; and, last of all, the title
/// alone. A short title on its own ("lost") is answered by thousands of strangers, so it's only
/// searched once everything else has found nothing ("Novacane", whose artist is ignored and whose
/// album isn't in the store, is found no other way). Every file is still checked for the song's
/// artist, title and length.
pub fn song_fallback_queries(want: &WantSong) -> Vec<String> {
    let title = song_search_words(&unmask(&want.title));
    if title.is_empty() {
        return Vec::new();
    }
    let first = song_queries(want);
    let mut out: Vec<String> = want
        .artists
        .iter()
        .skip(1)
        .take(2)
        .map(|a| artist_search_words(a))
        .filter(|w| !w.is_empty())
        .map(|w| {
            w.iter()
                .chain(title.iter())
                .cloned()
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect();
    if let Some(album) = &want.album {
        let album = query_words(search_words(&plain_album(album)));
        // A single's album is just its title again.
        if !album.is_empty() && album != title {
            out.push(
                title
                    .iter()
                    .chain(album.iter())
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(" "),
            );
            if album.len() >= 2 {
                out.push(album.join(" "));
            }
            // The album without the title's words: Soulseek's server silently drops searches with
            // some words in them ("mafia"), so a two-song single ("ESCAPE PLAN / MAFIA") is found
            // by its other song's name. The file still has to be named for this one.
            let rest: Vec<String> = album
                .iter()
                .filter(|w| !title.contains(w))
                .cloned()
                .collect();
            if !rest.is_empty() && rest.len() < album.len() {
                if let Some(artist) = want
                    .artists
                    .first()
                    .map(|a| artist_search_words(a))
                    .filter(|a| !a.is_empty())
                {
                    out.push(
                        artist
                            .iter()
                            .chain(rest.iter())
                            .cloned()
                            .collect::<Vec<_>>()
                            .join(" "),
                    );
                }
                if rest.len() >= 2 {
                    out.push(rest.join(" "));
                }
            }
        }
    }
    // The main artist with the album: a song whose title has a word the server drops ("Black
    // Beatles") is still in the album's folder ("rae sremmurd sremmlife").
    let artist = want
        .artists
        .first()
        .map(|a| artist_search_words(a))
        .unwrap_or_default();
    if let Some(album) = &want.album {
        let album = query_words(search_words(&plain_album(album)));
        if !artist.is_empty() && !album.is_empty() && album != title {
            out.push(
                artist
                    .iter()
                    .chain(album.iter())
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(" "),
            );
        }
    }
    // The title without the words the server is known to drop, with the artist.
    let gone = dropped_words();
    let kept: Vec<String> = title
        .iter()
        .filter(|w| !gone.contains(w.as_str()))
        .cloned()
        .collect();
    if !kept.is_empty() && kept.len() < title.len() && !artist.is_empty() {
        out.push(
            artist
                .iter()
                .chain(kept.iter())
                .cloned()
                .collect::<Vec<_>>()
                .join(" "),
        );
    }
    out.push(title.join(" "));
    out.retain(|q| !first.contains(q) && !dropped(q));
    let mut seen = std::collections::HashSet::new();
    out.retain(|q| seen.insert(q.clone()));
    out
}

/// Words Soulseek's server silently drops searches for: any search with one gets no answers
/// (seen 27–28 Nov 2026: even "beatles" or "mafia" alone). "madonna" and "rihanna" are only
/// thinned out (a few answers now and then), so they're still searched.
const DROPPED: &[&str] = &["beatles", "mafia", "lemonade", "ymca", "pusha", "clipse"];
/// Names and titles the server ignores too. From 2,553 searches of a day's imports (28 Nov 2026):
/// each got no answers every time while a search for the same song without it did. More are
/// learned as the app searches (`learn_from`).
const DROPPED_NAMES: &[&str] = &[
    "frank ocean",
    "lady gaga",
    "fame monster",
    "weeknd",
    "kanye west",
    "kanye",
    "my beautiful dark twisted fantasy",
    "kendrick lamar",
    "lil wayne",
    "village people",
];

/// Phrases learned to be dropped (see `learn_from`), and evidence still building up. Kept in the
/// app's data folder so a restart doesn't learn them all again.
#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Learned {
    /// Phrase → times a search with it got no answers while one for the same thing without it did.
    strikes: std::collections::HashMap<String, u32>,
    /// Recent searches that were answered: a phrase seen in one isn't dropped.
    #[serde(skip)]
    answered: std::collections::VecDeque<String>,
}

/// Strikes after which a phrase counts as dropped.
const DROPPED_AFTER: u32 = 2;
/// Answered searches kept to clear phrases with.
const ANSWERED_KEPT: usize = 400;

static LEARNED: std::sync::Mutex<Option<Learned>> = std::sync::Mutex::new(None);
static LEARNED_FILE: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);

/// Where learned phrases are kept (set when signing in); loads what's there.
pub fn remember_dropped_in(file: std::path::PathBuf) {
    let loaded: Learned = std::fs::read_to_string(&file)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let mut learned = LEARNED.lock().unwrap();
    let now = learned.get_or_insert_with(Learned::default);
    for (phrase, n) in loaded.strikes {
        let e = now.strikes.entry(phrase).or_insert(0);
        *e = (*e).max(n);
    }
    *LEARNED_FILE.lock().unwrap() = Some(file);
}

fn has_phrase(query: &str, phrase: &str) -> bool {
    format!(" {query} ").contains(&format!(" {phrase} "))
}

/// The runs of words in `empty` that aren't in `answered` ("kanye west runaway" against
/// "runaway": "kanye west").
fn missing_runs(empty: &str, answered: &str) -> Vec<String> {
    let have: std::collections::HashSet<&str> = answered.split_whitespace().collect();
    let mut runs = Vec::new();
    let mut run: Vec<&str> = Vec::new();
    for w in empty.split_whitespace() {
        if have.contains(w) {
            if !run.is_empty() {
                runs.push(run.join(" "));
                run.clear();
            }
        } else {
            run.push(w);
        }
    }
    if !run.is_empty() {
        runs.push(run.join(" "));
    }
    runs
}

/// Learns from one round of searches for the same thing (each with how many people answered):
/// what a search that got no answers had that an answered one didn't gets a strike. A phrase
/// seen in an answered search is cleared.
pub fn learn_from(results: &[(String, usize)]) {
    let answered: Vec<&str> = results
        .iter()
        .filter(|(_, n)| *n > 0)
        .map(|(q, _)| q.as_str())
        .collect();
    let mut changed = false;
    {
        let mut guard = LEARNED.lock().unwrap();
        let learned = guard.get_or_insert_with(Learned::default);
        for q in &answered {
            learned.answered.push_back(q.to_string());
            if learned.answered.len() > ANSWERED_KEPT {
                learned.answered.pop_front();
            }
            let before = learned.strikes.len();
            learned.strikes.retain(|phrase, _| !has_phrase(q, phrase));
            changed |= learned.strikes.len() != before;
        }
        if !answered.is_empty() {
            for (q, _) in results.iter().filter(|(_, n)| *n == 0) {
                // Against the answered search sharing the most with it (the closest sibling).
                let Some(best) = answered.iter().max_by_key(|a| {
                    q.split_whitespace()
                        .filter(|w| a.split_whitespace().any(|x| x == *w))
                        .count()
                }) else {
                    continue;
                };
                for phrase in missing_runs(q, best) {
                    if learned.answered.iter().any(|a| has_phrase(a, &phrase)) {
                        continue;
                    }
                    *learned.strikes.entry(phrase).or_insert(0) += 1;
                    changed = true;
                }
            }
        }
    }
    if changed {
        save_learned();
    }
}

fn save_learned() {
    let Some(file) = LEARNED_FILE.lock().unwrap().clone() else {
        return;
    };
    let text = LEARNED
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|l| serde_json::to_string(l).ok());
    if let Some(text) = text {
        let _ = std::fs::write(file, text);
    }
}

/// Phrases learned to be dropped.
fn learned_dropped() -> Vec<String> {
    LEARNED
        .lock()
        .unwrap()
        .as_ref()
        .map(|l| {
            l.strikes
                .iter()
                .filter(|(_, n)| **n >= DROPPED_AFTER)
                .map(|(p, _)| p.clone())
                .collect()
        })
        .unwrap_or_default()
}

/// Whether a search has a word or name the server drops (known, or learned).
pub fn dropped(query: &str) -> bool {
    DROPPED
        .iter()
        .chain(DROPPED_NAMES)
        .any(|d| has_phrase(query, d))
        || learned_dropped().iter().any(|d| has_phrase(query, d))
}

/// Every word of every dropped phrase (known or learned): the title is searched without them.
fn dropped_words() -> std::collections::HashSet<String> {
    DROPPED
        .iter()
        .chain(DROPPED_NAMES)
        .map(|s| s.to_string())
        .chain(learned_dropped())
        .flat_map(|p| p.split_whitespace().map(str::to_string).collect::<Vec<_>>())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(title: &str, position: u32, secs: u32) -> WantTrack {
        WantTrack {
            title: title.into(),
            position,
            disc: 1,
            length_ms: Some(secs * 1000),
        }
    }

    fn offer(user: &str, path: &str, secs: Option<u32>, bitrate: Option<u32>) -> Offer {
        Offer {
            user: user.into(),
            path: path.into(),
            size: 30_000_000,
            bitrate,
            duration: secs,
            bit_depth: None,
            free_slot: true,
            speed: 500_000,
        }
    }

    fn album() -> Vec<WantTrack> {
        vec![
            track("Airbag", 1, 284),
            track("Paranoid Android", 2, 387),
            track("Subterranean Homesick Alien", 3, 267),
        ]
    }

    #[test]
    fn a_song_whose_word_soulseek_drops_is_searched_by_its_albums_other_words() {
        let mut want = song("MAFIA", "Travis Scott", Some(160));
        want.album = Some("ESCAPE PLAN / MAFIA - Single".into());
        let fallbacks = song_fallback_queries(&want);
        assert!(
            fallbacks.contains(&"travis scott escape plan".to_string()),
            "{fallbacks:?}"
        );
        assert!(
            fallbacks.contains(&"escape plan".to_string()),
            "{fallbacks:?}"
        );
        // The files found must still be this song.
        assert!(song_matches(
            &want,
            &offer(
                "a",
                r"Music\Travis Scott\ESCAPE PLAN - MAFIA\02 MAFIA.flac",
                Some(160),
                None
            )
        ));
        assert!(!song_matches(
            &want,
            &offer(
                "a",
                r"Music\Travis Scott\ESCAPE PLAN - MAFIA\01 ESCAPE PLAN.flac",
                Some(160),
                None
            )
        ));
    }

    #[test]
    fn dropped_phrases_are_learned_from_searches_for_the_same_song() {
        assert_eq!(
            missing_runs("kanye west runaway", "runaway"),
            ["kanye west"]
        );
        assert_eq!(
            missing_runs("mafia escape plan mafia", "travis scott escape plan"),
            ["mafia", "mafia"]
        );
        // Two rounds where "drake dropped" gets nothing but "drake" alone (another song) does.
        let phrase = "zzlearnedphrase";
        assert!(!dropped(&format!("someone {phrase} song")));
        learn_from(&[
            (format!("someone {phrase} song"), 0),
            ("someone song".into(), 12),
        ]);
        assert!(
            !dropped(&format!("someone {phrase} song")),
            "one strike isn't enough"
        );
        learn_from(&[
            (format!("other {phrase} title"), 0),
            ("other title".into(), 3),
        ]);
        assert!(dropped(&format!("anyone {phrase}")), "two strikes: dropped");
        // Seen answered: it isn't dropped after all.
        learn_from(&[(format!("a {phrase} b"), 5)]);
        assert!(!dropped(&format!("anyone {phrase}")));
        // No answered sibling: nothing is learned (the server may just be busy).
        learn_from(&[("zzbusy one".into(), 0), ("zzbusy two".into(), 0)]);
        learn_from(&[("zzbusy one".into(), 0), ("zzbusy two".into(), 0)]);
        assert!(!dropped("zzbusy one"));
    }

    #[test]
    fn a_title_track_isnt_anyones_song_and_a_mix_isnt_held_to_its_length() {
        // The album is the title: another artist's file of that name isn't the song.
        let mut starboy = song("Starboy", "The Weeknd", Some(230));
        starboy.album = Some("Starboy".into());
        assert!(!song_matches(
            &starboy,
            &offer(
                "a",
                &format!(
                    "Music{0}Some Band{0}Hits{0}05 Starboy.flac",
                    std::path::MAIN_SEPARATOR
                ),
                Some(231),
                None
            )
        ));
        let mut love = song("Love Story", "Taylor Swift", Some(235));
        love.album = Some("Love".into());
        assert!(!song_matches(
            &love,
            &offer(
                "a",
                &format!(
                    "Music{0}Someone Else{0}Love Story.mp3",
                    std::path::MAIN_SEPARATOR
                ),
                Some(235),
                Some(320)
            )
        ));
        // A real album folder still counts without the artist.
        let mut fried = WantSong {
            title: "FRIED".into(),
            artists: vec!["Kanye West".into()],
            album: Some("VULTURES 2".into()),
            length_ms: Some(188_000),
        };
        assert!(song_matches(
            &fried,
            &offer(
                "a",
                &format!(
                    "Music{0}¥$ - VULTURES 2{0}07 - FRIED.flac",
                    std::path::MAIN_SEPARATOR
                ),
                Some(188),
                None
            )
        ));
        fried.album = Some("FRIED".into());
        assert!(!song_matches(
            &fried,
            &offer(
                "a",
                &format!("Music{0}Other{0}FRIED.flac", std::path::MAIN_SEPARATOR),
                Some(188),
                None
            )
        ));
        // A DJ mix's cut: no length for matching, nor for checking the downloaded file.
        let mut mixed = song(
            "She Want Some More (feat. Ken Carson) [Mixed]",
            "Lil Tecca",
            Some(121),
        );
        mixed.album = Some("Rap, Vol. 2 (DJ Mix)".into());
        assert_eq!(trusted_length(&mixed), None);
        assert_eq!(
            trusted_length(&song("Nights", "Frank Ocean", Some(307))),
            Some(307_000)
        );
    }

    #[test]
    fn styled_stars_and_left_out_ands() {
        // A star that only decorates a title isn't a mask.
        assert_eq!(
            unmask("wokeuplikethis* (feat. Lil Uzi Vert)"),
            "wokeuplikethis (feat. Lil Uzi Vert)"
        );
        assert_eq!(
            song_queries(&song("wokeuplikethis*", "Playboi Carti", None)),
            ["playboi carti wokeuplikethis"]
        );
        assert_eq!(unmask("F***"), "Fuck");
        // A file that leaves out the title's "&".
        let mut want = song("MADONNA & RIHANNA", "Rich Amiri", Some(122));
        want.album = Some("OUT MY MIND".into());
        let file = format!(
            "Music{0}Rich Amiri{0}OUT MY MIND{0}07 MADONNA RIHANNA.flac",
            std::path::MAIN_SEPARATOR
        );
        assert!(song_matches(&want, &offer("a", &file, Some(122), None)));
    }

    #[test]
    fn songs_that_failed_on_27_nov_are_found() {
        // "$ign" is searched as "sign", and an album folder named for the duo ("¥$") still counts.
        let mut fried = WantSong {
            title: "FRIED".into(),
            artists: vec!["Kanye West".into(), "Ty Dolla $ign".into()],
            album: Some("VULTURES 2".into()),
            length_ms: Some(188_000),
        };
        assert!(song_fallback_queries(&fried).contains(&"ty dolla sign fried".to_string()));
        assert!(song_matches(
            &fried,
            &offer("a", r"Music\¥$\VULTURES 2\07 - FRIED.flac", Some(188), None)
        ));
        // …but not a song of that name from another album.
        assert!(!song_matches(
            &fried,
            &offer(
                "a",
                r"Music\Someone\Other Album\FRIED.flac",
                Some(188),
                None
            )
        ));
        fried.length_ms = Some(240_000);
        assert!(!song_matches(
            &fried,
            &offer("a", r"Music\¥$\VULTURES 2\07 - FRIED.flac", Some(188), None)
        ));

        // "Beatles" is dropped by the server: the artist with the album, and the title without it.
        let mut beatles = song(
            "Black Beatles (feat. Gucci Mane)",
            "Rae Sremmurd",
            Some(291),
        );
        beatles.album = Some("SremmLife 2 (Deluxe)".into());
        let q = song_fallback_queries(&beatles);
        assert!(q.contains(&"rae sremmurd sremmlife".to_string()), "{q:?}");
        assert!(q.contains(&"rae sremmurd black".to_string()), "{q:?}");

        // Windows file names mask with "_".
        let fan = song("F****d A Fan", "Veeze", Some(150));
        assert!(song_matches(
            &fan,
            &offer(
                "a",
                r"Music\Veeze\Ganger\05 F____d A Fan.flac",
                Some(150),
                None
            )
        ));
        assert_eq!(
            unmask_name(r"Rich_Amiri_Ghetto_Fabulous_11.flac"),
            r"Rich_Amiri_Ghetto_Fabulous_11.flac"
        );

        // A DJ mix's cut isn't held to its length.
        let mut mixed = song(
            "She Want Some More (feat. Ken Carson) [Mixed]",
            "Lil Tecca",
            Some(121),
        );
        mixed.album = Some("Rap, Vol. 2 (DJ Mix)".into());
        assert!(song_matches(
            &mixed,
            &offer(
                "a",
                r"Music\Internet Money; Lil Tecca; Ken Carson - She Want Some More (feat. Ken Carson).mp3",
                Some(184),
                Some(320)
            )
        ));
    }

    #[test]
    fn masked_words_are_read_as_the_words_they_hide() {
        assert_eq!(
            unmask("P***y & Millions (feat. Travis Scott)"),
            "Pussy & Millions (feat. Travis Scott)"
        );
        assert_eq!(unmask("My Sh*t"), "My Shit");
        assert_eq!(unmask("F**k Love"), "Fuck Love");
        assert_eq!(unmask("b***h"), "bitch");
        assert_eq!(unmask("Love Galore"), "Love Galore");
        // A mask that hides an unknown word is left out rather than matched letter by letter.
        assert_eq!(unmask("The Z**x Song"), "The  Song");
        // Searched for spelt out, and files spelt out match.
        let want = song("P***y & Millions (feat. Travis Scott)", "Drake", Some(242));
        assert_eq!(song_queries(&want), ["drake pussy millions"]);
        assert!(song_matches(
            &want,
            &offer(
                "a",
                r"Music\Drake & 21 Savage\Her Loss\04 - Pussy & Millions.flac",
                Some(242),
                None
            )
        ));
        let mine = song("My Sh*t", "A Boogie wit da Hoodie", Some(128));
        assert!(song_matches(
            &mine,
            &offer(
                "a",
                r"Music\A Boogie Wit Da Hoodie\Artist\05 My Shit.mp3",
                Some(128),
                Some(320)
            )
        ));
    }

    #[test]
    fn masked_store_titles_match_numbered_album_files_with_variant_spelling() {
        let tracks = vec![
            track("F**k A Interview", 1, 158),
            track("One Two", 2, 120),
            track("2018", 12, 224),
        ];
        let mut files = vec![
            offer(
                "a",
                "Album/Future - The Real Me - 01 - Fukk a Interview.flac",
                Some(157),
                None,
            ),
            offer(
                "a",
                "Album/Future - The Real Me - 02 - One Two.flac",
                Some(119),
                None,
            ),
            offer(
                "a",
                "Album/Future - The Real Me - 12 - 2018.flac",
                Some(223),
                None,
            ),
        ];
        assert_eq!(coverage(&tracks, &files), 3);
        assert_eq!(
            rank(&tracks, "The Real Me", &files, Quality::Lossless).len(),
            1
        );
        assert!(song_matches(
            &song("F**k A Interview", "Future", Some(158)),
            &files[0]
        ));
        for wrong in [
            "Fake a Interview",
            "Fukk a Interview (Live)",
            "Fukk Another Song",
        ] {
            files[0].path = format!("Album/Future - The Real Me - 01 - {wrong}.flac");
            assert_eq!(coverage(&tracks, &files), 2);
        }
    }

    #[test]
    fn overlapping_titles_leave_a_file_for_the_more_specific_song() {
        let tracks = vec![track("Moon", 1, 141), track("Moon Rising", 2, 145)];
        let files = vec![
            offer("a", "Album/Moon Rising.flac", Some(141), None),
            offer("a", "Album/The Moon.flac", Some(141), None),
        ];
        let found = rank(&tracks, "Album", &files, Quality::Any);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].files[1].path, files[0].path);
    }

    #[test]
    fn whole_album_in_one_folder_is_found() {
        let offers = vec![
            offer(
                "a",
                r"music\Radiohead\OK Computer\01 - Airbag.flac",
                Some(284),
                None,
            ),
            offer(
                "a",
                r"music\Radiohead\OK Computer\02 - Paranoid Android.flac",
                Some(386),
                None,
            ),
            offer(
                "a",
                r"music\Radiohead\OK Computer\03 - Subterranean Homesick Alien.flac",
                Some(267),
                None,
            ),
            offer("a", r"music\Radiohead\OK Computer\cover.jpg", None, None),
            offer("a", r"music\Radiohead\OK Computer\setup.exe", None, None),
        ];
        let found = rank(&album(), "OK Computer", &offers, Quality::Any);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].format, "flac");
        // Only the three songs, in tracklist order: never the image or the program.
        let names: Vec<&str> = found[0].files.iter().map(|f| basename(&f.path)).collect();
        assert_eq!(
            names,
            [
                "01 - Airbag.flac",
                "02 - Paranoid Android.flac",
                "03 - Subterranean Homesick Alien.flac"
            ]
        );
    }

    #[test]
    fn a_missing_track_or_wrong_lengths_rule_a_folder_out() {
        let missing = vec![
            offer("a", r"x\OK Computer\01 Airbag.mp3", Some(284), Some(320)),
            offer(
                "a",
                r"x\OK Computer\02 Paranoid Android.mp3",
                Some(387),
                Some(320),
            ),
        ];
        assert!(rank(&album(), "OK Computer", &missing, Quality::Any).is_empty());
        // Same names, different recordings (a live album): lengths far off.
        let live = vec![
            offer("b", r"x\Live\01 Airbag.mp3", Some(320), Some(320)),
            offer("b", r"x\Live\02 Paranoid Android.mp3", Some(450), Some(320)),
            offer(
                "b",
                r"x\Live\03 Subterranean Homesick Alien.mp3",
                Some(300),
                Some(320),
            ),
        ];
        assert!(rank(&album(), "OK Computer", &live, Quality::Any).is_empty());
    }

    #[test]
    fn numbered_files_match_by_number_and_length() {
        let offers = vec![
            offer("a", r"x\Album\track01.flac", Some(285), None),
            offer("a", r"x\Album\track02.flac", Some(388), None),
            offer("a", r"x\Album\track03.flac", Some(266), None),
        ];
        let found = rank(&album(), "OK Computer", &offers, Quality::Lossless);
        // "track01" doesn't start with its number, so these aren't trusted.
        assert!(found.is_empty());
        let offers = vec![
            offer("a", r"x\Album\01.flac", Some(285), None),
            offer("a", r"x\Album\02.flac", Some(388), None),
            offer("a", r"x\Album\03.flac", Some(266), None),
        ];
        assert_eq!(
            rank(&album(), "OK Computer", &offers, Quality::Lossless).len(),
            1
        );
    }

    #[test]
    fn quality_choice_filters_formats_and_ranks_the_rest() {
        let mut offers = Vec::new();
        for (user, ext, kbps) in [
            ("flac", "flac", None),
            ("mp3hi", "mp3", Some(320)),
            ("mp3lo", "mp3", Some(128)),
        ] {
            offers.push(offer(
                user,
                &format!(r"m\OK Computer\01 - Airbag.{ext}"),
                Some(284),
                kbps,
            ));
            offers.push(offer(
                user,
                &format!(r"m\OK Computer\02 - Paranoid Android.{ext}"),
                Some(387),
                kbps,
            ));
            offers.push(offer(
                user,
                &format!(r"m\OK Computer\03 - Subterranean Homesick Alien.{ext}"),
                Some(267),
                kbps,
            ));
        }
        let users = |q| {
            rank(&album(), "OK Computer", &offers, q)
                .into_iter()
                .map(|c| c.user)
                .collect::<Vec<_>>()
        };
        assert_eq!(users(Quality::Lossless), ["flac"]);
        assert_eq!(users(Quality::Mp3), ["mp3hi"]);
        assert_eq!(users(Quality::Any), ["flac", "mp3hi", "mp3lo"]);
    }

    #[test]
    fn disc_folders_join_their_album() {
        let tracks = vec![
            WantTrack {
                title: "One".into(),
                position: 1,
                disc: 1,
                length_ms: Some(200_000),
            },
            WantTrack {
                title: "One".into(),
                position: 1,
                disc: 2,
                length_ms: Some(210_000),
            },
        ];
        let offers = vec![
            offer("a", r"m\Box Set\CD1\01 One.flac", Some(200), None),
            offer("a", r"m\Box Set\CD 2\01 One.flac", Some(210), None),
        ];
        let found = rank(&tracks, "Box Set", &offers, Quality::Any);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].folder, r"m\Box Set");
        assert!(found[0].files[1].path.contains("CD 2"));
    }

    #[test]
    fn free_slots_win_between_equal_copies() {
        let mut offers = Vec::new();
        for (user, slot) in [("busy", false), ("free", true)] {
            for (i, (t, s)) in [
                ("Airbag", 284),
                ("Paranoid Android", 387),
                ("Subterranean Homesick Alien", 267),
            ]
            .iter()
            .enumerate()
            {
                let mut o = offer(
                    user,
                    &format!(r"m\OK Computer\0{} {t}.flac", i + 1),
                    Some(*s),
                    None,
                );
                o.free_slot = slot;
                offers.push(o);
            }
        }
        assert_eq!(
            rank(&album(), "OK Computer", &offers, Quality::Any)[0].user,
            "free"
        );
    }

    #[test]
    fn coverage_counts_the_songs_a_folder_has() {
        let offers = vec![
            offer("a", r"x\OK Computer\01 - Airbag.flac", Some(284), None),
            offer(
                "a",
                r"x\OK Computer\03 - Subterranean Homesick Alien.flac",
                Some(267),
                None,
            ),
            offer("a", r"x\OK Computer\folder.jpg", None, None),
        ];
        assert_eq!(coverage(&album(), &offers), 2);
        assert_eq!(coverage(&album(), &[]), 0);
    }

    fn song(title: &str, artist: &str, secs: Option<u32>) -> WantSong {
        WantSong {
            title: title.into(),
            artists: vec![artist.into()],
            album: None,
            length_ms: secs.map(|s| s * 1000),
        }
    }

    #[test]
    fn song_titles_drop_credits_and_remasters_but_keep_versions() {
        assert_eq!(
            song_words("Mo Money Mo Problems (feat. Puff Daddy & Mase) - 2014 Remaster"),
            (
                vec!["mo".into(), "money".into(), "mo".into(), "problems".into()],
                vec![]
            )
        );
        assert_eq!(
            song_words("Flower In A Hurricane [From GTAVI: Original Score]").0,
            ["flower", "in", "a", "hurricane"]
        );
        assert_eq!(
            song_words("Use Somebody (Live at Wembley)"),
            (vec!["use".into(), "somebody".into()], vec!["live".into()])
        );
        assert_eq!(
            song_words("(I Can't Get No) Satisfaction").0,
            ["i", "cant", "get", "no", "satisfaction"]
        );
    }

    #[test]
    fn names_are_compared_whatever_their_spelling() {
        assert_eq!(words("Beyoncé & Jay-Z"), ["beyonce", "and", "jay", "z"]);
        assert_eq!(words("Beyonce\u{301}"), ["beyonce"]);
        assert_eq!(words("Don’t Stop"), ["dont", "stop"]);
        assert_eq!(disc_folder("CD1 (Remaster)"), Some(1));
        assert_eq!(disc_folder("Disc 2 - Live"), Some(2));
        assert_eq!(disc_folder("Discography"), None);
        assert_eq!(
            queries("Oasis", "(What's the Story) Morning Glory?"),
            [
                "oasis what the story morning glory",
                "what the story morning glory"
            ]
        );
    }

    #[test]
    fn other_versions_of_a_song_are_never_taken() {
        let want = song("Love Story", "Taylor Swift", Some(235));
        assert!(song_matches(
            &want,
            &offer(
                "a",
                r"m\Taylor Swift\Fearless\03 Love Story.mp3",
                Some(235),
                Some(320)
            )
        ));
        assert!(!song_matches(
            &want,
            &offer(
                "a",
                r"m\Taylor Swift\Fearless (Taylor's Version)\03 Love Story (Taylor's Version).mp3",
                Some(235),
                Some(320)
            )
        ));
        let tv = song("Love Story (Taylor's Version)", "Taylor Swift", Some(235));
        assert!(!song_matches(
            &tv,
            &offer(
                "a",
                r"m\Taylor Swift\Fearless\03 Love Story.mp3",
                Some(235),
                Some(320)
            )
        ));
        assert!(song_matches(
            &tv,
            &offer(
                "a",
                r"m\Taylor Swift\Fearless (Taylor's Version)\03 Love Story (Taylor’s Version).mp3",
                Some(235),
                Some(320)
            )
        ));
        // A remix by someone else isn't the one asked for.
        let remix = song("Midnight City (Eric Prydz Remix)", "M83", None);
        assert!(song_matches(
            &remix,
            &offer(
                "a",
                r"m\M83\Midnight City (Eric Prydz Remix).mp3",
                None,
                Some(320)
            )
        ));
        assert!(!song_matches(
            &remix,
            &offer(
                "a",
                r"m\M83\Midnight City (Trentemoller Remix).mp3",
                None,
                Some(320)
            )
        ));
        // "Live Forever (Live)" isn't the studio song, though "live" is in its title.
        let lf = song("Live Forever", "Oasis", None);
        assert!(song_matches(
            &lf,
            &offer(
                "a",
                r"m\Oasis\Definitely Maybe\05 Live Forever.mp3",
                None,
                Some(320)
            )
        ));
        assert!(!song_matches(
            &lf,
            &offer(
                "a",
                r"m\Oasis\Singles\Live Forever (Live).mp3",
                None,
                Some(320)
            )
        ));
        // Punctuated artist names are found however a folder spells them.
        let acdc = song("Thunderstruck", "AC/DC", None);
        assert!(song_matches(
            &acdc,
            &offer(
                "a",
                r"m\ACDC\The Razors Edge\01 Thunderstruck.mp3",
                None,
                Some(320)
            )
        ));
        assert!(song_matches(
            &acdc,
            &offer("a", r"m\AC-DC\01 Thunderstruck.mp3", None, Some(320))
        ));
    }

    #[test]
    fn instrumental_albums_are_not_the_album() {
        let offers: Vec<Offer> = [
            "01 Airbag.flac",
            "02 Paranoid Android.flac",
            "03 Subterranean Homesick Alien.flac",
        ]
        .iter()
        .zip([284, 387, 267])
        .map(|(n, s)| {
            offer(
                "a",
                &format!(r"x\Radiohead - OK Computer (Instrumentals)\{n}"),
                Some(s),
                None,
            )
        })
        .collect();
        assert!(rank(&album(), "OK Computer", &offers, Quality::Any).is_empty());
        let live: Vec<Offer> = [
            "01 Airbag (Live).flac",
            "02 Paranoid Android.flac",
            "03 Subterranean Homesick Alien.flac",
        ]
        .iter()
        .zip([284, 387, 267])
        .map(|(n, s)| offer("b", &format!(r"x\OK Computer\{n}"), Some(s), None))
        .collect();
        assert!(rank(&album(), "OK Computer", &live, Quality::Any).is_empty());
    }

    #[test]
    fn songs_are_searched_by_artist_and_title() {
        assert_eq!(
            song_queries(&song("Don't Stop Me Now - Remastered 2011", "Queen", None)),
            ["queen don stop me now"]
        );
        assert_eq!(song_queries(&song("Hello", "Adele", None)), ["adele hello"]);
        assert_eq!(
            song_queries(&song("Blinding Lights", "The Weeknd", None)),
            ["weeknd blinding lights"]
        );
        assert_eq!(
            song_queries(&song("Shout (Live)", "Tears for Fears", None)),
            ["tears for fears shout live"]
        );
    }

    #[test]
    fn songs_not_found_are_searched_more_widely() {
        let want = WantSong {
            title: "Timeless".into(),
            artists: vec!["The Weeknd".into(), "Playboi Carti".into()],
            album: None,
            length_ms: None,
        };
        assert_eq!(song_queries(&want), ["weeknd timeless"]);
        assert_eq!(
            song_fallback_queries(&want),
            ["playboi carti timeless", "timeless"]
        );
        let nights = WantSong {
            title: "Nights".into(),
            artists: vec!["Frank Ocean".into()],
            album: Some("Blonde".into()),
            length_ms: Some(307_000),
        };
        assert_eq!(song_queries(&nights), ["frank ocean nights"]);
        assert_eq!(song_fallback_queries(&nights), ["nights blonde", "nights"]);
        let gaga = WantSong {
            title: "Poker Face".into(),
            artists: vec!["Lady Gaga".into()],
            album: Some("The Fame Monster (Deluxe)".into()),
            length_ms: None,
        };
        // "fame monster" is a phrase the server drops: those searches would only spend the budget.
        assert_eq!(song_fallback_queries(&gaga), ["poker face"]);
        let long = WantSong {
            title: "Only Girl (In The World)".into(),
            artists: vec!["Rihanna".into()],
            album: Some("Loud".into()),
            length_ms: None,
        };
        // "rihanna" is only thinned out, not dropped: the artist with the album is still tried.
        assert_eq!(
            song_fallback_queries(&long),
            ["only girl loud", "rihanna loud", "only girl"]
        );
        let single = WantSong {
            title: "We Found Love".into(),
            artists: vec!["Rihanna".into()],
            album: Some("We Found Love".into()),
            length_ms: None,
        };
        assert_eq!(song_fallback_queries(&single), ["we found love"]);
    }

    #[test]
    fn only_the_song_itself_is_taken() {
        let want = song("Blinding Lights", "The Weeknd", Some(200));
        let file = |user: &str, path: &str, secs: u32| Offer {
            user: user.into(),
            path: path.into(),
            size: 25_000_000,
            bitrate: None,
            duration: Some(secs),
            bit_depth: None,
            free_slot: true,
            speed: 1,
        };
        let offers = vec![
            file(
                "good",
                r"Music\The Weeknd\After Hours\09 - Blinding Lights.flac",
                201,
            ),
            file(
                "live",
                r"Music\The Weeknd\Live\Blinding Lights (Live).flac",
                203,
            ),
            file("karaoke", r"Karaoke Hits\Blinding Lights.flac", 200),
            file("other", r"Music\Someone Else\Blinding Lights.flac", 200),
            file(
                "edit",
                r"Music\The Weeknd\Blinding Lights (Extended).flac",
                260,
            ),
            file("long", r"Music\The Weeknd\Blinding Lights.flac", 230),
            file(
                "sped",
                r"Music\The Weeknd\Blinding Lights (sped up).flac",
                200,
            ),
        ];
        let found: Vec<String> = rank_song(&want, &offers, Quality::Any)
            .into_iter()
            .map(|o| o.user)
            .collect();
        assert_eq!(found, ["good"]);
        // Asked for by name, a version is fine; and an artist named like one isn't refused.
        assert!(song_matches(
            &song("Use Somebody (Live)", "Kings of Leon", None),
            &file("a", r"Kings of Leon\Live\Use Somebody (Live).mp3", 1)
        ));
        assert!(song_matches(
            &song("Shout Out to My Ex", "Little Mix", Some(246)),
            &file("a", r"Little Mix\Glory Days\01 Shout Out to My Ex.mp3", 246)
        ));
        // Without a trusted length, the name decides.
        assert!(song_matches(
            &song("Blinding Lights", "The Weeknd", None),
            &file("a", r"x\The Weeknd - Blinding Lights.mp3", 999)
        ));
        // Formats follow the chosen quality.
        let mp3 = Offer {
            path: r"x\The Weeknd - Blinding Lights.mp3".into(),
            bitrate: Some(320),
            ..file("m", "", 200)
        };
        assert!(rank_song(&want, std::slice::from_ref(&mp3), Quality::Lossless).is_empty());
        assert_eq!(rank_song(&want, &[mp3], Quality::Mp3).len(), 1);
    }

    #[test]
    fn track_numbers_in_names() {
        assert_eq!(leading_number("03 - Song"), Some((None, 3)));
        assert_eq!(leading_number("1-03 Song"), Some((Some(1), 3)));
        assert_eq!(leading_number("203 Song"), Some((Some(2), 3)));
        assert_eq!(leading_number("Song 3"), None);
        assert_eq!(leading_number("2019 Song"), None);
    }

    #[test]
    fn search_words() {
        assert_eq!(
            queries("Beyoncé", "Lemonade"),
            ["beyonce lemonade", "lemonade"]
        );
        assert_eq!(queries("Frank Ocean", "Blonde"), ["frank ocean blonde"]);
        assert_eq!(
            queries("Radiohead", "OK Computer (Collector's Edition)"),
            ["radiohead ok computer", "ok computer"]
        );
        assert_eq!(
            queries("The Weeknd", "Starboy"),
            ["weeknd starboy", "starboy"]
        );
        assert_eq!(
            queries("Frank Ocean", "Nostalgia, Ultra"),
            ["frank ocean nostalgia ultra", "nostalgia ultra"]
        );
        assert_eq!(
            queries("Billie Eilish", "HIT ME HARD AND SOFT"),
            ["billie eilish hit me hard and soft", "hit me hard and soft"]
        );
        assert_eq!(queries("Taylor Swift", "1989"), ["taylor swift 1989"]);
        assert_eq!(
            queries("Various Artists", "Grand Theft Auto VI: The Album"),
            ["grand theft auto vi the album"]
        );
        assert_eq!(queries("SZA", "SOS - EP"), ["sza sos"]);
        assert_eq!(words("Song (feat. Someone)"), ["song"]);
    }

    #[test]
    fn single_tracks_require_a_distinct_title_and_recording() {
        let matches = |title: &str, file: &str| {
            song_matches(
                &song(title, "The Band", None),
                &offer("a", &format!("The Band/{file}.flac"), None, None),
            )
        };
        assert!(!matches("Hello", "01 - Hello Again"));
        assert!(!matches("Go Go", "Go"));
        assert!(!matches("3", "3 - Hello"));
        assert!(matches("Ride (Into The Sun)", "01 - Ride (Into The Sun)"));
        assert!(matches("3", "03 - 3"));
        assert!(matches("Hello", "The Band - Hello (feat. Guest)"));
        assert!(!matches("Hello", "Album (Taylor's Version)/Hello"));
        assert!(matches(
            "Hello (Taylor's Version)",
            "Album (Taylor's Version)/Hello"
        ));
        assert!(matches("Go Go", "01 - Go Go"));
        assert!(!matches(
            "Hello (feat. Guest) - Aster Remix",
            "Hello (Moss Remix)"
        ));
    }

    #[test]
    fn different_recordings_cannot_fill_an_album_by_track_number_and_time() {
        let originals = vec![track("Hello", 1, 195)];
        for file in [
            "01 - Goodbye",
            "01 - Hello - Live",
            "01 - Hello Remix",
            "01 - Hello (Instrumental)",
        ] {
            let offers = [offer(
                "a",
                &format!("The Band/Album/{file}.flac"),
                Some(195),
                None,
            )];
            assert!(
                rank(&originals, "Album", &offers, Quality::Any).is_empty(),
                "{file}"
            );
            assert!(
                rank_some(&originals, "Album", &offers, Quality::Any, 1).is_empty(),
                "{file}"
            );
        }
        // The downloaded file would fail verification even allowing for rounding.
        let too_long = [offer("a", "The Band/Album/01 Hello.flac", Some(205), None)];
        assert!(rank(&originals, "Album", &too_long, Quality::Any).is_empty());
        let rerecorded = [offer(
            "a",
            "The Band/Album (Taylor's Version)/01 Hello.flac",
            Some(195),
            None,
        )];
        let studio = [offer("a", "The Band/Album/01 Hello.flac", Some(195), None)];
        assert!(rank(&originals, "Album", &rerecorded, Quality::Any).is_empty());
        assert!(rank(
            &originals,
            "Album (Taylor's Version)",
            &studio,
            Quality::Any
        )
        .is_empty());
        assert_eq!(
            rank(
                &originals,
                "Album (Taylor's Version)",
                &rerecorded,
                Quality::Any
            )
            .len(),
            1
        );
        let remix = vec![track("Hello (Aster Remix)", 1, 195)];
        for file in ["01 Hello", "01 Hello (Moss Remix)"] {
            let offers = [offer(
                "a",
                &format!("The Band/Album/{file}.flac"),
                Some(195),
                None,
            )];
            assert!(
                rank(&remix, "Album", &offers, Quality::Any).is_empty(),
                "{file}"
            );
        }
        let good = [offer(
            "a",
            "The Band/Album/01 Hello - Aster Remix.flac",
            Some(195),
            None,
        )];
        assert_eq!(rank(&remix, "Album", &good, Quality::Any).len(), 1);
    }

    #[test]
    fn two_files_on_disc_one_cannot_fill_an_absent_second_disc() {
        let tracks = [
            track("Song", 1, 180),
            WantTrack {
                disc: 2,
                ..track("Song", 1, 180)
            },
        ];
        let offers = [
            offer("a", "Box Set/CD1/01 Song.flac", Some(180), None),
            offer("a", "Box Set/CD1/09 Song.flac", Some(180), None),
        ];
        assert!(rank(&tracks, "Box Set", &offers, Quality::Any).is_empty());
        assert!(rank_some(&tracks, "Box Set", &offers, Quality::Any, 2).is_empty());
        assert_eq!(coverage(&tracks, &offers), 1);
    }
}
