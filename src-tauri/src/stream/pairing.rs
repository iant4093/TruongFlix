//! The code is shown to the owner. Only the requesting screen has the separate
//! random secret needed to redeem it. Neither is stored on disk.
use super::*;
use serde_json::json;

const LIFE: Duration = Duration::from_secs(120);
const LIMIT: usize = 32;

struct Link {
    code: String,
    device: String,
    client: String,
    issued: Instant,
    approved_by: Option<String>,
    grant: Option<Approval>,
}

#[derive(Deserialize)]
struct Approval {
    profile: u64,
    expires: u64,
}
impl Approval {
    fn valid(&self) -> bool {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        self.profile > 0 && now < u128::from(self.expires)
    }
}

#[derive(Default)]
pub(super) struct Pairing {
    links: HashMap<String, Link>,
    attempts: Vec<(Instant, String)>,
}

impl Pairing {
    fn cleanup(&mut self, now: Instant) {
        self.links
            .retain(|_, link| now.saturating_duration_since(link.issued) < LIFE);
        self.attempts
            .retain(|(t, _)| now.saturating_duration_since(*t) < Duration::from_secs(60));
    }

    fn start(&mut self, device: &str, client: &str, now: Instant, permanent: &str) -> (u16, Value) {
        self.cleanup(now);
        if self.links.len() >= LIMIT
            || self.attempts.len() >= LIMIT * 2
            || self.attempts.iter().filter(|(_, k)| k == client).count() >= 6
        {
            return (
                429,
                json!({"error":"Too many link requests. Try again in a minute."}),
            );
        }
        self.attempts.push((now, client.to_owned()));
        let code = loop {
            let mut bytes = [0; 4];
            getrandom::getrandom(&mut bytes).expect("OS randomness");
            let value = (100000 + u32::from_le_bytes(bytes) % 900000).to_string();
            if value != permanent && !self.links.values().any(|link| link.code == value) {
                break value;
            }
        };
        let secret = random_token();
        self.links.insert(
            secret.clone(),
            Link {
                code: code.clone(),
                device: device.to_owned(),
                client: client.to_owned(),
                issued: now,
                approved_by: None,
                grant: None,
            },
        );
        (
            200,
            json!({"code":code,"secret":secret,"expiresIn":LIFE.as_secs()}),
        )
    }

    pub(super) fn revoke_profile(&mut self, profile: u64) {
        self.links
            .retain(|_, link| !link.grant.as_ref().is_some_and(|a| a.profile == profile));
    }

    pub(super) fn invalidate(&mut self, ended: &[String]) {
        self.links.retain(|_, link| {
            !link
                .approved_by
                .as_ref()
                .is_some_and(|id| ended.contains(id))
        });
    }

    fn confirm(
        &mut self,
        code: &str,
        approver: &str,
        approve: bool,
        now: Instant,
        grant: Option<Approval>,
    ) -> (u16, Value) {
        self.cleanup(now);
        let Some(link) = self
            .links
            .values_mut()
            .find(|link| link.code == code && link.approved_by.is_none())
        else {
            return expired();
        };
        if approve {
            if approver != "local" && !grant.as_ref().is_some_and(Approval::valid) {
                return expired();
            }
            link.grant = grant;
            link.approved_by = Some(approver.to_owned());
            (200, json!({"ok":true}))
        } else {
            (200, json!({"device":link.device}))
        }
    }
}

fn expired() -> (u16, Value) {
    (
        410,
        json!({"error":"This code has expired or was already used. Request another code."}),
    )
}

pub(super) fn field(req: &Request, field: &str) -> String {
    serde_json::from_slice::<Value>(&req.body)
        .ok()
        .and_then(|v| v[field].as_str().map(str::to_owned))
        .unwrap_or_default()
}

impl Inner {
    pub(super) fn issue(
        &mut self,
        device: String,
        ip: IpAddr,
        label: &str,
    ) -> (String, Vec<String>) {
        let installation = truongflix_server::protocol::tv_installation(&device, label);
        let mut evicted = if installation.is_some() {
            self.end_sessions(|s| s.installation != installation || s.device != device)
        } else {
            Vec::new()
        };
        if self.web_sessions.len() >= MAX_SESSIONS {
            if let Some(oldest) = self
                .web_sessions
                .iter()
                .min_by_key(|(_, w)| w.last_used)
                .map(|(t, _)| t.clone())
            {
                if let Some(w) = self.web_sessions.remove(&oldest) {
                    evicted.push(w.id);
                }
            }
        }
        let token = random_token();
        let now = SystemTime::now();
        let id = random_token()[..12].to_string();
        self.web_sessions.insert(
            token.clone(),
            WebSession {
                id,
                device,
                installation,
                ip,
                created: now,
                last_used: now,
            },
        );
        (token, evicted)
    }

    fn redeem(
        &mut self,
        secret: &str,
        key: &str,
        ip: IpAddr,
        cancel: bool,
        now: Instant,
        installation: &str,
    ) -> ((u16, Value), Vec<String>) {
        self.pairing.cleanup(now);
        let Some(link) = self
            .pairing
            .links
            .get(secret)
            .filter(|link| link.client == key)
        else {
            return (expired(), vec![]);
        };
        if cancel {
            self.pairing.links.remove(secret);
            return ((200, json!({"ok":true})), vec![]);
        }
        let Some(by) = &link.approved_by else {
            return ((200, json!({"pending":true})), vec![]);
        };
        if by != "local"
            && (!self.can_reply(by) || !link.grant.as_ref().is_some_and(Approval::valid))
        {
            self.pairing.links.remove(secret);
            return (expired(), vec![]);
        }
        let link = self.pairing.links.remove(secret).unwrap();
        let (token, evicted) = self.issue(link.device, ip, installation);
        ((200, json!({"token":token})), evicted)
    }
}

pub(super) fn authorize(req: &Request, session: &str, grant: &str) -> (u16, String) {
    let code = field(req, "code");
    let Ok(s) = shared() else {
        return (503, String::new());
    };
    let mut i = s.inner.lock().unwrap();
    if !i.can_reply(session) {
        return (401, SIGN_IN_REQUIRED.into());
    }
    let (status, data) = i.pairing.confirm(
        &code,
        session,
        req.path == "/api/pair/approve",
        Instant::now(),
        serde_json::from_str(grant).ok(),
    );
    (status, data.to_string())
}

pub(super) async fn public(
    conn: &mut TcpStream,
    req: &Request,
    ip: IpAddr,
    key: &str,
) -> std::io::Result<()> {
    let s = shared().map_err(std::io::Error::other)?;
    let device = remote_guard::describe_device(
        req.headers
            .get("user-agent")
            .map(String::as_str)
            .unwrap_or_default(),
    );
    let now = Instant::now();
    let ((status, data), ended) = {
        let mut inner = s.inner.lock().unwrap();
        if !inner.web_enabled
            || req.method != "POST"
            || !req.headers.get("content-type").is_some_and(|h| {
                h.split(';')
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
        {
            ((403, json!({"error":"Use a JSON link request."})), vec![])
        } else if inner.login.check(key, now) != LoginCheck::Allowed {
            ((429, json!({"error":"Device sign-in is paused."})), vec![])
        } else if req.path == "/api/pair/start" {
            let permanent = inner.access_code.clone();
            (inner.pairing.start(&device, key, now, &permanent), vec![])
        } else {
            inner.redeem(
                &field(req, "secret"),
                key,
                ip,
                req.path == "/api/pair/cancel",
                now,
                &field(req, "installation"),
            )
        }
    };
    announce_ended(&s.app, ended);
    if data.get("token").is_some() {
        security_event(&s.app, "signin", &device, ip);
    }
    respond_json(conn, status, &data.to_string()).await
}

pub(super) fn local(code: &str, approve: bool) -> Result<Value, String> {
    let s = shared()?;
    let mut inner = s.inner.lock().unwrap();
    if !inner.web_enabled || inner.login.paused() {
        return Err("Browser sign-in is paused.".into());
    }
    let (status, result) = inner
        .pairing
        .confirm(code, "local", approve, Instant::now(), None);
    if status == 200 {
        Ok(result)
    } else {
        Err("Check the temporary code and try again.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_same_tv_installation_is_replaced_on_sign_in() {
        let mut i = Inner::default();
        let ip = "192.168.0.3".parse().unwrap();
        let label = "a".repeat(32);
        let (first, _) = i.issue("Fire TV".into(), ip, &label);
        let id = i.web_sessions[&first].id.clone();
        let (second, _) = i.issue("Fire TV".into(), ip, &"b".repeat(32));
        let (_, ended) = i.issue("Fire TV".into(), ip, &label);
        assert_eq!(ended, [id]);
        assert!(!i.web_sessions.contains_key(&first));
        assert!(i.web_sessions.contains_key(&second));
        assert_eq!(i.web_sessions.len(), 2);
        for _ in 0..2 {
            let (_, ended) = i.issue("Android TV".into(), ip, "invalid");
            assert!(ended.is_empty());
        }
    }

    #[test]
    fn temporary_codes_require_owner_approval_and_a_separate_single_use_secret() {
        let mut i = Inner {
            web_enabled: true,
            ..Default::default()
        };
        let ip = "192.168.0.2".parse().unwrap();
        let (token, _) = i.issue("Phone".into(), ip, "");
        let owner = i.web_sessions[&token].id.clone();
        let t = Instant::now();
        let (_, data) = i.pairing.start("TV", "a", t, "981201");
        let code = data["code"].as_str().unwrap();
        let secret = data["secret"].as_str().unwrap();
        assert_eq!(i.redeem(code, "a", ip, false, t, "").0 .0, 410);
        assert_eq!(
            i.redeem(secret, "a", ip, false, t, "").0 .1,
            json!({"pending":true})
        );
        assert_eq!(
            i.pairing.confirm(code, &owner, false, t, None).1,
            json!({"device":"TV"})
        );
        assert_eq!(
            i.pairing
                .confirm(
                    code,
                    &owner,
                    true,
                    t,
                    Some(Approval {
                        profile: 1,
                        expires: u64::MAX
                    })
                )
                .0,
            200
        );
        assert_eq!(
            i.pairing
                .confirm(
                    code,
                    &owner,
                    true,
                    t,
                    Some(Approval {
                        profile: 1,
                        expires: u64::MAX
                    })
                )
                .0,
            410
        );
        assert_eq!(i.redeem(secret, "b", ip, false, t, "").0 .0, 410);
        let grant = i.redeem(secret, "a", ip, false, t, "").0 .1;
        assert_eq!(
            i.web_sessions[grant["token"].as_str().unwrap()].device,
            "TV"
        );
        assert_eq!(i.redeem(secret, "a", ip, false, t, "").0 .0, 410);
    }
    #[test]
    fn owner_link_ends_on_profile_change_or_expired_unlock() {
        let mut i = Inner::default();
        let now = Instant::now();
        let (_, data) = i.pairing.start("TV", "a", now, "981201");
        let code = data["code"].as_str().unwrap();
        assert_eq!(
            i.pairing
                .confirm(
                    code,
                    "owner",
                    true,
                    now,
                    Some(Approval {
                        profile: 2,
                        expires: 1
                    })
                )
                .0,
            410
        );
        assert_eq!(
            i.pairing
                .confirm(
                    code,
                    "owner",
                    true,
                    now,
                    Some(Approval {
                        profile: 2,
                        expires: u64::MAX
                    })
                )
                .0,
            200
        );
        i.pairing.revoke_profile(1);
        assert_eq!(i.pairing.links.len(), 1);
        i.pairing.revoke_profile(2);
        assert!(i.pairing.links.is_empty());
    }
    #[test]
    fn expiry_cancellation_and_signout_invalidate_pending_links() {
        let mut i = Inner::default();
        let ip = "127.0.0.1".parse().unwrap();
        let t = Instant::now();
        for mode in 0..3 {
            let (_, data) = i.pairing.start("TV", "a", t, "981201");
            let code = data["code"].as_str().unwrap();
            let secret = data["secret"].as_str().unwrap();
            if mode == 0 {
                assert_eq!(i.redeem(secret, "a", ip, true, t, "").0 .0, 200);
            }
            if mode == 1 {
                i.pairing.confirm(
                    code,
                    "owner",
                    true,
                    t,
                    Some(Approval {
                        profile: 1,
                        expires: u64::MAX,
                    }),
                );
                i.pairing.invalidate(&["owner".into()]);
            }
            let now = if mode == 2 { t + LIFE } else { t };
            assert_eq!(i.redeem(secret, "a", ip, false, now, "").0 .0, 410);
        }
        for _ in 0..6 {
            i.pairing.start("TV", "a", t + LIFE, "981201");
        }
        assert_eq!(i.pairing.start("TV", "a", t + LIFE, "981201").0, 429);
    }
}
