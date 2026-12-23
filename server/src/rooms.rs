//! One watch-party clock per room. Members fetch their own authorized streams.
//! All state transitions, including title and profile checks, are synchronous
//! under the host's room lock so stale joins cannot race a title change.
use crate::*;
use indexmap::IndexMap;
use rand::Rng;
use std::collections::VecDeque;

#[cfg(test)]
mod tests;

pub const STALE_MS: i64 = 30000;
pub const MAX_HOLD_MS: i64 = 20000;
const MAX_ROOMS: usize = 16;
const MAX_MEMBERS: usize = 10;
const ENDED: &str = "You’re not in this watch party any more";
const OTHER_TAB: &str = "Another tab joined Watch Together.";
const DENIED: &str = "Your profile can’t watch this title";
const CHARS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

#[derive(Default)]
pub struct Rooms {
    rooms: IndexMap<String, Room>,
    serial: i64,
}
struct Member {
    name: String,
    device: String,
    profile: i64,
    membership: i64,
    seen: i64,
    buffering: Option<i64>,
}
impl Member {
    fn label(&self) -> String {
        if self.device.is_empty() {
            return self.name.clone();
        }
        format!("{} · {}", self.name, self.device)
    }
}
struct Room {
    code: String,
    title: Value,
    label: String,
    playing: bool,
    held: bool,
    position: f64,
    at: i64,
    rate: f64,
    wait: bool,
    members: IndexMap<String, Member>,
    events: VecDeque<Value>,
    sequence: i64,
}
fn position(value: Option<f64>) -> f64 {
    value.unwrap_or_default().clamp(0., 9_007_199_254_740_991.)
}
fn clock(time: f64) -> String {
    let n = time.floor() as u64;
    let (h, m, s) = (n / 3600, n / 60 % 60, n % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}
fn title(body: &Value) -> Value {
    json!({"type":if body["type"]=="episode"{"episode"}else{"movie"},"id":id(&body["id"])})
}
fn session_id(s: &str) -> String {
    if s == "desktop" {
        return s.into();
    }
    format!("b:{}", digest(format!("party:{s}")))
}
fn number(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.parse().ok())
        .filter(|n| n.is_finite())
}
impl Room {
    fn time(&self, t: i64) -> f64 {
        let elapsed = if self.playing && !self.held {
            (t - self.at) as f64 / 1000. * self.rate
        } else {
            0.
        };
        (self.position + elapsed).max(0.)
    }
    fn anchor(&mut self, t: i64) {
        self.position = self.time(t);
        self.at = t;
    }
    fn event(&mut self, t: i64, kind: &str, member: &str, text: String) {
        self.sequence += 1;
        if self.events.len() >= 40 {
            self.events.pop_front();
        }
        self.events
            .push_back(json!({"seq":self.sequence,"kind":kind,"member":member,"text":text,"at":t}));
    }
    fn update_hold(&mut self, t: i64) {
        let waiting = self
            .members
            .iter()
            .find(|(_, m)| m.buffering.is_some_and(|at| t - at < MAX_HOLD_MS))
            .map(|(key, m)| (key.clone(), m.name.clone()));
        let held = self.wait && self.playing && waiting.is_some();
        if self.held == held {
            return;
        }
        self.anchor(t);
        self.held = held;
        if let Some((key, name)) = waiting.filter(|_| held) {
            self.event(t, "buffering", &key, format!("Waiting for {name}"));
        }
    }
    fn remove(&mut self, key: &str, reason: &str, t: i64) {
        if let Some(m) = self.members.shift_remove(key) {
            if !self.members.is_empty() {
                self.event(t, "leave", key, format!("{} {reason}", m.label()));
                self.update_hold(t);
            }
        }
    }
    fn view(&self, key: &str, since: i64, t: i64) -> Value {
        let members:Vec<_>=self.members.iter().enumerate().map(|(i,(k,m))|json!({
            "id":k,"name":m.name,"device":m.device,"kind":if k=="desktop"{"desktop"}else{"browser"},
            "buffering":m.buffering.is_some(),"host":i==0,"you":key==k
        })).collect();
        let events: Vec<_> = self
            .events
            .iter()
            .filter(|e| id(&e["seq"]) > since)
            .collect();
        json!({"code":self.code,"membership":self.members[key].membership,"title":self.title,"label":self.label,
            "playing":self.playing,"held":self.held,"position":self.time(t),"rate":self.rate,"serverTime":t,
            "waitForAll":self.wait,"members":members,"events":events,"seq":self.sequence})
    }
    fn report(
        &mut self,
        key: &str,
        b: &Value,
        profile: i64,
        t: i64,
        lookup: &dyn Fn(&Value, i64) -> Option<String>,
    ) -> Result<()> {
        let name = self.members[key].name.clone();
        let at = number(&b["position"]);
        let action = b["action"].as_str().unwrap_or_default();
        match action {
            "play" | "pause" => {
                self.anchor(t);
                if at.is_some() {
                    self.position = position(at)
                }
                let playing = action == "play";
                if playing != self.playing {
                    self.playing = playing;
                    self.event(
                        t,
                        action,
                        key,
                        format!("{name} {}", if playing { "resumed" } else { "paused" }),
                    );
                }
                if playing {
                    self.members[key].buffering = None;
                }
                self.held = false;
                self.update_hold(t);
            }
            "seek" => {
                require(at.is_some(), 400, "Missing position")?;
                self.anchor(t);
                self.position = position(at);
                self.event(
                    t,
                    "seek",
                    key,
                    format!("{name} jumped to {}", clock(self.position)),
                );
            }
            "rate" => {
                let rate = number(&b["rate"]).ok_or_else(|| Error::bad("Missing speed"))?;
                self.anchor(t);
                self.rate = rate.clamp(0.25, 4.);
                self.event(
                    t,
                    "rate",
                    key,
                    format!("{name} set the speed to {}×", self.rate),
                );
            }
            "wait" => {
                self.anchor(t);
                self.wait = b["on"] == true;
                self.event(
                    t,
                    "wait",
                    key,
                    format!(
                        "{name} turned {} “wait for everyone”",
                        if self.wait { "on" } else { "off" }
                    ),
                );
                self.update_hold(t);
            }
            "title" => {
                require(profile == self.members[key].profile, 403, DENIED)?;
                let new = title(b);
                let label = lookup(&new, profile).ok_or_else(|| Error::new(403, DENIED))?;
                let denied: Vec<_> = self
                    .members
                    .iter()
                    .filter(|(k, m)| k.as_str() != key && lookup(&new, m.profile).is_none())
                    .map(|(k, _)| k.clone())
                    .collect();
                for other in denied {
                    self.remove(&other, "can’t watch this title", t)
                }
                self.title = new;
                self.label = label;
                self.position = position(at);
                self.at = t;
                self.held = false;
                self.event(t, "title", key, format!("{name} started {}", self.label));
                for (k, m) in &mut self.members {
                    if k != key {
                        m.buffering = Some(t)
                    }
                }
                self.update_hold(t);
            }
            _ => return Err(Error::bad("Unknown action")),
        }
        Ok(())
    }
}
impl Rooms {
    fn code(&self) -> String {
        loop {
            let mut rng = rand::thread_rng();
            let code: String = (0..6)
                .map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char)
                .collect();
            if !self.rooms.contains_key(&code) {
                return code;
            }
        }
    }
    fn find(&self, key: &str) -> Option<&Room> {
        self.rooms.values().find(|r| r.members.contains_key(key))
    }
    pub fn current(&self, session: &str) -> bool {
        self.find(&session_id(session)).is_some()
    }
    fn remove(&mut self, key: &str, t: i64) {
        if let Some(room) = self
            .rooms
            .values_mut()
            .find(|r| r.members.contains_key(key))
        {
            room.remove(key, "left", t);
            if room.members.is_empty() {
                let code = room.code.clone();
                self.rooms.shift_remove(&code);
            }
        }
    }
    fn purge(&mut self, t: i64, reason: &str, filter: impl Fn(&str, &Member) -> bool) {
        self.rooms.retain(|_, room| {
            let keys: Vec<_> = room
                .members
                .iter()
                .filter(|(k, m)| filter(k, m))
                .map(|(k, _)| k.clone())
                .collect();
            for key in keys {
                room.remove(&key, reason, t)
            }
            room.update_hold(t);
            !room.members.is_empty()
        });
    }
    pub fn revoke(&mut self, session: Option<&str>, profile: Option<i64>) {
        if let Some(s) = session {
            self.remove(&session_id(s), now());
        }
        if let Some(p) = profile {
            self.purge(now(), "left", |_, m| p == m.profile)
        }
    }
    pub fn sweep(&mut self) {
        self.sweep_at(now())
    }
    fn sweep_at(&mut self, t: i64) {
        self.purge(t, "dropped out", |_, m| t - m.seen > STALE_MS)
    }
    pub fn request(
        &mut self,
        session: &str,
        device: &str,
        p: &Value,
        path: &str,
        body: &Value,
        lookup: &dyn Fn(&Value, i64) -> Option<String>,
    ) -> Result {
        self.request_at(session, device, p, path, body, lookup, now())
    }
    #[allow(clippy::too_many_arguments)]
    fn request_at(
        &mut self,
        session: &str,
        device: &str,
        p: &Value,
        path: &str,
        b: &Value,
        lookup: &dyn Fn(&Value, i64) -> Option<String>,
        t: i64,
    ) -> Result {
        self.sweep_at(t);
        let key = session_id(session);
        let profile = id(&p["id"]);
        let code = b["code"].as_str().unwrap_or_default().trim().to_uppercase();
        let member_no = if b["membership"].is_null() {
            None
        } else {
            Some(id(&b["membership"]))
        };
        if path == "/together/leave" {
            if let Some(room) = self.find(&key) {
                if (code == room.code || (session == "desktop" && code.is_empty()))
                    && member_no.is_none_or(|n| room.members[&key].membership == n)
                {
                    self.remove(&key, t)
                }
            }
            return Ok(json!({"ok":true}));
        }
        if path == "/together/rooms" {
            let mut list = Vec::new();
            for r in self.rooms.values() {
                if lookup(&r.title, profile).is_some() {
                    let names: Vec<_> = r.members.values().map(Member::label).collect();
                    list.push(
                        json!({"code":r.code,"label":r.label,"title":r.title,"members":names}),
                    );
                }
            }
            return Ok(Value::Array(list));
        }
        if matches!(path, "/together/create" | "/together/join") {
            let create = path == "/together/create";
            self.serial += 1;
            let member = Member {
                name: p["name"].as_str().unwrap_or_default().to_owned(),
                device: device.to_owned(),
                profile,
                membership: self.serial,
                seen: t,
                buffering: (!create).then_some(t),
            };
            let name = member.label();
            if create {
                let title = title(b);
                let label = lookup(&title, profile).ok_or_else(|| Error::new(403, DENIED))?;
                self.remove(&key, t);
                require(
                    self.rooms.len() < MAX_ROOMS,
                    429,
                    "Too many watch parties are open right now",
                )?;
                let code = self.code();
                let mut room = Room {
                    code: code.clone(),
                    title,
                    label,
                    playing: b["playing"] != false,
                    held: false,
                    position: position(number(&b["position"])),
                    at: t,
                    rate: number(&b["rate"]).unwrap_or(1.).clamp(0.25, 4.),
                    wait: true,
                    members: IndexMap::from([(key.clone(), member)]),
                    events: VecDeque::new(),
                    sequence: 0,
                };
                room.event(t, "join", &key, format!("{name} started a watch party"));
                let view = room.view(&key, room.sequence, t);
                self.rooms.insert(code, room);
                return Ok(view);
            }
            let room = self
                .rooms
                .get(&code)
                .ok_or_else(|| Error::new(404, "No watch party with that code"))?;
            require(
                b["resume"] != true || self.find(&key).is_none(),
                409,
                OTHER_TAB,
            )?;
            require(
                lookup(&room.title, profile).is_some(),
                403,
                "Your profile can’t watch what this party is watching",
            )?;
            let already = room.members.contains_key(&key);
            if !already {
                require(
                    room.members.len() < MAX_MEMBERS,
                    429,
                    "This watch party is full",
                )?;
                self.remove(&key, t);
            }
            let room = &mut self.rooms[&code];
            room.members.insert(key.clone(), member);
            if !already {
                room.event(t, "join", &key, format!("{name} joined"))
            }
            room.update_hold(t);
            return Ok(room.view(&key, room.sequence, t));
        }
        require(
            matches!(path, "/together/poll" | "/together/report"),
            404,
            "Unknown party request.",
        )?;
        let room = self
            .rooms
            .values_mut()
            .find(|r| r.members.contains_key(&key))
            .ok_or_else(|| Error::new(404, ENDED))?;
        let member = &mut room.members[&key];
        require(
            (code.is_empty() || code == room.code)
                && member_no.is_none_or(|n| n == member.membership),
            404,
            OTHER_TAB,
        )?;
        member.seen = t;
        let since = number(&b["since"]).map_or(room.sequence, |n| n as i64);
        if path == "/together/poll" {
            let buffering = b["buffering"] == true;
            if buffering != member.buffering.is_some() {
                member.buffering = buffering.then_some(t);
                room.update_hold(t);
            }
        } else {
            room.report(&key, b, profile, t, lookup)?
        }
        Ok(room.view(&key, since, t))
    }
}

pub fn limit(path: &str) -> Option<(&'static str, usize, i64)> {
    match path {
        "/together/poll" => Some(("together-poll", 40, 10000)),
        "/together/report" => Some(("together-report", 30, 10000)),
        "/together/rooms" => Some(("together-rooms", 20, 10000)),
        "/together/create" | "/together/join" => Some(("together-join", 10, 60000)),
        _ => None,
    }
}
