//! Portable library settings, shelves and watch queues. These records do not
//! include the local app's paths, credentials or per-device playback state.
use super::*;

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct ShelfSettings {
    pub hidden: Vec<String>,
    pub order: Vec<String>,
    pub pins: Vec<i64>,
    pub no_hero: Option<bool>,
    pub hide_watched: Option<bool>,
    pub portrait: Option<bool>,
    pub resume_days: Option<i64>,
    pub dismissed: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
pub struct ShelfArt {
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub logo: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
pub struct FavoritePerson {
    pub id: Option<i64>,
    pub name: String,
    #[cfg_attr(test, ts(optional = nullable))]
    pub profile: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct ShelfFilter {
    pub kind: Option<MediaKind>,
    #[cfg_attr(test, ts(optional, type = "ShelfStatus"))]
    pub status: Option<String>,
    pub genres: Option<Vec<String>>,
    pub query: Option<String>,
    pub from: Option<f64>,
    pub to: Option<f64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub rating: Option<f64>,
    pub quality: Option<String>,
    pub sound: Option<String>,
    pub video: Option<String>,
    pub audio: Option<String>,
    pub subtitles: Option<String>,
    pub person: Option<String>,
    pub director: Option<String>,
    pub studio: Option<String>,
    pub location: Option<String>,
    pub library: Option<String>,
    pub tag: Option<String>,
    pub size: Option<f64>,
    pub copies: Option<bool>,
    pub missing_subs: Option<bool>,
    pub unmatched: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ShelfRule {
    pub filter: ShelfFilter,
    #[cfg_attr(test, ts(type = "ShelfSort"))]
    pub sort: String,
    pub desc: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
pub struct ShelfList {
    pub id: i64,
    pub owner: i64,
    pub name: String,
    pub description: String,
    pub members: Vec<String>,
    pub rule: Option<ShelfRule>,
    pub shared: bool,
    pub cover: Option<String>,
    pub version: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct ShelfPreferences {
    pub settings: ShelfSettings,
    pub lists: Vec<ShelfList>,
    pub people: Vec<FavoritePerson>,
    #[cfg_attr(test, ts(type = "Record<string, ShelfArt>"))]
    pub art: BTreeMap<String, ShelfArt>,
    pub revision: String,
    pub art_version: Option<String>,
    #[cfg_attr(test, ts(optional, type = "Record<string, Edits>"))]
    pub edits: Option<BTreeMap<String, Edits>>,
    pub clips: Option<Vec<RemoteItem>>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum ShelfMutation {
    Local {
        key: String,
    },
    Reset {
        key: String,
    },
    Edit {
        keys: Vec<String>,
        patch: Edits,
        #[cfg_attr(test, ts(optional))]
        #[serde(rename = "appendTags")]
        append_tags: Option<bool>,
    },
    Refresh {
        keys: Vec<String>,
    },
    Settings {
        settings: ShelfSettings,
    },
    Favorite {
        person: FavoritePerson,
        add: bool,
    },
    Save {
        list: Box<ShelfList>,
    },
    Delete {
        id: i64,
        version: i64,
    },
    Art {
        key: String,
        art: ShelfArt,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct ShelfFacts {
    pub library: Option<Vec<String>>,
    pub tags: Option<Vec<String>>,
    pub edition: Option<String>,
    pub sort_title: Option<String>,
    pub added: String,
    pub score: Option<f64>,
    pub last: Option<String>,
    pub partial: Option<bool>,
    pub bytes: Option<u64>,
    pub minutes: f64,
    pub left: f64,
    pub episodes: Option<i64>,
    pub copies: Option<bool>,
    pub resolution: Option<String>,
    pub hdr: Option<String>,
    pub video: Option<String>,
    pub sound: Option<Vec<String>>,
    pub audio: Option<Vec<String>>,
    pub subtitles: Option<Vec<String>>,
    pub missing_subs: Option<bool>,
    pub bad: Option<bool>,
    pub locations: Option<Vec<String>>,
    pub people: Option<Vec<String>>,
    pub directors: Option<Vec<String>>,
    pub studios: Option<Vec<String>>,
    pub collection: Option<i64>,
    pub franchise: Option<String>,
    pub complete: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct CollectionPart {
    pub tmdb_id: i64,
    pub title: String,
    pub year: Option<i64>,
    pub release_date: Option<String>,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub overview: String,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Franchise {
    pub id: i64,
    pub name: String,
    #[cfg_attr(test, ts(optional = nullable))]
    pub art: Option<String>,
    pub parts: Vec<CollectionPart>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LibraryIndex {
    #[cfg_attr(test, ts(type = "Record<string, ShelfFacts>"))]
    pub facts: BTreeMap<String, ShelfFacts>,
    pub franchises: Vec<Franchise>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CatalogAlbum {
    #[cfg_attr(test, ts(optional))]
    pub chart_rank: Option<i64>,
    #[cfg_attr(test, ts(optional))]
    pub selected_track_id: Option<String>,
    /// Store collection id.
    pub id: String,
    pub title: String,
    pub artist: String,
    pub artist_id: Option<String>,
    pub cover: Option<String>,
    pub year: Option<i64>,
    pub r#type: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    pub released: Option<String>,
    #[cfg_attr(test, ts(optional))]
    pub explicit: Option<bool>,
    #[cfg_attr(test, ts(optional))]
    pub genres: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
pub struct LanguageChoice {
    pub audio: Option<String>,
    pub sub: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct ProfileChoices {
    #[cfg_attr(test, ts(optional, type = "LibraryMode"))]
    pub home_mode: Option<String>,
    #[cfg_attr(test, ts(optional, type = "LibraryMode"))]
    pub movies_mode: Option<String>,
    #[cfg_attr(test, ts(optional, type = "LibraryMode"))]
    pub tv_mode: Option<String>,
    pub home_rule: Option<ShelfRule>,
    pub movies_rule: Option<ShelfRule>,
    pub tv_rule: Option<ShelfRule>,
    pub speed: Option<f64>,
    pub skip_intro: Option<bool>,
    pub play_quality: Option<Quality>,
    pub download_quality: Option<Quality>,
    pub sub_style: Option<RemoteSubStyle>,
    #[cfg_attr(test, ts(optional, type = "Record<string, LanguageChoice>"))]
    pub languages: Option<BTreeMap<String, LanguageChoice>>,
    #[cfg_attr(test, ts(optional, type = "LibraryLayout"))]
    pub layout: Option<String>,
    #[cfg_attr(test, ts(optional, type = "LibraryDensity"))]
    pub density: Option<String>,
    pub albums: Option<Vec<CatalogAlbum>>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct SyncRequest {
    pub since: Option<String>,
    pub queue_revision: Option<String>,
    pub expected_queue_revision: Option<String>,
    #[cfg_attr(test, ts(optional, type = "ProfilePatch"))]
    pub changes: Option<Value>,
}

/// Transport-independent response. Internal queue keys are resolved after
/// committing, and unchanged queues are omitted.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct SyncReply {
    pub revision: String,
    pub choices: ProfileChoices,
    pub queue_revision: String,
    pub queue: Option<Vec<QueueItem>>,
}
