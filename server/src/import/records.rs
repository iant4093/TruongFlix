use super::{mapping::Files, *};
use crate::{
    library::{array, num},
    metadata,
    shelves::changes,
    state,
};
use rusqlite::params;

pub(super) fn transfer(
    db: &Connection,
    src: &Backup,
    files: &Files,
    old: i64,
    p: &Value,
    report: &mut Report,
) -> Result<()> {
    let pid = id(&p["id"]);
    let mut listed = HashSet::new();
    for record in rows(
        &src.db,
        "SELECT media_type,media_id,progress_seconds,duration_seconds,watched,my_list,
        CAST(ROUND((julianday(last_watched_at)-2440587.5)*86400000) AS INTEGER) AS stamp
        FROM profile_state WHERE profile_id=?",
        [old],
    )? {
        let kind = text(&record["media_type"]);
        let Some(file) = files.number(kind, id(&record["media_id"])) else {
            continue;
        };
        if record["my_list"] == 1 && kind != "episode" {
            listed.insert(format!("{kind}-{file}"));
        }
        if !matches!(kind, "movie" | "episode") {
            continue;
        }
        let watched = record["watched"] == 1;
        let time = num(&record["progress_seconds"]);
        if !watched && time <= 0. {
            continue;
        }
        let duration = num(&record["duration_seconds"]).max(0.);
        // A partial viewing can predate the first successful duration probe.
        // Preserve that resume point without marking it complete at one second.
        let (position, duration) = if watched {
            (duration.max(1.), duration.max(1.))
        } else if duration == 0. {
            (time, 0.)
        } else {
            (time.min(duration), duration)
        };
        db.prepare_cached(
            "INSERT INTO progress(profile,id,seconds,duration,stamp) VALUES(?,?,?,?,?)",
        )?
        .execute(params![
            pid,
            file,
            position,
            duration,
            id(&record["stamp"]).max(1)
        ])?;
        report.positions += 1;
    }
    if src.tables.contains("browse_saved") {
        for item in rows(&src.db,"SELECT kind,tmdb_id AS id,title,year,poster,backdrop,overview,vote_average AS voteAverage
             FROM browse_saved WHERE profile_id=? ORDER BY saved_at DESC LIMIT 5000",[old])?.iter().rev() {
            let key=format!("{}:{}",text(&item["kind"]),id(&item["id"]));
            Store::put_at(db,"saved",pid,&key,&metadata::card(item))?;
            listed.extend(files.title_keys(&key).into_iter().map(str::to_owned));
        }
    }
    report.saved += listed.len();
    for key in listed {
        Store::put_at(db, "listed", pid, key, &json!(true))?;
    }
    // Keep the same history bound as regular playback. Hidden entries
    // still count toward today's time limit, including missing titles.
    let hidden = src.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('watch_log') WHERE name='hidden')",
        [],
        |r| r.get::<_, bool>(0),
    )?;
    let visibility = if hidden { "hidden" } else { "0 AS hidden" };
    let offset = if Store::has_column(&src.db, "watch_log", "excluded_seconds")? {
        "excluded_seconds"
    } else {
        "0 AS excluded_seconds"
    };
    let sql=format!("SELECT media_type,media_id,day,seconds,title,series_id,series_title,genres,season_number,episode_number,poster,{visibility},{offset}
        FROM watch_log WHERE profile_id=? ORDER BY day DESC,rowid DESC LIMIT 50000");
    for row in rows(&src.db, &sql, [old])?.iter().rev() {
        let kind = text(&row["media_type"]);
        let media = id(&row["media_id"]);
        if !matches!(kind, "movie" | "episode") || media <= 0 {
            continue;
        }
        let file = if let Some(n) = files.number(kind, media) {
            n
        } else {
            // A deleted file must never point at a different current title.
            index::file_id_at(db, &format!("/desktop-log/{kind}/{media}"))?
        };
        let mut meta = json!({"media_type":kind,"title":row["title"],"series_title":row["series_title"],
            "series_id":files.number("tv",id(&row["series_id"])),"season_number":row["season_number"],
            "episode_number":row["episode_number"],"genres":row["genres"],"poster":row["poster"]});
        if let Ok(genres) = serde_json::from_str::<Vec<String>>(text(&row["genres"])) {
            meta["genres"] = json!(genres);
        }
        db.prepare_cached(
            "INSERT INTO history(profile,id,day,seconds,metadata,hidden,excluded_seconds) VALUES(?,?,?,?,?,?,?)",
        )?
        .execute(params![
            pid,
            file,
            text(&row["day"]),
            num(&row["seconds"]),
            meta.to_string(),
            row["hidden"] == 1,
            if row["hidden"] == 1 { num(&row["seconds"]) } else {
                num(&row["excluded_seconds"]).max(0.).min(num(&row["seconds"]))
            }
        ])?;
        report.history += 1;
    }
    preferences(db, src, files, old, p, report)?;
    music(db, src, files, old, pid, report)
}

fn preferences(
    db: &Connection,
    src: &Backup,
    files: &Files,
    old: i64,
    p: &Value,
    report: &mut Report,
) -> Result<()> {
    let pid = id(&p["id"]);
    let mut prefs = json!({"settings":{"order":[],"hidden":[],"pins":[],"portrait":true},"lists":[],"people":[],"art":{}});
    let keys = |v: &Value| {
        array(v)
            .iter()
            .filter_map(|k| files.key(text(k)).map(str::to_owned))
            .collect::<Vec<_>>()
    };
    let titles = |v: &Value| {
        let mut seen = HashSet::new();
        array(v)
            .iter()
            .flat_map(|key| files.title_keys(text(key)))
            .filter(|key| seen.insert(*key))
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    if src.tables.contains("library_preferences") {
        let saved: Option<String> = src
            .db
            .query_row(
                "SELECT settings FROM library_preferences WHERE profile_id=?",
                [old],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(s) = saved {
            let mut settings = changes::settings(&serde_json::from_str(&s)?)?;
            settings["dismissed"] = json!(titles(&settings["dismissed"]));
            prefs["settings"] = settings;
        }
    }
    if src.tables.contains("favorite_people") {
        for row in rows(
            &src.db,
            "SELECT data FROM favorite_people WHERE profile_id=? LIMIT 500",
            [old],
        )? {
            let person = changes::favorite(&serde_json::from_str(text(&row["data"]))?)?;
            prefs["people"].as_array_mut().unwrap().push(person);
        }
    }
    if src.tables.contains("user_collections") {
        for row in rows(
            &src.db,
            "SELECT id,shared,version,data FROM user_collections WHERE profile_id=? ORDER BY id",
            [old],
        )? {
            let source: Value = serde_json::from_str(text(&row["data"]))?;
            let mut list = json!({"name":source["name"], "description":text(&source["description"]), "version":row["version"],
                "members":titles(&source["members"]),"rule":source["rule"],"shared":row["shared"]==1,
                "id":row["id"],"owner":pid});
            if let Some(cover) = files.title_keys(text(&source["cover"])).first() {
                list["cover"] = json!(cover);
            }
            changes::validate_list(&list, p)?;
            prefs["lists"].as_array_mut().unwrap().push(list);
            report.collections += 1;
        }
    }
    db.execute(
        "INSERT INTO preferences(profile,value) VALUES(?,?)",
        params![pid, prefs.to_string()],
    )?;
    if src.tables.contains("profile_sync") {
        let data: Option<String> = src
            .db
            .query_row(
                "SELECT data FROM profile_sync WHERE profile_id=?",
                [old],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(data) = data {
            let original: Value = serde_json::from_str(&data)?;
            let mut choices = json!({});
            if let Some(values) = original.as_object() {
                for (key, value) in values {
                    let mut value = value.clone();
                    match key.as_str() {
                        "queue" => value = json!(keys(&value)),
                        "languages" => {
                            let mut mapped = json!({});
                            if let Some(languages) = value.as_object() {
                                for (scope, choice) in languages {
                                    if let Some(k) = files.key(scope).or_else(|| {
                                        matches!(scope.as_str(), "tv" | "movies").then_some(scope)
                                    }) {
                                        mapped[k] = choice.clone();
                                    }
                                }
                            }
                            value = mapped;
                        }
                        // Album IDs and local folder filters belong to the desktop host.
                        "albums" => continue,
                        _ if !value["filter"]["location"].is_null() => continue,
                        _ => {}
                    }
                    if state::validate(
                        &json!({(key):&value}),
                        p["role"] == "admin",
                        p["maturity"] == "all",
                    )
                    .is_ok()
                    {
                        choices[key] = value;
                    }
                }
            }
            let mut stored = Value::Null;
            state::apply(p, &json!({"changes":choices}), &mut stored)?;
            Store::put_at(db, "sync", pid, "", &stored)?;
        }
    }
    Ok(())
}

fn music(
    db: &Connection,
    src: &Backup,
    files: &Files,
    old: i64,
    pid: i64,
    report: &mut Report,
) -> Result<()> {
    if src.tables.contains("music_favourites") {
        for row in rows(
            &src.db,
            "SELECT track_id FROM music_favourites WHERE profile_id=?",
            [old],
        )? {
            if let Some(track) = files.number("track", id(&row["track_id"])) {
                Store::put_at(db, "song", pid, track, &json!({"favourite":true}))?;
                report.favourites += 1;
            }
        }
    }
    if src.tables.contains("music_playlists") && src.tables.contains("music_playlist_tracks") {
        let mut last = id(&Store::read_at(db, "lastPlaylist", 0, "")?);
        for row in rows(
            &src.db,
            "SELECT * FROM music_playlists WHERE profile_id=? ORDER BY id",
            [old],
        )? {
            let n = id(&row["id"]);
            let items = rows(
                &src.db,
                "SELECT track_id FROM music_playlist_tracks WHERE playlist_id=? ORDER BY position",
                [n],
            )?;
            let tracks = items
                .iter()
                .filter_map(|entry| files.number("track", id(&entry["track_id"])))
                .collect::<Vec<_>>();
            let list = json!({"id":n,"name":row["name"],"trackIds":tracks,"description":text(&row["description"]),
                "cover":null,"updatedAt":row["updated_at"]});
            Store::put_at(db, "playlist", pid, n, &list)?;
            last = last.max(n);
            report.playlists += 1;
        }
        Store::put_at(db, "lastPlaylist", 0, "", &json!(last))?;
    }
    let albums = src.tables.contains("music_albums") && src.tables.contains("music_artists");
    let album_id = |artist: &str, title: &str| -> Result<i64> {
        let artist = index::file_id_at(db, &crate::music::artist_path(artist))?;
        index::file_id_at(db, &crate::music::album_path(artist, title))
    };
    if albums && src.tables.contains("music_plays") && src.tables.contains("music_tracks") {
        let mut counts: HashMap<i64, (usize, i64)> = HashMap::new();
        // Keep the most recent events in playback order, using the same
        // identity scheme as the standalone music library and Wrapped.
        let events = rows(
            &src.db,
            "SELECT p.*, t.title,t.duration,t.genre, a.name AS artist,
                    r.title AS album, aa.name AS albumArtist
             FROM music_plays p JOIN music_tracks t ON p.track_id=t.id
             JOIN music_artists a ON t.artist_id=a.id JOIN music_albums r ON t.album_id=r.id
             JOIN music_artists aa ON r.artist_id=aa.id
             WHERE p.profile_id=? ORDER BY p.played_at DESC,p.rowid DESC LIMIT 50000",
            [old],
        )?;
        for row in events.iter().rev() {
            let Some(track) = files.number("track", id(&row["track_id"])) else {
                continue;
            };
            let album = album_id(text(&row["albumArtist"]), text(&row["album"]))?;
            let time = id(&row["played_at"]);
            let entry = counts.entry(track).or_default();
            entry.0 += 1;
            entry.1 = time;
            let event = json!({"trackId":track,"playedAt":time,"seconds":row["seconds"],"duration":row["duration"],
                "title":row["title"],"artist":row["artist"],"album":row["album"],"albumArtist":row["albumArtist"],
                "albumId":album,"genre":row["genre"]});
            Store::put_at(db, "musicHistory", pid, crate::random(), &event)?;
            report.plays += 1;
        }
        for (track, (count, last)) in counts {
            let mut stats = Store::read_at(db, "song", pid, track)?;
            stats["plays"] = json!(count);
            stats["lastPlayed"] = json!(last);
            Store::put_at(db, "song", pid, track, &stats)?;
        }
    }
    if albums && src.tables.contains("music_pins") {
        let pins = rows(
            &src.db,
            "SELECT p.kind,p.item_id,a.name,r.title FROM music_pins p
            LEFT JOIN music_albums r ON r.id=p.item_id LEFT JOIN music_artists a ON a.id=r.artist_id
            WHERE p.profile_id=? ORDER BY p.pinned_at DESC LIMIT 100",
            [old],
        )?;
        for row in pins.iter().rev() {
            let kind = text(&row["kind"]);
            let item = id(&row["item_id"]);
            let key = match kind {
                "playlist" if !Store::read_at(db, "playlist", pid, item)?.is_null() => item,
                "album" if row["title"].is_string() => {
                    album_id(text(&row["name"]), text(&row["title"]))?
                }
                _ => continue,
            };
            Store::put_at(
                db,
                "pins",
                pid,
                format!("{kind}:{key}"),
                &json!({"kind":kind,"id":key}),
            )?;
        }
    }
    Ok(())
}
