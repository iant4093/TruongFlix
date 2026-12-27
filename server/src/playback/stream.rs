//! Stream requests and per-profile playback state.
use super::*;
use crate::{catalog, digest, library};

const QUALITIES: &str = "qualities";
fn media_version(f: &Value) -> String {
    digest(format!(
        "{}\0{}\0{}",
        id(&f["id"]),
        f["editionPath"]
            .as_str()
            .unwrap_or_else(|| text(&f["relative"])),
        index::edition(f)
    ))
}
fn source_version(f: &Value) -> String {
    digest(index::edition(f))
}
fn mime(f: &Value) -> &'static str {
    let file = text(&f["full"]).to_ascii_lowercase();
    if file.ends_with(".mkv") {
        "video/x-matroska"
    } else if file.ends_with(".webm") {
        "video/webm"
    } else {
        "video/mp4"
    }
}
fn next_for(title: &Value, f: &Value) -> Option<Value> {
    use crate::episodes::Slot;
    if f["type"] != "episode" {
        return None;
    }
    let slot = Slot::after(f);
    let candidate = library::ordered(title).find(|v| Slot::of(v) > slot)?;
    let guided = id(&title["item"]["tmdbId"]) > 0;
    slot.local(candidate, guided)?;
    if current(candidate) {
        return Some(library::target(candidate));
    }
    title["files"]
        .as_array()?
        .iter()
        .find(|copy| {
            Slot::of(copy) == Slot::of(candidate)
                && slot.local(copy, guided).is_some()
                && current(copy)
        })
        .map(library::target)
}
fn check_limits(c: &Context, download: bool) -> Result<()> {
    if let Some(blocked) = state::blocked(&c.h, &c.p) {
        return Err(Error::new(403, blocked));
    }
    require(
        !download || (num(&c.p["daily_limit"]) == 0. && text(&c.p["bedtime"]).is_empty()),
        403,
        "This profile has viewing limits.",
    )
}

// A newer request for the same device, profile and purpose wins even if the
// previous request is waiting for a probe, a media provider or a first segment.
struct Request<'a> {
    c: &'a Context,
    key: (String, i64, &'static str),
    mark: String,
    operation: Option<String>,
}
impl<'a> Request<'a> {
    fn begin(c: &'a Context, kind: &'static str) -> Result<Self> {
        let key = (c.session.clone(), c.profile(), kind);
        let mark = random();
        let operation = c.body["operation"]
            .as_str()
            .filter(|v| v.len() <= 100)
            .map(str::to_owned);
        let mut registry = c.h.playback.registry.lock();
        if let Some(op) = operation.as_ref() {
            require(
                registry
                    .cancelled
                    .get(&(c.session.clone(), kind, op.clone()))
                    .is_none_or(|&until| until <= now()),
                409,
                "Request cancelled.",
            )?;
        }
        if kind != QUALITIES {
            registry.pending.insert(
                key.clone(),
                Pending {
                    mark: mark.clone(),
                    operation: operation.clone(),
                },
            );
        }
        Ok(Self {
            c,
            key,
            mark,
            operation,
        })
    }
    fn current(&self, registry: &Registry) -> bool {
        self.key.2 == QUALITIES
            || registry
                .pending
                .get(&self.key)
                .is_some_and(|job| job.mark == self.mark)
    }
    fn check(&self, f: &Value) -> Result<()> {
        self.c.authorize()?;
        let h = &self.c.h;
        require(
            !h.stopped() && self.current(&h.playback.registry.lock()),
            409,
            CHANGED,
        )?;
        require(visible(h, &self.c.p, f), 404, MISSING)
    }
}
impl Drop for Request<'_> {
    fn drop(&mut self) {
        if self.key.2 == QUALITIES {
            return;
        }
        let mut registry = self.c.h.playback.registry.lock();
        if self.current(&registry) {
            registry.pending.remove(&self.key);
        }
    }
}
fn register(c: &Context, session: &Arc<Session>, request: Option<&Request>) -> Result<()> {
    let prev = if session.kind == PLAY {
        text(&c.body["prevToken"])
    } else {
        ""
    };
    let mut registry = c.h.playback.registry.lock();
    require(
        !c.h.stopped() && request.is_none_or(|r| r.current(&registry)),
        409,
        CHANGED,
    )?;
    // Keep only the active title while preparing a quality switch or cast.
    // The replacement still counts against both stream and conversion limits.
    let paired = if session.kind == PLAY {
        text(&c.body["pairedToken"])
    } else {
        ""
    };
    if !paired.is_empty() {
        require(
            registry.streams.get(paired).is_some_and(|s| {
                s.kind == PLAY
                    && !s.cancelled.load(Ordering::Acquire)
                    && s.expires.load(Ordering::Relaxed) > now()
                    && s.binding()
                        .permits(s.origin(), &session.binding(), session.origin())
            }),
            403,
            CHANGED,
        )?;
    }
    let remove = |s: &Session| {
        s.session == c.session
            && s.token != paired
            && (s.token == prev
                || (s.profile["id"] == c.p["id"]
                    && s.kind == session.kind
                    && !s.held.load(Ordering::Relaxed)))
    };
    let retained = registry
        .streams
        .values()
        .filter(|s| !remove(s))
        .collect::<Vec<_>>();
    require(retained.len() < 32, 429, "Too many streams are active.")?;
    if session.converting() {
        let slots = retained.iter().filter(|s| s.converting()).count()
            + usize::from(registry.optimization.is_some());
        require(slots < 3, 429, BUSY)?;
    }
    let stopped = registry.remove(remove);
    registry
        .streams
        .insert(session.token.clone(), Arc::clone(session));
    drop(registry);
    stop_all(stopped);
    Ok(())
}

pub(super) fn launch(
    h: &Host,
    s: &Session,
    start: f64,
    revision: &str,
    check: impl Fn() -> Result<()>,
) -> Result<f64> {
    let valid = || {
        check()?;
        require(
            !s.cancelled.load(Ordering::Acquire) && s.state.lock().revision == revision,
            409,
            CHANGED,
        )
    };
    loop {
        valid()?;
        let (plan, duration) = {
            let state = s.state.lock();
            (
                state.plan.clone().ok_or_else(|| Error::status(409))?,
                state.duration,
            )
        };
        if plan.format == Format::Direct {
            return Ok(0.);
        }
        let encoder = Encoder::new(h, &plan, &s.source, (duration - start).max(0.))?;
        {
            let mut state = s.state.lock();
            require(
                !s.cancelled.load(Ordering::Acquire) && state.revision == revision,
                409,
                CHANGED,
            )?;
            state.encoder = Some(Arc::clone(&encoder));
        }
        let result = encoder.start(&s.source, &plan, start, duration, s.vod.is_some(), valid);
        valid()?;
        match result {
            // If the source cannot be copied or its keyframe cannot be read,
            // convert once. Keep that plan for later seeks in this stream.
            Err(err) if plan.remux.is_some() && err.status == 503 => {
                encoder.stop();
                let mut state = s.state.lock();
                require(state.revision == revision, 409, CHANGED)?;
                state.encoder = None;
                state.reason = "Remux unavailable";
                if let Some(plan) = state.plan.as_mut() {
                    plan.remux = None;
                }
            }
            other => return other,
        }
    }
}

fn prepare(c: &Context, kind: &'static str) -> Result {
    let h = &c.h;
    let input = &c.input;
    let download = kind != PLAY;
    let lib = c.library()?;
    let f = lib.file(id(&input["id"]), text(&input["type"]))?;
    let title = lib.title(text(&f["key"]))?;
    h.db.assert_generation(&input["generation"])?;
    check_limits(c, kind == DOWNLOAD)?;
    let request = Request::begin(c, kind)?;
    let alternate = input["alternate"]
        .as_str()
        .filter(|v| !download && !v.is_empty());
    let source = media::source_for(c, f, alternate)?;
    request.check(f)?;
    let prefs = &state::read(h, &c.p)["choices"];
    let saved = if alternate.is_none() {
        subtitles::tracks(h, f)
    } else {
        Vec::new()
    };
    let tracks = tracks::Tracks::choose(f, &source, prefs, input, download, saved)?;
    let selection = plan::select(
        &source,
        &tracks,
        input,
        prefs,
        download,
        alternate.is_none(),
    );
    if kind == QUALITIES {
        return Ok(json!({"options":selection.choices,"default":selection.default}));
    }
    let direct = selection.plan.format == Format::Direct;
    require(
        direct || selection.supports_hls,
        409,
        "This device does not support converted playback.",
    )?;
    let extra = source["extra"] == true;
    let duration = source["info"]["duration"]
        .as_f64()
        .filter(|d| *d > 0.)
        .unwrap_or_else(|| num(&f["duration"]));
    let start = if download {
        0.
    } else {
        let raw = if input["start"].is_null() && !extra {
            num(&library::target(f)["resume"])
        } else {
            num(&input["start"])
        };
        raw.max(0.)
            .min(if duration > 0. { duration } else { f64::MAX })
    };
    let next = if extra {
        Value::Null
    } else {
        next_for(title, f).unwrap_or_default()
    };
    let mut s = Session::new(c, f, title, kind);
    if extra {
        s.title = text(&source["label"]).to_owned();
    }
    if kind == PLAY && !direct && input["desktopVod"] == true {
        require(
            selection.plan.remux.is_none() && selection.plan.speed == 1.,
            400,
            "Invalid VOD selection.",
        )?;
        s.vod = Some(vod::Vod::new(duration)?);
    }
    if kind == PLAY && input["casting"] == true && !text(&c.body["pairedToken"]).is_empty() {
        s.cast_parent = Some(text(&c.body["pairedToken"]).to_owned());
    }
    s.source = source;
    s.extra = extra;
    s.activity.get_mut()["extra"] = json!(extra);
    s.operation = request.operation.clone();
    let (sub_tracks, sidecars) = tracks.sub_tracks(selection.native, &s.token);
    s.sidecars = sidecars;
    *s.state.get_mut() = StreamState {
        plan: Some(selection.plan),
        reason: selection.reason,
        position: start,
        duration,
        next: next.clone(),
        ..Default::default()
    };
    let s = Arc::new(s);
    source::touch(h, f);
    register(c, &s, Some(&request))?;
    let verify = || {
        request.check(f)?;
        require(!s.cancelled.load(Ordering::Acquire), 409, CHANGED)
    };
    let result =
        launch(h, &s, if s.vod.is_some() { 0. } else { start }, "", verify).and_then(|offset| {
            verify()?;
            Ok(offset)
        });
    let offset = match result {
        Ok(offset) => offset,
        Err(err) => {
            stop(h, &s.token);
            return Err(err);
        }
    };
    s.activity.lock()["lastProgress"] = json!(now());
    let (plan, reason) = {
        let state = s.state.lock();
        (
            state.plan.clone().ok_or_else(|| Error::status(409))?,
            state.reason,
        )
    };
    let edited = if extra {
        Value::Null
    } else {
        h.db.read("markers", 0, id(&f["id"]))
    };
    let info = &s.source["info"];
    let segments = if edited["fingerprint"] == index::edition(f) {
        &edited["segments"]
    } else {
        &info["segments"]
    };
    let token = &s.token;
    let mut response = json!({
        "token":token,"title":s.title,
        "subtitle":if !extra&&f["type"]=="episode"{&f["label"]}else{&Value::Null},
        "duration":duration,"quality":selection.quality,
        "chapters":info["info"]["chapters"].as_array().cloned().unwrap_or_default(),
        "segments":segments.as_array().cloned().unwrap_or_default(),"stinger":title["item"]["stinger"],
    });
    // Bonus videos share a library ID, but a disconnected progress report
    // for one must never be accepted as a report on the main feature.
    if !extra {
        response["mediaVersion"] = json!(media_version(f));
    }
    let name = if direct || download {
        "file"
    } else {
        "index.m3u8"
    };
    response["url"] = json!(format!("/stream/{token}/{name}"));
    if download {
        response["mode"] = json!(if direct { "file" } else { "convert" });
        response["itemKey"] = f["key"].clone();
        response["sourceVersion"] = json!(source_version(f));
        response["videoFormat"] = if direct {
            json!(selection.video_format)
        } else {
            json!("mp4:h264:aac")
        };
        response["mime"] = json!(if direct { mime(f) } else { "video/mp4" });
        response["estimate"] = if direct {
            f["bytes"].clone()
        } else {
            plan::estimate(plan.bitrate, duration)
        };
        return Ok(response);
    }
    if selection.native {
        response["native"] = json!(true);
    }
    if !extra && subtitles::available(h, &c.p, f) {
        response["subtitleLanguages"] = Value::Array(tracks::languages());
        response["subtitleLanguage"] = json!("en");
    }
    if direct {
        if let Some(fmt) = selection.video_format {
            response["container"] = json!(fmt.split(':').next());
        }
    }
    if let Some(scope) = tracks.scope.as_ref() {
        response["trackScope"] = json!(scope);
    }
    if !prefs["speed"].is_null() {
        response["speed"] = prefs["speed"].clone();
    }
    if !input["serverSpeed"].is_null() {
        response["renderedSpeed"] = json!(plan.speed);
    }
    if let Some(remux) = plan.remux {
        response["remux"] = json!(remux);
    }
    response["previews"] = json!(!extra && duration > 0.);
    response["audioDelay"] = json!(plan.audio_delay);
    response["subDelay"] = json!(plan.sub_delay);
    let settings = h.settings();
    response["skipIntro"] = json!(prefs["skipIntro"].as_bool().unwrap_or(settings.skip_intro));
    response["askAfter"] = json!(settings.ask_after);
    response["mode"] = json!(if direct { "direct" } else { "hls" });
    response["start"] = json!(start);
    response["offset"] = json!(offset);
    response["growing"] = json!(!direct && s.vod.is_none());
    response["aid"] = plan.audio["id"].clone();
    response["sid"] = json!(id(&plan.sub["id"]));
    response["audioTracks"] = Value::Array(tracks.audio_tracks());
    response["subTracks"] = Value::Array(sub_tracks);
    response["subStyle"] = tracks.style;
    response["qualities"] = selection.choices;
    response["next"] = next;
    response["keepEpisodes"] = json!(
        !extra
            && s.cast_parent.is_none()
            && f["type"] == "episode"
            && source::enabled(h)
            && source::allowed(&c.p, "tv")
            && source::remember_episode(c, f, title)
    );
    response["details"] = tracks::details(&s.source, &plan, reason);
    Ok(response)
}

fn seek(c: &Context, s: &Session) -> Result {
    if s.vod.is_some() {
        return Ok(json!({"url":format!("/stream/{}/index.m3u8",s.token),"offset":0}));
    }
    if s.state
        .lock()
        .plan
        .as_ref()
        .is_some_and(|plan| plan.format == Format::Direct)
    {
        return Ok(json!({"url":format!("/stream/{}/file",s.token),"offset":0}));
    }
    c.rate("seek", 45, 60_000)?;
    let time = c.body["time"].as_f64().ok_or_else(|| Error::status(400))?;
    require(current(&s.source), 404, MISSING)?;
    let revision = random();
    let (old, start) = {
        let registry = c.h.playback.registry.lock();
        require(registry.slots(Some(&s.token)) < 3, 429, BUSY)?;
        let mut state = s.state.lock();
        require(!s.cancelled.load(Ordering::Acquire), 409, CHANGED)?;
        let start = if state.duration > 0. {
            time.min(state.duration - 0.25)
        } else {
            time
        }
        .max(0.);
        state.revision = revision.clone();
        (state.encoder.take(), start)
    };
    if let Some(e) = old {
        e.stop();
    }
    let check = || require(s.available(&c.h), 409, CHANGED);
    let result = launch(&c.h, s, start, &revision, check);
    match result {
        Ok(offset) => {
            let mut state = s.state.lock();
            require(
                !s.cancelled.load(Ordering::Acquire) && state.revision == revision,
                409,
                CHANGED,
            )?;
            state.position = start;
            Ok(json!({"url":format!("/stream/{}/{revision}/index.m3u8",s.token),"offset":offset}))
        }
        Err(err) => {
            let stopped =
                c.h.playback
                    .registry
                    .lock()
                    .remove(|job| job.token == s.token && job.state.lock().revision == revision);
            stop_all(stopped);
            Err(err)
        }
    }
}
fn cancel(c: &Context, kind: &'static str) -> Result {
    let operation = c.body["operation"]
        .as_str()
        .filter(|s| s.len() <= 100)
        .ok_or_else(|| Error::status(400))?;
    let stopped = {
        let mut registry = c.h.playback.registry.lock();
        let time = now();
        if registry.cancelled.len() >= 8192 {
            registry.cancelled.retain(|_, until| *until > time);
            require(
                registry.cancelled.len() < 8192,
                429,
                "Too many cancelled requests.",
            )?;
        }
        registry.cancelled.insert(
            (c.session.clone(), kind, operation.to_owned()),
            time + 60_000,
        );
        registry.pending.retain(|(session, _, purpose), job| {
            !(session == &c.session
                && *purpose == kind
                && job.operation.as_deref() == Some(operation))
        });
        registry.remove(|s| {
            s.session == c.session && s.kind == kind && s.operation.as_deref() == Some(operation)
        })
    };
    stop_all(stopped);
    Ok(json!({"ok":true}))
}
fn session_action(c: &Context) -> Result {
    let token = text(&c.input["token"]);
    match c.path.as_str() {
        "/stop" => {
            let stopped =
                c.h.playback
                    .registry
                    .lock()
                    .remove(|s| s.session == c.session && s.token == token);
            stop_all(stopped);
            return Ok(json!({"ok":true}));
        }
        "/play/cancel" => return cancel(c, PLAY),
        "/download/cancel" => return cancel(c, DOWNLOAD),
        "/seek" => return seek(c, owned(c, token, PLAY)?.as_ref()),
        "/download/status" | "/download/hold" => {}
        _ => return Err(Error::status(404)),
    }
    let s = owned(c, token, DOWNLOAD)?;
    let (encoder, duration) = {
        let state = s.state.lock();
        (state.encoder.clone(), state.duration)
    };
    let (status, encoded) = encoder.as_ref().map_or(("ready", 0.), |e| e.status());
    if c.path == "/download/hold" {
        let registry = c.h.playback.registry.lock();
        let held = registry
            .streams
            .values()
            .filter(|s| s.session == c.session && s.held.load(Ordering::Relaxed))
            .count();
        let ok = encoder.is_some()
            && status != "failed"
            && held < 3
            && registry.streams.contains_key(token);
        if ok {
            s.held.store(true, Ordering::Relaxed);
        }
        return Ok(json!({"ok":ok}));
    }
    s.expires.store(now() + HOUR / 2, Ordering::Relaxed);
    let progress = if status == "ready" {
        1.
    } else {
        (encoded / duration.max(1.)).clamp(0., 0.99)
    };
    let error = (status == "failed")
        .then_some("Conversion failed. Check FFmpeg and free disk space on the server.");
    Ok(json!({"state":status,"progress":progress,"error":error}))
}

fn offline(c: &Context, disconnected: bool) -> Result<Arc<Session>> {
    let body = &c.body;
    c.h.db.assert_generation(&body["generation"])?;
    check_limits(c, true)?;
    let lib = c.library()?;
    let file_id = id(&body["id"]);
    let f = lib.file(file_id, text(&body["type"])).map_err(|e| {
        if e.status == 404
            && (c.h.index.unavailable(file_id) || c.h.scanning.load(Ordering::Acquire))
        {
            Error::new(503, "Waiting for the media folder.")
        } else {
            e
        }
    })?;
    require(
        body["mediaVersion"] == media_version(f)
            && (text(&body["sourceVersion"]).is_empty()
                || body["sourceVersion"] == source_version(f)),
        409,
        "The saved copy no longer matches this file.",
    )?;
    let title = lib.title(text(&f["key"]))?;
    let mut session = Session::new(c, f, title, OFFLINE);
    session.activity.get_mut()["disconnected"] = json!(disconnected);
    let session = Arc::new(session);
    c.authorize()?;
    if !disconnected {
        register(c, &session, None)?;
    }
    Ok(session)
}
fn progress(c: &Context) -> Result {
    let body = &c.body;
    c.h.db.assert_generation(&body["generation"])?;
    let token = text(&body["token"]);
    let disconnected = !body["at"].is_null() && token.is_empty();
    let offline_copy = body["offline"] == true;
    let renew =
        !disconnected && offline_copy && !c.h.playback.registry.lock().streams.contains_key(token);
    let s = if renew || disconnected {
        offline(c, disconnected)?
    } else {
        owned(c, token, if offline_copy { OFFLINE } else { PLAY })?
    };
    require(
        s.file["id"] == body["id"] && s.file["type"] == body["type"],
        403,
        CHANGED,
    )?;
    {
        let mut activity = s.activity.lock();
        if renew {
            activity["watched"] =
                json!((num(&body["totalWatched"]) - num(&body["watched"])).max(0.));
        }
        state::record(&c.h, &c.p, &mut activity, body)?;
        let mut stream = s.state.lock();
        stream.position = num(&body["time"]);
        if stream.duration <= 0. {
            stream.duration = num(&body["duration"]);
        }
    }
    if s.kind == PLAY {
        for child in c.h.playback.registry.lock().streams.values() {
            if child.cast_parent.as_deref() == Some(token) {
                child.expires.store(now() + HOUR, Ordering::Relaxed);
            }
        }
    }
    let blocked = state::blocked(&c.h, &c.p);
    if blocked.is_some() {
        revoke(&c.h, None, Some(c.profile()));
    }
    let mut response = json!({"ok":true,"blocked":blocked});
    if renew {
        response["token"] = json!(s.token);
    }
    Ok(response)
}

fn keep(c: &Context, s: &Session) -> Result {
    require(
        s.file["type"] == "episode" && !s.extra && s.cast_parent.is_none(),
        403,
        CHANGED,
    )?;
    source::authorize(&c.h, &c.p, "tv", false)?;
    let lib = c.library()?;
    let current = lib.file(id(&s.file["id"]), "episode")?;
    require(
        current["fingerprint"] == s.file["fingerprint"],
        409,
        CHANGED,
    )?;
    c.authorize()?;
    source::keep_episodes(c, lib.title(text(&current["key"]))?)?;
    Ok(json!({"ok":true}))
}
fn next(c: &Context, s: &Session, check: impl Fn() -> Result<()>) -> Result {
    require(
        s.file["type"] == "episode" && !s.extra && s.cast_parent.is_none(),
        403,
        CHANGED,
    )?;
    let next = s.state.lock().next.clone();
    if !next.is_null()
        && c.h
            .index
            .get(id(&next["id"]))
            .is_some_and(|f| index::allowed(&f, &c.p) && current(&f))
    {
        return Ok(json!({"ready":{"id":next["id"],"label":next["label"]}}));
    }
    c.rate("next-episode", 10, 60_000)?;
    check()?;
    let lib = c.library()?;
    let file = lib.file(id(&s.file["id"]), "episode")?;
    require(file["fingerprint"] == s.file["fingerprint"], 409, CHANGED)?;
    let title = lib.title(text(&file["key"]))?;
    let answer = if let Some(target) = next_for(title, file) {
        json!({"ready":{"id":target["id"],"label":target["label"]}})
    } else {
        catalog::next(c, file, title, &check)?
    };
    check()?;
    if let Some(ready) = answer["ready"].as_object() {
        let mut target = Value::Object(ready.clone());
        target["type"] = json!("episode");
        target["resume"] = json!(-1);
        s.state.lock().next = target;
    }
    Ok(answer)
}
pub fn route(c: &Context) -> Result {
    if c.p.is_null() {
        return session_action(c);
    }
    match c.path.as_str() {
        "/play" => return prepare(c, PLAY),
        "/download" => return prepare(c, DOWNLOAD),
        "/qualities" => return prepare(c, QUALITIES),
        "/offline/start" => return Ok(json!({"token":offline(c,false)?.token})),
        "/progress" => return progress(c),
        _ => {}
    }
    let s = owned(c, text(&c.body["token"]), PLAY)?;
    let verify = || {
        c.authorize()?;
        owned(c, &s.token, PLAY)?;
        Ok(())
    };
    match c.path.as_str() {
        "/play/preview" => media::preview(c, &s),
        "/play/subtitles" | "/play/subtitles/select" => subtitles::route(c, &s, verify),
        "/play/keep" => keep(c, &s),
        "/play/next" => next(c, &s, verify),
        _ => Err(Error::new(404, "Unknown playback action.")),
    }
}
