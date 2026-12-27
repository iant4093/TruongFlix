use super::*;
use chrono::Datelike;
use regex::Regex;
use std::sync::LazyLock;

fn log(
    db: &Connection,
    p: &Value,
    settings: &Value,
    local: bool,
    op: Operation,
) -> Result<Vec<Value>> {
    let restricted = p["maturity"] != "all"
        || (p["role"] != "admin" && p["video_access"].as_str().is_some_and(|s| !s.is_empty()));
    let mut entries=rows(db,"SELECT profile_id,media_type,media_id,day,seconds-excluded_seconds AS seconds,title,series_id,series_title,genres,
            season_number,episode_number,poster,
            CASE WHEN json_valid(recommendation) THEN json_extract(recommendation,'$.tmdbId') END AS tmdb_id,
            CASE WHEN json_valid(recommendation) THEN json_extract(recommendation,'$.year') END AS release_year
            FROM watch_log WHERE profile_id=? AND hidden=0 ORDER BY day DESC,rowid",[id(&p["id"])])?;
    if entries.is_empty() {
        return Ok(entries);
    }
    // Unrestricted recaps use the historical snapshots, including removed
    // titles. Leave the current library untouched unless access or a link
    // to a playable copy needs to be resolved.
    let available = if restricted || op == Operation::Activity {
        library::visible(db, p, settings)?
    } else {
        Default::default()
    };
    entries.retain_mut(|row| {
        let media = (
            row["media_type"].as_str().unwrap_or_default().to_string(),
            id(&row["media_id"]),
        );
        let key = available.get(&media);
        if restricted && key.is_none() {
            return false;
        }
        if let Some(key) = key {
            row["key"] = json!(key)
        }
        row["available"] = json!(key.is_some());
        if !local
            && !row["poster"].as_str().is_some_and(|s| {
                s.to_ascii_lowercase()
                    .starts_with("https://image.tmdb.org/t/p/")
            })
        {
            row["poster"] = Value::Null
        }
        true
    });
    Ok(entries)
}
fn has_column(db: &Connection, table: &str, name: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        [table, name],
        |r| r.get(0),
    )?)
}

fn music(db: &Connection, profile: i64, local: bool) -> Result<Vec<Value>> {
    // The optional libraries are initialized on first use. Don't create or
    // migrate them just to open the recap.
    for table in [
        "music_plays",
        "music_tracks",
        "music_artists",
        "music_albums",
    ] {
        if !db.table_exists(None, table)? {
            return Ok(vec![]);
        }
    }
    let seconds = if has_column(db, "music_plays", "seconds")? {
        "p.seconds"
    } else {
        "NULL"
    };
    static ART: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9_-]+\.(jpg|jpeg|png|webp)$").unwrap());
    let mut plays=rows(db,&format!("SELECT p.track_id AS trackId,t.title,ar.name AS artist,t.artist_id AS artistId,al.title AS album,t.album_id AS albumId,aa.name AS albumArtist,
        t.genre,t.art,t.duration,p.played_at AS playedAt,{seconds} AS seconds FROM music_plays p
        JOIN music_tracks t ON t.id=p.track_id JOIN music_artists ar ON ar.id=t.artist_id
        JOIN music_albums al ON al.id=t.album_id JOIN music_artists aa ON aa.id=al.artist_id
        WHERE p.profile_id=? ORDER BY p.played_at"),[profile])?;
    if local {
        return Ok(plays);
    }
    for song in &mut plays {
        if !song["art"].as_str().is_some_and(|s| ART.is_match(s)) {
            song["art"] = Value::Null
        }
    }
    Ok(plays)
}
fn games(db: &Connection, profile: i64, local: bool) -> Result<Vec<Value>> {
    let has_library = db.table_exists(None, "games_library")?;
    if !db.table_exists(None, "games_play_sessions")? {
        if local && has_library && has_column(db, "games_library", "play_seconds")? {
            // Game totals predate both sessions and profile IDs. Mirror the
            // first-use migration without inserting rows into the user's DB.
            let totals=rows(db,"SELECT slug,title,cover,last_played AS startedAt,play_seconds AS seconds,
                1 AS estimated, NULL AS profileId,
                CASE WHEN json_valid(detail) THEN json_extract(detail,'$.genres') END AS genres
                FROM games_library WHERE play_seconds>0 AND last_played IS NOT NULL ORDER BY last_played",[])?;
            return Ok(game_sessions(totals));
        }
        return Ok(vec![]);
    }
    // Older sessions are shared on this PC. Paired clients must never see
    // those sessions, or a local cover path.
    let owner = if has_column(db, "games_play_sessions", "profile_id")? {
        "s.profile_id"
    } else {
        "NULL"
    };
    let shared = if has_column(db, "games_play_sessions", "hidden_profiles")? {
        "AND NOT EXISTS (SELECT 1 FROM json_each(s.hidden_profiles) WHERE value=?1)"
    } else {
        ""
    };
    let cover = if local { "s.cover" } else { "NULL" };
    let (genres, join) = if has_library {
        (
            "CASE WHEN json_valid(g.detail) THEN json_extract(g.detail,'$.genres') END",
            "LEFT JOIN games_library g ON g.slug=s.slug",
        )
    } else {
        ("NULL", "")
    };
    let sessions = rows(
        db,
        &format!(
            "SELECT s.slug,s.title,s.started_at AS startedAt,s.seconds,s.estimated,
        {owner} AS profileId,{cover} AS cover,{genres} AS genres FROM games_play_sessions s {join}
        WHERE {owner}=?1 OR (?2 AND {owner} IS NULL {shared}) ORDER BY s.started_at"
        ),
        params![profile, local],
    )?;
    Ok(game_sessions(sessions))
}
fn game_sessions(mut sessions: Vec<Value>) -> Vec<Value> {
    for session in &mut sessions {
        session["estimated"] = json!(session["estimated"] == 1);
        session["genres"] = session["genres"]
            .as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .filter(Value::is_array)
            .unwrap_or_else(|| json!([]));
    }
    sessions
}
pub(super) fn handle(host: &Running, r: &Request, p: &Value) -> Result {
    let pid = id(&p["id"]);
    let local = host.session == LOCAL;
    if r.op == Operation::HideActivity {
        host.rate("activity-hide", 60, 60000)?;
        let b = r.body;
        let date = b["day"].as_str().unwrap_or_default();
        require(
            matches!(b["type"].as_str(), Some("movie" | "episode"))
                && b["id"].as_i64().is_some_and(|n| n > 0)
                && date.len() == 10
                && chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok(),
            400,
            "Invalid viewing activity",
        )?;
        let sql = if date == day() {
            "UPDATE watch_log SET hidden=1,excluded_seconds=seconds WHERE profile_id=? AND media_type=? AND media_id=? AND day=?"
        } else {
            "DELETE FROM watch_log WHERE profile_id=? AND media_type=? AND media_id=? AND day=?"
        };
        host.core
            .db
            .lock()
            .execute(sql, params![pid, b["type"].as_str(), id(&b["id"]), date])?;
        if !local {
            host.shell.activity_changed(pid);
        }
        return Ok(json!({"ok":true}));
    }
    host.rate("activity", 60, 60000)?;
    let q = r.query;
    let db = host.core.db.lock();
    let rows = log(&db, p, &host.core.settings.read(), local, r.op)?;
    if r.op == Operation::Activity {
        drop(db);
        return Ok(state::history_page(
            &rows,
            &q["q"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .take(250)
                .collect::<String>(),
            id(&q["offset"]).max(0) as usize,
            100,
        ));
    }
    let year = match id(&q["year"]) {
        n @ 1000..=9999 => n as i32,
        _ => chrono::Local::now().year(),
    };
    let songs = music(&db, pid, local)?;
    let sessions = if p["maturity"] == "all" && cfg!(any(windows, feature = "test-fixture")) {
        games(&db, pid, local)?
    } else {
        vec![]
    };
    drop(db);
    Ok(wrapped::summary(year, &rows, &songs, &sessions))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_game_totals_and_covers_stay_local() {
        let db = Connection::open_in_memory().unwrap();
        assert!(games(&db, 1, true).unwrap().is_empty());
        db.execute_batch(r#"CREATE TABLE games_library(slug,title,cover,last_played,play_seconds,detail);
            INSERT INTO games_library VALUES ('a','Alpha','C:/local/a.jpg','2026-01-02T14:00:00',300,'{"genres":["Racing"]}');"#).unwrap();
        let old = games(&db, 1, true).unwrap();
        assert!(games(&db, 1, false).unwrap().is_empty());
        assert_eq!(old[0]["estimated"], true);
        assert_eq!(old[0]["genres"], json!(["Racing"]));
        assert!(!db.table_exists(None, "games_play_sessions").unwrap());
        db.execute_batch("CREATE TABLE games_play_sessions(slug,title,cover,started_at,seconds,estimated);
            INSERT INTO games_play_sessions VALUES ('a','Alpha','C:/local/a.jpg','2026-01-02T14:00:00',300,1);").unwrap();
        assert_eq!(games(&db, 1, true).unwrap(), old);
        assert!(games(&db, 1, false).unwrap().is_empty());
        db.execute_batch(
            "ALTER TABLE games_play_sessions ADD COLUMN profile_id INTEGER;
            INSERT INTO games_play_sessions VALUES
            ('b','Beta','C:/local/b.jpg','2026-01-03T18:00:00',600,0,1),
            ('c','Other','C:/local/c.jpg','2026-01-04T18:00:00',700,0,2);",
        )
        .unwrap();
        let local = games(&db, 1, true).unwrap();
        assert_eq!(local.len(), 2);
        assert_eq!(local[1]["cover"], "C:/local/b.jpg");
        assert_eq!(games(&db, 2, true).unwrap()[1]["slug"], "c");
        let paired = games(&db, 1, false).unwrap();
        assert_eq!(paired.len(), 1);
        assert_eq!(paired[0]["slug"], "b");
        assert!(paired[0]["cover"].is_null());
        db.execute_batch(
            "ALTER TABLE games_play_sessions ADD COLUMN hidden_profiles TEXT DEFAULT '[]';
            UPDATE games_play_sessions SET hidden_profiles='[1]' WHERE profile_id IS NULL;",
        )
        .unwrap();
        assert_eq!(games(&db, 1, true).unwrap().len(), 1);
        assert_eq!(games(&db, 2, true).unwrap().len(), 2);
    }

    #[test]
    fn old_music_rows_use_track_duration_and_only_export_cache_names() {
        let db = Connection::open_in_memory().unwrap();
        assert!(music(&db, 1, true).unwrap().is_empty());
        db.execute_batch("CREATE TABLE music_plays(profile_id,track_id,played_at);
            CREATE TABLE music_artists(id,name);
            CREATE TABLE music_albums(id,title,artist_id);
            CREATE TABLE music_tracks(id,title,artist_id,album_id,genre,art,duration);
            INSERT INTO music_artists VALUES (1,'Artist');
            INSERT INTO music_albums VALUES (2,'Album',1);
            INSERT INTO music_tracks VALUES (1,'Track 1',1,2,'Rock','Album Art.jpg',180),
                (2,'Track 2',1,2,'Rock','cover.webp',200);
            INSERT INTO music_plays VALUES (1,1,1780592400000),(1,2,1780592700000),(2,2,1780592900000);").unwrap();
        let local = music(&db, 1, true).unwrap();
        assert_eq!(local.len(), 2);
        assert_eq!(local[0]["art"], "Album Art.jpg");
        assert_eq!(
            wrapped::summary(2026, &[], &local, &[])["musicStats"]["seconds"],
            380.
        );
        let paired = music(&db, 1, false).unwrap();
        assert!(paired[0]["art"].is_null());
        assert_eq!(paired[1]["art"], "cover.webp");
    }
}
