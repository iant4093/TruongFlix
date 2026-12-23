//! CI bridge for the desktop suite. Exercise the real embedded host against
//! the app's migrations and mocked player hardware, without starting a window.
use std::{
    collections::HashMap,
    io::{self, BufRead},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};
use truongflix_server::{
    desktop::{Desktop, Shell, LOCAL},
    json,
    protocol::{Operation, Request},
    Error, Result, Value,
};

type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<Result>>>>;
static NEXT: AtomicU64 = AtomicU64::new(1);
struct App {
    session: String,
    device: String,
    pc: Value,
    pending: Pending,
}
impl App {
    fn ask(&self, mut message: Value) -> Result {
        let (tx, rx) = mpsc::channel();
        let ticket = NEXT.fetch_add(1, Ordering::Relaxed);
        self.pending.lock().unwrap().insert(ticket, tx);
        message["ticket"] = json!(ticket);
        println!("{message}");
        rx.recv_timeout(Duration::from_secs(20))
            .map_err(|_| Error::status(504))?
    }
}
impl Shell for App {
    fn active(&self) -> bool {
        true
    }
    fn files_available(&self, paths: Vec<String>) -> Result<Vec<bool>> {
        Ok(serde_json::from_value(self.ask(json!({"probe":paths}))?)?)
    }
    fn invoke(&self, op: Operation, viewer: i64, method: &str, input: &Value) -> Result {
        self.ask(json!({"operation":op,"viewer":viewer,"method":method,
            "input":input,"session":self.session,"device":self.device,"pc":self.pc}))
    }
}
fn reply(seq: &Value, response: Result) {
    let message = match response {
        Ok(value) => json!({"seq":seq,"value":value}),
        Err(e) => json!({"seq":seq,"status":e.status,"error":e.message}),
    };
    println!("{message}");
}
fn main() {
    let file = std::env::args_os().nth(1).expect("fixture database path");
    let core = Arc::new(Desktop::open(std::path::Path::new(&file)).unwrap());
    let pending: Pending = Arc::default();
    for line in io::stdin().lock().lines() {
        let v: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if let Some(ticket) = v["ticket"].as_u64() {
            if let Some(tx) = pending.lock().unwrap().remove(&ticket) {
                let _ = tx.send(if let Some(status) = v["status"].as_u64() {
                    Err(Error::new(
                        status as u16,
                        v["error"].as_str().unwrap_or_default(),
                    ))
                } else {
                    Ok(v["value"].clone())
                });
            }
            continue;
        }
        if let Some(input) = v.get("videoPlan") {
            reply(&v["seq"], truongflix_server::playback::video_plan(input));
            continue;
        }
        if v["disconnect"].is_boolean() {
            core.disconnect_player(v["disconnect"] == true);
            continue;
        }
        if let Some(session) = v["end"].as_str() {
            core.revoke(Some(session), None);
            continue;
        }
        if let Some(settings) = v.get("settings") {
            core.configure(settings.clone(), &v["previous"]).unwrap();
        }
        let core = core.clone();
        let app = App {
            session: v["session"].as_str().unwrap_or(LOCAL).into(),
            device: v["device"].as_str().unwrap_or("PC app").into(),
            pc: v["pc"].clone(),
            pending: pending.clone(),
        };
        std::thread::spawn(move || {
            let path = v["path"].as_str().unwrap();
            let method = v["method"].as_str().unwrap();
            let result = Request::new(method, path, &v["query"], &v["body"])
                .and_then(|request| core.dispatch(&app, &app.session, &app.device, request));
            reply(&v["seq"], result);
        });
    }
}
