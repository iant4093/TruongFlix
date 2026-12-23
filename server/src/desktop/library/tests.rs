use super::{home, title, visible};
use crate::{
    json,
    models::{RemoteLibrary, RemoteTitle},
    Value,
};
use rusqlite::Connection;

fn fixture() -> (Connection, Value, Value) {
    let db = Connection::open_in_memory().unwrap();
    let card = "id INTEGER PRIMARY KEY,tmdb_id,title,overview,year,genres,cast_crew,poster_path,
        backdrop_path,logo_path,vote_average,created_at,imdb_id,imdb_rating,imdb_votes,rt_score,
        metacritic,certification";
    let file =
        "file_path,resolution,hdr_format,file_size,audio_codec,video_codec,runtime,media_info,
        awaiting_download DEFAULT 0, watched DEFAULT 1, last_watched_at DEFAULT 'legacy'";
    db.execute_batch(&format!("CREATE TABLE movies({card},{file},tagline,stinger,collection_id,collection_name);
       CREATE TABLE tv_series({card},imdb_season_ratings,tmdb_status,next_episode);
       CREATE TABLE episodes(id INTEGER PRIMARY KEY,series_id,season_number,episode_number,title,overview,still_path,{file});
       CREATE TABLE profile_state(profile_id,media_type,media_id,progress_seconds,duration_seconds,watched,
         my_list,last_watched_at,watch_changed_at,PRIMARY KEY(profile_id,media_type,media_id));
       CREATE TABLE browse_saved(profile_id,kind,tmdb_id);
       CREATE TABLE video_libraries(root,name);
       CREATE TABLE metadata_overrides(item,data);
       CREATE TABLE artwork_overrides(item,data);")).unwrap();
    db.execute_batch(r#"
       INSERT INTO movies(id,tmdb_id,title,file_path,resolution,year,certification,collection_id,awaiting_download) VALUES
         (1,51,'Aurora','/family/A.mp4','HD',2022,'PG',9,0),
         (2,51,'Aurora','/family/B.mp4','4K',2022,'PG',9,0),
         (3,53,'Early','/family/C.mp4','HD',2020,'PG',9,0),
         (4,54,'Late','/family/D.mp4','HD',2023,'R',9,0),
         (5,55,'Remote','/family-private/file.mp4','HD',2021,'G',9,0),
         (6,56,'Pending','/family/E.mp4','HD',2021,'G',9,1),
         (7,51,'Extra copy','/private/F.mp4','4K',2022,'PG',9,0);
       UPDATE movies SET genres='["Science Fiction"]',media_info='{"duration":1800}',collection_name='Aurora Set',
         file_size=1073741824, video_codec='AVC', audio_codec='Atmos, 5.1', stinger='both',
         cast_crew='[{"id":18,"name":"V","character":"W"},{"name":"X","job":"Director"},{"name":"Y","job":"Editor"}]';
       INSERT INTO tv_series(id,tmdb_id,title,certification,imdb_season_ratings,next_episode) VALUES
         (21,42,'Orbit','TV-PG','{"1":{"rating":8.1}}','{"season":2,"episode":2,"air_date":"2999-04-12"}'),
         (22,44,'Not ready','TV-PG',NULL,NULL),(23,43,'Secret','TV-G',NULL,NULL);
       INSERT INTO episodes(id,series_id,season_number,episode_number,title,file_path,resolution,awaiting_download) VALUES
         (11,21,1,1,'First','/family/pilot.mp4','HD',0),
         (12,21,1,2,'Second','/family/next.mp4','HD',0),
         (13,21,1,2,'Copy','/family/copy.mkv','4K',0),
         (14,21,1,3,'Not yet','/family/later.mp4','HD',1),
         (15,21,1,4,'Other folder','/elsewhere/final.mp4','HD',0),
         (16,22,1,1,'Waiting','/family/wait.mp4','HD',1),
         (17,23,1,1,'Hidden','/private/secret.mp4','HD',0),
         (18,21,0,1,'Special','/family/special.mp4','HD',0);
       UPDATE episodes SET runtime=30,media_info='invalid';
       INSERT INTO profile_state VALUES
         (9,'movie',1,600,NULL,0,0,'2026-03-11',NULL),
         (9,'movie',2,1800,1800,1,1,'2026-03-10',NULL),
         (9,'episode',11,1800,1800,1,0,'2026-03-12',NULL),
         (9,'episode',18,1800,1800,1,0,'2026-03-13',NULL),
         (9,'tv',21,0,0,0,0,'2026-03-13',NULL),
         (10,'movie',3,125,7200,0,1,'2026-03-14',NULL);
       INSERT INTO video_libraries VALUES ('/family','Family');
       INSERT INTO browse_saved VALUES (9,'tv',42);
       INSERT INTO metadata_overrides VALUES
         ('movie:51','{"title":"North","overview":"A film","genres":["Sci-Fi & Fantasy"]}'),
         ('tv:42','not valid JSON');
       INSERT INTO artwork_overrides VALUES
         ('movie:51','{"poster":"chosen.jpg","backdrop":"https://image.tmdb.org/t/p/original/sky.jpg"}');
    "#).unwrap();
    (
        db,
        json!({"id":9,"role":"viewer","maturity":"kids","video_access":"[\"/family\"]"}),
        json!({"incompleteFiles":["/family/copy.mkv"]}),
    )
}

#[test]
fn home_applies_profile_state_and_discards_legacy_and_unavailable_rows() {
    let (db, p, settings) = fixture();
    let library = home(&db, &p, &settings).unwrap();
    let result = serde_json::from_value::<RemoteLibrary>(library.clone()).unwrap();
    assert_eq!(result.all.len(), 3);
    assert!(!library.to_string().contains("/family/"));
    assert_eq!(library["featured"]["key"], "movie-1");
    assert_eq!(library["all"][0]["title"], "North");
    assert_eq!(library["all"][0]["libraries"], json!(["Family"]));
    assert_eq!(library["all"][0]["poster"], "chosen.jpg");
    assert_eq!(
        library["all"][0]["backdrop"],
        "https://image.tmdb.org/t/p/w1280/sky.jpg"
    );
    assert_eq!(library["all"][0]["badges"], json!(["HD", "Atmos", "5.1"]));
    assert_eq!(library["all"][1]["watched"], false);
    assert!(library["all"][1]["lastWatchedAt"].is_null());
    assert_eq!(library["rows"][0]["title"], "Continue Watching");
    let active = &library["rows"][0]["items"];
    assert_eq!(active[0]["hint"], "S1:E2 · Next Up");
    assert_eq!(active[1]["hint"], "20m left");
    assert_eq!(library["rows"][1]["title"], "My List");
    assert_eq!(result.rows[1].items.len(), 2);
    assert!(result
        .rows
        .iter()
        .any(|r| r.title == "Sci-Fi" && r.items.len() == 2));
    let unrestricted = home(&db, &json!({"id":10,"maturity":"all"}), &settings).unwrap();
    let other = unrestricted.to_string();
    assert!(other.contains("Late") && other.contains("Secret") && other.contains("Remote"));
    assert!(!other.contains("Pending") && !other.contains("Not ready"));
}

#[test]
fn movie_aliases_keep_only_visible_versions_in_title_collections_and_history() {
    let (db, p, mut settings) = fixture();
    let result = title(&db, &p, &settings, "movie-2").unwrap();
    serde_json::from_value::<RemoteTitle>(result.clone()).unwrap();
    assert_eq!(result["item"]["key"], "movie-1");
    assert_eq!(result["versions"][0]["id"], 2);
    assert_eq!(result["versions"][1]["label"], "1080p · AVC · 1.0 GB");
    assert_eq!(result["play"]["resume"], 600.);
    assert_eq!(result["cast"], json!(["V"]));
    assert_eq!(result["people"][0]["role"], "W");
    assert_eq!(result["crew"][0]["name"], "X");
    assert_eq!(result["collection"]["items"].as_array().unwrap().len(), 2);
    assert_eq!(result["collection"]["items"][0]["key"], "movie-3");
    assert_eq!(result["similar"][0]["title"], "Early");
    for key in [
        "movie-4",
        "movie-5",
        "movie-6",
        "movie-7",
        "tv-23",
        "movie-1/",
        "episode-11",
    ] {
        assert_eq!(title(&db, &p, &settings, key).unwrap_err().status, 404);
    }
    let keys = visible(&db, &p, &settings).unwrap();
    assert_eq!(keys[&("movie".into(), 2)], "movie-1");
    assert_eq!(keys[&("episode".into(), 13)], "tv-21");
    assert_eq!(keys.len(), 7);
    settings["incompleteFiles"] = json!(["/family/A.mp4"]);
    let ready = title(&db, &p, &settings, "movie-1").unwrap();
    assert_eq!(ready["item"]["key"], "movie-2");
    assert_eq!(ready["versions"].as_array().unwrap().len(), 1);
    assert_eq!(
        visible(&db, &p, &settings).unwrap()[&("movie".into(), 1)],
        "movie-2"
    );
}

#[test]
fn episode_selection_handles_specials_multiple_files_and_explicit_watch_changes() {
    let (db, p, settings) = fixture();
    let result = title(&db, &p, &settings, "tv-21").unwrap();
    serde_json::from_value::<RemoteTitle>(result.clone()).unwrap();
    assert_eq!(result["episodes"].as_array().unwrap().len(), 3);
    assert_eq!(result["play"]["label"], "Orbit · S1:E2 “Second”");
    assert_eq!(result["play"]["id"], 12);
    assert_eq!(result["item"]["seasonCount"], 2);
    assert_eq!(result["item"]["nextAir"], "S2:E2 · Apr 12");
    assert_eq!(result["seasonRatings"]["1"], 8.1);
    assert_eq!(
        result["episodes"][2]["versions"].as_array().unwrap().len(),
        2
    );
    assert_eq!(
        title(&db, &p, &json!({}), "tv-21").unwrap()["play"]["id"],
        13
    );
    db.execute_batch(
        "INSERT INTO profile_state VALUES
       (9,'episode',13,1800,1800,1,0,'2026-03-15','2026-03-15'),
       (9,'episode',12,450,0,0,0,'2026-03-14','2026-03-16')",
    )
    .unwrap();
    let resume = title(&db, &p, &json!({}), "tv-21").unwrap();
    assert_eq!(resume["episodes"][2]["progress"], 0.25);
    assert_eq!(resume["play"]["resume"], 450.);
    assert_eq!(resume["play"]["id"], 12);
    // A completed copy is being replaced. Keep the independent progress on
    // the ready file, even when the aggregate card still shows watched.
    db.execute(
        "UPDATE profile_state SET watch_changed_at='2026-03-17' WHERE media_id=13",
        [],
    )
    .unwrap();
    let home = home(&db, &p, &settings).unwrap();
    assert_eq!(home["rows"][0]["items"][0]["hint"], "S1:E2 · 23m left");
}

#[test]
fn malformed_scopes_fail_closed_and_windows_roots_are_case_insensitive() {
    let (db, mut p, settings) = fixture();
    db.execute_batch(
        r#"INSERT INTO movies(id,tmdb_id,title,file_path,certification) VALUES
        (20,80,'Visible','D:\Library\Movie.mp4','G'),
        (21,81,'Sibling','D:\Library 2\Movie.mp4','G'),
        (22,82,'Parent','D:\Library\..\Private\Movie.mp4','G'),
        (23,83,'Too old','D:\Library\Restricted.mp4','PG-13')"#,
    )
    .unwrap();
    p["video_access"] = json!("bad");
    assert!(visible(&db, &p, &settings).unwrap().is_empty());
    p["video_access"] = json!(json!([r"d:\library\"]).to_string());
    let keys = visible(&db, &p, &settings).unwrap();
    assert_eq!(keys.len(), 1);
    assert_eq!(keys[&("movie".into(), 20)], "movie-20");
    p["maturity"] = json!("teen");
    assert_eq!(visible(&db, &p, &settings).unwrap().len(), 2);
}

#[test]
fn large_libraries_keep_all_search_results_but_bound_shelf_lengths() {
    let (db, p, settings) = fixture();
    db.execute_batch(r#"WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<65)
        INSERT INTO movies(id,title,file_path,year,genres,certification,created_at,vote_average)
        SELECT 100+n,'Title '||n,'/family/title-'||n,2000+n,'["Action","Adventure"]','G',2000+n,n FROM seq"#).unwrap();
    let result = home(&db, &p, &settings).unwrap();
    let rows = result["rows"].as_array().unwrap();
    let items = |name: &str| {
        rows.iter().find(|row| row["title"] == name).unwrap()["items"]
            .as_array()
            .unwrap()
    };
    assert_eq!(result["all"].as_array().unwrap().len(), 68);
    assert_eq!(items("Recently Added").len(), 24);
    assert_eq!(items("Movies").len(), 40);
    assert_eq!(items("Action & Adventure").len(), 40);
    assert_eq!(items("Action & Adventure")[0]["title"], "Title 65");
    assert_eq!(items("Action & Adventure")[1]["title"], "Title 64");
}

fn technical_fixture() -> (Connection, Value, Value) {
    let (db, p, mut settings) = fixture();
    db.execute_batch(r#"
       ALTER TABLE tv_series ADD COLUMN number_of_seasons INTEGER DEFAULT 1;
       CREATE TABLE subtitles(media_type,media_id,language);
       CREATE TABLE season_cache(series_tmdb_id,season_number,episodes);
       CREATE TABLE library_studios(item,studios);
       CREATE TABLE collections(id,name,backdrop_path,parts);
       INSERT INTO collections VALUES
         (9,'Aurora Set','collection.jpg','[{"title":"Unseen","tmdb_id":54}]'),
         (10,'Private','hidden.jpg','[{"title":"Hidden","tmdb_id":55}]');
       INSERT INTO library_studios VALUES ('movie:51','["Night Sky"]'),('tv:42','not json');
       INSERT INTO season_cache VALUES (42,1,'[{"episode_number":1},{"episode_number":2}]');
       UPDATE tv_series SET tmdb_status='Ended';
       INSERT INTO subtitles VALUES ('movie',1,'spa'),('episode',11,'fra'),('episode',13,'deu');
       UPDATE movies SET vote_average=7.5,imdb_rating=8.2,media_info='{"duration":1800,
          "subs":[{"lang":"eng","forced":true},{"lang":"ita"},{}],
          "audio":[{"codec":"aac","lang":"eng"},{"codec":"ac3","lang":"eng"}]}' WHERE id=1;
       UPDATE movies SET collection_id=10 WHERE id=5;
       UPDATE episodes SET file_size=500,video_codec='AVC',audio_codec='5.1';
       UPDATE episodes SET hdr_format='Dolby Vision',video_codec='HEVC',audio_codec='TrueHD, Atmos' WHERE id=13;
       UPDATE episodes SET media_info='{"audio":[{"codec":"aac","lang":"fra"}],"subs":[{"lang":"eng","forced":true}]}'
         WHERE id IN (11,12);
       UPDATE metadata_overrides SET data='{"tags":["favorite"],"edition":"Extended","sortTitle":"A"}' WHERE item='movie:51';
    "#).unwrap();
    settings["mediaDirectories"] = json!(["/family/", "/private"]);
    settings["incompleteFiles"] = json!(["/family/copy.mkv", "/family/C.mp4"]);
    (db, p, settings)
}

#[test]
fn technical_filters_use_the_playable_copy_and_deduplicate_episode_runtime() {
    let (db, p, mut settings) = technical_fixture();
    let index = super::technical::index(&db, &p, &settings).unwrap();
    let movie = &index["facts"]["movie:51"];
    assert_eq!(movie["copies"], true);
    assert_eq!(movie["library"], json!(["Family"]));
    assert_eq!(movie["people"], json!(["V"]));
    assert_eq!(movie["directors"], json!(["X", "Y"]));
    assert_eq!(movie["studios"], json!(["Night Sky"]));
    assert_eq!(movie["bytes"], 2147483648_i64);
    assert_eq!(movie["partial"], true);
    assert_eq!(movie["minutes"], 30.);
    assert_eq!(movie["left"], 20.);
    assert_eq!(movie["score"], 7.5);
    assert_eq!(movie["tags"], json!(["favorite"]));
    assert_eq!(movie["sortTitle"], "A");
    assert_eq!(movie["edition"], "Extended");
    assert_eq!(movie["audio"], json!(["eng"]));
    assert_eq!(movie["sound"], json!(["Atmos", "5.1", "AAC", "AC3"]));
    assert_eq!(movie["subtitles"], json!(["ita", "und", "spa"]));
    assert!(movie.get("missingSubs").is_none());
    assert_eq!(index["facts"]["movie:53"]["bad"], true);
    let show = &index["facts"]["tv:42"];
    assert_eq!(show["episodes"], 3);
    assert_eq!(show["bytes"], 2000);
    assert_eq!(show["copies"], true);
    assert_eq!(show["left"], 30.);
    assert_eq!(show["minutes"], 90.);
    assert_eq!(show["resolution"], "4K");
    assert_eq!(show["hdr"], "Dolby Vision");
    assert_eq!(show["sound"], json!(["TrueHD", "Atmos", "AAC"]));
    assert_eq!(show["audio"], json!(["fra"]));
    assert_eq!(show["subtitles"], json!(["fra"]));
    assert_eq!(show["missingSubs"], true);
    settings["imdbEnabled"] = json!(true);
    settings["incompleteFiles"] = json!([]);
    let updated = super::technical::index(&db, &p, &settings).unwrap();
    assert_eq!(updated["facts"]["movie:51"]["score"], 8.2);
    let show = &updated["facts"]["tv:42"];
    assert_eq!(show["subtitles"], json!(["fra", "deu"]));
    assert!(show.get("missingSubs").is_none());
}

#[test]
fn technical_completion_requires_every_episode_of_every_finished_season() {
    let (db, p, settings) = technical_fixture();
    let complete = || {
        super::technical::index(&db, &p, &settings).unwrap()["facts"]["tv:42"]["complete"] == true
    };
    assert!(complete());
    for sql in [
        "UPDATE tv_series SET tmdb_status='Returning Series'",
        "UPDATE tv_series SET tmdb_status='Canceled',number_of_seasons=2",
        "INSERT INTO season_cache VALUES (42,2,'[]')",
        "UPDATE season_cache SET episodes='invalid' WHERE season_number=2",
        "UPDATE season_cache SET episodes='[{\"episode_number\":4}]' WHERE season_number=2",
        // A copy in a different folder is outside the profile's scope.
        "UPDATE episodes SET season_number=2 WHERE id=15",
    ] {
        db.execute_batch(sql).unwrap();
        assert!(!complete(), "{sql}");
    }
    db.execute_batch("UPDATE episodes SET file_path='/family/final.mkv' WHERE id=15")
        .unwrap();
    assert!(complete());
}

#[test]
fn technical_index_hides_paths_and_limits_group_details_to_unrestricted_profiles() {
    let (db, mut p, settings) = technical_fixture();
    for maturity in ["kids", "all"] {
        p["maturity"] = json!(maturity);
        let result = super::technical::index(&db, &p, &settings).unwrap();
        assert_eq!(
            result["franchises"],
            json!([{"id":9,"name":"Aurora Set","parts":[]}])
        );
        assert_eq!(result["facts"]["movie:51"]["collection"], 9);
        assert_eq!(result["facts"]["movie:51"]["franchise"], "Aurora Set");
        assert!(!result.to_string().contains("locations"));
        assert!(!result.to_string().contains("/family"));
        assert!(result["facts"].get("movie:55").is_none());
    }
    p["role"] = json!("admin");
    let result = super::technical::index(&db, &p, &settings).unwrap();
    assert_eq!(
        result["facts"]["movie:51"]["locations"],
        json!(["Folder 1 · family", "Folder 2 · private"])
    );
    assert_eq!(result["facts"]["movie:55"]["locations"], json!([]));
    assert!(!result.to_string().contains("/family"));
    assert_eq!(result["franchises"][0]["parts"][0]["title"], "Unseen");
    assert_eq!(result["franchises"][0]["art"], "collection.jpg");
    assert_eq!(result["franchises"][1]["name"], "Private");
}

fn queue(db: &Connection, p: &Value, settings: &Value, query: Value) -> Vec<(Value, String)> {
    let request = crate::library::QueueRequest::parse(&query, 100_000).unwrap();
    super::queue::resolve(db, p, settings, &request).unwrap()
}

#[test]
fn desktop_queue_keeps_requested_order_labels_and_resume_without_exposing_paths() {
    let (db, p, settings) = fixture();
    // Queue reads don't need artwork, My List, libraries, or full detail data.
    db.execute_batch(
        "DROP TABLE artwork_overrides; DROP TABLE video_libraries; DROP TABLE browse_saved;",
    )
    .unwrap();
    let tracks = queue(
        &db,
        &p,
        &settings,
        json!({
            "keys":["movie:53","episode-11","movie:51","movie:51","tv-21","tv:42","movie-1","missing"],
            "first":true
        }),
    );
    // First is evaluated after the caller checks for files on offline drives.
    assert_eq!(tracks.len(), 6);
    let public = tracks.iter().map(|(v, _)| v.clone()).collect::<Vec<_>>();
    assert_eq!(
        public
            .iter()
            .map(|v| v["key"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "movie:53",
            "episode-11",
            "movie:51",
            "tv-21",
            "tv:42",
            "movie-1"
        ]
    );
    assert_eq!(tracks[0].1, "/family/C.mp4");
    assert_eq!(tracks[3].1, "/family/next.mp4");
    assert_eq!(public[1]["type"], "episode");
    assert_eq!(public[1]["label"], "Orbit · S1:E1 “First”");
    assert_eq!(public[1]["resume"], 0.);
    assert_eq!(public[2]["label"], "North");
    assert_eq!(public[2]["resume"], 600.);
    assert_eq!(public[3]["id"], 12);
    assert_eq!(public[4]["id"], 12);
    assert_eq!(public[5]["id"], 1);
    assert!(!json!(public).to_string().contains("/family"));
}

#[test]
fn desktop_queue_limits_copies_seasons_and_shuffle_to_profile_visibility() {
    let (db, p, settings) = fixture();
    let entries = |query: Value| {
        queue(&db, &p, &settings, query)
            .into_iter()
            .map(|(v, _)| v)
            .collect::<Vec<_>>()
    };
    let hidden = [
        "movie:54",
        "movie-4",
        "movie:55",
        "movie:56",
        "tv:44",
        "tv:43",
        "episode-14",
        "episode-15",
        "episode-16",
        "episode-17",
        "episode-13",
        "episode-11/play",
        "movie-7",
    ];
    assert!(entries(json!({"keys":hidden})).is_empty());
    let all = entries(json!({"keys":["tv:42"],"episodes":"all"}));
    assert_eq!(
        all.iter()
            .map(|v| v["id"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [18, 11, 12]
    );
    let seen = entries(json!({"keys":["tv:42"],"season":1,"episodes":"watched"}));
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0]["id"], 11);
    let remaining = entries(json!({"keys":["tv-21","movie:51"],"season":1,"episodes":"unwatched"}));
    assert_eq!(remaining.len(), 2);
    assert_eq!(remaining[0]["id"], 12);
    assert_eq!(remaining[1]["id"], 1);
    assert!(remaining.iter().all(|v| v["resume"] == 0));
    let replacement = queue(
        &db,
        &p,
        &json!({"incompleteFiles":["/family/A.mp4"]}),
        json!({"keys":["movie:51","tv:42"]}),
    );
    assert_eq!(replacement[0].0["id"], 2);
    assert_eq!(replacement[1].0["id"], 13);
    let blocked = json!({"incompleteFiles":["/family/A.mp4","/family/B.mp4","/family/copy.mkv","/family/next.mp4"]});
    assert!(queue(
        &db,
        &p,
        &blocked,
        json!({"keys":["movie:51","tv:42","episode-12"]})
    )
    .is_empty());
}
