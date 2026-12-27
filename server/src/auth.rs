use crate::*;
use hmac::{Hmac, Mac};
use rand::Rng;
use std::collections::{BTreeMap, HashMap, VecDeque};
use subtle::ConstantTimeEq;

const DAY: i64 = 86_400_000;
pub const LOCKED: &str = "This profile is locked";
const COLORS: [&str; 6] = [
    "#E50914", "#2E86DE", "#F5B70A", "#1ABC9C", "#8E44AD", "#E67E22",
];
const EXPIRED: &str = "Pairing expired. Request a new code.";
const WAIT: &str = "Please wait a moment and try again.";
fn digits(text: &str, n: usize) -> bool {
    text.len() == n && text.bytes().all(|b| b.is_ascii_digit())
}
fn sign(secret: &str, value: &str) -> String {
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC key");
    mac.update(value.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}
fn protect(pin: &str, salt: &str) -> Result<String> {
    if pin.is_empty() {
        return Ok(String::new());
    }
    // Must match the original scryptSync(pin, salt, 32) records exactly.
    let params = scrypt::Params::new(14, 8, 1).map_err(|_| Error::status(500))?;
    let mut key = [0u8; 32];
    scrypt::scrypt(pin.as_bytes(), salt.as_bytes(), &params, &mut key)
        .map_err(|_| Error::status(500))?;
    Ok(format!("{salt}:{}", hex::encode(key)))
}
pub(crate) fn imported_pin(pin: &str) -> Result<String> {
    if pin.is_empty() || digits(pin, 4) {
        return protect(pin, &random());
    }
    require(pin.len() < 512 && desktop::access::pin_fields(pin).is_some(), 400,
        "The backup contains an unsupported profile PIN. Reset that PIN in the desktop app and export again.")?;
    Ok(pin.to_owned())
}
fn matches(pin: &Value, encoded: &str) -> bool {
    let Some(pin) = pin.as_str().filter(|s| digits(s, 4)) else {
        return false;
    };
    if encoded.starts_with("pbkdf2$") {
        return desktop::access::matches(encoded, pin);
    }
    let Some((salt, _)) = encoded.split_once(':') else {
        return false;
    };
    protect(pin, salt).is_ok_and(|v| bool::from(v.as_bytes().ct_eq(encoded.as_bytes())))
}
fn has_pin(p: &Value) -> bool {
    p["pin"].as_str().is_some_and(|s| !s.is_empty())
}
pub fn offline_allowed(p: &Value) -> bool {
    !has_pin(p)
        && p["folders"].is_null()
        && id(&p["daily_limit"]) == 0
        && p["bedtime"].as_str().unwrap_or("").is_empty()
}
pub fn device_name(ua: &str) -> &'static str {
    let a = ua.to_ascii_lowercase();
    if a.contains("roku") {
        "Roku"
    } else if a.contains("vegatv/") {
        "Fire TV · Vega OS"
    } else if a.contains("fire tv")
        || a.split(|c: char| !c.is_ascii_alphanumeric())
            .any(|s| s.starts_with("aft") && s.len() > 3)
    {
        "Fire TV"
    } else if a.contains("truongflixtv/") || a.contains("android tv") {
        "Android TV"
    } else if a.contains("android") {
        "Android"
    } else if a.contains("iphone") || a.contains("ipad") {
        "iOS"
    } else if a.contains("windows") {
        "Windows"
    } else if a.contains("macintosh") {
        "Mac"
    } else if a.contains("linux") {
        "Linux"
    } else {
        "Browser"
    }
}
#[derive(Default)]
struct Limit {
    count: usize,
    until: i64,
}
struct Grant {
    profile: i64,
    epoch: String,
    manage: bool,
    expires: i64,
}
struct Device {
    key: String,
    installation: Option<String>,
    device: String,
    expires: i64,
    seen: i64,
    grants: VecDeque<(String, Grant)>,
    limits: HashMap<String, Limit>,
}
impl Device {
    fn value(&self, session: &str, pairing: &str) -> Value {
        json!({"device":self.device,"installation":self.installation,"session":session,"expires":self.expires,"lastSeenMs":self.seen,"pairing":pairing})
    }
}
struct Approval {
    session: String,
    profile: i64,
    epoch: String,
    key: Option<String>,
}
struct Pair {
    code: String,
    device: String,
    ip: String,
    expires: i64,
    approval: Option<Approval>,
}
pub(crate) struct Authority {
    pub profiles: BTreeMap<i64, Value>,
    code: String,
    secret: String,
    pairing: String,
    devices: HashMap<String, Device>,
    attempts: HashMap<String, Limit>,
    requests: HashMap<String, Pair>,
    starts: VecDeque<(String, i64)>,
}
impl Authority {
    pub fn init(db: &Store, options: &Value) -> Result<Self> {
        let code = options["code"].as_str().unwrap_or_default();
        require(digits(code, 6), 400, "Set TF_CODE to six digits.")?;
        let secret = db.identifier("key", 40)?;
        let pairing = sign(&secret, &format!("pairing/{code}"));
        let definitions = options
            .get("profiles")
            .cloned()
            .unwrap_or_else(|| json!([{"name":"Home"}]));
        let config = definitions
            .as_array()
            .filter(|v| !v.is_empty() && v.len() < 1000)
            .ok_or_else(|| Error::bad("Define at least one profile in TF_PROFILES."))?;
        let eligible = |p: &Value| {
            p["folders"].is_null()
                && (p["maturity"].is_null() || p["maturity"] == "all")
                && p["role"] != "user"
        };
        let owner = config
            .iter()
            .position(|p| eligible(p) && p["role"] == "admin")
            .or_else(|| {
                config
                    .iter()
                    .position(|p| eligible(p) && !p["pin"].is_null() && p["pin"] != "")
            })
            .or_else(|| config.iter().position(eligible));
        let mut profiles = BTreeMap::new();
        for (i, d) in config.iter().enumerate() {
            let pid = i as i64 + 1;
            let name = d["name"].as_str().unwrap_or("").trim();
            let maturity = d["maturity"].as_str().unwrap_or("all");
            let pin = match &d["pin"] {
                Value::Null => String::new(),
                Value::String(s) => s.clone(),
                x => x.to_string(),
            };
            require(!name.is_empty() && matches!(maturity,"all"|"teen"|"kids") &&
                (d["folders"].is_null() || d["folders"].as_array().is_some_and(|v|v.iter().all(|entry|
                entry.as_str().is_some_and(|s|!s.is_empty()&&!s.contains(['\\','/']))))) &&
                (pin.is_empty()||digits(&pin,4)),400,"Check the profile names, maturity, folder names and four-digit PINs in TF_PROFILES.")?;
            let fingerprint = sign(&secret, &format!("profile/{d}"));
            let saved = Store::read_at(&db.conn(), "profile", pid, "")?;
            let local = if saved["configKey"] == fingerprint {
                saved
            } else {
                Value::Null
            };
            let pin = match local["pin"].as_str() {
                Some(pin) => pin.to_owned(),
                None => protect(&pin, &random())?,
            };
            let mut profile = json!({"id":pid,"name":name,"color":d["color"].as_str().unwrap_or(COLORS[i%COLORS.len()]),
                "maturity":maturity,"pin":pin,"daily_limit":id(&d["daily_limit"]),
                "bedtime":d["bedtime"].as_str().unwrap_or(""),"wake_time":d["wake_time"].as_str().unwrap_or("07:00"),
                "download_mask":d["download_mask"].as_i64().unwrap_or(7),
                "created_at":chrono::Utc::now().to_rfc3339(),"configKey":fingerprint});
            if let Some(map) = local.as_object() {
                profile.as_object_mut().unwrap().extend(map.clone());
            }
            profile["folders"] = d["folders"].clone();
            profile["role"] = json!(if Some(i) == owner { "admin" } else { "user" });
            profile["epoch"] = json!(random());
            profiles.insert(pid, profile);
        }
        for (_, mut profile) in db.try_rows("viewer", 0)? {
            profile["epoch"] = json!(random());
            profiles.insert(id(&profile["id"]), profile);
        }
        let mut devices = HashMap::new();
        for (key, value) in db.try_rows("devices", 0)? {
            let expiry = id(&value["expires"]);
            let Some(session) = value["session"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            if value["pairing"] != pairing || expiry <= now() {
                db.put("devices", 0, key, &Value::Null)?;
                continue;
            }
            devices.insert(
                session.to_owned(),
                Device {
                    key,
                    device: value["device"].as_str().unwrap_or("Browser").to_owned(),
                    installation: value["installation"].as_str().map(str::to_owned),
                    expires: expiry,
                    seen: value["lastSeenMs"].as_i64().unwrap_or(expiry - 30 * DAY),
                    grants: VecDeque::new(),
                    limits: HashMap::new(),
                },
            );
        }
        Ok(Self {
            profiles,
            code: code.into(),
            secret,
            pairing,
            devices,
            attempts: HashMap::new(),
            requests: HashMap::new(),
            starts: VecDeque::new(),
        })
    }
    fn token_key(&self, token: &str) -> String {
        sign(&self.secret, &format!("device/{}/{token}", self.code))
    }
    pub fn active(&self, session: &str) -> bool {
        self.devices.get(session).is_some_and(|d| d.expires > now())
    }
    pub fn session(&mut self, db: &Store, token: &str) -> Result<(String, String)> {
        let key = self.token_key(token);
        let at = now();
        let (session, d) = self
            .devices
            .iter_mut()
            .find(|(_, d)| d.key == key && d.expires > at)
            .ok_or_else(|| Error::new(401, "Sign in again."))?;
        if at - d.seen >= 300_000 {
            d.seen = at;
            d.expires = at + 30 * DAY;
            db.put("devices", 0, key, &d.value(session, &self.pairing))?;
        }
        Ok((session.to_owned(), d.device.clone()))
    }
    fn remove(&mut self, db: &Store, session: &str) -> Result<()> {
        if let Some(d) = self.devices.get(session) {
            db.put("devices", 0, &d.key, &Value::Null)?;
            self.devices.remove(session);
            self.requests
                .retain(|_, r| r.approval.as_ref().is_none_or(|a| a.session != session));
        }
        Ok(())
    }
    pub fn sweep(&mut self, db: &Store) -> Vec<String> {
        let at = now();
        let mut out = vec![];
        for (session, d) in &mut self.devices {
            d.grants.retain(|(_, g)| g.expires > at);
            if d.expires <= at {
                out.push(session.clone());
            }
        }
        for s in &out {
            let _ = self.remove(db, s);
        }
        self.starts.retain(|(_, until)| *until > at);
        self.attempts.retain(|_, gate| gate.until > at);
        self.requests.retain(|_, r| {
            r.expires > at
                && r.approval.as_ref().is_none_or(|a| {
                    self.profiles
                        .get(&a.profile)
                        .is_some_and(|p| p["epoch"] == a.epoch)
                        && self.devices.get(&a.session).is_some_and(|d| {
                            a.key
                                .as_ref()
                                .is_none_or(|key| d.grants.iter().any(|(k, _)| k == key))
                        })
                })
        });
        out
    }
    pub fn rate(&mut self, session: &str, kind: &str, max: usize, ms: i64) -> Result<()> {
        let device = self
            .devices
            .get_mut(session)
            .ok_or_else(|| Error::status(401))?;
        let limit = device.limits.entry(kind.to_owned()).or_default();
        let at = now();
        if limit.until <= at {
            *limit = Limit {
                count: 0,
                until: at + ms,
            }
        }
        limit.count += 1;
        require(limit.count <= max, 429, WAIT)
    }
    pub fn authorize(&self, session: &str, q: &Value, manage: bool) -> Result<Value> {
        require(self.active(session), 401, "Sign in again.")?;
        let pid = id(&q["profile"]);
        let profile = self
            .profiles
            .get(&pid)
            .ok_or_else(|| Error::new(403, "Unknown profile"))?;
        if has_pin(profile) || manage {
            let provided = q["key"].as_str().unwrap_or("");
            require(
                self.devices[session].grants.iter().any(|(k, g)| {
                    k == provided
                        && g.profile == pid
                        && profile["epoch"] == g.epoch
                        && g.manage == manage
                        && g.expires > now()
                }),
                403,
                LOCKED,
            )?;
        }
        Ok(profile.clone())
    }
    fn attempts(&self, ip: &str) -> Result<()> {
        require(
            !self
                .attempts
                .get(ip)
                .is_some_and(|l| l.until > now() && l.count >= 8),
            429,
            "Try again in a minute.",
        )
    }
    fn issue(
        &mut self,
        db: &Store,
        device: String,
        body: &Value,
        removed: &mut Vec<String>,
    ) -> Result<Value> {
        let installation = crate::protocol::tv_installation(
            &device,
            body["installation"].as_str().unwrap_or_default(),
        );
        if installation.is_some() {
            let old = self
                .devices
                .iter()
                .find(|(_, d)| d.device == device && d.installation == installation)
                .map(|(session, _)| session.clone());
            if let Some(session) = old {
                self.remove(db, &session)?;
                removed.push(session);
            }
        }
        if self.devices.len() >= 32 {
            let oldest = self
                .devices
                .iter()
                .min_by_key(|(_, d)| d.expires)
                .unwrap()
                .0
                .clone();
            self.remove(db, &oldest)?;
            removed.push(oldest);
        }
        let token = random();
        let key = self.token_key(&token);
        let session = random();
        let at = now();
        let d = Device {
            key,
            installation,
            device,
            expires: at + 30 * DAY,
            seen: at,
            grants: Default::default(),
            limits: Default::default(),
        };
        db.put("devices", 0, &d.key, &d.value(&session, &self.pairing))?;
        self.devices.insert(session, d);
        Ok(json!({"token":token}))
    }
    fn device(
        &mut self,
        db: &Store,
        path: &str,
        ip: &str,
        b: &Value,
        agent: &str,
        removed: &mut Vec<String>,
    ) -> Result<Value> {
        self.attempts(ip)?;
        if path == "/login" {
            if b["code"] != self.code {
                let l = self.attempts.entry(ip.into()).or_insert(Limit {
                    count: 0,
                    until: now() + 60_000,
                });
                l.count += 1;
                return Err(Error::new(401, "Incorrect access code."));
            }
            self.attempts.remove(ip);
            return self.issue(db, device_name(agent).into(), b, removed);
        }
        if path == "/pair/start" {
            require(
                self.requests.len() < 32
                    && self.starts.len() < 64
                    && self.starts.iter().filter(|(h, _)| h == ip).count() < 6,
                429,
                "Please wait a minute before pairing another device.",
            )?;
            self.starts.push_back((ip.into(), now() + 60_000));
            let code = loop {
                let v = rand::thread_rng().gen_range(100000..1_000_000).to_string();
                if v != self.code && !self.requests.values().any(|r| r.code == v) {
                    break v;
                }
            };
            let secret = random()[..32].to_string();
            self.requests.insert(
                secret.clone(),
                Pair {
                    device: device_name(agent).into(),
                    code: code.clone(),
                    ip: ip.into(),
                    expires: now() + 120000,
                    approval: None,
                },
            );
            return Ok(json!({"secret":secret,"code":code,"expiresIn":120}));
        }
        let secret = b["secret"].as_str().unwrap_or_default();
        let r = self
            .requests
            .get(secret)
            .filter(|r| r.ip == ip)
            .ok_or_else(|| Error::new(410, EXPIRED))?;
        if path == "/pair/cancel" {
            self.requests.remove(secret);
            return Ok(json!({"ok":true}));
        }
        if r.approval.is_none() {
            return Ok(json!({"pending":true}));
        }
        let r = self.requests.remove(secret).unwrap();
        self.issue(db, r.device, b, removed)
    }
    fn approve(&mut self, session: &str, b: &Value, commit: bool) -> Result<Value> {
        let key = b["key"].as_str().unwrap_or_default();
        let grant = self
            .devices
            .get(session)
            .and_then(|d| d.grants.iter().find(|(k, _)| k == key))
            .map(|(_, g)| g);
        let p = self.authorize(session, b, grant.is_some_and(|g| g.manage))?;
        require(
            p["role"] == "admin" && p["maturity"] == "all",
            403,
            "Choose an administrator profile.",
        )?;
        let key = grant
            .filter(|g| g.profile == id(&p["id"]))
            .map(|_| key.to_owned());
        self.rate(session, "pair-approval", 12, 60000)?;
        check(digits(b["code"].as_str().unwrap_or(""), 6))?;
        let secret = self
            .requests
            .iter()
            .find(|(_, r)| b["code"] == r.code && r.approval.is_none() && r.expires > now())
            .map(|(k, _)| k.clone())
            .ok_or_else(|| Error::new(410, "Pairing code not found or expired."))?;
        self.attempts(&self.requests[&secret].ip)?;
        let req = self.requests.get_mut(&secret).unwrap();
        if !commit {
            return Ok(json!({"device":req.device}));
        }
        req.approval = Some(Approval {
            session: session.to_owned(),
            profile: id(&p["id"]),
            epoch: p["epoch"].as_str().unwrap_or_default().to_owned(),
            key,
        });
        Ok(json!({"ok":true}))
    }
    fn unlock(&mut self, db: &Store, session: &str, b: &Value) -> Result<Value> {
        self.rate(session, "unlock", 12, 60000)?;
        let pid = id(&b["profile"]);
        let p = self
            .profiles
            .get(&pid)
            .ok_or_else(|| Error::new(403, "Unknown profile"))?;
        let manage = b["manage"] == true;
        if manage {
            require(has_pin(p) && p["role"] == "admin", 403, LOCKED)?;
        }
        let at = now();
        if has_pin(p) {
            let mut gate = Store::read_at(&db.conn(), "pinAttempts", pid, "")?;
            require(
                id(&gate["until"]) <= at,
                429,
                "Too many incorrect PINs. Try again later.",
            )?;
            if !matches(&b["pin"], p["pin"].as_str().unwrap_or("")) {
                let attempts = id(&gate["attempts"]) + 1;
                gate["attempts"] = json!(attempts);
                if attempts >= 5 {
                    let strikes = id(&gate["strikes"]).max(0);
                    gate["strikes"] = json!(strikes + 1);
                    gate["attempts"] = json!(0);
                    gate["until"] = json!(at + DAY.min(900000 * 4_i64.pow(strikes.min(4) as u32)));
                }
                db.put("pinAttempts", pid, "", &gate)?;
                return Err(Error::new(403, "Incorrect PIN"));
            }
            db.put("pinAttempts", pid, "", &Value::Null)?;
        }
        let key = random();
        let device = self
            .devices
            .get_mut(session)
            .ok_or_else(|| Error::status(401))?;
        if device.grants.len() >= 32 {
            device.grants.pop_front();
        }
        device.grants.push_back((
            key.clone(),
            Grant {
                profile: pid,
                epoch: p["epoch"].as_str().unwrap_or("").into(),
                manage,
                expires: at + if manage { 300000 } else { 12 * 3600000 },
            },
        ));
        Ok(json!({"key":key}))
    }
}

pub fn login(h: &Host, path: &str, ip: &str, b: &Value, agent: &str) -> Result {
    let mut auth = h.auth.lock();
    let mut removed = auth.sweep(&h.db);
    let result = auth.device(&h.db, path, ip, b, agent, &mut removed);
    drop(auth);
    for s in removed {
        h.revoke(Some(&s), None)
    }
    result
}
pub fn logout(h: &Host, session: &str) -> Result {
    h.auth.lock().remove(&h.db, session)?;
    h.revoke(Some(session), None);
    Ok(json!({"ok":true}))
}
pub fn public_profile(p: &Value, generation: &str, configured: bool, standalone: bool) -> Value {
    use models::{Maturity, RemoteProfile};
    json!(RemoteProfile {
        id: id(&p["id"]),
        name: p["name"].as_str().unwrap_or_default().to_owned(),
        color: p["color"].as_str().unwrap_or_default().to_owned(),
        maturity: match p["maturity"].as_str() {
            Some("all") => Maturity::All,
            Some("teen") => Maturity::Teen,
            _ => Maturity::Kids,
        },
        locked: has_pin(p),
        admin: Some(p["role"] == "admin"),
        generation: Some(generation.to_owned()),
        offline_allowed: Some(
            offline_allowed(p) && p["video_access"].as_str().is_none_or(str::is_empty)
        ),
        catalog_configured: Some(configured),
        music_available: Some(true),
        players: Some(true),
        standalone: standalone.then_some(true),
        manage_devices: Some(true)
    })
}
pub fn list(h: &Host) -> Value {
    let configured = h.options["tmdbKey"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty());
    Value::Array(
        h.auth
            .lock()
            .profiles
            .values()
            .map(|p| public_profile(p, &h.db.generation, configured, true))
            .collect(),
    )
}
pub fn route(c: &Context) -> Result {
    let h = &c.h;
    let mut a = h.auth.lock();
    let q = &c.input;
    let path = c.path.as_str();
    match path {
        "/unlock" => return a.unlock(&h.db, &c.session, q),
        "/pair/inspect" | "/pair/approve" => {
            return a.approve(&c.session, q, path == "/pair/approve")
        }
        _ => (),
    }
    let p = a.authorize(&c.session, q, true)?;
    require(p["role"] == "admin" && has_pin(&p), 403, LOCKED)?;
    match path {
        "/profiles/devices" => {
            let mut devices:Vec<_>=a.devices.iter().filter(|(_,d)|d.expires>now()).map(|(session,d)|json!({
                "id":session,"device":d.device,"current":session==&c.session,"lastSeenMs":d.seen
            })).collect();
            devices.sort_by_key(|d| std::cmp::Reverse(id(&d["lastSeenMs"])));
            Ok(json!(devices))
        }
        "/profiles/revoke" => {
            let other = q["device"].as_str().unwrap_or_default();
            require(
                other != c.session && a.active(other),
                404,
                "Choose another signed-in device.",
            )?;
            a.remove(&h.db, other)?;
            drop(a);
            h.revoke(Some(other), None);
            Ok(json!({"ok":true}))
        }
        "/profiles/scan" => {
            a.rate(&c.session, "scan", 3, 60000)?;
            drop(a);
            h.scan()?;
            Ok(json!({"ok":true,"scanWarnings":h.index.warnings()}))
        }
        "/profiles/manage" => Ok(Value::Array(
            a.profiles
                .values()
                .map(|p| {
                    let mut entry = p.clone();
                    if let Some(map) = entry.as_object_mut() {
                        for k in ["folders", "epoch", "configKey"] {
                            map.remove(k);
                        }
                    }
                    entry["pin"] = json!(if has_pin(p) { "keep" } else { "" });
                    entry
                })
                .collect(),
        )),
        "/profiles/create" | "/profiles/update" => {
            a.rate(&c.session, "manage-profiles", 12, 60000)?;
            let create = path == "/profiles/create";
            let (pid, mut next) = profile_input(a.profiles.values(), create, q)?;
            if q["input"]["pin"] != "keep" {
                next["pin"] = json!(protect(
                    q["input"]["pin"].as_str().unwrap_or_default(),
                    &random()
                )?);
            }
            next["epoch"] = json!(random());
            h.db.transaction(|tx| {
                if pid > 1000 {
                    Store::put_at(tx, "viewer", 0, pid, &next)?
                } else {
                    Store::put_at(tx, "profile", pid, "", &next)?
                }
                Store::put_at(tx, "pinAttempts", pid, "", &Value::Null)
            })?;
            a.profiles.insert(pid, next);
            for d in a.devices.values_mut() {
                d.grants.retain(|(_, g)| g.profile != pid);
            }
            drop(a);
            if !create {
                h.revoke(None, Some(pid));
            }
            Ok(json!({"ok":true}))
        }
        _ => Err(Error::status(405)),
    }
}
pub fn profile_input<'a>(
    profiles: impl Iterator<Item = &'a Value>,
    create: bool,
    q: &Value,
) -> Result<(i64, Value)> {
    let all: Vec<_> = profiles.collect();
    let mut next = if create {
        require(
            q["target"].is_null() && all.len() < 6,
            409,
            "Cannot add another profile.",
        )?;
        let n = all
            .iter()
            .map(|p| id(&p["id"]))
            .max()
            .unwrap_or(0)
            .max(1000)
            + 1;
        json!({"id":n,"created_at":chrono::Utc::now().to_rfc3339()})
    } else {
        let user = all
            .iter()
            .find(|p| p["id"] == q["target"] && p["role"] == "user")
            .ok_or_else(|| Error::new(403, "Choose a viewer profile."))?;
        (**user).clone()
    };
    let input = &q["input"];
    let name = input["name"].as_str().unwrap_or_default();
    let pin = input["pin"].as_str().unwrap_or("invalid");
    let start = input["bedtime"].as_str().unwrap_or("invalid");
    let end = input["wake_time"].as_str().unwrap_or("");
    require(
        !name.trim().is_empty()
            && name.encode_utf16().count() <= 24
            && input["role"] == "user"
            && COLORS.contains(&input["color"].as_str().unwrap_or(""))
            && matches!(input["maturity"].as_str(), Some("all" | "kids" | "teen"))
            && matches!(input["download_mask"].as_i64(), Some(0..=7))
            && matches!(
                input["daily_limit"].as_i64(),
                Some(0 | 30 | 60 | 90 | 120 | 180)
            )
            && (start.is_empty()
                || regex::Regex::new("^(1[89]|2[0-3]):(00|30)$")
                    .unwrap()
                    .is_match(start))
            && regex::Regex::new("^(0[5-9]:(00|30)|10:00)$")
                .unwrap()
                .is_match(end)
            && (pin.is_empty() || digits(pin, 4) || (has_pin(&next) && pin == "keep")),
        400,
        "Check the profile details.",
    )?;
    for field in [
        "role",
        "color",
        "maturity",
        "download_mask",
        "daily_limit",
        "bedtime",
        "wake_time",
    ] {
        next[field] = input[field].clone();
    }
    next["name"] = json!(name.trim());
    Ok((id(&next["id"]), next))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_pin_is_verifiable() {
        let encoded = "legacy:83363b6cb4bcac81285d56bb59726d2fc32a1391c280fd58f46539fabae077ad";
        assert!(matches(&json!("0123"), encoded));
        assert!(!matches(&json!("0122"), encoded));
        assert!(!matches(&json!(123), encoded));
    }
    #[test]
    fn profile_input_cannot_override_grants_or_owner() {
        let old = json!({"id":4,"name":"A","role":"user","folders":["Shared"]});
        let mut body = json!({"target":4,"input":{"name":"B","color":COLORS[1],"role":"user","folders":null,"maturity":"kids","daily_limit":0,"bedtime":"","wake_time":"07:00","pin":"","download_mask":0}});
        assert_eq!(
            profile_input([&old].into_iter(), false, &body).unwrap().1["folders"],
            old["folders"]
        );
        body["input"]["role"] = json!("admin");
        assert!(profile_input([&old].into_iter(), false, &body).is_err());
    }
}
