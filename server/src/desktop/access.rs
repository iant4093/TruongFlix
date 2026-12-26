//! Desktop viewer grants use the existing PBKDF2 profile format. Never send
//! a stored PIN or the private folder list across the application bridge.
use super::*;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    io::Write,
};
use subtle::ConstantTimeEq;

const MINUTE: i64 = 60000;
const WINDOW: i64 = 15 * MINUTE;
const TRIES: usize = 5;
#[derive(Default, Debug, Serialize, Deserialize, Clone)]
#[serde(default)]
struct Lockout {
    fails: Vec<i64>,
    strikes: u32,
    until: i64,
}
fn wait(ms: i64) -> String {
    let minutes = ((ms + MINUTE - 1) / MINUTE).max(1);
    let (n, unit) = if minutes < 60 {
        (minutes, "minute")
    } else {
        ((minutes + 59) / 60, "hour")
    };
    let plural = if n == 1 { "" } else { "s" };
    format!("Too many wrong PINs. Try again in {n} {unit}{plural}.")
}

pub(crate) fn matches(stored: &str, pin: &str) -> bool {
    if pin.len() != 4 || !pin.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if stored.len() == 4 {
        return bool::from(stored.as_bytes().ct_eq(pin.as_bytes()));
    }
    let Some((iterations, salt, expected)) = pin_fields(stored) else {
        return false;
    };
    let mut result = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<sha2::Sha256>(pin.as_bytes(), &salt, iterations, &mut result);
    bool::from(result.as_slice().ct_eq(&expected))
}

pub(crate) fn pin_fields(stored: &str) -> Option<(u32, Vec<u8>, Vec<u8>)> {
    let mut pieces = stored.split('$');
    if pieces.next() != Some("pbkdf2") {
        return None;
    }
    let iterations = pieces
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|n| (1..=5_000_000).contains(n))?;
    let salt = BASE64.decode(pieces.next()?).ok()?;
    let expected = BASE64.decode(pieces.next()?).ok()?;
    (!salt.is_empty() && expected.len() == 32 && pieces.next().is_none())
        .then_some((iterations, salt, expected))
}
struct Grant {
    session: String,
    viewer: i64,
    epoch: String,
    manage: bool,
    until: i64,
}
struct Rate {
    count: usize,
    until: i64,
}
pub(super) struct Access {
    locks: BTreeMap<i64, Lockout>,
    path: PathBuf,
    grants: HashMap<String, Grant>,
    limits: HashMap<(String, String), Rate>,
}
impl Access {
    pub(super) fn open(path: PathBuf) -> Result<Self> {
        let locks = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|_| Error::new(500, "Could not read device lockouts."))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            locks,
            path,
            grants: HashMap::new(),
            limits: HashMap::new(),
        })
    }
    pub(super) fn configure(&mut self, previous: &Value) -> Result<()> {
        if !self.path.exists() {
            if let Ok(map) = serde_json::from_value::<BTreeMap<i64, Lockout>>(previous.clone()) {
                self.locks = map;
            }
            self.save()?;
        }
        Ok(())
    }
    fn save(&self) -> Result<()> {
        let parent = self.path.parent().ok_or_else(|| Error::status(500))?;
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        file.write_all(&serde_json::to_vec(&self.locks)?)?;
        file.persist(&self.path).map_err(|e| e.error)?;
        Ok(())
    }
    pub(super) fn rate(&mut self, s: &str, name: &str, max: usize, ms: i64) -> Result<()> {
        let at = now();
        self.limits.retain(|_, limit| limit.until > at);
        let limit = self
            .limits
            .entry((s.to_string(), name.to_string()))
            .or_insert(Rate {
                count: 0,
                until: at + ms,
            });
        limit.count += 1;
        require(
            limit.count <= max,
            429,
            "Too many requests. Try again shortly.",
        )
    }
    pub(super) fn revoke(&mut self, session: Option<&str>, profile: Option<i64>) {
        self.grants
            .retain(|_, g| Some(g.session.as_str()) != session && Some(g.viewer) != profile);
        self.limits.retain(|(s, _), _| Some(s.as_str()) != session);
    }
    pub(super) fn check(
        &self,
        s: &str,
        selector: &Value,
        p: &Value,
        manage: bool,
    ) -> Result<Option<i64>> {
        let pin = p["pin"].as_str().unwrap_or_default();
        if manage {
            require(
                p["role"] == "admin" && p["maturity"] == "all" && !pin.is_empty(),
                403,
                "Enter the admin PIN to manage profiles.",
            )?;
        }
        if pin.is_empty() {
            return Ok(None);
        }
        let grant = self
            .grants
            .get(selector["key"].as_str().unwrap_or_default())
            .filter(|g| {
                g.until > now()
                    && g.manage == manage
                    && g.viewer == id(&p["id"])
                    && g.session == s
                    && p["epoch"] == g.epoch
            })
            .ok_or_else(|| Error::new(403, auth::LOCKED))?;
        Ok(Some(grant.until))
    }
    fn begin(&mut self, pid: i64, t: i64) -> Result<Lockout> {
        let lock = self.locks.entry(pid).or_default();
        if lock.until > t {
            return Err(Error::new(429, wait(lock.until.saturating_sub(t))));
        }
        lock.fails.retain(|&when| t.saturating_sub(when) < WINDOW);
        lock.fails.push(t);
        if lock.fails.len() >= TRIES {
            lock.strikes = lock.strikes.saturating_add(1);
            lock.until = t + (WINDOW * 4_i64.pow((lock.strikes - 1).min(4))).min(24 * 60 * MINUTE);
            lock.fails.clear();
        }
        let copy = lock.clone();
        self.save()?;
        Ok(copy)
    }
}
impl Desktop {
    pub(super) fn unlock(&self, s: &str, input: &Value, notify: impl FnOnce(&str)) -> Result {
        let pid = id(&input["profile"]);
        let p = self.profile(pid).map_err(|e| {
            if e.status == 403 {
                Error::new(404, "Unknown profile")
            } else {
                e
            }
        })?;
        let manage = input["manage"] == true;
        let pin = p["pin"].as_str().unwrap_or_default();
        if manage {
            require(
                !pin.is_empty() && p["maturity"] == "all" && p["role"] == "admin",
                403,
                "Admin PIN required.",
            )?
        }
        let t = now();
        if !pin.is_empty() {
            // Reserve attempts before doing expensive work outside the guard.
            let previous = self.access.lock().begin(pid, t)?;
            if !matches(pin, input["pin"].as_str().unwrap_or_default()) {
                std::thread::sleep(std::time::Duration::from_millis(600));
                notify(p["name"].as_str().unwrap_or_default());
                if previous.until > t {
                    return Err(Error::new(403, wait(previous.until - t)));
                }
                let tries = TRIES - previous.fails.len();
                return Err(Error::new(
                    403,
                    format!(
                        "Wrong PIN. {tries} {} left.",
                        if tries == 1 { "try" } else { "tries" }
                    ),
                ));
            }
        }
        require(self.profile(pid)?["epoch"] == p["epoch"], 403, auth::LOCKED)?;
        let mut access = self.access.lock();
        if access.locks.remove(&pid).is_some() {
            access.save()?;
        }
        access.grants.retain(|_, g| g.until > t);
        let key = random();
        let until = t + if manage { 5 * MINUTE } else { 12 * 60 * MINUTE };
        if access.grants.values().filter(|g| g.session == s).count() >= 64 {
            let oldest = access
                .grants
                .iter()
                .filter(|(_, g)| g.session == s)
                .min_by_key(|(_, g)| g.until)
                .map(|(k, _)| k.clone());
            if let Some(old) = oldest {
                access.grants.remove(&old);
            }
        }
        access.grants.insert(
            key.clone(),
            Grant {
                session: s.to_string(),
                viewer: pid,
                epoch: p["epoch"].as_str().unwrap_or_default().to_owned(),
                manage,
                until,
            },
        );
        Ok(json!({"key":key}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_pins_and_webcrypto_profiles_use_existing_format() {
        assert!(matches("1234", "1234"));
        assert!(!matches("1234", "0000"));
        let mut derived = [0u8; 32];
        pbkdf2::pbkdf2_hmac::<sha2::Sha256>(b"0097", b"0123456789abcdef", 10, &mut derived);
        let stored = "pbkdf2$10$MDEyMzQ1Njc4OWFiY2RlZg==$".to_string() + &BASE64.encode(derived);
        assert!(matches(&stored, "0097"));
        assert!(!matches(&stored, "0098"));
        assert!(!matches(&stored.replace("$10$", "$5000001$"), "0097"));
    }
    #[test]
    fn lockouts_import_before_the_first_attempt_and_survive_a_restart() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("locks.json");
        let mut a = Access::open(path.clone())?;
        a.configure(&json!({"1":{"fails":[10,11,12,13],"strikes":0,"until":0}}))?;
        assert_eq!(a.begin(1, 20)?.until, 20 + WINDOW);
        let mut b = Access::open(path)?;
        b.configure(&json!({}))?;
        assert_eq!(b.begin(1, 21).unwrap_err().status, 429);
        for i in 0..4 {
            b.begin(1, 20 + WINDOW + i)?;
        }
        assert_eq!(b.begin(1, 24 + WINDOW)?.until, 24 + 5 * WINDOW);
        Ok(())
    }
}
