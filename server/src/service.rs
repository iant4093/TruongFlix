//! Shared signed-in API. A host supplies storage, credentials and available
//! playback engines. Clients never select a backend action outside this table.
use crate::*;
use parking_lot::Mutex;
use protocol::{Operation, Request, Scope};

#[derive(Default)]
pub struct Sessions {
    rooms: Mutex<rooms::Rooms>,
    players: Mutex<players::Players>,
}
impl Sessions {
    pub fn revoke(&self, session: Option<&str>, profile: Option<i64>) {
        self.rooms.lock().revoke(session, profile);
        self.players.lock().revoke(session, profile);
    }
    pub fn sweep(&self) {
        self.rooms.lock().sweep();
        self.players.lock().sweep();
    }
    pub fn in_party(&self, session: &str) -> bool {
        self.rooms.lock().current(session)
    }
    pub fn disconnect_player(&self, session: &str) {
        self.players.lock().revoke(Some(session), None)
    }
    pub fn disable_receiver(&self, session: &str) {
        self.players.lock().disable(session)
    }
}
pub trait Backend {
    fn standalone(&self) -> bool;
    fn sessions(&self) -> &Sessions;
    fn session(&self) -> &str;
    fn device(&self) -> &str;
    fn rate(&self, kind: &str, max: usize, ms: i64) -> Result<()>;
    /// Returns the current allowed profile, including its opaque permissions epoch.
    fn viewer(&self, request: &Request) -> Result;
    /// Library-specific authorization must run for every member, including
    /// on a mid-session change to the title.
    fn party_label(&self, title: &Value, profile: i64) -> Option<String>;
    fn perform(&self, request: &Request, viewer: &Value) -> Result;
    fn before_players(&self, _request: &Request, _viewer: &Value) -> Result<()> {
        Ok(())
    }
    fn after_send(&self, _request: &Request, _viewer: &Value) -> Result<()> {
        Ok(())
    }
}

struct Menu<'a> {
    backend: &'a dyn Backend,
    viewer: &'a Value,
    key: Value,
}
impl Menu<'_> {
    fn call(&self, method: &str, path: &str, mut args: Value) -> Result {
        // A TV chooses a menu intent. Only registered handlers choose paths.
        check(path != "/tv" && args.is_object())?;
        args["profile"] = self.viewer["id"].clone();
        args["key"] = self.key.clone();
        if method == "GET" {
            dispatch(self.backend, Request::new(method, path, &args, &json!({}))?)
        } else {
            dispatch(self.backend, Request::new(method, path, &json!({}), &args)?)
        }
    }
}
impl tv::TvApi for Menu<'_> {
    fn profile(&self) -> i64 {
        id(&self.viewer["id"])
    }
    fn adult(&self) -> bool {
        self.viewer["maturity"] == "all"
    }
    fn admin(&self) -> bool {
        self.adult() && self.viewer["role"] == "admin"
    }
    fn standalone(&self) -> bool {
        self.backend.standalone()
    }
    fn get(&self, path: &str, query: Value) -> Result {
        self.call("GET", path, tv::string_params(query))
    }
    fn post(&self, path: &str, body: Value) -> Result {
        self.call("POST", path, body)
    }
}
fn party(h: &dyn Backend, r: &Request, p: &Value) -> Result {
    let path = r.op.path();
    if let Some((name, cap, period)) = rooms::limit(path) {
        h.rate(name, cap, period)?;
    }
    let mut input = r.input().clone();
    if r.op == Operation::JoinRoom && input["code"].is_null() {
        input["code"] = r.query["code"].clone()
    }
    let sessions = h.sessions();
    let mut rooms = sessions.rooms.lock();
    let result = rooms.request(
        h.session(),
        h.device(),
        p,
        path,
        &input,
        &|title, profile| h.party_label(title, profile),
    )?;
    if matches!(r.op, Operation::CreateRoom | Operation::JoinRoom) {
        sessions.disconnect_player(h.session());
    }
    Ok(result)
}
fn player(h: &dyn Backend, r: &Request, p: &Value) -> Result {
    let sessions = h.sessions();
    if matches!(r.op, Operation::Players | Operation::SendPlayer) {
        h.before_players(r, p)?;
    }
    // Join and create take the rooms lock before disconnecting the receiver.
    // Keep the same order through sync so a simultaneous poll cannot put it back.
    let rooms = (r.op == Operation::SyncPlayer).then(|| sessions.rooms.lock());
    let busy = rooms
        .as_ref()
        .is_some_and(|state| state.current(h.session()));
    let offline = json!({"receive":false});
    let result = sessions.players.lock().request(
        h.session(),
        h.device(),
        id(&p["id"]),
        r.op.path(),
        if busy { &offline } else { r.body },
    )?;
    drop(rooms);
    if busy && r.body["ack"].is_string() {
        return Ok(json!({"accepted":false}));
    }
    if r.op == Operation::SendPlayer {
        h.after_send(r, p)?;
    }
    Ok(result)
}
pub fn dispatch(h: &dyn Backend, request: Request) -> Result {
    use Operation::*;
    h.rate("all", 1800, 60000)?;
    let viewer = if request.access() == Scope::Session {
        Value::Null
    } else {
        h.viewer(&request)?
    };
    let action = || match request.op {
        Play => {
            playback::validate_pair(request.input())?;
            h.perform(&request, &viewer)
        }
        AdminSettings | AdminStatus | AdminScan | AdminStop | AdminMarkers => {
            admin::dispatch(h, &request, &viewer)
        }
        ProfileAccess => Ok(
            json!({"maturity":viewer["maturity"],"offlineAllowed":auth::offline_allowed(&viewer)&&viewer["video_access"].as_str().is_none_or(str::is_empty)}),
        ),
        Tv => {
            h.rate("tv-menu", 90, 60_000)?;
            let api = Menu {
                backend: h,
                viewer: &viewer,
                key: request.selector()["key"].clone(),
            };
            tv::menu(&api, &request.body["intent"])
        }
        CreateRoom | JoinRoom | LeaveRoom | PollRoom | ReportRoom | Rooms => {
            party(h, &request, &viewer)
        }
        SyncPlayer | Players | SendPlayer | PlayerResult => player(h, &request, &viewer),
        _ => h.perform(&request, &viewer),
    };
    let value = action()?;
    // Browsing metadata or starting an encoder may overlap an administrator
    // changing the viewer's access. Do not publish a stale response.
    if request.access() == Scope::Viewer {
        let check = h.viewer(&request).and_then(|fresh| {
            require(
                fresh["id"] == viewer["id"] && fresh["epoch"] == viewer["epoch"],
                403,
                auth::LOCKED,
            )
        });
        if let Err(e) = check {
            if matches!(request.op, CreateRoom | JoinRoom | SyncPlayer) {
                h.sessions().revoke(Some(h.session()), None);
            }
            return Err(e);
        }
    }
    #[cfg(feature = "test-fixture")]
    models::verify(request.op.path(), &value)?;
    Ok(value)
}
