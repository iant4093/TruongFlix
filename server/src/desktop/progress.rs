//! The desktop stores viewing state in its existing library. A player report
//! commits the resume point, episode ordering and watch credit together. Only
//! the trusted local player adapter supplies the previous session counters.
use super::*;
use state::WatchReport;

pub(super) fn timestamp(ms: i64) -> Result<String> {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|t| t.format("%Y-%m-%d %H:%M:%S%.3f").to_string())
        .ok_or_else(|| Error::bad("Invalid viewing time"))
}

fn touch_series(
    tx: &Connection,
    viewer: i64,
    episode: i64,
    stamp: &str,
    manual: bool,
) -> Result<()> {
    tx.prepare_cached(
        "INSERT INTO profile_state (profile_id,media_type,media_id,last_watched_at,watch_changed_at)
         SELECT ?1,'tv',series_id,?3,?3 FROM episodes WHERE id=?2
         ON CONFLICT(profile_id,media_type,media_id) DO UPDATE SET
         last_watched_at=excluded.last_watched_at,watch_changed_at=excluded.watch_changed_at
         WHERE COALESCE(profile_state.watch_changed_at,profile_state.last_watched_at,'') < ?3
            OR (?4 AND profile_state.watch_changed_at=?3)")?
        .execute(params![viewer, episode, stamp, manual])?;
    Ok(())
}

fn position(
    tx: &Connection,
    viewer: i64,
    kind: &str,
    media: i64,
    report: &WatchReport,
) -> Result<&'static str> {
    let complete = report.completed();
    if !report.save || (!complete && report.time <= 30.) {
        return Ok("ignored");
    }
    let stamp = timestamp(report.stamp)?;
    let applied=tx.prepare_cached(
        "INSERT INTO profile_state (profile_id,media_type,media_id,watched,progress_seconds,duration_seconds,last_watched_at,watch_changed_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?7)
         ON CONFLICT(profile_id,media_type,media_id) DO UPDATE SET
          watched=excluded.watched,progress_seconds=excluded.progress_seconds,duration_seconds=excluded.duration_seconds,
          last_watched_at=excluded.last_watched_at,watch_changed_at=excluded.watch_changed_at
         WHERE COALESCE(profile_state.watch_changed_at,profile_state.last_watched_at,'')<excluded.watch_changed_at")?
        .execute(params![viewer,kind,media,complete,if complete{0}else{report.time.floor() as i64},report.duration.round() as i64,stamp])?;
    if applied == 0 {
        return Ok("ignored");
    }
    if kind == "episode" {
        touch_series(tx, viewer, media, &stamp, false)?;
    }
    Ok(if complete { "completed" } else { "progress" })
}

/// Snapshot the title at the time of viewing, even if this profile and its
/// folder aren't on screen. Preserve that snapshot after a file is removed.
fn credit(
    tx: &Connection,
    viewer: i64,
    kind: &str,
    media: i64,
    seconds: f64,
    meta: &Value,
) -> Result<()> {
    let (table, title, file, extra) = if kind == "movie" {
        (
            "movies m",
            "m",
            "m",
            "NULL AS series_id,NULL AS series_title,NULL AS season,NULL AS episode",
        )
    } else {
        ("episodes e JOIN tv_series s ON s.id=e.series_id","s","e","e.series_id,s.title AS series_title,e.season_number AS season,e.episode_number AS episode")
    };
    let sql=format!(
        "SELECT {file}.title,{extra},{title}.genres,{title}.poster_path AS poster,
          json_object('tmdbId',CASE WHEN {title}.tmdb_id>0 THEN {title}.tmdb_id END,
            'year',{title}.year,'overview',{title}.overview,'genres',{title}.genres,
            'duration',COALESCE(NULLIF(ps.duration_seconds,0),
                CASE WHEN json_valid({file}.media_info) THEN NULLIF(json_extract({file}.media_info,'$.duration'),0) END,
                NULLIF({file}.runtime,0)*60),
            'people',json((SELECT json_group_array(CASE WHEN type='object' THEN json_extract(value,'$.name') END)
              FROM json_each(CASE WHEN json_valid({title}.cast_crew) THEN {title}.cast_crew END)))) AS recommendation
        FROM {table} LEFT JOIN profile_state ps ON ps.profile_id=?1 AND ps.media_type=?2 AND ps.media_id={file}.id
        WHERE {file}.id=?3");
    let row = rows(tx, &sql, params![viewer, kind, media])?
        .pop()
        .unwrap_or_default();
    let field = |k: &str| {
        if !meta[k].is_null() {
            &meta[k]
        } else {
            &row[k]
        }
    };
    let genres = if meta["genres"].as_array().is_some_and(|g| !g.is_empty()) {
        meta["genres"].to_string()
    } else {
        row["genres"].as_str().unwrap_or("[]").to_owned()
    };
    tx.prepare_cached(
        "INSERT INTO watch_log (profile_id,media_type,media_id,day,seconds,title,series_id,series_title,genres,
              season_number,episode_number,poster,recommendation)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
         ON CONFLICT(profile_id,media_type,media_id,day) DO UPDATE SET
           seconds=watch_log.seconds+excluded.seconds,hidden=0,
           title=COALESCE(NULLIF(excluded.title,''),watch_log.title),
           discovery_tags=CASE WHEN excluded.recommendation='{}' OR
             json_extract(excluded.recommendation,'$.tmdbId')=json_extract(watch_log.recommendation,'$.tmdbId')
             THEN watch_log.discovery_tags END,
           recommendation=CASE WHEN excluded.recommendation='{}' THEN watch_log.recommendation ELSE excluded.recommendation END,
           series_id=COALESCE(excluded.series_id,watch_log.series_id),
           series_title=COALESCE(excluded.series_title,watch_log.series_title),
           genres=CASE WHEN excluded.genres IS NULL OR excluded.genres IN ('[]','null') THEN watch_log.genres ELSE excluded.genres END,
           poster=COALESCE(excluded.poster,watch_log.poster)")?
        .execute(params![viewer,kind,media,day(),seconds,field("title").as_str(),field("series_id").as_i64(),field("series_title").as_str(),
           genres, field("season").as_i64(),field("episode").as_i64(),field("poster").as_str(),row["recommendation"].as_str().unwrap_or("{}")])?;
    Ok(())
}

pub(super) fn report(core: &Desktop, p: &Value, b: &Value) -> Result {
    let viewer = id(&p["id"]);
    let kind = b["type"].as_str().unwrap_or_default();
    let media = id(&b["id"]);
    check(matches!(kind, "movie" | "episode") && media > 0)?;
    if let Some(seconds) = b["seconds"].as_f64() {
        check(seconds > 0.)?;
        let mut db = core.db.lock();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        credit(&tx, viewer, kind, media, seconds, &b["meta"])?;
        tx.commit()?;
        return Ok(json!({"ok":true}));
    }
    let s = &b["previous"];
    let received = b["receivedAt"].as_i64().unwrap_or_else(now);
    let report = WatchReport::from_session(s, b, received)?;
    let mut outcome = "ignored";
    if (report.save && (report.completed() || report.time > 30.)) || report.seconds > 0. {
        let mut db = core.db.lock();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        outcome = position(&tx, viewer, kind, media, &report)?;
        if report.seconds > 0. {
            credit(&tx, viewer, kind, media, report.seconds, &b["meta"])?;
        }
        tx.commit()?;
    }
    Ok(
        json!({"outcome":outcome,"at":report.stamp,"lastProgress":report.received,"totalWatched":report.total}),
    )
}

/// Manual changes at the same instant supersede a progress report. A stale
/// report arriving from a device that was offline must not undo the change.
fn mark(
    tx: &Connection,
    viewer: i64,
    kind: &str,
    media: i64,
    watched: bool,
    stamp: &str,
) -> Result<()> {
    if kind == "episode" {
        let n=tx.prepare_cached(
            "INSERT INTO profile_state(profile_id,media_type,media_id,watched,progress_seconds,last_watched_at,watch_changed_at)
             SELECT ?1,'episode',copy.id,?3,0,CASE WHEN ?3 THEN ?4 END,?4
             FROM episodes original JOIN episodes copy ON copy.series_id=original.series_id
               AND copy.season_number=original.season_number AND copy.episode_number=original.episode_number
             WHERE original.id=?2
             ON CONFLICT(profile_id,media_type,media_id) DO UPDATE SET watched=excluded.watched,
               progress_seconds=CASE WHEN excluded.media_id<>?2 AND profile_state.watched=0 THEN profile_state.progress_seconds ELSE 0 END,
               last_watched_at=CASE WHEN excluded.watched=1 THEN excluded.last_watched_at
                 WHEN excluded.media_id<>?2 AND profile_state.watched=0 AND profile_state.progress_seconds>0 THEN profile_state.last_watched_at END,
               watch_changed_at=excluded.watch_changed_at
             WHERE COALESCE(profile_state.watch_changed_at,profile_state.last_watched_at,'')<=excluded.watch_changed_at")?
            .execute(params![viewer,media,watched,stamp])?;
        if n > 0 && watched {
            touch_series(tx, viewer, media, stamp, true)?;
        }
    } else {
        tx.prepare_cached(
            "INSERT INTO profile_state(profile_id,media_type,media_id,watched,progress_seconds,last_watched_at,watch_changed_at)
             VALUES(?1,'movie',?2,?3,0,CASE WHEN ?3 THEN ?4 END,?4)
             ON CONFLICT(profile_id,media_type,media_id) DO UPDATE SET watched=excluded.watched,
               progress_seconds=0,last_watched_at=excluded.last_watched_at,watch_changed_at=excluded.watch_changed_at
             WHERE COALESCE(profile_state.watch_changed_at,profile_state.last_watched_at,'')<=excluded.watch_changed_at")?
            .execute(params![viewer,media,watched,stamp])?;
    }
    Ok(())
}

/// Matched copies and the online catalog share one saved title. An unmatched
/// movie only has a local identity until it is matched.
fn my_list(tx: &Connection, viewer: i64, kind: &str, media: i64, value: bool) -> Result<()> {
    let table = if kind == "tv" { "tv_series" } else { "movies" };
    let matched = tx
        .query_row(
            &format!("SELECT tmdb_id FROM {table} WHERE id=? AND tmdb_id>0"),
            [media],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    if let Some(tmdb) = matched {
        if value {
            tx.execute(&format!(
                "INSERT OR IGNORE INTO browse_saved(profile_id,kind,tmdb_id,title,year,overview,poster,backdrop,vote_average,saved_at)
                SELECT ?1,?2,tmdb_id,title,year,COALESCE(overview,''),poster_path,backdrop_path,COALESCE(vote_average,0),?4
                FROM {table} WHERE id=?3"),params![viewer,kind,media,now()])?;
        } else {
            tx.execute(&format!("UPDATE profile_state SET my_list=0 WHERE profile_id=? AND media_type=? AND my_list=1
                AND media_id IN (SELECT id FROM {table} WHERE tmdb_id=?)"),params![viewer,kind,tmdb])?;
            tx.execute(
                "DELETE FROM browse_saved WHERE profile_id=? AND kind=? AND tmdb_id=?",
                params![viewer, kind, tmdb],
            )?;
        }
    } else {
        tx.execute(&format!(
            "INSERT INTO profile_state(profile_id,media_type,media_id,my_list)
             SELECT ?1,?2,id,?4 FROM {table} WHERE id=?3 OR tmdb_id=(SELECT tmdb_id FROM {table} WHERE id=?3)
             ON CONFLICT(profile_id,media_type,media_id) DO UPDATE SET my_list=excluded.my_list"),
             params![viewer,kind,media,value])?;
    }
    Ok(())
}

pub(super) fn change(host: &Running, r: &Request, p: &Value) -> Result {
    let viewer = id(&p["id"]);
    let b = r.body;
    let mark_watched = r.op == Operation::Watched;
    let kind = b[if mark_watched { "type" } else { "kind" }]
        .as_str()
        .unwrap_or_default();
    let media = b["id"].as_i64().unwrap_or_default();
    let flag = b[if mark_watched { "watched" } else { "value" }]
        .as_bool()
        .ok_or_else(|| Error::bad("Invalid choice"))?;
    check(media > 0 && (kind == "movie" || kind == if mark_watched { "episode" } else { "tv" }))?;
    let mut db = host.core.db.lock();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let local = host.session == LOCAL;
    let reset_movie = mark_watched && kind == "movie" && !flag;
    if !local {
        if mark_watched {
            let generation: Option<String> = tx
                .query_row(
                    "SELECT generation FROM local_recovery_generation WHERE slot=1",
                    [],
                    |r| r.get(0),
                )
                .optional()?;
            require(generation.is_some() && generation.as_deref()==b["generation"].as_str(),403,
                "This save belongs to a different library. Open the profile again and download a new copy.")?;
        }
        let settings = host.core.settings.read();
        if kind == "tv" {
            library::title(&tx, p, &settings, &format!("tv-{media}"))?;
        } else if !reset_movie {
            require(
                library::visible(&tx, p, &settings)?.contains_key(&(kind.to_string(), media)),
                404,
                "Not found",
            )?;
        }
    }
    if mark_watched {
        let at = if local {
            b["at"].as_i64().unwrap_or_else(now)
        } else {
            now()
        };
        let stamp = timestamp(at)?;
        if reset_movie {
            let copies = library::movie_editions(&tx, p, &host.core.settings.read(), media)?;
            for copy in copies {
                mark(&tx, viewer, kind, copy, false, &stamp)?;
            }
        } else {
            mark(&tx, viewer, kind, media, flag, &stamp)?;
        }
    } else {
        my_list(&tx, viewer, kind, media, flag)?;
    }
    tx.commit()?;
    drop(db);
    if !local {
        host.shell.library_changed(viewer, !mark_watched);
    }
    Ok(json!({"ok":true}))
}
