//! Temporary remote player addresses. A transfer asks another signed-in
//! session to play a library ID. It never forwards a URL or a stream token.
use crate::*;
use indexmap::IndexMap;
use std::collections::HashMap;
use uuid::Uuid;

pub(crate) const LIFETIME: i64 = 20_000;
pub(crate) const SEEK_TOLERANCE: f64 = 3.0;
const INVALID: &str = "Invalid player request.";

struct Receiver {
    public_id: String,
    profile: i64,
    name: String,
    state: Value,
    last_seen: i64,
}
#[derive(PartialEq, Eq)]
struct Media(String, i64);
struct Ticket {
    from: String,
    to: String,
    profile: i64,
    before: Option<Media>,
    command: Value,
    delivered: bool,
    status: &'static str,
    until: i64,
}
impl Ticket {
    fn finish(&mut self, status: &'static str, t: i64) {
        self.status = status;
        self.until = t + 60000;
    }
}
struct Limit {
    requests: u32,
    sends: u32,
    until: i64,
}
#[derive(Default)]
pub struct Players {
    receivers: IndexMap<String, Receiver>,
    tickets: IndexMap<String, Ticket>,
    limits: HashMap<String, Limit>,
}
fn seconds(time: &Value) -> bool {
    time.as_f64().is_some_and(|t| (0.0..=604800.0).contains(&t))
}
fn media(kind: &Value, number: &Value) -> Option<Media> {
    let n = number.as_i64()?;
    let kind = kind.as_str()?;
    (matches!(kind, "movie" | "episode") && (1..=9007199254740991).contains(&n))
        .then(|| Media(kind.to_owned(), n))
}
fn identity(state: &Value) -> Option<Media> {
    media(&state["type"], &state["id"])
}

// The receiver must report the result it is acknowledging. A delivery,
// stale snapshot or an acknowledgement for another title is insufficient.
fn took_effect(cmd: &Value, current: &Value, requested: bool) -> bool {
    match cmd["action"].as_str() {
        Some("stop") => current.is_null(),
        Some("play" | "resume") => requested && current["paused"] == false,
        Some("pause") => requested && current["paused"] == true,
        Some("seek") => {
            requested
                && current["time"]
                    .as_f64()
                    .zip(cmd["position"].as_f64())
                    .is_some_and(|(now, target)| (now - target).abs() < SEEK_TOLERANCE)
        }
        _ => false,
    }
}
pub(crate) fn label(s: &str, max: usize) -> String {
    static SPACE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"[\p{Cc}\p{Cf}\s]+").unwrap());
    SPACE.replace_all(s, " ").trim().chars().take(max).collect()
}
fn state(v: &Value) -> Result {
    if v.is_null() {
        return Ok(Value::Null);
    }
    require(
        identity(v).is_some()
            && v["title"].is_string()
            && seconds(&v["time"])
            && seconds(&v["duration"])
            && v["paused"].is_boolean(),
        400,
        INVALID,
    )?;
    let time = v["time"].as_f64().unwrap();
    let duration = v["duration"].as_f64().unwrap();
    Ok(
        json!({"type":v["type"],"id":v["id"],"title":label(v["title"].as_str().unwrap(),240),
        "time":if duration>0.{time.min(duration)}else{time},"duration":duration,"paused":v["paused"]}),
    )
}
impl Players {
    fn disable_at(&mut self, session: &str, t: i64) {
        self.receivers.shift_remove(session);
        for ticket in self
            .tickets
            .values_mut()
            .filter(|q| q.to == session && q.status == "pending")
        {
            ticket.finish("expired", t)
        }
    }
    pub fn disable(&mut self, session: &str) {
        self.disable_at(session, now())
    }
    pub fn revoke(&mut self, session: Option<&str>, profile: Option<i64>) {
        if let Some(s) = session {
            self.disable(s);
            self.limits.remove(s);
        }
        self.receivers.retain(|_, r| Some(r.profile) != profile);
        self.tickets
            .retain(|_, q| Some(q.from.as_str()) != session && Some(q.profile) != profile);
    }
    fn sweep_at(&mut self, t: i64) {
        self.receivers.retain(|_, r| r.last_seen + LIFETIME > t);
        self.tickets.retain(|_, q| {
            if q.status == "pending" && (t >= q.until || !self.receivers.contains_key(&q.to)) {
                q.finish("expired", t)
            }
            q.until > t
        });
        self.limits.retain(|_, l| l.until > t);
    }
    pub fn sweep(&mut self) {
        self.sweep_at(now())
    }
    pub fn request(
        &mut self,
        session: &str,
        device: &str,
        profile: i64,
        path: &str,
        body: &Value,
    ) -> Result {
        self.request_at(session, device, profile, path, body, now())
    }
    fn request_at(
        &mut self,
        session: &str,
        device: &str,
        profile: i64,
        path: &str,
        b: &Value,
        t: i64,
    ) -> Result {
        require(
            !session.is_empty() && profile > 0 && b.is_object(),
            400,
            INVALID,
        )?;
        self.sweep_at(t);
        if self
            .receivers
            .get(session)
            .is_some_and(|r| r.profile != profile)
        {
            self.disable_at(session, t)
        }
        self.tickets
            .retain(|_, q| q.from != session || q.profile == profile);
        let too_many = "Too many player requests. Try again shortly.";
        require(
            self.limits.contains_key(session) || self.limits.len() < 128,
            429,
            too_many,
        )?;
        let limit = self.limits.entry(session.to_owned()).or_insert(Limit {
            requests: 0,
            sends: 0,
            until: t + 60000,
        });
        limit.requests += 1;
        if path == "/players/send" {
            limit.sends += 1
        }
        require(
            limit.requests <= 180 && (path != "/players/send" || limit.sends <= 30),
            429,
            too_many,
        )?;
        match path {
            "/players/sync" => {
                require(b["receive"].is_boolean(), 400, INVALID)?;
                if b["receive"] == false {
                    self.disable_at(session, t);
                    return Ok(json!({}));
                }
                require(
                    ["name", "ack"]
                        .iter()
                        .all(|k| b[*k].is_null() || b[*k].is_string())
                        && (b["failed"].is_null() || b["failed"].is_boolean()),
                    400,
                    INVALID,
                )?;
                let current = state(&b["state"])?;
                require(
                    self.receivers.contains_key(session) || self.receivers.len() < 128,
                    429,
                    "Too many connected players.",
                )?;
                let name = [b["name"].as_str().unwrap_or_default(), device, "Player"]
                    .into_iter()
                    .map(|s| label(s, 64))
                    .find(|s| !s.is_empty())
                    .unwrap();
                let receiver =
                    self.receivers
                        .entry(session.to_owned())
                        .or_insert_with(|| Receiver {
                            profile,
                            public_id: Uuid::new_v4().to_string(),
                            last_seen: t,
                            name: String::new(),
                            state: Value::Null,
                        });
                receiver.name = name;
                receiver.state = current;
                receiver.last_seen = t;
                // A late receiver must not mistake an empty poll for a
                // successful handoff. Repeated acks of a success are safe.
                let mut response = json!({});
                if let Some(ack) = b["ack"].as_str() {
                    let known = self.tickets.get(ack).is_some_and(|q| {
                        q.to == session
                            && q.profile == profile
                            && matches!(q.status, "ok" | "pending")
                    });
                    if !known {
                        response["accepted"] = json!(false);
                    }
                }
                let Some(q) = self
                    .tickets
                    .values_mut()
                    .find(|q| q.to == session && q.status == "pending")
                else {
                    return Ok(response);
                };
                let cmd = &q.command;
                let current = &receiver.state;
                let requested = !current.is_null()
                    && current["type"] == cmd["type"]
                    && current["id"] == cmd["mediaId"];
                let ack = q.delivered && b["ack"] == cmd["id"];
                let play = cmd["action"] == "play";
                let stop = cmd["action"] == "stop";
                if ack && b["failed"] == true {
                    q.finish("failed", t)
                } else if ack && took_effect(cmd, current, requested) {
                    q.finish("ok", t)
                } else if identity(current) != q.before
                    && !(q.delivered
                        && ((play && (current.is_null() || requested))
                            || (stop && current.is_null())))
                {
                    q.finish("expired", t)
                }
                if q.status != "pending" {
                    if ack && play && q.status == "expired" {
                        response["accepted"] = json!(false);
                    }
                    return Ok(response);
                }
                q.delivered = true;
                if play {
                    response["remainingMs"] = json!((q.until - t).min(LIFETIME));
                }
                response["command"] = q.command.clone();
                Ok(response)
            }
            "/players/list" => {
                let list: Vec<_> = self
                    .receivers
                    .iter()
                    .filter(|(s, r)| s.as_str() != session && r.profile == profile)
                    .map(|(_, r)| {
                        let mut item = json!({"id":r.public_id,"name":r.name});
                        if !r.state.is_null() {
                            item["state"] = r.state.clone()
                        }
                        item
                    })
                    .collect();
                Ok(json!({"players":list}))
            }
            "/players/result" => {
                let id = b["command"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| Error::bad(INVALID))?;
                let ticket = self
                    .tickets
                    .get(id)
                    .filter(|q| q.from == session && q.profile == profile)
                    .ok_or_else(|| Error::new(404, "Command not found."))?;
                let mut result = json!({"status":ticket.status});
                if ticket.status == "expired" && ticket.command["action"] == "play" {
                    result["delivered"] = json!(ticket.delivered);
                }
                Ok(result)
            }
            "/players/send" => {
                let action = b["action"].as_str().unwrap_or_default();
                require(
                    matches!(action, "play" | "pause" | "resume" | "seek" | "stop")
                        && b["id"].as_str().is_some_and(|s| !s.is_empty()),
                    400,
                    INVALID,
                )?;
                let (to, r) = self
                    .receivers
                    .iter()
                    .find(|(key, r)| {
                        key.as_str() != session && r.profile == profile && r.public_id == b["id"]
                    })
                    .ok_or_else(|| Error::new(404, "Player is no longer available."))?;
                require(
                    !self
                        .tickets
                        .values()
                        .any(|q| &q.to == to && q.status == "pending"),
                    409,
                    "The player is finishing another command.",
                )?;
                let command_id = Uuid::new_v4().to_string();
                let mut cmd = json!({"id":command_id,"action":action});
                if action == "play" {
                    require(media(&b["type"], &b["mediaId"]).is_some(), 400, INVALID)?;
                    cmd["type"] = b["type"].clone();
                    cmd["mediaId"] = b["mediaId"].clone();
                    if !b["position"].is_null() {
                        require(seconds(&b["position"]), 400, INVALID)?;
                        cmd["position"] = b["position"].clone();
                    }
                } else {
                    let state = &r.state;
                    require(
                        !state.is_null()
                            && (b["type"].is_null() || b["type"] == state["type"])
                            && (b["mediaId"].is_null() || b["mediaId"] == state["id"]),
                        409,
                        "Playback changed. Choose the player again.",
                    )?;
                    cmd["type"] = state["type"].clone();
                    cmd["mediaId"] = state["id"].clone();
                    if action == "seek" {
                        let duration = state["duration"].as_f64().unwrap_or_default();
                        require(
                            seconds(&b["position"])
                                && (duration == 0. || b["position"].as_f64().unwrap() <= duration),
                            400,
                            INVALID,
                        )?;
                        cmd["position"] = b["position"].clone();
                    }
                }
                if self.tickets.len() >= 512 {
                    let index = self
                        .tickets
                        .values()
                        .position(|q| q.status != "pending")
                        .ok_or_else(|| Error::new(429, "Too many pending commands."))?;
                    self.tickets.shift_remove_index(index);
                }
                self.tickets.insert(
                    command_id.clone(),
                    Ticket {
                        from: session.into(),
                        to: to.clone(),
                        profile,
                        before: identity(&r.state),
                        command: cmd,
                        delivered: false,
                        status: "pending",
                        until: t + LIFETIME,
                    },
                );
                Ok(json!({"command":command_id}))
            }
            _ => Err(Error::new(404, "Unknown player action.")),
        }
    }
}

#[cfg(test)]
mod tests;
