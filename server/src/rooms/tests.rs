use super::*;

#[derive(Clone, Copy)]
struct Viewer(&'static str, &'static str, i64, &'static str);
const PHONE: Viewer = Viewer("phone-session", "iPhone · Safari", 1, "Ian");
const DESKTOP: Viewer = Viewer("desktop", "PC app", 4, "Mai");
const KIDS: Viewer = Viewer("tablet-session", "iPad · Safari", 2, "Kids");

fn title_info(kind: &str, id: i64) -> Option<Value> {
    let (label, certification) = match (kind, id) {
        ("movie", 1) => ("Grown-up film", "R"),
        ("movie", 2) => ("Family film", "G"),
        ("episode", 7) => ("Show · S1:E2 · Pilot", "TV-MA"),
        _ => return None,
    };
    Some(json!({"type":kind,"id":id,"label":label,"certification":certification}))
}

#[derive(Default)]
struct Party {
    rooms: Rooms,
    time: i64,
}
impl Party {
    fn call(&mut self, viewer: Viewer, op: &str, body: Value) -> Result {
        let Viewer(session, device, profile, name) = viewer;
        let lookup = |title: &Value, pid: i64| {
            let file = title_info(title["type"].as_str()?, id(&title["id"]))?;
            let profile = json!({"maturity":if pid==KIDS.2 {"kids"}else{"all"}});
            index::allowed(&file, &profile).then(|| file["label"].as_str().unwrap().to_owned())
        };
        self.rooms.request_at(
            session,
            device,
            &json!({"id":profile,"name":name}),
            &format!("/together/{op}"),
            &body,
            &lookup,
            self.time,
        )
    }
    fn create(&mut self, viewer: Viewer, movie: i64, position: u32) -> Result {
        self.call(
            viewer,
            "create",
            json!({"type":"movie","id":movie,"position":position,"playing":true}),
        )
    }
    fn join(&mut self, viewer: Viewer, code: &Value) -> Result {
        self.call(viewer, "join", json!({"code":code}))
    }
    fn poll(&mut self, viewer: Viewer, code: &Value) -> Result {
        self.call(viewer, "poll", json!({"code":code}))
    }
    fn report(&mut self, viewer: Viewer, code: &Value, mut action: Value) -> Result {
        action["code"] = code.clone();
        self.call(viewer, "report", action)
    }
}
fn events(state: &Value) -> Vec<&str> {
    state["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["text"].as_str().unwrap())
        .collect()
}

#[test]
fn late_cleanup_cannot_evict_a_newer_membership() -> Result<()> {
    let mut p = Party::default();
    let code = &p.create(PHONE, 2, 0)?["code"];
    let old = p.join(DESKTOP, code)?;
    let current = p.join(DESKTOP, code)?;
    assert_ne!(current["membership"], old["membership"]);
    assert_eq!(
        p.call(DESKTOP, "join", json!({"code":code,"resume":true}))
            .unwrap_err()
            .status,
        409
    );
    p.call(
        DESKTOP,
        "leave",
        json!({"code":code,"membership":old["membership"]}),
    )?;
    assert_eq!(
        p.call(
            DESKTOP,
            "poll",
            json!({"code":code,"membership":old["membership"]})
        )
        .unwrap_err()
        .status,
        404
    );
    assert_eq!(
        p.call(
            DESKTOP,
            "poll",
            json!({"code":code,"membership":current["membership"]})
        )?["code"],
        *code
    );
    p.call(
        DESKTOP,
        "leave",
        json!({"code":code,"membership":current["membership"]}),
    )?;
    assert!(!p.rooms.current(DESKTOP.0));
    Ok(())
}

#[test]
fn join_by_code_holds_the_clock_and_host_passes_to_the_next_member() -> Result<()> {
    let mut p = Party::default();
    let created = p.create(PHONE, 2, 30)?;
    let code = created["code"].as_str().unwrap();
    assert_eq!(code.len(), 6);
    assert!(code.bytes().all(|c| CHARS.contains(&c)));
    assert_eq!(created["label"], "Family film");
    assert_eq!(created["position"], 30.);
    assert_eq!(created["playing"], true);
    assert_eq!(created["waitForAll"], true);
    assert_eq!(created["members"][0]["host"], true);
    assert_eq!(created["members"][0]["you"], true);
    assert!(!created.to_string().contains(PHONE.0));
    p.time += 5_000;
    let joined = p.join(DESKTOP, &json!(code.to_lowercase()))?;
    assert_eq!(joined["members"][0]["name"], "Ian");
    assert_eq!(joined["members"][0]["you"], false);
    assert_eq!(joined["members"][1]["name"], "Mai");
    assert_eq!(joined["members"][1]["kind"], "desktop");
    assert_eq!(joined["members"][1]["you"], true);
    assert_eq!(joined["held"], true);
    assert_eq!(joined["position"], 35.);
    let seen = p.call(PHONE, "poll", json!({"code":code,"since":created["seq"]}))?;
    assert_eq!(events(&seen), ["Mai · PC app joined", "Waiting for Mai"]);
    assert_eq!(
        p.call(PHONE, "rooms", json!({}))?[0]["members"],
        json!(["Ian · iPhone · Safari", "Mai · PC app"])
    );
    assert_eq!(p.join(KIDS, &json!("WRONG1")).unwrap_err().status, 404);
    p.call(PHONE, "leave", json!({"code":code}))?;
    let after = p.call(DESKTOP, "poll", json!({"code":code,"since":seen["seq"]}))?;
    assert_eq!(after["members"].as_array().unwrap().len(), 1);
    assert_eq!(after["members"][0]["name"], "Mai");
    assert_eq!(after["members"][0]["host"], true);
    assert_eq!(events(&after), ["Ian · iPhone · Safari left"]);
    p.call(DESKTOP, "leave", json!({}))?;
    assert_eq!(p.call(PHONE, "rooms", json!({}))?, json!([]));
    assert_eq!(p.poll(DESKTOP, &created["code"]).unwrap_err().status, 404);
    Ok(())
}

#[test]
fn pause_seek_rate_and_resume_share_an_exact_clock_and_event_sequence() -> Result<()> {
    let mut p = Party::default();
    let code = &p.create(PHONE, 2, 0)?["code"];
    p.join(DESKTOP, code)?;
    p.poll(DESKTOP, code)?;
    p.time += 10_000;
    assert_eq!(p.poll(PHONE, code)?["position"], 10.);
    let paused = p.report(DESKTOP, code, json!({"action":"pause","position":9.5}))?;
    assert_eq!(paused["playing"], false);
    p.time += 5_000;
    assert_eq!(p.poll(PHONE, code)?["position"], 9.5);
    let seek = p.report(PHONE, code, json!({"action":"seek","position":120}))?;
    assert_eq!(seek["position"], 120.);
    p.report(PHONE, code, json!({"action":"rate","rate":2}))?;
    p.report(PHONE, code, json!({"action":"play"}))?;
    p.time += 3_000;
    let state = p.call(
        DESKTOP,
        "poll",
        json!({"code":code,"since":id(&paused["seq"])-1}),
    )?;
    assert_eq!(state["position"], 126.);
    let kinds: Vec<_> = state["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["pause", "seek", "rate", "play"]);
    assert_eq!(
        events(&state),
        [
            "Mai paused",
            "Ian jumped to 2:00",
            "Ian set the speed to 2×",
            "Ian resumed"
        ]
    );
    assert_eq!(
        p.report(PHONE, code, json!({"action":"seek"}))
            .unwrap_err()
            .status,
        400
    );
    assert_eq!(
        p.report(KIDS, code, json!({"action":"pause"}))
            .unwrap_err()
            .status,
        404
    );
    Ok(())
}

#[test]
fn buffer_wait_is_optional_and_a_stuck_player_cannot_hold_everyone_forever() -> Result<()> {
    let mut p = Party::default();
    let code = &p.create(PHONE, 2, 100)?["code"];
    p.join(DESKTOP, code)?;
    p.time += 4_000;
    let held = p.poll(PHONE, code)?;
    assert_eq!(held["held"], true);
    assert_eq!(held["position"], 100.);
    p.poll(DESKTOP, code)?;
    p.time += 2_000;
    let ready = p.poll(PHONE, code)?;
    assert_eq!(ready["held"], false);
    assert_eq!(ready["position"], 102.);
    p.call(DESKTOP, "poll", json!({"code":code,"buffering":true}))?;
    p.time += 3_000;
    let waiting = p.poll(PHONE, code)?;
    assert_eq!(waiting["held"], true);
    assert_eq!(waiting["position"], 102.);
    p.report(PHONE, code, json!({"action":"wait","on":false}))?;
    p.time += 1_000;
    let running = p.poll(PHONE, code)?;
    assert_eq!(running["held"], false);
    assert_eq!(running["waitForAll"], false);
    assert_eq!(running["position"], 103.);
    p.report(PHONE, code, json!({"action":"wait","on":true}))?;
    assert_eq!(p.poll(PHONE, code)?["held"], true);
    for _ in 0..=MAX_HOLD_MS / 5000 {
        p.time += 5_000;
        p.call(DESKTOP, "poll", json!({"code":code,"buffering":true}))?;
        p.poll(PHONE, code)?;
    }
    assert_eq!(p.poll(PHONE, code)?["held"], false);
    Ok(())
}

#[test]
fn stale_members_are_removed_and_abandoned_rooms_expire() -> Result<()> {
    let mut p = Party::default();
    let first = p.create(PHONE, 2, 0)?;
    let code = &first["code"];
    p.join(DESKTOP, code)?;
    p.time += STALE_MS - 1000;
    p.poll(PHONE, code)?;
    p.time += 2_000;
    let after = p.call(
        PHONE,
        "poll",
        json!({"code":code,"since":id(&first["seq"])+2}),
    )?;
    assert_eq!(after["members"].as_array().unwrap().len(), 1);
    assert_eq!(after["members"][0]["name"], "Ian");
    assert_eq!(events(&after), ["Mai · PC app dropped out"]);
    assert_eq!(after["held"], false);
    p.time += STALE_MS + 1;
    assert_eq!(p.call(PHONE, "rooms", json!({}))?, json!([]));
    Ok(())
}

#[test]
fn title_changes_recheck_every_profile_and_remove_members_without_access() -> Result<()> {
    let mut p = Party::default();
    assert_eq!(p.create(KIDS, 1, 0).unwrap_err().status, 403);
    assert_eq!(p.create(PHONE, 99, 0).unwrap_err().status, 403);
    let adult = &p.create(PHONE, 1, 0)?["code"];
    assert_eq!(p.join(KIDS, adult).unwrap_err().status, 403);
    assert_eq!(p.call(KIDS, "rooms", json!({}))?, json!([]));
    let family = &p.create(DESKTOP, 2, 0)?["code"];
    let rooms = p.call(KIDS, "rooms", json!({}))?;
    assert_eq!(rooms.as_array().unwrap().len(), 1);
    assert_eq!(rooms[0]["code"], *family);
    let joined = p.join(KIDS, family)?;
    let changed = p.report(
        DESKTOP,
        family,
        json!({"action":"title","type":"episode","id":7,"since":joined["seq"]}),
    )?;
    assert_eq!(changed["label"], "Show · S1:E2 · Pilot");
    assert_eq!(changed["position"], 0.);
    assert_eq!(changed["title"], json!({"type":"episode","id":7}));
    assert_eq!(changed["members"].as_array().unwrap().len(), 1);
    assert_eq!(changed["members"][0]["name"], "Mai");
    assert!(events(&changed).contains(&"Kids · iPad · Safari can’t watch this title"));
    assert_eq!(
        p.report(
            KIDS,
            family,
            json!({"action":"title","type":"movie","id":2})
        )
        .unwrap_err()
        .status,
        404
    );
    Ok(())
}

#[test]
fn each_participant_belongs_to_one_room_at_a_time() -> Result<()> {
    let mut p = Party::default();
    let previous = &p.create(PHONE, 2, 0)?["code"];
    let current = &p.create(DESKTOP, 1, 0)?["code"];
    p.join(PHONE, current)?;
    assert_eq!(p.join(DESKTOP, previous).unwrap_err().status, 404);
    assert_eq!(
        p.poll(PHONE, current)?["members"].as_array().unwrap().len(),
        2
    );
    assert_eq!(p.poll(PHONE, previous).unwrap_err().status, 404);
    Ok(())
}

#[test]
fn desktop_can_start_a_party_for_browsers_and_leave_without_ending_it() -> Result<()> {
    let mut p = Party::default();
    let initial = p.create(DESKTOP, 1, 12)?;
    assert_eq!(initial["label"], "Grown-up film");
    assert_eq!(initial["playing"], true);
    let desktop = &initial["members"][0];
    assert_eq!(desktop["name"], "Mai");
    assert_eq!(desktop["kind"], "desktop");
    assert_eq!(desktop["device"], "PC app");
    assert_eq!(desktop["you"], true);
    let code = &initial["code"];
    assert_eq!(p.join(PHONE, code)?["members"].as_array().unwrap().len(), 2);
    p.report(PHONE, code, json!({"action":"pause","position":30}))?;
    p.call(DESKTOP, "leave", json!({}))?;
    let remaining = p.poll(PHONE, code)?;
    assert_eq!(remaining["members"].as_array().unwrap().len(), 1);
    assert_eq!(remaining["members"][0]["kind"], "browser");
    assert_eq!(remaining["playing"], false);
    assert_eq!(remaining["position"], 30.);
    Ok(())
}

// Route through the same authenticated service as the standalone HTTP handler.
struct Device<'a> {
    host: &'a Host,
    session: String,
    name: String,
}
impl<'a> Device<'a> {
    fn sign_in(host: &'a Host, agent: &str) -> Result<Self> {
        let login = auth::login(
            host,
            "/login",
            "127.0.0.1",
            &json!({"code":"123456"}),
            agent,
        )?;
        let (session, name) = host
            .auth
            .lock()
            .session(&host.db, login["token"].as_str().unwrap())?;
        Ok(Self {
            host,
            session,
            name,
        })
    }
    fn post(&self, path: &str, body: Value) -> Result {
        router::handle(
            self.host,
            "POST",
            path,
            json!({}),
            body,
            self.session.clone(),
            self.name.clone(),
        )
    }
    fn list(&self, profile: &str) -> Result {
        router::handle(
            self.host,
            "GET",
            "/together/rooms",
            json!({"profile":profile}),
            json!({}),
            self.session.clone(),
            self.name.clone(),
        )
    }
}
fn test_host(root: &std::path::Path) -> Result<Host> {
    let media = root.join("media");
    std::fs::create_dir(&media)?;
    let host = Host::open(
        json!({"code":"123456","media":media,"data":root.join("data"),
            "profiles":[{"name":"Ian","role":"admin"},{"name":"Kids","maturity":"kids"},{"name":"Locked","pin":"4321"}]
        }),
        0,
    )?;
    for movie in 1..=2 {
        host.index
            .files
            .write()
            .insert(movie, title_info("movie", movie).unwrap());
    }
    Ok(host)
}

#[test]
fn authenticated_routes_enforce_pin_and_rating_and_share_events_across_devices() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let host = test_host(temp.path())?;
    let a = Device::sign_in(&host, "iPhone")?;
    let b = Device::sign_in(&host, "Windows")?;
    let k = Device::sign_in(&host, "iPad")?;
    let adult = a.post(
        "/together/create",
        json!({"profile":1,"type":"movie","id":1}),
    )?;
    let code = &adult["code"];
    assert_eq!(
        k.post("/together/join", json!({"profile":2,"code":code}))
            .unwrap_err()
            .status,
        403
    );
    assert_eq!(
        k.post(
            "/together/create",
            json!({"profile":2,"type":"movie","id":1})
        )
        .unwrap_err()
        .status,
        403
    );
    assert_eq!(k.list("2")?, json!([]));
    let locked = b
        .post("/together/join", json!({"profile":3,"code":code}))
        .unwrap_err();
    assert_eq!(
        (locked.status, locked.message.as_str()),
        (403, auth::LOCKED)
    );
    let room = a.post(
        "/together/create",
        json!({"profile":1,"type":"movie","id":2,"position":20,"playing":false}),
    )?;
    let code = &room["code"];
    assert_eq!(room["label"], "Family film");
    assert_eq!(room["position"], 20.);
    assert_eq!(room["playing"], false);
    assert_eq!(
        b.list("1")?,
        json!([{"code":code,"label":"Family film","title":{"type":"movie","id":2},"members":["Ian · iOS"]}])
    );
    b.post("/players/sync", json!({"profile":1,"receive":true}))?;
    assert_eq!(
        a.post("/players/list", json!({"profile":1}))?["players"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let joined = b.post("/together/join", json!({"profile":1,"code":code}))?;
    assert_eq!(joined["members"][0]["device"], "iOS");
    assert_eq!(joined["members"][1]["device"], "Windows");
    // The room owns the receiver until it leaves. Background sync must not re-enable it.
    b.post("/players/sync", json!({"profile":1,"receive":true}))?;
    assert_eq!(
        a.post("/players/list", json!({"profile":1}))?,
        json!({"players":[]})
    );
    b.post("/together/poll", json!({"code":code,"buffering":false}))?;
    let playing = a.post(
        "/together/report",
        json!({"code":code,"action":"play","position":21}),
    )?;
    assert_eq!(playing["playing"], true);
    assert_eq!(playing["held"], false);
    let seen = b.post("/together/poll", json!({"code":code,"since":joined["seq"]}))?;
    assert_eq!(events(&seen), ["Ian resumed"]);
    assert_eq!(
        a.post("/together/report", json!({"code":code,"action":"explode"}))
            .unwrap_err()
            .status,
        400
    );
    a.post("/together/leave", json!({"code":code}))?;
    assert_eq!(
        a.post("/together/poll", json!({"code":code}))
            .unwrap_err()
            .status,
        404
    );
    assert_eq!(
        b.post("/together/poll", json!({"code":"WRONG1"}))
            .unwrap_err()
            .status,
        404
    );
    host.close();
    Ok(())
}

#[test]
fn polling_limit_is_local_to_the_signed_in_device() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let host = test_host(temp.path())?;
    let a = Device::sign_in(&host, "iPhone")?;
    let b = Device::sign_in(&host, "Windows")?;
    let room = a.post(
        "/together/create",
        json!({"profile":1,"type":"movie","id":2}),
    )?;
    let code = &room["code"];
    b.post("/together/join", json!({"profile":1,"code":code}))?;
    for _ in 0..40 {
        a.post("/together/poll", json!({"code":code}))?;
    }
    assert_eq!(
        a.post("/together/poll", json!({"code":code}))
            .unwrap_err()
            .status,
        429
    );
    b.post("/together/poll", json!({"code":code}))?;
    host.close();
    Ok(())
}

#[test]
fn concurrent_receiver_sync_and_join_always_leave_the_player_in_the_room_only() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let host = test_host(temp.path())?;
    let sender = Device::sign_in(&host, "iPhone")?;
    let player = Device::sign_in(&host, "Windows")?;
    let room = sender.post(
        "/together/create",
        json!({"profile":1,"type":"movie","id":2}),
    )?;
    let code = &room["code"];
    let players = || sender.post("/players/list", json!({"profile":1}));
    let sync = || player.post("/players/sync", json!({"profile":1,"receive":true}));
    for _ in 0..8 {
        sync()?;
        assert_eq!(players()?["players"].as_array().unwrap().len(), 1);
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|threads| -> Result<()> {
            let join = threads.spawn(|| {
                start.wait();
                player.post("/together/join", json!({"profile":1,"code":code}))
            });
            start.wait();
            sync()?;
            join.join().unwrap()?;
            Ok(())
        })?;
        assert_eq!(players()?, json!({"players":[]}));
        player.post("/together/leave", json!({"code":code}))?;
    }
    host.close();
    Ok(())
}
