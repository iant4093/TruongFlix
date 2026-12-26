use crate::*;
use parking_lot::Mutex;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;

pub enum Resource {
    File(PathBuf),
    Bytes(Vec<u8>, String),
    Remote(reqwest::blocking::Response),
}

#[derive(Clone)]
pub struct Host(Arc<Inner>);
impl std::ops::Deref for Host {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.0
    }
}
pub struct Inner {
    pub db: Store,
    pub root: PathBuf,
    pub storage: PathBuf,
    pub work: PathBuf,
    pub options: Value,
    info: Value,
    pub(crate) configuration: administration::Configuration,
    pub index: index::Index,
    pub playback: playback::Playback,
    pub music: music::Music,
    pub catalog: catalog::Catalog,
    pub source: source::Source,
    pub(crate) auth: Mutex<auth::Authority>,
    pub(crate) sessions: service::Sessions,
    pub(crate) traffic: AtomicU64,
    pub(crate) stats: Mutex<sysinfo::System>,
    pub(crate) scanning: AtomicBool,
    scans: Mutex<()>,
    stopping: AtomicBool,
    instance: String,
    revision: AtomicU64,
    client: reqwest::blocking::Client,
    async_client: reqwest::Client,
    _data_lease: std::fs::File,
}
#[derive(Clone)]
pub struct Context {
    pub h: Host,
    pub p: Value,
    pub session: String,
    pub device: String,
    pub method: String,
    pub path: String,
    pub input: Value,
    pub query: Value,
    pub body: Value,
}
impl Context {
    pub fn profile(&self) -> i64 {
        id(&self.p["id"])
    }
    pub fn rate(&self, kind: &str, max: usize, ms: i64) -> Result<()> {
        self.h.rate(&self.session, kind, max, ms)
    }
    pub fn authorize(&self) -> Result<()> {
        let latest = self
            .h
            .auth
            .lock()
            .authorize(&self.session, &self.input, false)?;
        require(latest["epoch"] == self.p["epoch"], 403, auth::LOCKED)
    }
    pub fn library(&self) -> Result<Arc<library::Library>> {
        library::build(&self.h, &self.p)
    }
}

impl Host {
    pub(crate) fn prepare(mut options: Value, port: u16) -> Result<Self> {
        let requested = std::path::absolute(options["media"].as_str().unwrap_or("/media"))?;
        let resolved = requested.canonicalize();
        let data = options["data"].as_str().unwrap_or("/data");
        let invalid = || Error::bad("Choose an accessible TF_MEDIA folder.");
        if resolved.as_ref().is_ok_and(|path| !path.is_dir())
            || (resolved.is_err() && !std::path::Path::new(data).join("server.sqlite").is_file())
        {
            return Err(invalid());
        }
        std::fs::create_dir_all(data)
            .map_err(|_| Error::bad("Choose a writable TF_DATA folder."))?;
        let storage = std::fs::canonicalize(data)?;
        if let Ok(root) = &resolved {
            require(
                !storage.starts_with(root),
                400,
                "Keep the data directory outside media.",
            )?;
        }
        let data_lease = Self::lease(&storage)?;
        let db = Store::open(&storage.join("server.sqlite"))?;
        // Only a previously validated root may start offline. Never substitute
        // a different mount or create a missing media directory on startup.
        let last = db.read("mediaRoot", 0, "");
        let root = match resolved {
            Ok(root) => root,
            Err(_) if last["requested"] == json!(requested) => {
                let remembered = PathBuf::from(last["canonical"].as_str().ok_or_else(invalid)?);
                require(
                    remembered.is_absolute() && !remembered.exists(),
                    400,
                    "Choose an accessible TF_MEDIA folder.",
                )?;
                remembered
            }
            Err(_) => return Err(invalid()),
        };
        require(
            !storage.starts_with(&root),
            400,
            "Keep the data directory outside media.",
        )?;
        let location = json!({"requested":requested,"canonical":root});
        if last != location {
            db.put("mediaRoot", 0, "", &location)?;
        }
        let server_id = db.identifier("serverId", 32)?;
        let configuration = administration::Configuration::open(&db, &options)?;
        let info = json!({"type":"truongflix","version":1,"id":server_id,"port":port});
        let auth = auth::Authority::init(&db, &options)?;
        // Media workers do not need access to unhashed profile PINs or the sign-in code.
        options["profiles"] = Value::Null;
        options["code"] = Value::Null;
        let instance = random();
        let work = storage.join(format!("playback-{instance}"));
        let client = reqwest::blocking::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(30))
            .build()?;
        let async_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(12))
            .build()?;
        let host = Self(Arc::new(Inner {
            db,
            _data_lease: data_lease,
            root,
            storage,
            work,
            options,
            info,
            configuration,
            instance,
            client,
            async_client,
            auth: Mutex::new(auth),
            index: Default::default(),
            playback: Default::default(),
            music: Default::default(),
            catalog: Default::default(),
            source: Default::default(),
            sessions: Default::default(),
            traffic: Default::default(),
            stats: Mutex::new(sysinfo::System::new()),
            scans: Default::default(),
            scanning: Default::default(),
            stopping: Default::default(),
            revision: Default::default(),
        }));
        Ok(host)
    }
    pub(crate) fn lease(storage: &std::path::Path) -> Result<std::fs::File> {
        // Lock the canonical data directory, independently of the address
        // and port. Leave the file in place. The OS releases the lock on
        // exit, including when a service crashes or is forcibly stopped.
        let data_lease = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(storage.join("server.lock"))
            .map_err(|_| Error::bad("Cannot open the server lock in TF_DATA."))?;
        data_lease.try_lock().map_err(|e| match e {
            std::fs::TryLockError::WouldBlock => Error::bad("Another TruongFlix server is already using this data folder. Stop it or choose a different TF_DATA."),
            std::fs::TryLockError::Error(_) => Error::bad("Cannot lock the server data folder. Use a writable volume with file locking."),
        })?;
        Ok(data_lease)
    }
    pub fn open(options: Value, port: u16) -> Result<Self> {
        let host = Self::prepare(options, port)?;
        std::fs::create_dir(&host.work)?;
        let ready = || -> Result<()> {
            host.clean_scratch()?;
            source::init(&host)?;
            host.scan()
        };
        if let Err(e) = ready() {
            host.close();
            return Err(e);
        }
        Ok(host)
    }
    pub fn stopped(&self) -> bool {
        self.stopping.load(Ordering::Acquire)
    }
    pub fn changed(&self) {
        self.index.views.invalidate();
        self.revision.fetch_add(1, Ordering::Release);
    }
    pub(crate) fn profile_changed(&self, profile: i64) {
        self.index.views.changed(profile);
    }
    pub(crate) fn revision(&self, profile: i64) -> String {
        format!(
            "{}-{}-{}",
            self.instance,
            self.revision.load(Ordering::Acquire),
            self.index.views.version(profile)
        )
    }
    pub fn profile(&self, p: i64) -> Option<Value> {
        self.auth.lock().profiles.get(&p).cloned()
    }
    pub(crate) fn settings(&self) -> models::ServerPreferences {
        self.configuration.settings()
    }
    pub fn public_info(&self) -> Value {
        let mut info = self.info.clone();
        let name = self.settings().name;
        info["name"] = if name.is_empty() {
            json!("TruongFlix Server")
        } else {
            json!(name)
        };
        info
    }
    pub fn profiles(&self) -> Vec<Value> {
        self.auth.lock().profiles.values().cloned().collect()
    }
    pub fn active(&self, session: &str) -> bool {
        !self.stopped() && self.auth.lock().active(session)
    }
    pub fn rate(&self, session: &str, kind: &str, max: usize, ms: i64) -> Result<()> {
        self.auth.lock().rate(session, kind, max, ms)
    }
    pub fn request(&self, method: &str, url: &str) -> reqwest::blocking::RequestBuilder {
        let method = http::Method::from_bytes(method.as_bytes()).expect("HTTP verb");
        #[cfg(feature = "test-fixture")]
        if let Some(provider) = self.options["provider"].as_str() {
            return self
                .client
                .request(method, provider)
                .header("x-fixture-url", url);
        }
        self.client.request(method, url)
    }
    pub fn async_request(&self, method: &str, url: &str) -> reqwest::RequestBuilder {
        let method = http::Method::from_bytes(method.as_bytes()).expect("HTTP verb");
        #[cfg(feature = "test-fixture")]
        if let Some(provider) = self.options["provider"].as_str() {
            return self
                .async_client
                .request(method, provider)
                .header("x-fixture-url", url);
        }
        self.async_client.request(method, url)
    }
    pub fn resolve_trailer(&self, _key: &str, _progressive: bool) -> Result<Option<Value>> {
        #[cfg(feature = "test-fixture")]
        if let Some(endpoint) = self.options["resolver"].as_str() {
            return Ok(Some(
                self.client
                    .post(endpoint)
                    .json(&json!([_key, _progressive]))
                    .send()?
                    .error_for_status()?
                    .json()?,
            ));
        }
        Ok(None)
    }
    pub(crate) fn revoke(&self, session: Option<&str>, profile: Option<i64>) {
        source::revoke(self, session, profile);
        playback::revoke(self, session, profile);
        music::revoke(self, session, profile);
        catalog::revoke(self, session, profile);
        self.sessions.revoke(session, profile);
    }
    pub fn scan(&self) -> Result<()> {
        let _guard = self.scans.lock();
        if self.stopped() {
            return Err(Error::status(503));
        }
        self.scanning.store(true, Ordering::Release);
        if self.index.generation() > 0 {
            if let Err(e) = source::connect(self) {
                eprintln!("Cannot reconnect the download archive: {e}");
            }
        }
        let scan = index::scan(self);
        self.scanning.store(false, Ordering::Release);
        scan?;
        if !self.stopped() {
            source::supplement(self);
            self.changed();
            source::sweep(self);
            music::refresh(self);
            catalog::refresh(self);
        }
        Ok(())
    }
    pub(crate) fn sweep(&self) {
        let expired = self.auth.lock().sweep(&self.db);
        for session in expired {
            self.revoke(Some(&session), None);
        }
        self.sessions.sweep();
        playback::sweep(self);
        music::sweep(self);
        catalog::sweep(self);
    }
    pub(crate) fn clean_scratch(&self) -> Result<()> {
        if let Err(err) = playback::clean_optimized(self) {
            eprintln!("Could not clean up expired optimized copies: {err}");
        }
        // The exclusive data lease rules out another active workspace from
        // this build. Older servers only wrote a timestamp, so respect their
        // original grace period during upgrades.
        self.db
            .put("workspace", 0, &self.instance, &json!({"leased":true}))?;
        for (key, seen) in self.db.rows("workspace", 0) {
            if key != self.instance
                && key.len() == 40
                && key.bytes().all(|c| c.is_ascii_hexdigit())
                && (seen["leased"] == true
                    || seen.as_i64().is_some_and(|t| t < now() - 48 * 3_600_000))
            {
                let path = self.storage.join(format!("playback-{key}"));
                match std::fs::remove_dir_all(path) {
                    Ok(()) => (),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                    Err(_) => continue,
                }
                self.db.put("workspace", 0, key, &Value::Null)?;
            }
        }
        Ok(())
    }
    pub fn close(&self) {
        if self.stopping.swap(true, Ordering::AcqRel) {
            return;
        }
        playback::close(self);
        music::close(self);
        catalog::close(self);
        if std::fs::remove_dir_all(&self.work).is_ok() {
            let _ = self.db.put("workspace", 0, &self.instance, &Value::Null);
        }
    }
}
