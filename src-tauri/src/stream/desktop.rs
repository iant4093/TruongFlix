//! The HTTP listener and local player enter the same Rust services. Only
//! desktop-specific actions are sent to the local application's main window.
use super::{pc_name, shared, PendingReply};
use serde_json::{json, Value};
use std::sync::{mpsc, OnceLock};
use std::time::Duration;
use tauri::{Emitter, WebviewWindow};
use truongflix_server::{
    desktop::{Desktop, Shell, LOCAL},
    protocol::{self, Operation},
    Error, Result,
};

#[cfg(feature = "source-browser-smoke")]
pub(crate) mod smoke;

static CORE: OnceLock<Desktop> = OnceLock::new();

fn host() -> Result<&'static Desktop> {
    if let Some(server) = CORE.get() {
        return Ok(server);
    }
    let s = shared().map_err(|_| Error::status(503))?;
    let file = crate::storage::paths(&s.app)
        .config
        .join(crate::storage::DATABASE);
    let instance = Desktop::open(&file)?;
    let _ = CORE.set(instance);
    CORE.get().ok_or_else(|| Error::status(503))
}
pub(super) fn revoke(session: Option<&str>, profile: Option<i64>) {
    if let Some(core) = CORE.get() {
        core.revoke(session, profile)
    }
}
pub(super) fn sweep() {
    if let Some(core) = CORE.get() {
        core.sweep();
    }
}

struct Client {
    session: String,
    device: String,
}
impl Shell for Client {
    fn music_request(&self, url: &str, seconds: u64) -> Result {
        crate::music_catalog::desktop_request(
            shared().map_err(|_| Error::status(503))?.app.clone(),
            url,
            seconds,
        )
    }
    fn active(&self) -> bool {
        self.session == LOCAL
            || shared().is_ok_and(|s| s.inner.lock().unwrap().can_reply(&self.session))
    }
    fn files_available(&self, paths: Vec<String>) -> Result<Vec<bool>> {
        // Desktop dispatch runs on a blocking worker. Share the scanner's
        // existing timeout and global/per-mount limits, including for NAS.
        Ok(tauri::async_runtime::block_on(crate::scanner::check_paths(
            paths,
        )))
    }
    fn wrong_pin(&self, name: &str) {
        if let Ok(s) = shared() {
            let _ = s.app.emit_to("main", "remote-wrong-pin", name);
        }
    }
    fn library_changed(&self, profile: i64, my_list: bool) {
        if let Ok(s) = shared() {
            let _ = s.app.emit_to(
                "main",
                "remote-library-changed",
                json!({"profile":profile, "myList":my_list}),
            );
        }
    }
    fn activity_changed(&self, profile: i64) {
        if let Ok(s) = shared() {
            let _ = s.app.emit_to("main", "remote-activity-changed", profile);
        }
    }
    fn invoke(&self, op: Operation, viewer: i64, method: &str, input: &Value) -> Result {
        let s = shared().map_err(|_| Error::status(503))?;
        let (tx, rx) = mpsc::sync_channel(1);
        let id = {
            let mut inner = s.inner.lock().unwrap();
            if self.session != LOCAL && !inner.can_reply(&self.session) {
                return Err(Error::status(401));
            }
            inner.next_request += 1;
            let id = inner.next_request;
            inner.pending.insert(
                id,
                PendingReply {
                    session: self.session.clone(),
                    reply: tx,
                },
            );
            id
        };
        let payload = json!({"id":id,"operation":op,"method":method,"viewer":viewer,"input":input,
            "session":self.session,"device":self.device,"pc":pc_name()});
        if s.app.emit_to("main", "desktop-action", payload).is_err() {
            s.inner.lock().unwrap().pending.remove(&id);
            return Err(Error::new(503, "TruongFlix isn't ready"));
        }
        match rx.recv_timeout(Duration::from_secs(op.timeout_secs())) {
            Ok((200..=299, v)) => Ok(v),
            Ok((status, v)) => Err(Error::new(
                status,
                v["error"]
                    .as_str()
                    .unwrap_or("Something went wrong. Try again."),
            )),
            Err(_) => {
                s.inner.lock().unwrap().pending.remove(&id);
                Err(Error::new(504, "TruongFlix didn't answer"))
            }
        }
    }
}
fn error_value(e: Error) -> Value {
    let message = if e.status == 500 {
        "Something went wrong. Try again."
    } else {
        &e.message
    };
    json!({"error":message,"status":e.status})
}
async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| Error::status(500))?
}
pub(super) async fn handle(req: &super::Request, session: &str, device: &str) -> (u16, String) {
    let path = req.path.strip_prefix("/api").unwrap_or_default().to_owned();
    let method = req.method.clone();
    let query = json!(req.query);
    if req.body.len() > protocol::body_limit(&path) {
        return (413, json!({"error":"Request body too large."}).to_string());
    }
    let body = if method == "POST" && !req.body.is_empty() {
        match serde_json::from_slice::<Value>(&req.body) {
            Ok(v) if v.is_object() => v,
            _ => return (400, json!({"error":"Invalid request"}).to_string()),
        }
    } else {
        json!({})
    };
    let client = Client {
        session: session.to_string(),
        device: device.to_string(),
    };
    match blocking(move || {
        host()?
            .dispatch(
                &client,
                &client.session,
                &client.device,
                protocol::Request::new(&method, &path, &query, &body)?,
            )
            .map(|v| v.to_string())
    })
    .await
    {
        Ok(value) => (200, value),
        Err(e) => (e.status, error_value(e).to_string()),
    }
}
fn main_only(window: &WebviewWindow) -> std::result::Result<(), Value> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(error_value(Error::status(403)))
    }
}
#[tauri::command]
pub fn desktop_action_complete(window: WebviewWindow, id: u64, status: u16, body: Value) {
    if main_only(&window).is_err() {
        return;
    }
    if let Ok(s) = shared() {
        let mut inner = s.inner.lock().unwrap();
        if let Some(pending) = inner.pending.remove(&id) {
            if pending.session == LOCAL || inner.can_reply(&pending.session) {
                let _ = pending.reply.send((status, body));
            }
        }
    }
}
#[tauri::command]
pub fn library_collections_changed(window: WebviewWindow) {
    if main_only(&window).is_ok() {
        if let Ok(core) = host() {
            core.collections_changed();
        }
    }
}

#[tauri::command]
pub async fn configure_library_host(
    window: WebviewWindow,
    settings: Value,
    previous: Option<Value>,
) -> std::result::Result<(), Value> {
    main_only(&window)?;
    blocking(move || host()?.configure(settings, &previous.unwrap_or(Value::Null)))
        .await
        .map_err(error_value)
}

#[tauri::command]
pub async fn library_request(
    window: WebviewWindow,
    path: String,
    method: String,
    input: Value,
) -> std::result::Result<Value, Value> {
    main_only(&window)?;
    blocking(move || {
        let core = host()?;
        let client = Client {
            session: LOCAL.to_string(),
            device: "PC app".to_owned(),
        };
        let empty = json!({});
        let (query, body) = if method == "GET" {
            (&input, &empty)
        } else {
            (&empty, &input)
        };
        core.dispatch(
            &client,
            LOCAL,
            &client.device,
            protocol::Request::new(&method, &path, query, body)?,
        )
    })
    .await
    .map_err(error_value)
}

#[tauri::command]
pub fn disconnect_local_player(window: WebviewWindow, receiver_only: Option<bool>) {
    if main_only(&window).is_ok() {
        if let Some(core) = CORE.get() {
            core.disconnect_player(receiver_only.unwrap_or(false));
        }
    }
}
