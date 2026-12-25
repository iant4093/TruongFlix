use super::*;
use std::cell::RefCell;

struct Api {
    replies: Value,
    posts: RefCell<Vec<(String, Value)>>,
    adult: bool,
    standalone: bool,
}
impl TvApi for Api {
    fn profile(&self) -> i64 {
        9
    }
    fn adult(&self) -> bool {
        self.adult
    }
    fn admin(&self) -> bool {
        self.adult
    }
    fn standalone(&self) -> bool {
        self.standalone
    }
    fn get(&self, path: &str, _: Value) -> Result {
        Ok(self.replies[path].clone())
    }
    fn post(&self, path: &str, args: Value) -> Result {
        self.posts.borrow_mut().push((path.to_owned(), args));
        Ok(self.replies[path].clone())
    }
}
const COLLECTION: i64 = 1_798_004_321_019;
fn fixture() -> Api {
    let movie = json!({"key":"movie-1","kind":"movie","title":"Sun","year":2021,"tmdbId":1,"genres":["Drama"]});
    let tv =
        json!({"key":"tv-2","kind":"tv","title":"Stars","year":2025,"tmdbId":2,"genres":["Drama"]});
    let first = json!({"label":"Sun","key":"movie:1","id":1,"type":"movie","resume":24});
    let second = json!({"label":"Stars S1 E1","key":"tv:2","id":40,"type":"episode","resume":4});
    let replies = json!({
        "/library":{"all":[movie,tv],"shelves":[{"id":"recent","title":"Recent"}]},
        "/title":{"item":tv,"play":second,"episodes":[{"id":40,"season":1,"episode":1,"title":"Sunrise"}]},
        "/shelves":{"settings":{"pins":[],"order":[],"hidden":[]},"lists":[{"id":COLLECTION,"name":"Home","owner":9,"version":3,"members":["movie:1"]}]},
        "/shelves/index":{"facts":{},"franchises":[]},
        "/shelves/files":[{"alternate":"clip","id":40,"type":"episode","resume":0}],
        "/shelves/browse":{"rule":{"filter":{"genres":["Drama"]},"sort":"Title","desc":false}},
        "/sync":{"revision":"12","queueRevision":"10","queue":[first,second],"choices":{"languages":{"tv-2":{"audio":"jpn"}}}},
        "/music/library":{"tracks":[{"id":12,"title":"One"},{"id":13,"title":"Two"},{"id":14,"title":"Three"}],
            "playlists":[{"name":"Dance","id":1,"trackIds":[12,13,14],"updatedAt":58}]},
        "/catalog/title":{"detail":{"kind":"tv","title":"Stars","id":2,"imdbId":"tt007","seasons":[{"number":1}]},
            "season":1,"episodes":[{"episode_number":1,"title":"Sunrise"}],"enabled":true,"configured":true,"allowed":true,"complete":true},
        "/catalog/stream":second,
        "/catalog/stream/status":{"verification":"example-id"},
        "/remote/state":{"pc":"Computer","type":"movie","id":5,"active":true,"paused":false,"can":{"skip":true}}
    });
    Api {
        replies,
        posts: RefCell::new(vec![]),
        adult: true,
        standalone: false,
    }
}
fn find<'a>(v: &'a Value, label: &str) -> &'a Value {
    array(&v["rows"])
        .iter()
        .find(|r| text(&r["label"]).contains(label))
        .expect("menu option")
}
#[test]
fn home_honors_saved_layout_sort_and_section_visibility() {
    let api = fixture();
    let titles = array(&api.replies["/library"]["all"]);
    let home = crate::shelves::tv_home(
        titles,
        &[],
        &api.replies["/shelves/index"],
        &api.replies["/shelves"],
        &titles[0],
        &json!({"homeMode":"All titles","homeRule":{"filter":{},"sort":"Release year","desc":true},
            "layout":"List","density":"Large","tvMode":"Shelves","moviesMode":"Collections"}),
    );
    assert_eq!(home["sections"]["home"]["keys"], json!(["tv-2", "movie-1"]));
    let shows = array(&home["sections"]["tv"]["rows"]);
    assert!(!shows.is_empty());
    assert!(shows
        .iter()
        .flat_map(|s| array(&s["keys"]))
        .all(|key| key == "tv-2"));
    assert_eq!(
        home["sections"]["movies"]["rows"],
        json!([{"id":format!("list-{COLLECTION}"),"title":"Home","keys":["movie-1"]}])
    );
    assert_eq!(home["layout"], "List");
    assert_eq!(home["density"], "Large");
}
#[test]
fn collections_accept_canonical_server_ids_and_reject_stale_edits() {
    let api = fixture();
    let lists = menu(
        &api,
        &json!({"view":"library.collections","section":"movies","filters":{"genre":"Drama"}}),
    )
    .unwrap();
    let create = add(lists["rows"][1]["run"].clone(), json!({"text":"Weekend"}));
    menu(&api, &create).unwrap();
    assert_eq!(
        api.posts.borrow()[0],
        (
            "/shelves/browse".into(),
            json!({"section":"movies","selections":{"genre":"Drama"}})
        )
    );
    assert_eq!(
        api.posts.borrow()[1].1["change"]["list"]["rule"]["filter"],
        json!({"kind":"movie","genres":["Drama"]})
    );
    let stale = json!({"view":"library.update","id":COLLECTION,"version":1,"field":"delete"});
    assert_eq!(menu(&api, &stale).unwrap_err().status, 409);
    assert_eq!(api.posts.borrow().len(), 2);
    let list = menu(&api, &lists["rows"][2]["open"]).unwrap();
    assert_eq!(list["rows"][0]["group"]["rows"][0]["local"], "movie-1");
    menu(&api, &find(&list, "Pin to Home")["run"]).unwrap();
    assert_eq!(
        api.posts.borrow()[2].1["change"]["settings"]["pins"],
        json!([COLLECTION])
    );
    let mut edit = find(&list, "Rename")["run"].clone();
    edit["text"] = json!("Updated collection");
    menu(&api, &edit).unwrap();
    assert_eq!(
        api.posts.borrow()[3].1["change"]["list"]["name"],
        "Updated collection"
    );
    edit["version"] = json!(1);
    assert_eq!(menu(&api, &edit).unwrap_err().status, 409);
    assert_eq!(api.posts.borrow().len(), 4);
}
#[test]
fn shared_shelves_history_and_wrapped_link_to_visible_titles() {
    let mut api = fixture();
    api.replies["/activity"] = json!({"count":1,"total":99,"rows":[{
        "available":true,"key":"movie-1","title":"Sun","media_type":"movie",
        "media_id":1,"seconds":99,"day":"2026-06-22"}]});
    api.replies["/wrapped"] = json!({"year":2026,"years":[2026,2025],"stats":{
        "movies":1,"days":1,"episodes":0,"shows":0,"seconds":99,
        "topMovies":[{"title":"Sun","seconds":99}],"topShows":[],"topGenres":[],"months":[99]}});
    let shelves = menu(&api, &json!({"view":"library.shelves"})).unwrap();
    menu(&api, &shelves["rows"][0]["run"]).unwrap();
    assert_eq!(
        api.posts.borrow()[0].1["change"]["settings"]["noHero"],
        true
    );
    let history = menu(&api, &json!({"view":"activity.history"})).unwrap();
    let actions = &history["rows"][1]["group"]["rows"];
    assert_eq!(actions[1]["local"], "movie-1");
    assert!(actions[2]["confirm"].is_string());
    menu(&api, &actions[2]["run"]).unwrap();
    assert_eq!(
        api.posts.borrow()[1],
        (
            "/activity/hide".into(),
            json!({"day":"2026-06-22","id":1,"type":"movie"})
        )
    );
    let report = menu(&api, &json!({"view":"activity.wrapped"})).unwrap();
    assert_eq!(report["rows"][0]["group"]["rows"][1]["open"]["year"], 2025);
    assert!(text(&report["rows"][2]["label"]).contains("Sun"));
}
#[test]
fn episodes_and_queue_edits_keep_real_file_ids() {
    let api = fixture();
    let page = menu(
        &api,
        &json!({"view":"library.title","item":"tv-2","episode":40}),
    )
    .unwrap();
    assert_eq!(
        page["rows"][0]["group"]["rows"][0]["run"]["keys"],
        json!(["episode-40"])
    );
    assert_eq!(
        page["rows"][1]["group"]["rows"][0]["run"]["item"],
        "episode-40"
    );
    assert_eq!(
        menu(
            &api,
            &json!({"view":"library.title","item":"tv-2","episode":42})
        )
        .unwrap_err()
        .status,
        404
    );
    let files = menu(&api, &json!({"view":"library.files","item":"tv:2"})).unwrap();
    assert_eq!(files["rows"][0]["play"]["alternate"], "clip");
    assert_eq!(
        api.posts.take(),
        vec![("/shelves/files".into(), json!({"item":"tv:2"}))]
    );
    let home = menu(&api, &json!({"view":"queue.home"})).unwrap();
    menu(&api, &home["rows"][0]["run"]).unwrap();
    assert_eq!(api.posts.borrow()[0].0, "/sync");
    assert_eq!(
        api.posts.borrow()[0].1,
        json!({"changes":{"queue":["episode-40"]},"expectedQueueRevision":"10"})
    );
    let changed =
        json!({"view":"queue.edit","index":0,"type":"movie","id":2,"version":"10","move":"remove"});
    assert_eq!(menu(&api, &changed).unwrap_err().status, 409);
    assert_eq!(
        menu(
            &api,
            &json!({"view":"queue.edit","version":"7","move":"clear"})
        )
        .unwrap_err()
        .status,
        409
    );
    menu(
        &api,
        &json!({"view":"queue.observe","type":"episode","id":40,"start":true}),
    )
    .unwrap();
    assert_eq!(
        api.posts.borrow()[1].1,
        json!({"changes":{"queue":["movie:1"]},"expectedQueueRevision":"10"})
    );
    menu(
        &api,
        &json!({"view":"library.playback","scope":"tv-2","kind":"sub","language":"fra"}),
    )
    .unwrap();
    assert_eq!(
        api.posts.borrow()[2].1,
        json!({"changes":{"languages":{"tv-2":{"audio":"jpn","sub":"fra"}}}})
    );
    assert!(api.posts.borrow().iter().all(|(path, _)| path == "/sync"));
}
#[test]
fn remote_commands_target_the_selected_movie_and_require_a_desktop() {
    let mut api = fixture();
    let state = menu(&api, &json!({"view":"pc.state"})).unwrap();
    menu(&api, &state["rows"][0]["run"]).unwrap();
    assert_eq!(
        api.posts.borrow()[0],
        (
            "/remote/command".into(),
            json!({"expect":{"type":"movie","id":5},"action":"pause"})
        )
    );
    api.standalone = true;
    assert_eq!(
        menu(&api, &state["rows"][0]["run"]).unwrap_err().status,
        404
    );
    assert_eq!(api.posts.borrow().len(), 1);
    assert_eq!(
        string_params(json!({"skip":false,"season":0,"unused":"","id":null})),
        json!({"skip":"false","season":"0"})
    );
}
#[test]
fn playlists_require_current_order_and_lyrics_use_media_seconds() {
    let mut api = fixture();
    let playlist = menu(&api, &json!({"view":"music.playlist","id":1})).unwrap();
    let opts = &find(&playlist, "Two")["group"]["rows"];
    assert_eq!(
        menu(&api, &opts[0]["run"]).unwrap()["songs"],
        json!([13, 14])
    );
    menu(&api, &opts[1]["run"]).unwrap();
    assert_eq!(
        api.posts.borrow()[0].1,
        json!({"id":1,"expected":[12,13,14],"trackIds":[13,12,14]})
    );
    let stale = add(opts[1]["run"].clone(), json!({"version":56}));
    assert_eq!(menu(&api, &stale).unwrap_err().status, 409);
    assert_eq!(api.posts.borrow().len(), 1);
    assert_eq!(api.posts.borrow()[0].0, "/music/playlists/tracks");
    let req = json!({"view":"music.lyrics","id":12});
    api.replies["/music/lyrics"] = json!({"text":"[offset:100]\n[00:04.15]A\n[00:08.10]B"});
    let response = menu(&api, &req).unwrap();
    assert_eq!(response["synced"], true);
    assert!((num(&response["lines"][0]["seconds"]) - 4.05).abs() < 0.0001);
    assert_eq!(response["lines"][1]["seconds"], 8.);
    assert_eq!(response["lines"][0]["text"], "A");
    assert_eq!(response["lines"][1]["text"], "B");
    api.replies["/music/lyrics"] = json!({"text":"Morning"});
    assert_eq!(
        menu(&api, &req).unwrap(),
        json!({"synced":false,"lines":[{"text":"Morning","seconds":0}]})
    );
    api.replies["/music/lyrics"] = json!({"instrumental":true});
    let info = menu(&api, &req).unwrap();
    assert_eq!(info["message"], "Instrumental");
    assert_eq!(info["lines"], json!([]));
}
#[test]
fn discovery_targets_one_episode_and_respects_viewer_permissions() {
    let mut api = fixture();
    let req = json!({"view":"catalog.title","kind":"tv","id":2});
    let title = menu(&api, &req).unwrap();
    let season = &find(&title, "Season 1")["group"]["rows"];
    assert!(array(&season[0]["group"]["rows"])
        .iter()
        .all(|r| r["run"]["pack"] == true && r["confirm"].is_string()));
    let req_play = add(
        season[1]["group"]["rows"][0]["run"].clone(),
        json!({"request":"session-1"}),
    );
    let stream = menu(&api, &req_play).unwrap();
    assert_eq!(stream, json!({"play":api.replies["/catalog/stream"]}));
    assert_eq!(
        api.posts.borrow()[0],
        (
            "/catalog/stream".into(),
            json!({"kind":"tv","id":2,"quality":"1080p","season":1,"episode":1,"fullSeason":false,"request":"session-1"})
        )
    );
    menu(
        &api,
        &find(&title, "Rate this title")["group"]["rows"][0]["run"],
    )
    .unwrap();
    assert_eq!(
        api.posts.borrow()[1],
        (
            "/catalog/ratings".into(),
            json!({"id":2,"kind":"tv","value":"love"})
        )
    );
    api.replies["/catalog/title"]["complete"] = json!(false);
    api.replies["/catalog/title"]["episodes"][0]["air_date"] = json!("2099-12-27");
    let partial = menu(&api, &req).unwrap();
    let episode = &find(&partial, "Season 1")["group"]["rows"][0];
    assert!(text(&episode["label"]).contains("2099-12-27"));
    assert_eq!(episode["group"]["rows"][0]["run"]["episode"], 1);
    assert!(!array(&episode["group"]["rows"])
        .iter()
        .any(|r| r["run"]["pack"] == true));
    api.replies["/catalog/title"]["allowed"] = json!(false);
    let read_only = menu(&api, &req).unwrap();
    let episode = &find(&read_only, "Season 1")["group"]["rows"][0];
    assert!(text(&episode["info"]).contains("Sunrise"));
    assert!(episode["group"].is_null() && episode["run"].is_null());
    api.adult = false;
    assert_eq!(menu(&api, &req).unwrap_err().status, 403);
    assert_eq!(
        menu(&api, &json!({"view":"music.store"}))
            .unwrap_err()
            .status,
        403
    );
    assert_eq!(
        menu(&api, &json!({"view":"library.meta"}))
            .unwrap_err()
            .status,
        403
    );
    assert_eq!(
        menu(&api, &json!({"view":"/admin/status"}))
            .unwrap_err()
            .status,
        404
    );
}
#[test]
fn verification_qr_stays_local() {
    let mut api = fixture();
    let mut intent = json!({"view":"catalog.monitor","stream":true,"request":"1","origin":"https://example.org:8732"});
    let result = menu(&api, &intent).unwrap();
    assert_eq!(result["state"], "verify");
    assert!(text(&result["image"]).starts_with("R0lGOD"));
    assert!(!result.to_string().contains("example-id"));
    for origin in [
        "file://private",
        "https://test.invalid/other",
        "https://other@server.invalid",
    ] {
        intent["origin"] = json!(origin);
        let error = menu(&api, &intent).unwrap_err();
        assert_eq!(error.status, 400);
        assert!(error.message.contains("valid server address"));
    }
    api.replies["/catalog/trailer"] = json!({"videoUrl":"http://localhost/video"});
    let trailer = json!({"view":"catalog.trailer","id":42,"kind":"tv"});
    assert_eq!(menu(&api, &trailer).unwrap_err().status, 404);
}
