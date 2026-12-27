//! An owner looking at Server activity may check the public release feed.
//! Never block status, send credentials, install software or poll while idle.
use crate::{Value, BUILD_VERSION};
use parking_lot::Mutex;
use std::{
    io::Read,
    time::{Duration, Instant},
};

const FEED: &str = "https://github.com/iant4093/TruongFlix/releases/latest/download/latest.json";
const PERIOD: Duration = Duration::from_secs(24 * 3600);
static CHECK: Mutex<(Option<Instant>, Option<String>)> = Mutex::new((None, None));

fn version(value: &str) -> Option<[u32; 3]> {
    let mut parts = value.split('.');
    let mut out = [0; 3];
    for n in &mut out {
        let part = parts.next()?;
        if !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        *n = part.parse().ok()?;
        if part != n.to_string() {
            return None;
        }
    }
    parts.next().is_none().then_some(out)
}

fn fetch() -> Option<String> {
    let response = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
        .ok()?
        .get(FEED)
        .send()
        .ok()?
        .error_for_status()
        .ok()?;
    let feed: Value = serde_json::from_reader(response.take(512 * 1024)).ok()?;
    let tag = feed["version"].as_str()?;
    version(tag)?;
    Some(tag.into())
}

pub(crate) fn available() -> Option<(String, String)> {
    let current = version(BUILD_VERSION)?;
    let mut cache = CHECK.lock();
    if cache.0.is_none_or(|t| t.elapsed() >= PERIOD) {
        cache.0 = Some(Instant::now());
        let _ = std::thread::Builder::new()
            .name("server-release".into())
            .spawn(|| {
                if let Some(release) = fetch() {
                    CHECK.lock().1 = Some(release);
                }
            });
    }
    let latest = cache.1.as_deref()?;
    (version(latest)? > current).then(|| (latest.to_string(), std::env::consts::OS.into()))
}

#[test]
fn notifications_compare_stable_versions_numerically() {
    assert!(version("4.0.10") > version("4.0.9"));
    assert!(version("5.0.0") > version("4.99.99"));
    for invalid in [
        "4.0.5-dev",
        "4.0",
        "4.0.5/other",
        "4.0.1.0",
        "4.+0.9",
        "04.0.5",
    ] {
        assert!(version(invalid).is_none());
    }
}
