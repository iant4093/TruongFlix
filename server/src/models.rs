//! Public media and device types. Keep host-private paths and authentication data out of these models.
//! Run npm run generate:api after changing a shape or registered endpoint.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// The only host settings that a signed-in owner can change remotely.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServerPreferences {
    pub name: String,
    pub discovery: bool,
    pub auto_scan: bool,
    pub detect_intros: bool,
    pub skip_intro: bool,
    pub ask_after: u8,
    pub downloads: bool,
    pub approvals: bool,
    pub paused: bool,
    pub prepare_next: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ServerConfiguration {
    pub settings: ServerPreferences,
    pub locked: Vec<String>,
}

/// Only the public activity ID can be used to stop a stream. The server's
/// playback grant and source location never belong in this response.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ServerStream {
    pub id: String,
    pub device: String,
    pub profile: String,
    pub title: String,
    pub kind: StreamKind,
    pub converted: bool,
    pub progress: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum StreamKind {
    Play,
    Download,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    pub streams: Vec<ServerStream>,
    pub video_count: u64,
    pub scanning: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub scan_warnings: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub analyzing: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub build_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub server_update: Option<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub used: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub sent: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub cpu: Option<f64>,
}

mod preferences;
pub use preferences::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum Maturity {
    Kids,
    Teen,
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum MediaType {
    Movie,
    Episode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Movie,
    Tv,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum Stinger {
    During,
    After,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum SegmentType {
    Intro,
    Recap,
    Credits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum SubtitleSize {
    Small,
    Medium,
    Large,
    Xlarge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum SubtitleBackground {
    None,
    Shadow,
    Translucent,
    Solid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum NowPlayingSource {
    Player,
    Live,
    Cast,
    Vlc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum PlayingType {
    Movie,
    Episode,
    Live,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum StreamMode {
    Direct,
    Hls,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum Remux {
    Copy,
    Audio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum DownloadMode {
    File,
    Convert,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    Converting,
    Ready,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum MemberKind {
    Browser,
    Desktop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum TogetherEventKind {
    Join,
    Leave,
    Play,
    Pause,
    Seek,
    Rate,
    Title,
    Wait,
    Buffering,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum TogetherAction {
    Play,
    Pause,
    Seek,
    Rate,
    Title,
    Wait,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum PlayerAction {
    Play,
    Pause,
    Resume,
    Stop,
    Seek,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum CommandStatus {
    Pending,
    Ok,
    Failed,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum QualityRes {
    Original,
    #[serde(rename = "2160")]
    R2160,
    #[serde(rename = "1080")]
    R1080,
    #[serde(rename = "720")]
    R720,
    #[serde(rename = "480")]
    R480,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum QualityLevel {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum RemoteCommandAction {
    Play,
    Pause,
    Toggle,
    Seek,
    Skip,
    Volume,
    Mute,
    Audio,
    Subtitle,
    Next,
    Stop,
    Fullscreen,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum SourceQuality {
    #[serde(rename = "Auto")]
    Auto,
    #[serde(rename = "1080p")]
    R1080p,
    #[serde(rename = "4K")]
    R4K,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum EpisodeSelection {
    All,
    Watched,
    Unwatched,
    One,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteProfile {
    /// A headless library has no desktop player or attached TV sources.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub standalone: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub manage_devices: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub players: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub admin: Option<bool>,
    /// Missing on older servers. Their default start page is unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub catalog_configured: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub music_available: Option<bool>,
    /// Identifies the host database generation that owns this profile and its title IDs.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub generation: Option<String>,
    pub id: i64,
    pub name: String,
    pub color: String,
    pub maturity: Maturity,
    pub locked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub offline_allowed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteItem {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub last_watched_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub episode_ref: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub metadata: Option<Edits>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub libraries: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub tmdb_id: Option<i64>,
    pub key: String,
    pub kind: MediaKind,
    pub title: String,
    pub year: Option<i64>,
    pub overview: String,
    pub poster: Option<String>,
    pub backdrop: Option<String>,
    pub logo: Option<String>,
    pub certification: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub imdb_id: Option<String>,
    pub imdb_rating: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub rt_score: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub metacritic: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub stinger: Option<Stinger>,
    pub runtime: Option<f64>,
    pub season_count: i64,
    pub genres: Vec<String>,
    /// 0–1 for Continue Watching entries.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub progress: Option<f64>,
    /// e.g. "S1:E3 · 12 min left".
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub tagline: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub my_list: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub watched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub imdb_votes: Option<i64>,
    /// The best file's picture and sound: "4K", "Dolby Vision", "Atmos", "5.1"…
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub badges: Option<Vec<String>>,
    /// TV: "Returning Series", "Ended"…
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub status: Option<String>,
    /// TV: the next episode to air, e.g. "S3:E2 · Mar 4".
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub next_air: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemotePerson {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub id: Option<i64>,
    pub name: String,
    /// The character (cast) or the job (crew).
    pub role: Option<String>,
    pub photo: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteRow {
    pub title: String,
    pub items: Vec<RemoteItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteLibrary {
    pub featured: Option<RemoteItem>,
    pub rows: Vec<RemoteRow>,
    pub all: Vec<RemoteItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemotePlayable {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub alternate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub extra: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub queue: Option<Vec<QueueItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub source_quality: Option<SourceQuality>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub streak: Option<i64>,
    pub r#type: MediaType,
    pub id: i64,
    pub label: String,
    pub resume: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteEpisode {
    pub id: i64,
    pub season: i64,
    pub episode: i64,
    pub title: String,
    pub overview: Option<String>,
    pub still: Option<String>,
    pub runtime: Option<f64>,
    pub progress: f64,
    pub watched: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub versions: Option<Vec<RemoteVersion>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteTitle {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub versions: Option<Vec<RemoteVersion>>,
    pub item: RemoteItem,
    pub cast: Vec<String>,
    pub play: Option<RemotePlayable>,
    pub episodes: Vec<RemoteEpisode>,
    /// Cast with photos and characters (newer PCs only).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub people: Option<Vec<RemotePerson>>,
    /// Directors (movies) or creators (TV).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub crew: Option<Vec<RemotePerson>>,
    /// IMDb's average for each season.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional, type = "Record<number, number>"))]
    pub season_ratings: Option<BTreeMap<i32, f64>>,
    /// Titles in your library like this one.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub similar: Option<Vec<RemoteItem>>,
    /// The other films of its collection that you have.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub collection: Option<RemoteCollection>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteAudioTrack {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub lang: Option<String>,
    pub id: i64,
    pub label: String,
    pub detail: Option<String>,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteSubTrack {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub lang: Option<String>,
    pub id: i64,
    pub label: String,
    pub detail: Option<String>,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteChapter {
    pub title: String,
    pub time: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteSegment {
    pub kind: SegmentType,
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteSubStyle {
    pub size: SubtitleSize,
    pub background: SubtitleBackground,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteNowPlaying {
    pub active: bool,
    /// The computer's name.
    pub pc: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub source: Option<NowPlayingSource>,
    /// The TV's name while casting.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub cast_device: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub r#type: Option<PlayingType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional, type = "number | string"))]
    pub id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub item_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub subtitle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub art: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub poster: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub logo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub paused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub buffering: Option<bool>,
    /// 0–100, or null when the device doesn't report it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub volume: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub muted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub fullscreen: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub audio_tracks: Option<Vec<RemoteAudioTrack>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub sub_tracks: Option<Vec<RemoteSubTrack>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub next: Option<String>,
    /// "Are you still watching?" and similar prompts showing on the PC.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test,ts(optional = nullable))]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub can: Option<RemoteControls>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteQualityOption {
    pub res: QualityRes,
    pub label: String,
    /// Original only: false when the file is converted at its own resolution because the browser can't play it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub as_is: Option<bool>,
    /// Estimated download size in bytes per bitrate level (Original: `high` only; null when unknown).
    #[cfg_attr(test, ts(type = "Partial<Record<QualityLevel, number | null>>"))]
    pub sizes: BTreeMap<String, Option<u64>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteQualities {
    pub options: Vec<RemoteQualityOption>,
    pub default: Quality,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteStream {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub audio_delay: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub sub_delay: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub native: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub previews: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub subtitle_language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub subtitle_languages: Option<Vec<SubtitleLanguage>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub container: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub skip_intro: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub track_scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub rendered_speed: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub speed: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional, type = "Record<string,string>"))]
    pub details: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub keep_episodes: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub ask_after: Option<i64>,
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub media_version: Option<String>,
    /// Relative URL on the TruongFlix server.
    pub url: String,
    /// Media time where the stream starts (0 for direct & VOD HLS).
    pub offset: f64,
    /// The standalone converter has only encoded the portion following offset.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub growing: Option<bool>,
    pub duration: f64,
    pub mode: StreamMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub remux: Option<Remux>,
    pub title: String,
    pub subtitle: Option<String>,
    pub start: f64,
    pub next: Option<RemotePlayable>,
    pub aid: Option<i64>,
    /// Selected mpv subtitle id, or 0 when subtitles are off.
    pub sid: i64,
    pub audio_tracks: Vec<RemoteAudioTrack>,
    pub sub_tracks: Vec<RemoteSubTrack>,
    pub chapters: Vec<RemoteChapter>,
    pub segments: Vec<RemoteSegment>,
    pub stinger: Option<Stinger>,
    pub sub_style: RemoteSubStyle,
    /// The quality playing (may be lower than asked when the source is smaller).
    pub quality: Quality,
    pub qualities: Vec<RemoteQualityOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteDownload {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub video_format: Option<String>,
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub media_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub source_version: Option<String>,
    /// Relative URL of the bytes, fetched with byte ranges.
    pub url: String,
    /// 'file': the original file; 'convert': an MP4 the PC converts first (poll `/download/status`).
    pub mode: DownloadMode,
    pub mime: String,
    pub quality: Quality,
    pub item_key: Option<String>,
    pub title: String,
    pub subtitle: Option<String>,
    pub duration: f64,
    /// Expected size in bytes, when known.
    pub estimate: Option<f64>,
    pub chapters: Vec<RemoteChapter>,
    pub segments: Vec<RemoteSegment>,
    pub stinger: Option<Stinger>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteDownloadStatus {
    pub state: DownloadState,
    /// 0–1.
    pub progress: f64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct TogetherMember {
    pub id: String,
    /// Profile name.
    pub name: String,
    /// e.g. "iPhone · Safari" or "TruongFlix on Den PC".
    pub device: String,
    pub kind: MemberKind,
    pub buffering: bool,
    pub host: bool,
    pub you: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct TogetherEvent {
    pub seq: i64,
    pub kind: TogetherEventKind,
    pub member: String,
    pub text: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct TogetherState {
    pub code: String,
    /// Identifies this join, even when the same browser joins the room again.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub membership: Option<i64>,
    pub title: TogetherTitle,
    pub label: String,
    pub playing: bool,
    /// Paused for everyone while a participant buffers ("wait for everyone").
    pub held: bool,
    pub position: f64,
    pub rate: f64,
    pub server_time: i64,
    pub wait_for_all: bool,
    pub members: Vec<TogetherMember>,
    /// Events after the `since` the participant asked for.
    pub events: Vec<TogetherEvent>,
    pub seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct TogetherRoomSummary {
    pub code: String,
    pub label: String,
    pub title: TogetherTitle,
    pub members: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PlayerState {
    pub r#type: MediaType,
    pub id: i64,
    pub title: String,
    pub time: f64,
    pub duration: f64,
    pub paused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct Player {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub state: Option<PlayerState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PlayerCommand {
    pub id: String,
    pub action: PlayerAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub r#type: Option<MediaType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub media_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub position: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct Edits {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub sort_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub overview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub year: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub genres: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub edition: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub alternate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub key: Option<String>,
    pub id: i64,
    pub r#type: MediaType,
    pub label: String,
    pub resume: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QueueRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub first: Option<bool>,
    pub keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub episodes: Option<EpisodeSelection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub season: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteVersion {
    pub id: i64,
    pub label: String,
    pub progress: f64,
    pub watched: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteCollection {
    pub name: String,
    pub items: Vec<RemoteItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteControls {
    pub seek: bool,
    pub skip: bool,
    pub volume: bool,
    pub tracks: bool,
    pub next: bool,
    pub fullscreen: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SubtitleLanguage {
    pub code: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct Quality {
    pub res: QualityRes,
    pub level: QualityLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct TogetherTitle {
    pub r#type: MediaType,
    pub id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PlayerSync {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub command: Option<PlayerCommand>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub remaining_ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub accepted: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PlayerList {
    pub players: Vec<Player>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PlayerSent {
    pub command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PlayerResult {
    pub status: CommandStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub delivered: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProfileAccess {
    pub maturity: Maturity,
    pub offline_allowed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    #[cfg_attr(test, ts(type = "\"truongflix\""))]
    pub r#type: String,
    pub version: i64,
    pub id: String,
    pub name: String,
    pub port: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PlaybackProgress {
    pub r#type: MediaType,
    pub id: i64,
    pub time: f64,
    pub duration: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub watched: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub total_watched: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub generation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub media_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub source_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub offline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub unchanged: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub position_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TvRow {
    pub id: String,
    pub title: String,
    pub keys: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TvLibrary {
    pub menus: bool,
    pub portrait: bool,
    pub featured: Option<RemoteItem>,
    pub all: Vec<RemoteItem>,
    pub rows: Vec<TvRow>,
}

/// Integration builds exercise the wire contract against real responses. Extra
/// fields are forward-compatible, but missing required fields or wrong variants
/// indicate a server/client mismatch.
#[cfg(any(test, feature = "test-fixture"))]
pub fn verify(path: &str, value: &Value) -> crate::Result<()> {
    use crate::protocol::Operation;
    use Operation::*;
    fn decode<T: serde::de::DeserializeOwned>(value: &Value) -> serde_json::Result<()> {
        T::deserialize(value).map(|_| ())
    }
    let Some(op) = Operation::ALL.iter().find(|op| op.path() == path) else {
        return Ok(());
    };
    let result = match op {
        Profiles => decode::<Vec<RemoteProfile>>(value),
        AdminSettings => decode::<ServerConfiguration>(value),
        AdminStatus => decode::<ServerStatus>(value),
        Operation::ProfileAccess => decode::<self::ProfileAccess>(value),
        Library if value["menus"] == true => decode::<TvLibrary>(value),
        Library => decode::<RemoteLibrary>(value),
        Title => decode::<RemoteTitle>(value),
        ShelfQueue | ShelfFiles => decode::<Vec<QueueItem>>(value),
        Shelves if value.is_null() => Ok(()),
        Shelves | ChangeShelf => decode::<ShelfPreferences>(value),
        ShelfIndex => decode::<LibraryIndex>(value),
        Sync if value.is_null() => Ok(()),
        Sync if value.get("revision").is_none() => decode::<ProfileChoices>(&value["choices"]),
        Sync => decode::<SyncReply>(value),
        Qualities => decode::<RemoteQualities>(value),
        Play => decode::<RemoteStream>(value),
        Download => decode::<RemoteDownload>(value),
        DownloadStatus => decode::<RemoteDownloadStatus>(value),
        RemoteState => decode::<RemoteNowPlaying>(value),
        SyncPlayer => decode::<PlayerSync>(value),
        Players => decode::<PlayerList>(value),
        SendPlayer => decode::<PlayerSent>(value),
        Operation::PlayerResult => decode::<self::PlayerResult>(value),
        CreateRoom | JoinRoom | PollRoom | ReportRoom => decode::<TogetherState>(value),
        Rooms => decode::<Vec<TogetherRoomSummary>>(value),
        _ => Ok(()),
    };
    result.map_err(|e| {
        crate::Error::new(
            500,
            format!("Response for {path} does not match its schema: {e}"),
        )
    })
}

#[cfg(test)]
mod generate {
    use super::*;
    use crate::protocol::{Method, Operation};
    use ts_rs::{Config, TS};

    #[test]
    #[ignore = "Run via npm run generate:api to update the checked-in contract"]
    fn write_client() {
        generate(true)
    }

    #[test]
    fn client_contract() {
        generate(false)
    }

    fn generate(write: bool) {
        let cfg = Config::new().with_large_int("number");
        let mut bindings = String::from("// Generated by the TruongFlix Rust server. Run npm run generate:api after changing the API.\n");
        macro_rules! definitions { ($($ty:ty),*) => { $(bindings.push_str(&format!("\nexport {}\n", <$ty>::decl(&cfg)));)* } }
        definitions!(
            Maturity,
            MediaType,
            MediaKind,
            Stinger,
            SegmentType,
            SubtitleSize,
            SubtitleBackground,
            NowPlayingSource,
            PlayingType,
            StreamMode,
            Remux,
            DownloadMode,
            DownloadState,
            MemberKind,
            TogetherEventKind,
            TogetherAction,
            PlayerAction,
            CommandStatus,
            QualityRes,
            QualityLevel,
            RemoteCommandAction,
            SourceQuality,
            EpisodeSelection,
            ServerPreferences,
            ServerConfiguration,
            StreamKind,
            ServerStream,
            ServerStatus,
            RemoteProfile,
            RemoteItem,
            RemotePerson,
            RemoteRow,
            RemoteLibrary,
            RemotePlayable,
            RemoteEpisode,
            RemoteTitle,
            RemoteAudioTrack,
            RemoteSubTrack,
            RemoteChapter,
            RemoteSegment,
            RemoteSubStyle,
            RemoteNowPlaying,
            RemoteQualityOption,
            RemoteQualities,
            RemoteStream,
            RemoteDownload,
            RemoteDownloadStatus,
            TogetherMember,
            TogetherEvent,
            TogetherState,
            TogetherRoomSummary,
            PlayerState,
            Player,
            PlayerCommand,
            Edits,
            QueueItem,
            QueueRequest,
            RemoteVersion,
            RemoteCollection,
            RemoteControls,
            SubtitleLanguage,
            Quality,
            TogetherTitle,
            PlayerSync,
            PlayerList,
            PlayerSent,
            PlayerResult,
            ProfileAccess,
            ServerInfo,
            TvLibrary,
            TvRow,
            ShelfSettings,
            ShelfArt,
            FavoritePerson,
            ShelfFilter,
            ShelfRule,
            ShelfList,
            ShelfPreferences,
            ShelfMutation,
            ShelfFacts,
            CollectionPart,
            Franchise,
            LibraryIndex,
            CatalogAlbum,
            LanguageChoice,
            ProfileChoices,
            SyncRequest,
            SyncReply,
            PlaybackProgress
        );
        for (name, values) in [
            ("ShelfSort", crate::shelves::SORTS),
            ("ShelfStatus", crate::shelves::STATUSES),
            ("LibraryMode", crate::state::LIBRARY_MODES),
            ("LibraryDensity", crate::state::DENSITIES),
            ("LibraryLayout", crate::state::LAYOUTS),
        ] {
            bindings.push_str(&format!("\nexport const {name}Values = {} as const;\nexport type {name} = (typeof {name}Values)[number];\n",serde_json::to_string(values).unwrap()));
        }
        bindings.push_str(&format!("\nexport const surpriseModes = {} as const;\nexport const playbackSpeeds: number[] = {};\n",
            serde_json::to_string(&crate::shelves::MODES[1..]).unwrap(),serde_json::to_string(crate::state::PLAYBACK_SPEEDS).unwrap()));
        bindings.push_str("\nexport type ProfilePatch = ProfileChoices & { queue?: string[] };\n");
        for (name, method) in [("ReadPath", Method::Read), ("WritePath", Method::Write)] {
            let paths = Operation::ALL
                .iter()
                .filter(|o| o.method() == method || o.method() == Method::Both)
                .map(|o| format!("  | '{}'", o.path()))
                .collect::<Vec<_>>()
                .join("\n");
            bindings.push_str(&format!("\nexport type {name} =\n{paths};\n"));
        }
        bindings.push_str(&format!(
            "\nexport const BITRATES = {} as const;\nexport const AUDIO_KBPS = {};\nexport const PLAYER_LIFETIME = {};\nexport const SEEK_TOLERANCE = {};\nexport const COMPLETED_RATIO = {};\n",
            crate::playback::bitrates(),
            crate::playback::AUDIO_KBPS,
            crate::players::LIFETIME,
            crate::players::SEEK_TOLERANCE,
            crate::state::COMPLETED_RATIO,
        ));
        bindings.push_str("\nexport const operations = {\n");
        for op in Operation::ALL {
            bindings.push_str(&format!("  {op:?}: '{}',\n", op.path()));
        }
        bindings.push_str("} as const;\n");
        let bindings = bindings
            .lines()
            .map(str::trim_end)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let target =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/lib/serverTypes.ts");
        if write {
            std::fs::write(target, &bindings).unwrap();
        } else {
            assert_eq!(
                std::fs::read_to_string(target)
                    .unwrap_or_default()
                    .replace("\r\n", "\n"),
                bindings,
                "Run npm run generate:api to refresh the shared client types."
            );
        }
    }
}
