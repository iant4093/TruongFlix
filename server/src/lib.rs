//! The server core has no window, UI event loop or shell dependencies.
#![recursion_limit = "512"]

pub use api::run;
pub use backup::server_backup;
pub use host::{Context, Host, Resource};
pub use import::import_desktop;
pub use serde_json::{json, Value};
pub use store::Store;

/// Release builds receive the patch computed from Git tags. The discovery
/// protocol has its own independent version and stays compatible across builds.
pub const BUILD_VERSION: &str = match option_env!("TF_SERVER_VERSION") {
    Some(version) if !version.is_empty() => version,
    _ => concat!(env!("CARGO_PKG_VERSION"), "-dev"),
};

mod admin;
mod administration;
mod api;
mod auth;
mod backup;
pub mod catalog;
pub mod desktop;
pub mod discovery;
pub(crate) mod episodes;
pub mod following;
mod host;
mod import;
pub mod index;
pub mod intro;
pub mod intros;
pub mod library;
pub mod metadata;
pub mod models;
pub mod music;
pub mod music_transfers;
pub mod playback;
pub mod players;
pub mod process;
pub mod protocol;
pub mod retention;
pub mod rooms;
mod router;
pub mod scores;
pub mod service;
pub mod shelves;
pub mod source;
pub mod state;
mod store;
pub mod trailers;
pub mod tv;
mod updates;
pub mod video_transfers;
pub mod wrapped;

pub type Result<T = Value> = std::result::Result<T, Error>;

#[derive(Debug, Clone)]
pub struct Error {
    pub status: u16,
    pub message: String,
}
impl Error {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
    pub fn status(code: u16) -> Self {
        Self::new(
            code,
            if code >= 500 {
                "Request failed"
            } else {
                "Invalid request"
            },
        )
    }
    pub fn bad(message: impl Into<String>) -> Self {
        Self::new(400, message)
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.status)
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(err: std::io::Error) -> Self {
        match err.kind() {
            std::io::ErrorKind::NotFound => Self::status(404),
            std::io::ErrorKind::PermissionDenied => Self::new(403, "File access denied"),
            _ => Self::status(500),
        }
    }
}
impl From<reqwest::Error> for Error {
    fn from(_: reqwest::Error) -> Self {
        Self::new(502, "Service unavailable. Try again later.")
    }
}
impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self {
        Self::status(400)
    }
}
impl From<rusqlite::Error> for Error {
    fn from(err: rusqlite::Error) -> Self {
        eprintln!("SQLite error: {err}");
        Self::new(500, "Could not update the server database.")
    }
}
pub fn require(condition: bool, status: u16, message: &str) -> Result<()> {
    if condition {
        Ok(())
    } else {
        Err(Error::new(status, message))
    }
}
pub fn check(condition: bool) -> Result<()> {
    require(condition, 400, "Invalid request")
}
pub fn digest(data: impl AsRef<[u8]>) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(data.as_ref()))
}
pub fn random() -> String {
    let mut bytes = [0u8; 20];
    getrandom::getrandom(&mut bytes).expect("System random source unavailable");
    hex::encode(bytes)
}
pub fn id(value: &Value) -> i64 {
    value
        .as_i64()
        .or_else(|| value.as_str()?.parse().ok())
        .unwrap_or(0)
}
pub fn now() -> i64 {
    #[cfg(feature = "test-fixture")]
    if let Some(path) = std::env::var_os("TF_TEST_CLOCK") {
        if let Some(ms) = std::fs::read_to_string(path)
            .ok()
            .and_then(|n| n.parse::<i64>().ok())
        {
            return ms;
        }
    }
    chrono::Utc::now().timestamp_millis()
}
pub fn day() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}
