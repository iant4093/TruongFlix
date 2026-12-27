use super::*;

const TV: &str = "private receiver session";
const PHONE: &str = "private sender session";

fn movie() -> Value {
    json!({"type":"movie","id":8,"title":"Moon","time":12.0,"duration":90.0,"paused":false})
}

struct Screen {
    players: Players,
    time: i64,
    id: Value,
}

impl Screen {
    fn new() -> Result<Self> {
        let mut host = Self {
            players: Players::default(),
            time: 0,
            id: Value::Null,
        };
        let mut state = movie();
        state["file"] = json!("/private");
        state["token"] = json!("secret");
        host.sync(json!({"name":"  Den\nTV ", "state":state, "id":"untrusted"}))?;
        host.id = host.call(PHONE, 1, "list", json!({}))?["players"][0]["id"].clone();
        assert!(host.id.is_string());
        assert_ne!(host.id, "untrusted");
        assert_ne!(host.id, TV);
        Ok(host)
    }
    fn call(&mut self, session: &str, profile: i64, action: &str, body: Value) -> Result {
        self.players.request_at(
            session,
            "Browser",
            profile,
            &format!("/players/{action}"),
            &body,
            self.time,
        )
    }
    fn sync(&mut self, mut body: Value) -> Result {
        body["receive"] = json!(true);
        self.call(TV, 1, "sync", body)
    }
    fn send(&mut self, mut body: Value) -> Result {
        body["id"] = self.id.clone();
        Ok(self.call(PHONE, 1, "send", body)?["command"].clone())
    }
    fn result(&mut self, command: &Value) -> Result {
        self.call(PHONE, 1, "result", json!({"command": command}))
    }
}

#[test]
fn handoff_is_private_and_waits_for_the_matching_title_to_start() -> Result<()> {
    let mut h = Screen::new()?;
    assert_eq!(
        h.call(PHONE, 1, "list", json!({}))?,
        json!({"players":[{"id":h.id,"name":"Den TV","state":movie()}]})
    );
    for (session, profile) in [(TV, 1), ("guest", 2)] {
        assert_eq!(
            h.call(session, profile, "list", json!({}))?,
            json!({"players":[]})
        );
        let other = json!({"action":"play","type":"episode","mediaId":8,"id":h.id});
        assert_eq!(
            h.call(session, profile, "send", other).unwrap_err().status,
            404
        );
    }
    let play = json!({"action":"play","type":"episode","mediaId":8,"url":"https://example.org","token":"secret"});
    let cmd = h.send(play.clone())?;
    assert!(cmd.is_string());
    assert_eq!(
        h.call("another", 1, "result", json!({"command":cmd}))
            .unwrap_err()
            .status,
        404
    );
    assert_eq!(h.send(play).unwrap_err().status, 409);
    let issued = json!({"remainingMs":LIFETIME,"command":{"action":"play","type":"episode","mediaId":8,"id":cmd}});
    // An early acknowledgement, a movie with the same ID, or a paused receiver cannot finish handoff.
    let mut state = movie();
    assert_eq!(h.sync(json!({"state":state,"ack":cmd}))?, issued);
    assert_eq!(h.sync(json!({"state":state,"ack":cmd}))?, issued);
    state["type"] = json!("episode");
    state["paused"] = json!(true);
    assert_eq!(h.sync(json!({"state":state,"ack":cmd}))?, issued);
    assert_eq!(h.result(&cmd)?, json!({"status":"pending"}));
    state["paused"] = json!(false);
    assert_eq!(h.sync(json!({"state":state,"ack":cmd}))?, json!({}));
    assert_eq!(h.result(&cmd)?, json!({"status":"ok"}));
    h.sync(json!({"state":state,"ack":cmd,"failed":true}))?;
    assert_eq!(h.result(&cmd)?, json!({"status":"ok"}));
    Ok(())
}

#[test]
fn controls_validate_positions_and_expire_when_playback_changes() -> Result<()> {
    let mut h = Screen::new()?;
    for request in [
        json!({"action":"seek"}),
        json!({"action":"seek","position":null}),
        json!({"action":"seek","position":"NaN"}),
        json!({"action":"seek","position":91}),
        json!({"action":"play","type":"episode","mediaId":8,"position":-1}),
        json!({"action":"play","type":"episode","mediaId":2.5}),
        json!({"action":"play","type":"url","mediaId":8}),
        json!({"action":"open"}),
    ] {
        assert_eq!(h.send(request).unwrap_err().status, 400);
    }
    let mut invalid = movie();
    invalid["duration"] = json!(null);
    assert_eq!(h.sync(json!({"state":invalid})).unwrap_err().status, 400);
    assert_eq!(
        h.send(json!({"action":"stop","type":"episode","mediaId":8}))
            .unwrap_err()
            .status,
        409
    );
    let seek = h.send(json!({"action":"seek","position":42}))?;
    assert_eq!(
        h.sync(json!({"state":movie()}))?,
        json!({"command":{"id":seek,"action":"seek","type":"movie","mediaId":8,"position":42}})
    );
    let mut new_title = movie();
    new_title["id"] = json!(55);
    assert_eq!(h.sync(json!({"state":new_title,"ack":seek}))?, json!({}));
    assert_eq!(h.result(&seek)?, json!({"status":"expired"}));
    let pause = h.send(json!({"action":"pause"}))?;
    assert_eq!(h.sync(json!({"state":movie()}))?, json!({}));
    assert_eq!(h.result(&pause)?, json!({"status":"expired"}));
    let stop = h.send(json!({"action":"stop"}))?;
    assert_eq!(
        h.sync(json!({"state":movie()}))?["command"]["action"],
        "stop"
    );
    h.sync(json!({"ack":stop}))?;
    assert_eq!(h.result(&stop)?, json!({"status":"ok"}));
    assert_eq!(h.send(json!({"action":"resume"})).unwrap_err().status, 409);
    let failed = h.send(json!({"action":"play","type":"episode","mediaId":8,"position":3}))?;
    assert_eq!(h.sync(json!({}))?["command"]["position"], 3);
    h.sync(json!({"ack":failed,"failed":true}))?;
    assert_eq!(h.result(&failed)?, json!({"status":"failed"}));
    Ok(())
}

#[test]
fn a_pause_resume_or_seek_waits_for_the_confirming_snapshot() -> Result<()> {
    let mut h = Screen::new()?;
    let mut state = movie();
    for action in ["pause", "resume", "seek"] {
        let cmd = h.send(json!({"action":action,"position":42}))?;
        assert_eq!(h.sync(json!({"state":state}))?["command"]["id"], cmd);
        if action == "seek" {
            state["time"] = json!(45);
        }
        assert_eq!(
            h.sync(json!({"state":state,"ack":cmd}))?["command"]["id"],
            cmd
        );
        assert_eq!(h.result(&cmd)?["status"], "pending");
        state["paused"] = json!(action == "pause");
        if action == "seek" {
            state["time"] = json!(42.8);
        }
        assert_eq!(h.sync(json!({"state":state,"ack":cmd}))?, json!({}));
        assert_eq!(h.result(&cmd)?["status"], "ok");
    }
    Ok(())
}

#[test]
fn polling_does_not_extend_a_command_and_opt_out_rotates_the_receiver_id() -> Result<()> {
    let mut h = Screen::new()?;
    let play = json!({"action":"play","type":"episode","mediaId":8});
    let cmd = h.send(play.clone())?;
    h.time = 15_000;
    assert_eq!(h.sync(json!({"state":movie()}))?["remainingMs"], 5000);
    h.time = LIFETIME + 1;
    assert_eq!(h.sync(json!({"state":movie()}))?, json!({}));
    assert_eq!(
        h.result(&cmd)?,
        json!({"status":"expired","delivered":true})
    );
    assert_eq!(
        h.sync(json!({"state":movie(),"ack":cmd}))?,
        json!({"accepted":false})
    );
    let next = h.send(play)?;
    h.call(TV, 1, "sync", json!({"receive":false}))?;
    assert_eq!(h.call(PHONE, 1, "list", json!({}))?, json!({"players":[]}));
    assert_eq!(
        h.result(&next)?,
        json!({"status":"expired","delivered":false})
    );
    h.sync(json!({}))?;
    let enabled = h.call(PHONE, 1, "list", json!({}))?;
    assert!(enabled["players"][0]["id"].is_string());
    assert_ne!(enabled["players"][0]["id"], h.id);
    h.call(TV, 2, "sync", json!({"receive":true}))?;
    assert_eq!(h.call(PHONE, 1, "list", json!({}))?, json!({"players":[]}));
    assert_eq!(
        h.call(PHONE, 2, "list", json!({}))?["players"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    h.players.revoke(None, Some(2));
    assert_eq!(h.call(PHONE, 2, "list", json!({}))?, json!({"players":[]}));
    h.sync(json!({}))?;
    h.time += LIFETIME + 1;
    assert_eq!(h.call(PHONE, 1, "list", json!({}))?, json!({"players":[]}));
    Ok(())
}

#[test]
fn revocation_forgets_senders_and_rate_limits_are_per_device() -> Result<()> {
    let mut h = Screen::new()?;
    let cmd = h.send(json!({"action":"play","type":"episode","mediaId":8}))?;
    h.players.revoke(Some(PHONE), None);
    assert_eq!(h.sync(json!({"state":movie()}))?, json!({}));
    assert_eq!(h.result(&cmd).unwrap_err().status, 404);
    for _ in 0..180 {
        h.call("busy", 1, "list", json!({}))?;
    }
    assert_eq!(
        h.call("busy", 1, "list", json!({})).unwrap_err().status,
        429
    );
    assert_eq!(h.sync(json!({}))?, json!({}));
    h.time += 60_000;
    h.call("busy", 1, "list", json!({}))?;
    Ok(())
}
