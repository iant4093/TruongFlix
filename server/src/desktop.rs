//! Desktop adapter. Reads the existing desktop database in place. This is
//! deliberately separate from opening a standalone share or indexing a second
//! copy of the user's files. Native playback, transfers, and live sources use
//! the running app via a bounded set of host operations.
use crate::*;
use parking_lot::{Mutex, RwLock};
use protocol::{Operation, Request, Scope};
use rusqlite::{
    params, types::ValueRef, Connection, OpenFlags, OptionalExtension, Params, TransactionBehavior,
};
use service::{Backend, Sessions};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;

pub(crate) mod access;
mod activity;
mod catalog;
mod library;
mod progress;

pub struct Desktop {
    db: Mutex<Connection>,
    settings: RwLock<Value>,
    access: Mutex<access::Access>,
    sessions: Sessions,
    music_pending: crate::catalog::Pending,
    epoch: String,
    shelf_revision: AtomicU64,
    art_revision: AtomicU64,
}
pub const LOCAL: &str = "desktop";

/// The app supplies only the operations that need its active shell, player,
/// source configuration or application-managed file handles.
pub trait Shell: Sync {
    fn music_request(&self, _url: &str, _seconds: u64) -> Result {
        Err(Error::status(503))
    }
    fn active(&self) -> bool;
    fn files_available(&self, _paths: Vec<String>) -> Result<Vec<bool>> {
        Err(Error::status(503))
    }
    fn invoke(&self, op: Operation, viewer: i64, method: &str, input: &Value) -> Result;
    fn wrong_pin(&self, _name: &str) {}
    fn library_changed(&self, _viewer: i64, _my_list: bool) {}
    fn activity_changed(&self, _viewer: i64) {}
}

pub(crate) fn rows(db: &Connection, sql: &str, args: impl Params) -> Result<Vec<Value>> {
    let mut stmt = db.prepare_cached(sql)?;
    let fields: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
    let mut query = stmt.query(args)?;
    let mut result = vec![];
    while let Some(row) = query.next()? {
        let mut value = json!({});
        for (i, key) in fields.iter().enumerate() {
            value[key] = match row.get_ref(i)? {
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(n) => json!(n),
                ValueRef::Text(s) => json!(String::from_utf8_lossy(s)),
                ValueRef::Null | ValueRef::Blob(_) => Value::Null,
            };
        }
        result.push(value);
    }
    Ok(result)
}

fn permits(p: &Value, file: &str) -> bool {
    let Some(raw) = p["video_access"].as_str().filter(|s| !s.is_empty()) else {
        return true;
    };
    if p["role"] == "admin" {
        return true;
    }
    let Ok(roots) = serde_json::from_str::<Vec<Value>>(raw) else {
        return false;
    };
    roots
        .iter()
        .filter_map(Value::as_str)
        .any(|root| inside(file, root))
}
fn inside(file: &str, root: &str) -> bool {
    if file.is_empty() || file.split(['/', '\\']).any(|part| part == "..") {
        return false;
    }
    let normalize = |s: &str| {
        if s.contains('\\') {
            s.replace('\\', "/").to_lowercase()
        } else {
            s.to_owned()
        }
    };
    !root.is_empty()
        && normalize(file).starts_with(&format!("{}/", normalize(root).trim_end_matches('/')))
}
fn allowed(p: &Value, path: &str, certification: &Value) -> bool {
    permits(p, path) && index::allowed(&json!({"certification":certification}), p)
}
impl Desktop {
    /// Called only after the app has opened and migrated truongflix.db.
    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        db.pragma_update(None, "foreign_keys", true)?;
        Ok(Self {
            db: Mutex::new(db),
            settings: RwLock::new(json!({})),
            access: Mutex::new(access::Access::open(
                path.with_file_name("browser-lockouts.json"),
            )?),
            sessions: Sessions::default(),
            music_pending: Default::default(),
            epoch: random(),
            shelf_revision: AtomicU64::new(0),
            art_revision: AtomicU64::new(0),
        })
    }
    pub fn configure(&self, settings: Value, previous: &Value) -> Result<()> {
        check(settings.is_object())?;
        *self.settings.write() = settings;
        self.access.lock().configure(previous)
    }
    pub fn revoke(&self, session: Option<&str>, profile: Option<i64>) {
        self.access.lock().revoke(session, profile);
        self.sessions.revoke(session, profile);
    }
    pub fn collections_changed(&self) {
        self.shelf_revision
            .fetch_add(1, std::sync::atomic::Ordering::Release);
    }
    pub fn disconnect_player(&self, receiver_only: bool) {
        if receiver_only {
            self.sessions.disable_receiver(LOCAL)
        } else {
            self.sessions.disconnect_player(LOCAL)
        }
    }
    pub fn in_party(&self) -> bool {
        self.sessions.in_party(LOCAL)
    }
    pub fn sweep(&self) {
        self.sessions.sweep()
    }
    pub fn allowed_local(op: Operation) -> bool {
        use Operation::*;
        matches!(
            op,
            Sync | SyncPlayer
                | Progress
                | PlayNext
                | Watched
                | MyList
                | MusicCatalog
                | Players
                | SendPlayer
                | PlayerResult
                | CreateRoom
                | JoinRoom
                | LeaveRoom
                | Rooms
                | PollRoom
                | ReportRoom
                | Activity
                | Wrapped
                | HideActivity
                | Library
                | Title
                | Shelves
                | ChangeShelf
                | ShelfIndex
                | ShelfQueue
        )
    }
    fn profile(&self, pid: i64) -> Result {
        let mut p = rows(&self.db.lock(), "SELECT * FROM profiles WHERE id=?", [pid])?
            .pop()
            .ok_or_else(|| Error::new(403, "Unknown profile"))?;
        let mut access = json!([self.epoch, pid]);
        for k in [
            "pin",
            "maturity",
            "daily_limit",
            "bedtime",
            "wake_time",
            "video_access",
            "role",
            "download_mask",
        ] {
            access.as_array_mut().unwrap().push(p[k].clone());
        }
        p["epoch"] = json!(digest(access.to_string()));
        Ok(p)
    }
    fn profiles(&self) -> Result {
        let db = self.db.lock();
        let generation: Option<String> = db
            .query_row(
                "SELECT generation FROM local_recovery_generation WHERE slot=1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        let generation = match generation {
            Some(value) => value,
            None => {
                db.execute("INSERT OR IGNORE INTO local_recovery_generation(slot,generation) VALUES(1,lower(hex(randomblob(16))))",[])?;
                db.query_row(
                    "SELECT generation FROM local_recovery_generation WHERE slot=1",
                    [],
                    |r| r.get(0),
                )?
            }
        };
        let configured = self.settings.read()["catalogConfigured"] == true;
        let list = rows(&db, "SELECT * FROM profiles ORDER BY id", [])?;
        Ok(Value::Array(
            list.into_iter()
                .map(|p| auth::public_profile(&p, &generation, configured, false))
                .collect(),
        ))
    }
    fn sync(&self, p: &Value, write: bool, input: &Value) -> Result {
        let pid = id(&p["id"]);
        let mut db = self.db.lock();
        let read = |db: &Connection| -> Result {
            let saved = db
                .query_row(
                    "SELECT revision,queue_revision,data FROM profile_sync WHERE profile_id=?",
                    [pid],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    },
                )
                .optional()?;
            if let Some((revision, queue, data)) = saved {
                let data: Value = serde_json::from_str(&data)?;
                Ok(json!({"revision":revision,"queueRevision":queue,"data":data}))
            } else {
                Ok(json!({"revision":"0","queueRevision":"0","data":{}}))
            }
        };
        if !write {
            if let Some(since) = input["since"].as_str() {
                let current: String = db
                    .query_row(
                        "SELECT revision FROM profile_sync WHERE profile_id=?",
                        [pid],
                        |r| r.get(0),
                    )
                    .optional()?
                    .unwrap_or_else(|| "0".into());
                if since == format!("{}.{current}", p["epoch"].as_str().unwrap_or_default()) {
                    return Ok(Value::Null);
                }
            }
            return Ok(state::snapshot(p, &read(&db)?));
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut stored = read(&tx)?;
        let result = state::apply(p, input, &mut stored)?;
        tx.execute("INSERT OR REPLACE INTO profile_sync(profile_id,revision,queue_revision,data) VALUES(?,?,?,?)",
            params![pid,stored["revision"].as_str(),stored["queueRevision"].as_str(),stored["data"].to_string()])?;
        tx.commit()?;
        Ok(result)
    }
    pub fn dispatch(
        &self,
        shell: &dyn Shell,
        session: &str,
        device: &str,
        request: Request,
    ) -> Result {
        if session == LOCAL {
            require(
                Self::allowed_local(request.op),
                403,
                "Unsupported desktop action.",
            )?
        }
        require(shell.active(), 401, "Sign in again.")?;
        let host = Running {
            core: self,
            shell,
            session,
            device,
        };
        let result = service::dispatch(&host, request)?;
        if !shell.active() {
            self.revoke(Some(session), None);
            return Err(Error::new(401, "Sign in again."));
        }
        Ok(result)
    }
}

struct Running<'a> {
    core: &'a Desktop,
    shell: &'a dyn Shell,
    session: &'a str,
    device: &'a str,
}
impl Running<'_> {
    fn player_refresh(&self, p: &Value, send: bool) -> Result<()> {
        if self.session != LOCAL {
            self.shell.invoke(
                Operation::SyncPlayer,
                id(&p["id"]),
                "POST",
                &json!({"send":send}),
            )?;
        }
        Ok(())
    }
    fn queue(&self, p: &Value, selection: &Value) -> Result {
        let request = crate::library::QueueRequest::parse(selection, 100_000)?;
        if request.keys.is_empty() {
            return Ok(json!([]));
        }
        let mut tracks = library::queue::resolve(
            &self.core.db.lock(),
            p,
            &self.core.settings.read(),
            &request,
        )?;
        request.order(&mut tracks);
        let mut available = Vec::new();
        // Network drives may be asleep. Do not hold either the library or
        // settings lock while waiting for a mount, or make every check at once.
        for chunk in tracks.chunks_mut(64) {
            require(self.shell.active(), 401, "Sign in again.")?;
            let paths = chunk
                .iter_mut()
                .map(|(_, path)| std::mem::take(path))
                .collect();
            let exists = self.shell.files_available(paths)?;
            for ((track, _), present) in chunk.iter_mut().zip(exists) {
                if present {
                    available.push(track.take());
                }
            }
            if request.first && !available.is_empty() {
                break;
            }
        }
        Ok(request.finish(available))
    }
    fn shelf(&self, r: &Request, p: &Value) -> Result {
        let home = library::home(&self.core.db.lock(), p, &self.core.settings.read())?;
        if r.op == Operation::Library && r.query["tv"] != "1" {
            return Ok(home);
        }
        let items = crate::library::array(&home["all"]);
        let index = library::technical::index(&self.core.db.lock(), p, &self.core.settings.read())?;
        let queue = |q: &Value| self.queue(p, q);
        if r.op == Operation::BrowseShelf {
            return shelves::tv_browse(items, &index, r.body, queue);
        }
        let prefs = library::preferences::read(self.core, p, &Value::Null)?;
        if r.op == Operation::ShelfCollections {
            return Ok(shelves::collection_rows(items, &prefs, &index));
        }
        let choices = self.core.sync(p, false, &json!({}))?;
        let current = crate::library::array(&home["rows"])
            .iter()
            .find(|row| row["title"] == "Continue Watching")
            .map(|row| crate::library::array(&row["items"]))
            .unwrap_or_default();
        Ok(shelves::tv_home(
            items,
            current,
            &index,
            &prefs,
            &home["featured"],
            &choices["choices"],
        ))
    }
}
impl Backend for Running<'_> {
    fn session(&self) -> &str {
        self.session
    }
    fn device(&self) -> &str {
        self.device
    }
    fn sessions(&self) -> &Sessions {
        &self.core.sessions
    }
    fn standalone(&self) -> bool {
        false
    }
    fn rate(&self, kind: &str, max: usize, ms: i64) -> Result<()> {
        if self.session == LOCAL {
            return Ok(());
        }
        self.core.access.lock().rate(self.session, kind, max, ms)
    }
    fn viewer(&self, r: &Request) -> Result {
        require(self.shell.active(), 401, "Sign in again.")?;
        let selector = r.selector();
        let p = self.core.profile(id(&selector["profile"])).map_err(|e| {
            // Existing clients distinguish a removed library from a locked profile.
            if e.status == 403
                && matches!(
                    r.op,
                    Operation::Library | Operation::Title | Operation::MusicLibrary
                )
            {
                Error::new(404, "Unknown profile")
            } else {
                e
            }
        })?;
        if self.session != LOCAL {
            self.core.access.lock().check(
                self.session,
                &selector,
                &p,
                r.access() == Scope::Manage,
            )?;
        }
        Ok(p)
    }
    fn party_label(&self, title: &Value, pid: i64) -> Option<String> {
        let p = self.core.profile(pid).ok()?;
        let sql = if title["type"] == "movie" {
            "SELECT file_path,certification,title AS label FROM movies WHERE id=?"
        } else {
            "SELECT e.file_path,s.certification,s.title || ' · S' || e.season_number || ':E' || e.episode_number || ' · ' || e.title AS label FROM episodes e JOIN tv_series s ON s.id=e.series_id WHERE e.id=?"
        };
        let item = rows(&self.core.db.lock(), sql, [id(&title["id"])])
            .ok()?
            .pop()?;
        if !allowed(&p, item["file_path"].as_str()?, &item["certification"]) {
            return None;
        }
        Some(item["label"].as_str()?.to_owned())
    }
    fn before_players(&self, _: &Request, p: &Value) -> Result<()> {
        self.player_refresh(p, false)
    }
    fn after_send(&self, _: &Request, p: &Value) -> Result<()> {
        self.player_refresh(p, true)
    }
    fn perform(&self, r: &Request, p: &Value) -> Result {
        use Operation::*;
        let input = r.input();
        let pid = id(&p["id"]);
        match r.op {
            Profiles => self.core.profiles(),
            Progress if self.session == LOCAL => progress::report(self.core, p, input),
            PlayNext if self.session == LOCAL => Ok(crate::episodes::desktop(input)),
            Watched | MyList => progress::change(self, r, p),
            Catalog | CatalogTitle | MusicCatalog => catalog::handle(self, r, p),
            Unlock => {
                self.rate("unlock", 12, 60000)?;
                self.core
                    .unlock(self.session, input, |name| self.shell.wrong_pin(name))
            }
            PairInspect | PairApprove => {
                require(
                    p["role"] == "admin" && p["maturity"] == "all",
                    403,
                    "Choose the owner profile to link a device.",
                )?;
                self.rate("link-device", 12, 60000)?;
                require(
                    input["code"]
                        .as_str()
                        .is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_digit())),
                    400,
                    "Use the six digits shown on the other device.",
                )?;
                let end = now() + 120000;
                let until = self
                    .core
                    .access
                    .lock()
                    .check(self.session, &r.selector(), p, false)?
                    .unwrap_or(end);
                Ok(json!({"ok":true,"profile":pid,"expires":end.min(until)}))
            }
            Library | BrowseShelf | ShelfCollections => self.shelf(r, p),
            ShelfQueue => {
                self.rate("library-tools", 120, 60000)?;
                self.queue(p, &input["query"])
            }
            ShelfIndex => {
                self.rate("library-tools", 120, 60000)?;
                library::technical::index(&self.core.db.lock(), p, &self.core.settings.read())
            }
            Shelves | ChangeShelf => {
                self.rate("library-tools", 120, 60000)?;
                library::preferences::handle(self, r, p)
            }
            Title => library::title(
                &self.core.db.lock(),
                p,
                &self.core.settings.read(),
                input["item"].as_str().unwrap_or_default(),
            ),
            Activity | Wrapped | HideActivity => activity::handle(self, r, p),
            Sync => {
                self.rate("profile-sync", 120, 60000)?;
                let mut value = self.core.sync(p, r.method == "POST", input)?;
                if self.session == LOCAL && r.method == "GET" && input["playback"] == 1 {
                    // Playback opens often. Don't send large saved queues or
                    // music collections across IPC when choosing tracks.
                    if let Some(choices) = value["choices"].as_object_mut() {
                        choices.retain(|k, _| {
                            matches!(
                                k.as_str(),
                                "languages" | "subStyle" | "speed" | "playQuality" | "skipIntro"
                            )
                        });
                    }
                    return Ok(json!({"choices":value["choices"]}));
                }
                state::resolve_queue(value, input, |q| self.queue(p, q))
            }
            _ => self.shell.invoke(r.op, pid, r.method, input),
        }
    }
}
