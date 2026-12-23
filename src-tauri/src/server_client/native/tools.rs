//! Requests originate in the trusted main window. A viewer can reply once
//! per outstanding operation, only for its own movie. The two source-bearing
//! operations remain distinct: a cast can never change the local player.
use super::*;
use serde_json::Value;
use std::{collections::HashMap, time::Instant};
use tokio::sync::watch;

pub(super) const LIMIT: usize = 128 * 1024;
const TTL: Duration = Duration::from_secs(60);
const STREAM_TTL: Duration = Duration::from_secs(205);
const STAGE_TTL: Duration = Duration::from_secs(90);
const MAX_PENDING: usize = 64;
const INVALID_STREAM: &str = "The server did not return a playable stream.";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Stream,
    Cast,
    Other,
}

struct Pending {
    kind: Kind,
    started: Instant,
    timeout: Duration,
    claimed: bool,
    commit: Option<String>,
    // Dropping the pending entry cancels in-flight manifest validation too.
    alive: watch::Sender<()>,
}

impl Pending {
    fn fresh(&self) -> bool {
        self.started.elapsed() < self.timeout
    }
}

struct Staged {
    id: String,
    created: Instant,
    rendered: bool,
    committed: bool,
    source: Source,
}

struct Cast {
    url: Url,
    closed: watch::Sender<bool>,
}

impl Drop for Cast {
    fn drop(&mut self) {
        self.closed.send_replace(true);
    }
}

#[derive(Default)]
pub(super) struct Tools {
    pending: HashMap<String, Pending>,
    staged: Option<Staged>,
    cast: Option<Cast>,
}

impl Tools {
    pub(super) fn register(&mut self, value: &Value) -> bool {
        let (Some(id), Some(operation)) = (value["id"].as_str(), value["operation"].as_str())
        else {
            return false;
        };
        let valid = |s: &str| {
            (1..=80).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        };
        if !valid(id) || !valid(operation) || value.to_string().len() > LIMIT {
            return false;
        }
        self.pending.retain(|_, p| p.fresh());
        if self.pending.contains_key(id) {
            return false;
        }
        let kind = match operation {
            "stream" => Kind::Stream,
            "cast" => Kind::Cast,
            _ => Kind::Other,
        };
        if kind != Kind::Other || operation == "castStop" {
            let replace = if operation == "castStop" {
                Kind::Cast
            } else {
                kind
            };
            self.pending.retain(|_, p| p.kind != replace);
            if operation == "castStop" {
                self.cast = None;
            }
        }
        let target = value["input"]["id"].as_str();
        if operation == "discard" {
            if let Some(id) = target {
                if self.staged.as_ref().is_some_and(|s| s.id == id) {
                    self.staged = None;
                }
                if self.pending.get(id).is_some_and(|p| p.kind == Kind::Stream) {
                    self.pending.remove(id);
                }
            }
        }
        if self.pending.len() >= MAX_PENDING {
            return false;
        }
        self.pending.insert(
            id.to_owned(),
            Pending {
                kind,
                started: Instant::now(),
                timeout: if kind == Kind::Other && operation != "episodeNext" {
                    TTL
                } else {
                    STREAM_TTL
                },
                claimed: false,
                commit: target.filter(|_| operation == "commit").map(str::to_owned),
                alive: watch::channel(()).0,
            },
        );
        true
    }

    fn claim(&mut self, id: &str) -> Option<(Kind, watch::Receiver<()>)> {
        let ticket = self.pending.get_mut(id)?;
        if ticket.claimed || !ticket.fresh() {
            return None;
        }
        ticket.claimed = true;
        Some((ticket.kind, ticket.alive.subscribe()))
    }

    fn finish(&mut self, id: &str, alive: &watch::Receiver<()>) -> Option<Pending> {
        if alive.has_changed().is_err() {
            return None;
        }
        self.pending.remove(id).filter(|p| p.claimed && p.fresh())
    }

    pub(super) fn staged(&self) -> Option<&Source> {
        self.staged
            .as_ref()
            .filter(|s| s.created.elapsed() < STAGE_TTL)
            .map(|s| &s.source)
    }

    // mpv can acknowledge loading before it sees the first frame, and an
    // acknowledgement from the server can fail. Keep the working URL alive
    // until both have succeeded for this exact operation.
    pub(super) fn activate(&mut self, path: Option<&str>, commit: Option<&str>) -> Option<Source> {
        let staged = self.staged.as_mut()?;
        if staged.created.elapsed() >= STAGE_TTL {
            self.staged = None;
            return None;
        }
        staged.rendered |= path.is_some_and(|p| staged.source.matches(p));
        staged.committed |= commit == Some(&staged.id);
        if staged.committed && staged.rendered {
            return self.staged.take().map(|s| s.source);
        }
        None
    }

    pub(super) fn cast(&self) -> Option<(Url, watch::Receiver<bool>)> {
        let cast = self.cast.as_ref()?;
        Some((cast.url.clone(), cast.closed.subscribe()))
    }
}

#[derive(Deserialize)]
struct Reply {
    request: String,
    id: String,
    #[serde(default)]
    result: Value,
    error: Option<String>,
    status: Option<u16>,
    source: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Replacement {
    token: String,
    hls: bool,
    sidecars: Vec<String>,
}

#[derive(Serialize, Clone)]
struct Output {
    request: String,
    id: String,
    result: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
}

// Only the validated local capability may reach a player. In particular,
// never forward connection credentials from nested player/party responses.
fn scrub(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(scrub),
        Value::Object(fields) => {
            fields.retain(|k, v| {
                let name = k
                    .chars()
                    .filter(char::is_ascii_alphanumeric)
                    .collect::<String>()
                    .to_ascii_lowercase();
                if matches!(
                    name.as_str(),
                    "auth"
                        | "authorization"
                        | "password"
                        | "pin"
                        | "secret"
                        | "cookie"
                        | "credentials"
                        | "key"
                        | "profilekey"
                        | "session"
                        | "sessionid"
                        | "headers"
                        | "src"
                        | "source"
                        | "sidecars"
                        | "origin"
                ) || name.ends_with("token")
                    || name.ends_with("url")
                    || name.ends_with("path")
                {
                    return false;
                }
                scrub(v);
                true
            });
        }
        _ => {}
    }
}

enum Update {
    Stream(Source),
    Cast(Cast),
    None,
}

struct Job {
    kind: Kind,
    alive: watch::Receiver<()>,
    home: Url,
    port: u16,
    client: reqwest::Client,
}

impl Job {
    fn claim(grant: &mut Grant, reply: &Reply) -> Option<Self> {
        if reply.request != grant.request {
            return None;
        }
        let (kind, alive) = grant.tools.as_mut()?.claim(&reply.id)?;
        Some(Self {
            kind,
            alive,
            home: grant.home.clone(),
            port: grant.port,
            client: grant.client.clone(),
        })
    }

    async fn prepare(&self, raw: Option<Value>, result: &mut Value) -> Option<Update> {
        let Some(raw) = raw else {
            return (self.kind == Kind::Other).then_some(Update::None);
        };
        let r: Replacement = serde_json::from_value(raw).ok()?;
        if !valid_token(&r.token) || !valid_tracks(&r.sidecars) || (r.hls && !r.sidecars.is_empty())
        {
            return None;
        }
        let origin = self.home.join(&format!("/stream/{}/", r.token)).ok()?;
        match self.kind {
            Kind::Other => None,
            Kind::Cast => {
                if !r.sidecars.is_empty() || result["mode"] != if r.hls { "hls" } else { "direct" }
                {
                    return None;
                }
                let url = origin
                    .join(if r.hls { "index.m3u8" } else { "file" })
                    .ok()?;
                Some(Update::Cast(Cast {
                    url,
                    closed: watch::channel(false).0,
                }))
            }
            Kind::Stream => {
                let vod = if r.hls {
                    Some(proxy::manifest(&self.client, &origin).await?)
                } else {
                    None
                };
                if let Some(fields) = result.as_object_mut() {
                    fields.insert("sidecars".into(), serde_json::json!(r.sidecars));
                }
                Some(Update::Stream(Source::new(
                    self.port, origin, r.sidecars, vod,
                )))
            }
        }
    }

    async fn validate(&mut self, mut reply: Reply) -> Option<(Output, Update)> {
        scrub(&mut reply.result);
        let mut output = Output {
            request: reply.request,
            id: reply.id,
            result: reply.result,
            path: None,
            error: reply.error.map(|e| e.chars().take(1024).collect()),
            status: reply.status.filter(|status| (100..=599).contains(status)),
        };
        let update = if output.error.is_some() || output.status.is_some_and(|s| s >= 400) {
            output.result = Value::Null;
            if output.error.as_deref().is_none_or(|s| s.trim().is_empty()) {
                output.error = Some(INVALID_STREAM.into());
            }
            Update::None
        } else {
            let mut stopped = self.alive.clone();
            let update = tokio::select! {
                biased;
                _ = stopped.changed() => return None,
                update = self.prepare(reply.source, &mut output.result) => update,
            };
            match update {
                Some(u) => u,
                None => {
                    output.error = Some(INVALID_STREAM.into());
                    output.result = Value::Null;
                    Update::None
                }
            }
        };
        Some((output, update))
    }

    fn complete(&self, grant: &mut Grant, mut reply: Output, update: Update) -> Option<Output> {
        let tools = grant.tools.as_mut()?;
        if grant.request != reply.request {
            return None;
        }
        let pending = tools.finish(&reply.id, &self.alive)?;
        match update {
            Update::Stream(stream) => {
                reply.path = Some(stream.path());
                tools.staged = Some(Staged {
                    id: reply.id.clone(),
                    created: Instant::now(),
                    rendered: false,
                    committed: false,
                    source: stream,
                });
            }
            Update::Cast(cast) => tools.cast = Some(cast),
            Update::None => {
                if let Some(id) = pending.commit.filter(|_| reply.error.is_none()) {
                    if !tools
                        .staged
                        .as_ref()
                        .is_some_and(|s| s.id == id && s.created.elapsed() < STAGE_TTL)
                    {
                        reply.error = Some("Playback changed.".into());
                        reply.result = Value::Null;
                    } else if let Some(next) = tools.activate(None, Some(&id)) {
                        grant.active = next;
                    }
                }
            }
        }
        Some(reply)
    }
}

fn decode_reply(data: &str) -> Option<Reply> {
    if data.len() <= LIMIT {
        if let Ok(reply) = serde_json::from_str::<Reply>(data) {
            return Some(reply);
        }
    }
    // The navigation handler already bounds the encoded URL. For an oversized
    // result or a malformed status, fail the original ticket immediately. This
    // lets the main window discard a replacement held by the server.
    #[derive(Deserialize)]
    struct Envelope {
        request: String,
        id: String,
    }
    let envelope: Envelope = serde_json::from_str(data).ok()?;
    Some(Reply {
        request: envelope.request,
        id: envelope.id,
        result: Value::Null,
        source: None,
        status: None,
        error: Some("The server returned an invalid playback response.".into()),
    })
}

pub(super) fn navigate(app: &AppHandle, data: &str, viewer: &Viewer) {
    let Some(reply) = decode_reply(data) else {
        return;
    };
    let Some(mut job) = GRANT
        .lock()
        .unwrap()
        .as_mut()
        .filter(|g| g.owns(viewer, &reply.request))
        .and_then(|g| Job::claim(g, &reply))
    else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some((reply, update)) = job.validate(reply).await else {
            return;
        };
        let result = GRANT
            .lock()
            .unwrap()
            .as_mut()
            .and_then(|g| job.complete(g, reply, update));
        if let Some(output) = result {
            let _ = app.emit_to("main", "server-tool", output);
        }
    });
}

#[cfg(test)]
mod tests;
