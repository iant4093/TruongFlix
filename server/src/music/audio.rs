use super::*;
use playback::process::capture_until;
use std::{fs, process::Command, sync::atomic::AtomicI64};

pub(super) struct Stream {
    key: String,
    pub session: String,
    pub profile: i64,
    track: i64,
    fingerprint: String,
    file: PathBuf,
    transcoded: bool,
    expires: AtomicI64,
    cancelled: AtomicBool,
}
impl Stream {
    pub fn valid(&self, h: &Host) -> bool {
        !self.cancelled.load(Ordering::Acquire)
            && self.expires.load(Ordering::Relaxed) > now()
            && h.active(&self.session)
            && h.index
                .get(self.track)
                .is_some_and(|f| f["fingerprint"] == self.fingerprint)
    }
}
impl Drop for Stream {
    fn drop(&mut self) {
        if self.transcoded {
            let _ = fs::remove_file(&self.file);
        }
    }
}

#[derive(Clone)]
pub(super) struct Cover {
    path: PathBuf,
    fingerprint: String,
}
pub(super) struct Grant {
    pub expires: i64,
    token: String,
    pub files: HashMap<String, i64>,
}

pub(super) fn artwork(h: &Host, f: &Value) -> Value {
    if let Some(name) = text(&f["cover"]).strip_prefix("/art/") {
        return json!(name);
    }
    if f["info"]["cover"] != true {
        return Value::Null;
    }
    let identity = h
        .music
        .identity
        .get_or_init(|| text(&h.db.read("key", 0, "")).to_owned());
    let fp = text(&f["fingerprint"]);
    let name = format!("{}.jpg", digest(format!("{identity}{}:{fp}", f["id"])));
    h.music
        .covers
        .lock()
        .entry(name.clone())
        .or_insert_with(|| Cover {
            path: PathBuf::from(text(&f["full"])),
            fingerprint: fp.into(),
        });
    json!(name)
}

pub(super) fn private_cover(c: &Context, list: &Value) -> Value {
    let Some(name) = list["cover"].as_str().filter(|s| playlists::valid_cover(s)) else {
        return Value::Null;
    };
    let key = (c.session.clone(), c.profile());
    let mut grants = c.h.music.grants.lock();
    if grants.get(&key).is_some_and(|g| g.expires <= now()) {
        grants.remove(&key);
    }
    let grant = grants.entry(key).or_insert_with(|| Grant {
        expires: now() + 2 * HOUR,
        token: random(),
        files: HashMap::new(),
    });
    grant.files.insert(name.to_owned(), id(&list["id"]));
    json!(format!("private/{}/{name}", grant.token))
}

fn retain(streams: &mut VecDeque<Arc<Stream>>, remove: impl Fn(&Stream) -> bool) {
    streams.retain(|s| {
        if remove(s) {
            s.cancelled.store(true, Ordering::Release);
            false
        } else {
            true
        }
    });
}
pub(super) fn remove(h: &Host, filter: impl Fn(&Stream) -> bool) {
    retain(&mut h.music.streams.lock(), filter);
}

struct Conversion<'a>(&'a AtomicUsize);
impl<'a> Conversion<'a> {
    fn reserve(h: &'a Host, limit: usize) -> Result<Self> {
        let counter = &h.music.converting;
        counter
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < limit).then_some(n + 1)
            })
            .map_err(|_| Error::new(429, "Too many audio streams."))?;
        Ok(Self(counter))
    }
}
impl Drop for Conversion<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

pub(super) fn stream(c: &Context) -> Result {
    let h = &c.h;
    let mut f = track(c, id(&c.body["id"]))?;
    index::load_info(h, &mut f)?;
    let path = Path::new(text(&f["full"]));
    require(
        index::current_file(path, f["fingerprint"].as_str()),
        404,
        "Track unavailable.",
    )?;
    c.authorize()?;
    let code = library::track_codec(&f);
    let codecs = list(&c.body["codecs"]);
    let accepts = |name: &str| codecs.iter().any(|v| v == name);
    let transcoded = !accepts(&code)
        || !matches!(
            code.as_str(),
            "mp3" | "aac" | "alac" | "flac" | "opus" | "vorbis" | "wav"
        );
    let keep = list(&c.body["keep"])
        .iter()
        .take(4)
        .filter_map(|url| text(url).split('/').nth(2))
        .collect::<HashSet<_>>();
    let key = random();
    let file = if transcoded {
        h.work.join(format!("{key}.m4a"))
    } else {
        path.to_owned()
    };
    let stream = Arc::new(Stream {
        key: key.clone(),
        session: c.session.clone(),
        profile: c.profile(),
        track: id(&f["id"]),
        fingerprint: text(&f["fingerprint"]).into(),
        file,
        transcoded,
        expires: AtomicI64::new(now() + 2 * HOUR),
        cancelled: AtomicBool::new(false),
    });
    let _conversion = if transcoded {
        Some(Conversion::reserve(h, 3)?)
    } else {
        None
    };
    {
        let mut streams = h.music.streams.lock();
        let owned = |s: &Stream| s.profile == c.profile() && s.session == c.session;
        let mut keepers = streams
            .iter()
            .filter(|s| owned(s) && keep.contains(s.key.as_str()))
            .map(|s| s.key.clone())
            .collect::<HashSet<_>>();
        for s in streams.iter().rev().filter(|s| owned(s)) {
            if keepers.len() >= 4 {
                break;
            }
            keepers.insert(s.key.clone());
        }
        retain(&mut streams, |s| owned(s) && !keepers.contains(&s.key));
        require(streams.len() < 96, 429, "Too many audio streams.")?;
        streams.push_back(stream.clone());
    }
    if transcoded {
        let mut cmd = Command::new("ffmpeg");
        cmd.args([
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-i",
        ])
        .arg(path)
        .args(["-map", "0:a:0", "-vn", "-sn", "-map_metadata", "-1"]);
        if accepts("alac") && matches!(code.as_str(), "flac" | "wav" | "alac") {
            cmd.args(["-c:a", "alac"]);
        } else {
            cmd.args(["-c:a", "aac", "-b:a", "256k"]);
        }
        cmd.args(["-movflags", "+faststart"]).arg(&stream.file);
        let result = capture_until(&mut cmd, Duration::from_secs(120), 1024, || {
            h.stopped() || stream.cancelled.load(Ordering::Acquire)
        });
        if result.is_err() || !stream.valid(h) || c.authorize().is_err() {
            remove(h, |s| s.key == key);
            return Err(Error::new(
                503,
                "Could not convert the track on the server.",
            ));
        }
    }
    let ext = stream
        .file
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    Ok(json!({"url":format!("/audio/{key}/song.{ext}"),"token":key,"transcoded":transcoded}))
}

pub fn open(h: &Host, path: &str) -> bool {
    let Some(token) = path
        .strip_prefix("/audio/")
        .and_then(|r| r.split_once('/'))
        .map(|r| r.0)
    else {
        return false;
    };
    h.music
        .streams
        .lock()
        .iter()
        .any(|stream| stream.key == token && stream.expires.load(Ordering::Relaxed) > now())
}

pub(super) fn resource(h: &Host, path: &str, _headers: &http::HeaderMap) -> Result<Resource> {
    let missing = || Error::status(404);
    if let Some(rest) = path.strip_prefix("/audio/") {
        let key = rest.split('/').next().ok_or_else(missing)?;
        let stream = h
            .music
            .streams
            .lock()
            .iter()
            .find(|s| s.key == key)
            .cloned()
            .ok_or_else(missing)?;
        let fingerprint = (!stream.transcoded).then_some(stream.fingerprint.as_str());
        require(
            stream.valid(h) && index::current_file(&stream.file, fingerprint),
            404,
            "Track unavailable.",
        )?;
        stream.expires.store(now() + 2 * HOUR, Ordering::Relaxed);
        return Ok(Resource::File(stream.file.clone()));
    }
    let name = path.strip_prefix("/music-art/").ok_or_else(missing)?;
    if let Some(rest) = name.strip_prefix("private/") {
        let (token, art) = rest.split_once('/').ok_or_else(missing)?;
        let (session, profile, playlist) = h
            .music
            .grants
            .lock()
            .iter()
            .find_map(|((s, p), g)| {
                if g.token != token || g.expires <= now() {
                    return None;
                }
                Some((s.clone(), *p, *g.files.get(art)?))
            })
            .ok_or_else(missing)?;
        require(
            h.active(&session) && h.db.read("playlist", profile, playlist)["cover"] == art,
            404,
            "Cover unavailable.",
        )?;
        let cover = h.storage.join("covers").join(art);
        require(index::current_file(&cover, None), 404, "Cover unavailable.")?;
        return Ok(Resource::File(cover));
    }
    if let Some(local) = h
        .index
        .images
        .read()
        .get(name)
        .cloned()
        .filter(|path| index::current_file(path, None))
    {
        return Ok(Resource::File(local));
    }
    let cover = h
        .music
        .covers
        .lock()
        .get(name)
        .cloned()
        .ok_or_else(missing)?;
    require(
        index::current_file(&cover.path, Some(&cover.fingerprint)),
        404,
        "Cover unavailable.",
    )?;
    if let Some((_, bytes)) = h.music.images.lock().iter().find(|(key, _)| key == name) {
        return Ok(Resource::Bytes(bytes.clone(), "image/jpeg".into()));
    }
    let _conversion = Conversion::reserve(h, 4)?;
    let bytes = capture_until(
        Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-nostdin",
                "-protocol_whitelist",
                "file",
                "-i",
            ])
            .arg(&cover.path)
            .args([
                "-an",
                "-map",
                "0:v:0",
                "-vf",
                "scale=500:500:force_original_aspect_ratio=decrease",
                "-frames:v",
                "1",
                "-threads",
                "1",
                "-f",
                "image2pipe",
                "-c:v",
                "mjpeg",
                "pipe:1",
            ]),
        Duration::from_secs(10),
        1_000_000,
        || h.stopped(),
    )?;
    let mut images = h.music.images.lock();
    images.retain(|(key, _)| key != name);
    if images.len() >= 100 {
        images.pop_front();
    }
    images.push_back((name.into(), bytes.clone()));
    Ok(Resource::Bytes(bytes, "image/jpeg".into()))
}
