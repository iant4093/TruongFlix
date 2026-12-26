//! Profile music state and grants. A stream token is short-lived, and a
//! playlist cover is accessible only while its grant and playlist still exist.
use crate::{
    catalog::{list, text, valid_id},
    *,
};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, OnceLock,
    },
    time::Duration,
};

macro_rules! re {
    ($pattern:literal) => {{
        static RE: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($pattern).expect("fixed music pattern"));
        &*RE
    }};
}

mod audio;
mod library;
pub(crate) mod matching;
mod playlists;
pub(crate) mod store;
pub use audio::open;
use audio::{artwork, private_cover};

const HOUR: i64 = 3_600_000;
pub(crate) fn artist_path(name: &str) -> String {
    format!("/artist/{}", matching::name_key(name))
}
pub(crate) fn album_path(artist: i64, name: &str) -> String {
    format!("/album/{artist}/{}", matching::album_key(name))
}
#[derive(Default)]
pub struct Music {
    streams: Mutex<VecDeque<Arc<audio::Stream>>>,
    covers: Mutex<HashMap<String, audio::Cover>>,
    images: Mutex<VecDeque<(String, Vec<u8>)>>,
    grants: Mutex<HashMap<(String, i64), audio::Grant>>,
    converting: AtomicUsize,
    identity: OnceLock<String>,
    playlist_edit: Mutex<()>,
    catalog: store::Catalog,
    pub(crate) transfers: music_transfers::Queue,
}

fn allowed(f: &Value, p: &Value) -> bool {
    f["type"] == "track" && index::allowed(f, p)
}
fn track(c: &Context, n: i64) -> Result {
    c.h.index
        .get(n)
        .filter(|f| allowed(f, &c.p))
        .ok_or_else(|| Error::new(404, "Track unavailable."))
}

pub fn refresh(h: &Host) {
    h.music.covers.lock().clear();
    h.music.images.lock().clear();
}
pub fn revoke(h: &Host, session: Option<&str>, profile: Option<i64>) {
    music_transfers::revoke(h, session, profile);
    audio::remove(h, |s| {
        session == Some(s.session.as_str()) || profile == Some(s.profile)
    });
    h.music
        .grants
        .lock()
        .retain(|(s, p), _| session != Some(s.as_str()) && profile != Some(*p));
}
pub fn sweep(h: &Host) {
    let _ = h.db.conn().execute(
        "DELETE FROM state WHERE area='musicPending' AND json_extract(value, '$.expires') <= ?",
        [now()],
    );
    audio::remove(h, |s| !s.valid(h));
    h.music
        .grants
        .lock()
        .retain(|(s, _), g| g.expires > now() && h.active(s));
}
pub fn close(h: &Host) {
    music_transfers::close(h);
    audio::remove(h, |_| true);
    h.music.grants.lock().clear();
    refresh(h);
}
pub fn resource(h: &Host, path: &str, headers: &http::HeaderMap) -> Result<Resource> {
    audio::resource(h, path, headers)
}

pub fn history(h: &Host, p: &Value) -> Vec<Value> {
    let rows = h.db.rows("musicHistory", id(&p["id"]));
    let files = h.index.files.read();
    rows.into_iter()
        .map(|(_, r)| r)
        .filter(|r| files.get(&id(&r["trackId"])).is_some_and(|f| allowed(f, p)))
        .collect()
}

fn record(c: &Context) -> Result {
    let h = &c.h;
    let profile = c.profile();
    let n = id(&c.body["id"]);
    let f = track(c, n)?;
    let path = c.path.as_str();
    let played = if path == "/music/played" {
        library::single(h, &f)?
    } else {
        Value::Null
    };
    let pending = digest(format!("{}:{n}", c.session));
    let time = now();
    c.authorize()?;
    h.db.transaction(|db|{
        if path=="/music/listened" {
            let seconds=c.body["seconds"].as_f64().filter(|n|*n>=0.).ok_or_else(||Error::status(400))?;
            let event=Store::read_at(db,"musicPending",profile,&pending)?;
            if event.is_null() || seconds==0.{return Ok(());}
            if id(&event["expires"])>time {
                let key=text(&event["event"]);
                let mut row=Store::read_at(db,"musicHistory",profile,key)?;
                if row["trackId"]==n && row["seconds"].is_null(){
                    let duration=row["duration"].as_f64().filter(|d|*d>0.).unwrap_or(6.*3600.);
                    let heard=(seconds.min(duration)*10.).round()/10.;
                    if time.saturating_sub(id(&row["playedAt"])) as f64 <= (heard+600.)*1000.{
                        row["seconds"]=json!(heard);
                        Store::put_at(db,"musicHistory",profile,key,&row)?;
                    }
                }
            }
            return Store::put_at(db,"musicPending",profile,&pending,&Value::Null);
        }
        let mut stats=Store::read_at(db,"song",profile,n)?;
        if path=="/music/favourite" {
            check(c.body["value"].is_boolean())?;
            stats["favourite"]=c.body["value"].clone();
        }else{
            stats["plays"]=json!(id(&stats["plays"]).saturating_add(1));
            stats["lastPlayed"]=json!(time);
            stats.as_object_mut().unwrap().remove("event");
            let event=random();
            let mut row=json!({"trackId":n,"playedAt":time});
            for field in ["title","artist","artistId","album","albumId","albumArtist","genre","art","duration"]{
                row[field]=played[field].clone();
            }
            Store::put_at(db,"musicHistory",profile,&event,&row)?;
            Store::put_at(db,"musicPending",profile,&pending,&json!({"event":event,"expires":time+6*HOUR}))?;
            for (area,limit) in [("musicHistory",50_000),("musicPending",128)]{
                db.execute("DELETE FROM state WHERE rowid IN (SELECT rowid FROM state WHERE area=? AND owner=? ORDER BY rowid DESC LIMIT -1 OFFSET ?)",
                    rusqlite::params![area,profile,limit])?;
            }
        }
        Store::put_at(db,"song",profile,n,&stats)
    })?;
    Ok(json!({"ok":true}))
}

fn lyrics(c: &Context) -> Result {
    let h = &c.h;
    let mut f = track(c, id(&c.query["id"]))?;
    index::load_info(h, &mut f)?;
    let local = f["lyrics"]
        .as_str()
        .and_then(|path| index::local_text(path, 256_000))
        .filter(|s| !s.is_empty());
    let tags = &f["info"]["tags"];
    let words = local.as_deref().or_else(|| {
        [&tags["syncedlyrics"], &tags["lyrics"]]
            .into_iter()
            .filter_map(Value::as_str)
            .find(|s| !s.is_empty())
    });
    if let Some(words) = words {
        return Ok(
            json!({"text":words,"synced":re!(r"\[\d+:\d+").is_match(words),"source":if local.is_some(){"sidecar"}else{"embedded"}}),
        );
    }
    if h.options["lyrics"] == false {
        return Ok(Value::Null);
    }
    let t = matching::resolve(&f).data;
    let seconds = f["info"]["duration"].as_f64().unwrap_or_default().round() as i64;
    let params = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("artist_name", text(&t["artist"]))
        .append_pair("track_name", text(&t["title"]))
        .append_pair("album_name", text(&t["album"]))
        .append_pair("duration", &seconds.to_string())
        .finish();
    let url = format!("https://lrclib.net/api/get?{params}");
    let data = store::browse(h, &url, c.query["refresh"] == "1").unwrap_or_default();
    if data.is_null() {
        return Ok(Value::Null);
    }
    let synced = !text(&data["syncedLyrics"]).is_empty();
    Ok(
        json!({"text":text(&data[if synced{"syncedLyrics"}else{"plainLyrics"}]),"instrumental":data["instrumental"]==true,
        "synced":synced,"source":"lrclib"}),
    )
}

pub fn route(c: &Context) -> Result {
    c.rate("music", 180, 60_000)?;
    match c.path.as_str() {
        "/music/library" => return library::library(c, true),
        "/music/stream" => return audio::stream(c),
        "/music/lyrics" => {
            let result = lyrics(c)?;
            c.authorize()?;
            return Ok(result);
        }
        "/music/favourite" | "/music/played" | "/music/listened" => return record(c),
        path if path.starts_with("/music/playlists/") => return playlists::edit(c),
        "/music/pin" => return playlists::pin(c),
        _ => {}
    }
    require(
        c.p["maturity"] == "all",
        403,
        "Music discovery is unavailable for this profile.",
    )?;
    if c.path == "/music/catalog" {
        let result = store::discover(&c.h, &c.query)?;
        c.authorize()?;
        return Ok(result);
    }
    music_transfers::route(c)
}
