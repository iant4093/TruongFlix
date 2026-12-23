use super::*;

fn episode(file: i64, episode: i64, seconds: i64) -> Value {
    json!({"media_type":"episode","media_id":file,"series_id":file,"series_title":"Harbour Watch",
        "season_number":1,"episode_number":episode,"day":"2026-04-07","seconds":seconds,
        "genres":"[\"Adventure\",\"Action\",\"Sci-Fi & Fantasy\"]"})
}

#[test]
fn combines_reimports_only_for_unambiguous_titles() {
    let mut rows = vec![
        episode(1, 1, 200),
        episode(2, 1, 200),
        episode(3, 2, 320),
        episode(4, 1, 600),
    ];
    rows[0]["tmdb_id"] = json!(71);
    rows[0]["release_year"] = json!(2024);
    rows[1]["series_title"] = json!("  harbour  WATCH ");
    rows[2]["tmdb_id"] = json!(71);
    rows[2]["poster"] = json!("cover");
    rows[3]["series_title"] = json!("Another show");
    let result = summary(2026, &rows, &[], &[]);
    let stats = &result["stats"];
    assert_eq!(stats["seconds"], 1320.);
    assert_eq!(stats["episodes"], 3);
    assert_eq!(stats["shows"], 2);
    assert_eq!(stats["binge"]["episodes"], 2);
    assert_eq!(stats["topShows"][0]["seconds"], 720.);
    assert_eq!(stats["topShows"][0]["poster"], "cover");
    assert_eq!(stats["topGenres"][0]["name"], "Action & Adventure");
    assert_eq!(stats["topGenres"][0]["seconds"], 1320.);
    rows[1]["tmdb_id"] = json!(72);
    rows[1]["release_year"] = json!(1992);
    let stats = &summary(2026, &rows, &[], &[])["stats"];
    assert_eq!(stats["shows"], 3);
    assert_eq!(stats["episodes"], 4);
    assert!(stats["binge"].is_null());
}

#[test]
fn games_keep_estimated_time_out_of_daily_records() {
    let session = |day: &str, seconds: u64, estimated: bool| {
        json!({
            "slug":"g","title":"Game","seconds":seconds,"startedAt":format!("{day}T19:30:00"),
            "genres":["Racing"],"estimated":estimated,
        })
    };
    let games = vec![
        session("2026-01-02", 9000, true),
        session("2026-02-27", 300, false),
        session("2026-02-27", 900, false),
        session("2026-02-28", 600, false),
        session("2025-02-03", 30, false),
        session("invalid", 300, false),
    ];
    let report = summary(2026, &[], &[], &games);
    assert_eq!(report["years"], json!([2026, 2025]));
    let stats = &report["gameStats"];
    assert_eq!(stats["seconds"], 10800.);
    assert_eq!(stats["sessions"], 3);
    assert_eq!(stats["averageSession"], 600.);
    assert_eq!(stats["longestSession"]["seconds"], 900.);
    assert_eq!(stats["busiestDay"]["seconds"], 1200.);
    assert_eq!(stats["longestStreak"]["days"], 2);
    assert_eq!(stats["timeOfDay"]["part"], "evening");
    assert_eq!(stats["shared"], true);
    assert!(stats["months"].is_null());
    assert!(summary(2025, &[], &[], &games)["gameStats"].is_null());
}

#[test]
fn music_uses_local_time_and_counts_repeats() {
    let played = |day: u32, track: u32, seconds: Value, genre: &str| {
        json!({
            "playedAt":Local.with_ymd_and_hms(2026,3,day,19,0,0).single().unwrap().timestamp_millis(),
            "trackId":track,"albumId":4,"title":format!("Song {track}"),"artist":"Orbit",
            "seconds":seconds,"duration":100,"genre":genre,"art":format!("{track}.jpg"),
        })
    };
    let plays = vec![
        played(4, 1, json!(90), "indie"),
        played(4, 1, json!(90), "indie"),
        played(4, 1, json!(90), "indie"),
        played(3, 2, Value::Null, "Indie;Rock"),
    ];
    let report = summary(2026, &[], &plays, &[]);
    let stats = &report["musicStats"];
    assert_eq!(stats["seconds"], 370.);
    assert_eq!(stats["plays"], 4);
    assert_eq!(stats["topSongs"][0]["plays"], 3);
    assert_eq!(stats["topArtists"][0]["art"], "1.jpg");
    assert_eq!(stats["topGenres"][0]["name"], "Indie");
    assert_eq!(stats["topGenres"][0]["seconds"], 370.);
    assert_eq!(stats["onRepeat"]["plays"], 3);
    assert_eq!(stats["firstSong"]["title"], "Song 2");
    assert_eq!(stats["timeOfDay"]["part"], "evening");
    assert_eq!(stats["busiestDay"]["day"], "2026-03-04");
    assert_eq!(stats["longestStreak"]["days"], 2);
    assert!(stats["months"].is_null());
    assert!(summary(2025, &[], &plays, &[])["musicStats"].is_null());
}

fn game(slug: &str, time: &str, seconds: i64) -> Value {
    json!({"slug":slug,"title":slug.to_uppercase(),"cover":format!("{slug}.jpg"),"startedAt":time,"seconds":seconds,"estimated":false})
}

#[test]
fn game_totals_rank_reinstalls_once_using_the_latest_title_and_cover() {
    let mut sessions = vec![
        game("a", "2026-03-01", 3600),
        game("a", "2026-03-01", 1800),
        game("b", "2026-04-10", 14400),
        game("c", "2026-05-02", 600),
        game("a", "2026-06-01", 3600),
        game("d", "2025-12-31", 32400),
        game("e", "2026-01-05", 72000),
    ];
    sessions[4]["title"] = json!("A Remastered");
    sessions[4]["cover"] = json!("a2.jpg");
    sessions[6]["estimated"] = json!(true);
    let report = summary(2026, &[], &[], &sessions);
    let w = &report["gameStats"];
    assert_eq!(w["seconds"], 96000.);
    assert_eq!(w["games"], 4);
    assert_eq!(w["sessions"], 5);
    let top = w["topGames"].as_array().unwrap();
    assert_eq!(
        top.iter().map(|g| text(&g["slug"])).collect::<Vec<_>>(),
        ["e", "b", "a", "c"]
    );
    assert_eq!(
        top[2],
        json!({"slug":"a","title":"A Remastered","cover":"a2.jpg","seconds":9000.,"sessions":3})
    );
    assert_eq!(
        w["longestSession"],
        json!({"title":"B","cover":"b.jpg","seconds":14400.,"day":"2026-04-10"})
    );
    assert!(w["busiestDay"].is_null());
    assert!(summary(2024, &[], &[], &sessions)["gameStats"].is_null());
    sessions.extend([game("f", "2026-04-01", 660), game("g", "2026-05-01", 720)]);
    assert_eq!(
        summary(2026, &[], &[], &sessions)["gameStats"]["topGames"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
}

#[test]
fn game_days_genres_streaks_and_time_of_day_follow_recorded_times() {
    let mut sessions = vec![
        game("a", "2026-03-01T22:00:00", 3600),
        game("a", "2026-03-02T23:00:00", 3600),
        game("b", "2026-03-03T14:00:00", 1800),
        game("b", "2026-05-10T23:00:00", 1800),
        game("c", "2026-06-01T12:00:00", 7200),
    ];
    sessions[4]["estimated"] = json!(true);
    for (s, genres) in sessions.iter_mut().zip([
        json!(["Action", "RPG"]),
        json!(["action", "RPG"]),
        json!(["Puzzle"]),
        json!(["Puzzle"]),
        json!(["Racing"]),
    ]) {
        s["genres"] = genres;
    }
    let report = summary(2026, &[], &[], &sessions);
    let w = &report["gameStats"];
    assert_eq!(w["days"], 4);
    assert_eq!(
        w["longestStreak"],
        json!({"days":3,"from":"2026-03-01","to":"2026-03-03"})
    );
    assert_eq!(w["averageSession"], 2700.);
    assert_eq!(
        w["topGenres"],
        json!([
            {"name":"Action","seconds":7200.},{"name":"Racing","seconds":7200.},
            {"name":"RPG","seconds":7200.},{"name":"Puzzle","seconds":3600.}
        ])
    );
    assert_eq!(w["timeOfDay"], json!({"part":"night","share":9000./10800.}));
    assert_eq!(w["months"][2], 9000.);
    assert_eq!(w["months"][4], 1800.);
    assert_eq!(w["shared"], true);
}

#[test]
fn game_stats_ignore_invalid_dates_negative_time_and_empty_years() {
    let midnight = Local
        .with_ymd_and_hms(2026, 1, 2, 0, 30, 0)
        .single()
        .unwrap()
        .to_rfc3339();
    let mut data = vec![
        game("a", &midnight, 600),
        game("b", "bad", 600),
        game("c", "2026-01-01", -5),
        game("d", "2025-05-01", 0),
        game("e", "2024-05-01", 30),
    ];
    data[0]["profileId"] = json!(1);
    let report = summary(2026, &[], &[], &data);
    assert_eq!(report["years"], json!([2026, 2024]));
    let w = &report["gameStats"];
    assert_eq!(w["seconds"], 600.);
    assert_eq!(w["games"], 1);
    assert_eq!(w["days"], 1);
    assert_eq!(w["sessions"], 1);
    assert_eq!(w["shared"], false);
    assert_eq!(w["longestSession"]["day"], "2026-01-02");
    assert_eq!(w["topGenres"], json!([]));
    assert!(summary(2024, &[], &[], &data)["gameStats"].is_null());
    assert!(summary(2026, &[], &[], &[])["gameStats"].is_null());
    data[0]["estimated"] = json!(true);
    let estimated = summary(2026, &[], &[], &data);
    let e = &estimated["gameStats"];
    assert_eq!(e["sessions"], 0);
    assert_eq!(e["days"], 0);
    assert!(e["longestSession"].is_null());
    for field in [
        "busiestDay",
        "averageSession",
        "longestStreak",
        "timeOfDay",
        "months",
    ] {
        assert!(w[field].is_null() && e[field].is_null());
    }
}

fn track(title: &str, date: &str, hour: u32, seconds: Value) -> Value {
    let at = NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .unwrap()
        .and_hms_opt(hour, 0, 0)
        .unwrap();
    json!({"trackId":title.as_bytes()[0],"title":title,"artist":"Luma Vale",
        "album":"Neon Harbour","albumId":1,"albumArtist":"Luma Vale","genre":"Synth Pop",
        "art":format!("{title}.jpg"),"duration":200,"playedAt":Local.from_local_datetime(&at).single().unwrap().timestamp_millis(),
        "seconds":seconds})
}

#[test]
fn music_ranks_by_plays_and_artists_by_time_without_counting_featured_artists_twice() {
    let mut tracks = vec![
        track("Glass Tides", "2026-01-03", 23, json!(180)),
        track("Afterglow", "2026-03-01", 20, Value::Null),
        track("Glass Tides", "2026-03-02", 23, json!(180)),
        track("Glass Tides", "2026-03-02", 23, json!(180)),
        track("Glass Tides", "2026-03-02", 23, json!(180)),
        track("Copper Moon", "2026-03-03", 20, json!(600)),
        track("Weightless", "2026-03-03", 9, json!(300)),
        track("Old Song", "2025-12-31", 20, json!(9999)),
    ];
    for item in &mut tracks[5..7] {
        item["album"] = json!("Paper Satellites");
        item["albumId"] = json!(2);
        item["albumArtist"] = json!("The Quiet Orbit");
    }
    tracks[5]["artist"] = json!("The Quiet Orbit feat. Luma Vale");
    tracks[5]["genre"] = json!("Indie; Dream Pop");
    tracks[6]["artist"] = json!("The Quiet Orbit");
    tracks[6]["genre"] = json!("indie");
    let report = summary(2026, &[], &tracks, &[]);
    assert_eq!(report["years"], json!([2026, 2025]));
    let w = &report["musicStats"];
    assert_eq!(w["seconds"], 1820.);
    assert_eq!(w["plays"], 7);
    assert_eq!(w["songs"], 4);
    assert_eq!(w["albums"], 2);
    assert_eq!(w["days"], 4);
    assert_eq!(w["topSongs"][0]["title"], "Glass Tides");
    assert_eq!(w["topSongs"][0]["plays"], 4);
    assert_eq!(w["artists"], 2);
    assert_eq!(w["topArtists"][0]["name"], "Luma Vale");
    let band = &w["topArtists"][1];
    assert_eq!(band["name"], "The Quiet Orbit");
    assert_eq!(band["seconds"], 900.);
    assert_eq!(band["songs"], 2);
    assert_eq!(band["plays"], 2);
    assert!(text(&band["art"]).ends_with(".jpg"));
    assert_eq!(w["topAlbums"][0]["title"], "Neon Harbour");
    assert_eq!(w["topAlbums"][1]["title"], "Paper Satellites");
    assert_eq!(
        w["topGenres"],
        json!([{"name":"Synth Pop","seconds":920.},{"name":"Indie","seconds":900.},{"name":"Dream Pop","seconds":600.}])
    );
    assert_eq!(
        w["longestStreak"],
        json!({"days":3,"from":"2026-03-01","to":"2026-03-03"})
    );
    assert_eq!(w["onRepeat"]["title"], "Glass Tides");
    assert_eq!(w["onRepeat"]["day"], "2026-03-02");
    assert_eq!(w["onRepeat"]["plays"], 3);
    assert_eq!(
        w["busiestDay"],
        json!({"day":"2026-03-03","seconds":900.,"plays":2})
    );
    assert_eq!(w["firstSong"]["title"], "Glass Tides");
    assert_eq!(w["firstSong"]["day"], "2026-01-03");
    assert_eq!(w["timeOfDay"]["part"], "evening");
    assert_eq!(w["months"][0], 180.);
    assert_eq!(w["months"][2], 1640.);
}

#[test]
fn music_requires_a_minute_of_listening_and_multiple_plays_for_extra_stats() {
    let mut played = track("Only", "2026-05-01", 12, json!(40));
    assert!(summary(2026, &[], &[], &[])["musicStats"].is_null());
    assert!(summary(2026, &[], &[played.clone()], &[])["musicStats"].is_null());
    played["seconds"] = json!(240);
    played["genre"] = Value::Null;
    let report = summary(2026, &[], &[played.clone()], &[]);
    let w = &report["musicStats"];
    assert_eq!(w["seconds"], 240.);
    for key in ["plays", "songs", "artists", "albums", "days"] {
        assert_eq!(w[key], 1)
    }
    assert_eq!(w["topGenres"], json!([]));
    for field in [
        "longestStreak",
        "busiestDay",
        "onRepeat",
        "timeOfDay",
        "firstSong",
        "months",
    ] {
        assert!(w[field].is_null())
    }
    let tracks = [
        played.clone(),
        played,
        track("B", "2026-05-02", 21, json!(100)),
    ];
    assert!(summary(2026, &[], &tracks, &[])["musicStats"]["onRepeat"].is_null());
}

#[test]
fn local_day_parts_and_streaks_use_calendar_boundaries() {
    let mut calendar = Calendar::default();
    assert!(calendar.longest(1).is_none());
    let day = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
    for (hour, expected) in [
        (4, "night"),
        (5, "morning"),
        (11, "morning"),
        (12, "afternoon"),
        (16, "afternoon"),
        (17, "evening"),
        (21, "evening"),
        (22, "night"),
        (0, "night"),
    ] {
        let mut single = Calendar::default();
        single.record(day, 60., Some(hour));
        assert!(single.parts.contains_key(expected));
    }
    for d in [1, 3, 4, 5, 4] {
        calendar.record(day.with_day(d).unwrap(), 60., None);
    }
    assert_eq!(
        calendar.longest(1).unwrap(),
        json!({"days":3,"from":"2026-01-03","to":"2026-01-05"})
    );
}
