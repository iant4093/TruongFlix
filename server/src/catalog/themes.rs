//! The same public shelf keys used by the shared See All view.
use super::{model::strings, *};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};
const PAIRS: &[(&str, &str, &str)] = &[
    ("Crime Thrillers", "Crime", "Thriller"),
    ("Romantic Comedies", "Romance", "Comedy"),
    ("Sci-Fi Adventures", "Science Fiction", "Adventure"),
    ("Action Comedies", "Action", "Comedy"),
    ("Family Animation", "Family", "Animation"),
    ("Mystery Dramas", "Mystery", "Drama"),
    ("Sci-Fi Horror", "Science Fiction", "Horror"),
    ("Historical Dramas", "History", "Drama"),
    ("Action Thrillers", "Action", "Thriller"),
    ("Fantasy Adventures", "Fantasy", "Adventure"),
    ("Crime Mysteries", "Crime", "Mystery"),
    ("Crime Dramas", "Crime", "Drama"),
    ("Romantic Dramas", "Romance", "Drama"),
    ("Horror Thrillers", "Horror", "Thriller"),
    ("Mysteries with a Dark Side", "Horror", "Mystery"),
    ("Animated Fantasy", "Animation", "Fantasy"),
    ("Animated Comedies", "Animation", "Comedy"),
    ("Sci-Fi Action", "Science Fiction", "Action"),
    ("Family Adventures", "Family", "Adventure"),
    (
        "Sci-Fi & Fantasy Adventures",
        "Sci-Fi & Fantasy",
        "Action & Adventure",
    ),
    ("Action & Adventure Dramas", "Action & Adventure", "Drama"),
    ("Animated Sci-Fi & Fantasy", "Animation", "Sci-Fi & Fantasy"),
    ("War & Politics Dramas", "War & Politics", "Drama"),
    ("Animated Adventures", "Animation", "Action & Adventure"),
    ("Sci-Fi & Fantasy Dramas", "Sci-Fi & Fantasy", "Drama"),
    (
        "Action & Adventure Comedies",
        "Action & Adventure",
        "Comedy",
    ),
];
const STORIES: &[(&str, &str, &str)] = &[
    (
        "heist",
        "Heists & Con Artists",
        r"(?i)\b(heists?|bank robb(?:ers?|ery)|con artists?|con men|con man|swindlers?|safecrackers?)\b",
    ),
    (
        "spy",
        "Spies & Undercover Missions",
        r"(?i)\b(espionage|spies|spy|secret agents?|undercover|double agents?|intelligence (?:officers?|agents?))\b",
    ),
    (
        "investigation",
        "Detectives on the Case",
        r"(?i)\b(detectives?|private investigators?|homicide investigators?|sleuths?)\b",
    ),
    (
        "crime",
        "Inside Organized Crime",
        r"(?i)\b(mafia|mobsters?|gangsters?|crime (?:famil(?:y|ies)|syndicates?|lords?)|kingpins?|drug cartels?|organized crime)\b",
    ),
    (
        "revenge",
        "Out for Revenge",
        r"(?i)\b(revenge|vengeance|avenging|avenges?|vendetta)\b",
    ),
    (
        "survival",
        "Survival Against the Odds",
        r"(?i)\b(stranded|castaways?|fight(?:ing)? for (?:their |his |her )?survival|struggl(?:es?|ing) to survive|sole survivor)\b",
    ),
    (
        "space",
        "Journeys into Space",
        r"(?i)\b(astronauts?|spaceships?|spacecraft|space stations?|interstellar|outer space|distant planets?|galactic empire)\b",
    ),
    (
        "time",
        "Time Travel & Parallel Worlds",
        r"(?i)\b(time (?:loops?|travel\w*|machines?)|parallel (?:worlds?|universes?)|alternate (?:realit(?:y|ies)|timelines?)|multiverse|back in time)\b",
    ),
    (
        "haunted",
        "Hauntings & Possessions",
        r"(?i)\b(haunt(?:ed|ing) (?:house|mansion|apartment)|ghosts?|poltergeists?|exorcis\w+|demonic possession)\b",
    ),
    (
        "school",
        "High School Days",
        r"(?i)\b(high school|boarding school|classmates?|schoolgirls?|schoolboys?)\b",
    ),
    (
        "love",
        "Falling in Love",
        r"(?i)\b(fall(?:s|ing)? in love|love (?:story|affair|triangle)|forbidden love|star.crossed lovers)\b",
    ),
    (
        "court",
        "In the Courtroom",
        r"(?i)\b(courtrooms?|prosecutors?|jurors?|defen[cs]e attorne(?:y|ys)|on trial for|criminal trials?)\b",
    ),
    (
        "missing",
        "Gone Without a Trace",
        r"(?i)\b(missing (?:person|child|daughter|son|girl|boy|woman)|disappears? without a trace|vanish(?:es|ed)? without a trace|mysterious disappearance)\b",
    ),
    (
        "escape",
        "Prison Breaks & Fugitives",
        r"(?i)\b(fugitives?|prison (?:break|escape)|escape[sd]? from (?:a )?prison|escaped convicts?)\b",
    ),
    (
        "powers",
        "Superheroes & Secret Identities",
        r"(?i)\b(superhero(?:es)?|supervillains?|superhuman (?:abilities|powers?|strength)|secret identit(?:y|ies))\b",
    ),
    (
        "undead",
        "Vampires & the Undead",
        r"(?i)\b(vampires?|zombies?|undead|living dead)\b",
    ),
    (
        "end",
        "After the Apocalypse",
        r"(?i)\b(post[- ]?apocalyptic|after the apocalypse|remnants? of humanity|survivors? of (?:a |the )?(?:global |nuclear )?(?:apocalypse|catastrophe))\b",
    ),
    (
        "stage",
        "Life in the Spotlight",
        r"(?i)\b(rock (?:stars?|bands?)|pop stars?|pop idols?|aspiring (?:singers?|musicians?|actors?)|boy bands?|concert tours?)\b",
    ),
    (
        "sports",
        "The Road to the Championship",
        r"(?i)\b(championship (?:games?|match(?:es)?|titles?)|world cup|olympic (?:games|gold|medals?)|boxing champion|playoffs?)\b",
    ),
    (
        "war",
        "Stories from the Front Lines",
        r"(?i)\b(soldiers?|battlefields?|prisoners? of war|world war (?:i{1,2}|[12])|wartime)\b",
    ),
    (
        "road",
        "Road Trips & Detours",
        r"(?i)\b(road trips?|cross[ -]country (?:trips?|drives?|journeys?)|hit(?:s|ting)? the road)\b",
    ),
    (
        "small-town",
        "Small-Town Stories",
        r"(?i)\b(small[ -]towns?|sleepy (?:town|village)|quiet little town|remote village)\b",
    ),
    (
        "medical",
        "Inside the Hospital",
        r"(?i)\b(hospitals?|emergency rooms?|medical residents?|surgical interns?|trauma cent(?:er|re)s?)\b",
    ),
    (
        "royal",
        "Crowns & Kingdoms",
        r"(?i)\b(royal (?:family|court|palace)|crown prince(?:ss)?|heir to the throne|kingdoms?|monarchs?)\b",
    ),
    (
        "wedding",
        "Wedding Bells",
        r"(?i)\b(weddings?|bridesmaids?|bride[ -]to[ -]be|newlyweds?|getting married)\b",
    ),
    (
        "magic",
        "Witches & Wizards",
        r"(?i)\b(witches|witch|witchcraft|wizards?|sorcerers?|sorceress(?:es)?|covens?|warlocks?)\b",
    ),
    (
        "alien",
        "Alien Encounters",
        r"(?i)\b(alien (?:invasion|life|race|species|creatures?|ships?|abduction)|aliens from|extra[ -]?terrestrials?|ufos?)\b",
    ),
    (
        "true",
        "Inspired by True Events",
        r"(?i)\b(based on|inspired by) (?:the |a |an )?(?:incredible |remarkable )?(?:true (?:story|events)|real[ -]life (?:story|events)|actual events)\b",
    ),
    (
        "books",
        "From Page to Screen",
        r"(?i)\b(?:based on|adapted from|adaptation of) [^.]{0,55}\b(?:novels?|books?|manga|comics?|webtoon)\b",
    ),
    (
        "treasure",
        "Treasure Hunts",
        r"(?i)\b(treasure (?:hunts?|hunters?|maps?)|(?:lost|hidden|buried|sunken) treasure|hunt for (?:the )?treasure)\b",
    ),
];
fn languages(s: &str) -> Option<&'static str> {
    Some(match s {
        "ko" => "Korean",
        "ja" => "Japanese",
        "fr" => "French",
        "es" => "Spanish",
        "hi" => "Hindi",
        "it" => "Italian",
        "de" => "German",
        "zh" => "Chinese",
        "pt" => "Portuguese",
        "th" => "Thai",
        "tr" => "Turkish",
        "ta" => "Tamil",
        "yue" => "Cantonese",
        _ => return None,
    })
}
fn labels(s: &str) -> Option<&'static str> {
    Some(match s {
        "Drama" => "Dramas",
        "Comedy" => "Comedies",
        "Action" => "Action",
        "Romance" => "Romance",
        "Thriller" => "Thrillers",
        "Western" => "Westerns",
        "History" => "Historical Movies",
        "Music" => "Music Movies",
        "War" => "War Movies",
        "Reality" => "Reality TV",
        "War & Politics" => "War & Politics",
        "Kids" => "Kids’ Shows",
        "Fantasy" => "Fantasy",
        "Family" => "Family Favorites",
        "Documentary" => "Documentaries",
        "Mystery" => "Mysteries",
        "Animation" => "Animation",
        "Horror" => "Horror",
        "Crime" => "Crime Stories",
        "Adventure" => "Adventures",
        "Science Fiction" => "Sci-Fi",
        "Sci-Fi & Fantasy" => "Sci-Fi & Fantasy",
        "Action & Adventure" => "Action & Adventure",
        _ => return None,
    })
}

fn themes(item: &Value, mut add: impl FnMut(String, String, &'static str, usize)) {
    static PATTERNS: LazyLock<regex::RegexSet> =
        LazyLock::new(|| regex::RegexSet::new(STORIES.iter().map(|r| r.2)).unwrap());
    let plot = std::iter::once(text(&item["overview"]))
        .chain(strings(&item["keywords"]))
        .collect::<Vec<_>>()
        .join(" ");
    for i in PATTERNS.matches(&plot).iter() {
        let (key, title, _) = STORIES[i];
        add(format!("story:{key}"), title.into(), "story", 5);
    }
    let year = id(&item["year"]);
    let era = year / 10 * 10;
    let lang = text(&item["language"]);
    if year >= 1950 {
        let kind = if item["kind"] == "movie" {
            "Movies"
        } else {
            "Series"
        };
        add(
            format!("year:{year}"),
            format!("{kind} from {year}"),
            "year",
            8,
        );
    }
    let mut genres = HashSet::new();
    for g in strings(&item["genres"]) {
        if !genres.insert(g) {
            continue;
        }
        let Some(label) = labels(g) else {
            continue;
        };
        add(format!("genre:{g}"), label.into(), "genre", 9);
        if year >= 1950 {
            let (family, min) = if year >= 2020 {
                ("recent", 7)
            } else {
                ("decade", 6)
            };
            add(
                format!("{era}:{g}"),
                format!("{label} from the {era}s"),
                family,
                min,
            );
        }
        if let Some(language) = languages(lang) {
            add(
                format!("{lang}:{g}"),
                format!("{language}-Language {label}"),
                "language",
                5,
            );
        }
        if !matches!(lang, "" | "en" | "xx" | "und") {
            add(
                format!("world:{g}"),
                format!("International {label}"),
                "world",
                8,
            );
        }
        if item["voteAverage"].as_f64().unwrap_or_default() >= 7.5 && id(&item["votes"]) >= 500 {
            add(
                format!("rated:{g}"),
                format!("Highly Rated {label}"),
                "rated",
                8,
            );
        }
    }
    for &(title, a, b) in PAIRS {
        if genres.contains(a) && genres.contains(b) {
            add(format!("{a}+{b}"), title.into(), "pair", 8);
        }
    }
}

pub(super) struct Group {
    pub key: String,
    pub title: String,
    pub items: Vec<i64>,
    pub min: usize,
    family: &'static str,
    priority: i8,
}

pub(super) struct Picker {
    choices: Vec<Group>,
    families: HashSet<&'static str>,
}
impl Picker {
    pub fn new(
        items: &HashMap<i64, Value>,
        ordered: &[i64],
        day: usize,
        favorites: &HashSet<String>,
        previous: Option<&HashSet<String>>,
    ) -> Self {
        let mut groups = BTreeMap::new();
        for &n in ordered {
            let item = &items[&n];
            themes(item, |id, title, family, min| {
                let key = format!("theme:{id}");
                if let Some(prev) = previous {
                    if prev.contains(&key)
                        || prev.contains(&title)
                        || (family == "genre" && prev.contains(&id))
                    {
                        return;
                    }
                } else if matches!(family, "genre" | "year" | "recent") {
                    return;
                }
                let group = groups.entry(key.clone()).or_insert_with(|| Group {
                    key,
                    title,
                    family,
                    min,
                    items: vec![],
                    priority: 0,
                });
                group.items.push(n);
            });
        }
        let mut tiers = BTreeMap::<i8, Vec<Group>>::new();
        for mut group in groups.into_values().filter(|g| g.items.len() >= g.min) {
            let base = match group.family {
                "genre" => -4,
                "year" | "recent" => -2,
                "world" | "rated" => 0,
                "pair" => 2,
                _ => 4,
            };
            group.priority = base
                + i8::from(
                    group
                        .items
                        .iter()
                        .any(|n| strings(&items[n]["genres"]).any(|s| favorites.contains(s))),
                );
            tiers.entry(group.priority).or_default().push(group);
        }
        let mut choices = vec![];
        for mut tier in tiers.into_values().rev() {
            let offset = day % tier.len();
            tier.rotate_left(offset);
            choices.extend(tier);
        }
        Self {
            choices,
            families: HashSet::new(),
        }
    }
    pub fn next(&mut self, used: &HashSet<i64>) -> Option<Group> {
        let mut first = None;
        for (i, group) in self.choices.iter().enumerate() {
            if first.is_some_and(|n: usize| self.choices[n].priority >= 2) && group.priority < 2 {
                break;
            }
            let count = group.items.iter().filter(|n| !used.contains(*n)).count();
            if count < group.min || 2 * count < group.items.len() {
                continue;
            }
            first.get_or_insert(i);
            if !self.families.contains(group.family) {
                first = Some(i);
                break;
            }
        }
        let group = self.choices.remove(first?);
        self.families.insert(group.family);
        Some(group)
    }
}
