//! Stable media IDs across scans. Match only unique moves with verified samples.
//! A reused path must not give a different title the former title's watch history.
use super::{file_id_at, fingerprint, text};
use crate::{json, Host, Result, Value};
use rusqlite::{params, Connection};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    path::Path,
};

#[cfg(windows)]
pub fn windows_file_identity(file: &std::fs::File) -> Option<(u64, u128)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0 {
        return None;
    }
    let file = ((info.nFileIndexHigh as u128) << 32) | info.nFileIndexLow as u128;
    // Some network file systems give every folder 0.
    (file != 0).then_some((info.dwVolumeSerialNumber as u64, file))
}

pub fn content_sample(file: &mut std::fs::File, size: u64) -> std::io::Result<String> {
    sample_range(file, 0, size)
}

pub(super) fn sample_range(file: &mut File, start: u64, size: u64) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Seek, SeekFrom};

    const WINDOW: u64 = 16 * 1024;
    let mut hash = Sha256::new();
    hash.update(size.to_le_bytes());
    if size <= 3 * WINDOW {
        file.seek(SeekFrom::Start(start))?;
        let mut bytes = vec![0; size as usize];
        file.read_exact(&mut bytes)?;
        hash.update(bytes);
    } else {
        // Keep scans affordable on NAS shares and large libraries.
        let mut bytes = [0; WINDOW as usize];
        for offset in [0, (size - WINDOW) / 2, size - WINDOW] {
            file.seek(SeekFrom::Start(start + offset))?;
            file.read_exact(&mut bytes)?;
            hash.update(bytes);
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}

#[derive(Default, PartialEq, Eq)]
struct Identity {
    stamp: String,
    sample: String,
    recording: Option<String>,
    physical: Option<String>,
    series: Option<String>,
    title_key: Option<String>,
}

struct Prior {
    id: i64,
    path: String,
    retired: bool,
    identity: Option<Identity>,
    edition: Option<Box<(String, String)>>,
}

pub(super) fn series_path(f: &Value) -> Option<String> {
    if f["type"] != "episode" {
        return None;
    }
    let relative = Path::new(text(&f["relative"]));
    let root = relative
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .and_then(|_| relative.iter().next())
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let year = f["year"]
        .as_i64()
        .map(|n| format!(":{n}"))
        .unwrap_or_default();
    Some(format!(
        "/tv:{root}:{}{year}",
        text(&f["title"]).to_lowercase()
    ))
}

fn observe(f: &Value, saved: Option<&Identity>) -> Option<Identity> {
    let stamp = text(&f["fingerprint"]);
    let series = series_path(f);
    let tmdb = f["local"]["tmdbId"].as_i64().filter(|n| *n > 0);
    let title_key = match &series {
        Some(show) => Some(format!(
            "{}:{}:{}:{}",
            tmdb.map(|n| format!("tv:{n}")).as_deref().unwrap_or(show),
            f["season"],
            f["episode"],
            f["airDate"]
        )),
        None => tmdb.map(|n| format!("movie:{n}")),
    };
    let path = Path::new(text(&f["full"]));
    if !super::current_file(path, Some(stamp)) {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if fingerprint(&meta) != stamp {
        return None;
    }
    #[cfg(unix)]
    let physical = {
        use std::os::unix::fs::MetadataExt;
        (meta.ino() != 0).then(|| format!("{}:{}", meta.dev(), meta.ino()))
    };
    #[cfg(windows)]
    let physical = windows_file_identity(&file).map(|(volume, id)| format!("{volume}:{id}"));
    #[cfg(not(any(unix, windows)))]
    let physical = None;
    // Renaming files on Windows preserves both timestamps in the stamp.
    // Only reuse a sample if this handle still identifies the same file.
    // On shares without file numbers we must sample the bytes again.
    let prefix = format!("{}:", text(&f["type"]));
    let track = f["type"] == "track";
    let (sample, recording) = if let Some(old) = saved.filter(|old| {
        physical.is_some()
            && old.physical == physical
            && old.stamp == stamp
            && old.sample.starts_with(&prefix)
            && (!track || old.recording.is_some())
    }) {
        (old.sample.clone(), old.recording.clone())
    } else {
        let hash = content_sample(&mut file, meta.len()).ok()?;
        let recording =
            track.then(|| super::recording_sample(&mut file, path, meta.len()).unwrap_or_default());
        if fingerprint(&file.metadata().ok()?) != stamp {
            return None;
        }
        (format!("{prefix}{hash}"), recording)
    };
    Some(Identity {
        stamp: stamp.to_owned(),
        sample,
        recording,
        physical,
        series,
        title_key,
    })
}

fn previous(db: &Connection) -> Result<Vec<Prior>> {
    let mut read = db.prepare(
        "SELECT f.id,f.path,i.stamp,i.sample,i.physical,i.series,i.title_key,e.stamp,e.path,i.recording
        FROM files f LEFT JOIN media_identity i ON f.id=i.id
        LEFT JOIN media_editions e ON f.id=e.id
        WHERE substr(f.path,1,1)!='/' OR f.path LIKE '/retired/%'",
    )?;
    let rows = read.query_map([], |row| {
        let name: String = row.get(1)?;
        let retired = name.starts_with("/retired/");
        let path = if retired {
            name.splitn(4, '/').nth(3).unwrap_or("").to_owned()
        } else {
            name
        };
        let identity = match row.get::<_, Option<String>>(2)? {
            Some(stamp) => Some(Identity {
                stamp,
                sample: row.get(3)?,
                recording: row.get(9)?,
                physical: row.get(4)?,
                series: row.get(5)?,
                title_key: row.get(6)?,
            }),
            None => None,
        };
        Ok(Prior {
            id: row.get(0)?,
            path,
            retired,
            identity,
            edition: row
                .get::<_, Option<String>>(7)?
                .zip(row.get(8)?)
                .map(Box::new),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn unique(keys: impl Iterator<Item = (usize, String)>) -> HashMap<String, Option<usize>> {
    let mut map = HashMap::new();
    for (i, key) in keys {
        map.entry(key).and_modify(|v| *v = None).or_insert(Some(i));
    }
    map
}

#[derive(Clone, Copy)]
enum MatchBy {
    Relative,
    Physical,
    Name,
}

fn pair_key(identity: &Identity, path: &str, by: MatchBy) -> Option<String> {
    let part = match by {
        MatchBy::Relative => super::portable_path(path),
        MatchBy::Physical => identity.physical.clone()?,
        MatchBy::Name => super::portable_path(path.rsplit(['/', '\\']).next()?).to_lowercase(),
    };
    Some(format!("{}:{part}", identity.sample))
}

// Preserve the series key too if an entire show moved across library roots.
// Moving only some episodes, splits and merges must not reassign a live group.
fn move_series(
    db: &Connection,
    old: &[Prior],
    current: &[Option<Identity>],
    matched: &[Option<usize>],
) -> Result<()> {
    let active: HashSet<_> = current
        .iter()
        .flatten()
        .filter_map(|f| f.series.as_deref())
        .collect();
    let mut moves = HashMap::<&str, HashSet<&str>>::new();
    let mut sources = HashMap::<&str, HashSet<&str>>::new();
    for (entry, index) in current.iter().zip(matched) {
        let Some(to) = entry.as_ref().and_then(|e| e.series.as_deref()) else {
            continue;
        };
        let Some(from) = index
            .and_then(|i| old[i].identity.as_ref())
            .and_then(|e| e.series.as_deref())
        else {
            continue;
        };
        if from != to {
            moves.entry(from).or_default().insert(to);
            sources.entry(to).or_default().insert(from);
        }
    }
    for (from, dests) in moves {
        if active.contains(from) || dests.len() != 1 {
            continue;
        }
        let to = *dests.iter().next().unwrap();
        if sources[to].len() == 1 {
            db.execute(
                "UPDATE OR IGNORE files SET path=?1 WHERE path=?2",
                [to, from],
            )?;
        }
    }
    Ok(())
}

pub(super) fn assign(
    h: &Host,
    pending: &mut [Value],
    unavailable: &mut super::Unavailable,
) -> Result<()> {
    let old = previous(&h.db.conn())?;
    let paths: HashMap<_, _> = old
        .iter()
        .enumerate()
        .filter(|(_, r)| !r.retired)
        .map(|(i, r)| (r.path.as_str(), i))
        .collect();
    let mut current = Vec::with_capacity(pending.len());
    let mut matched = vec![None; pending.len()];
    let mut used = HashSet::new();
    let mut occupied = HashSet::new();
    for (i, f) in pending.iter().enumerate() {
        if h.stopped() {
            return Ok(());
        }
        let path = text(&f["relative"]);
        let prior = paths.get(path).copied();
        let before = prior.and_then(|j| old[j].identity.as_ref());
        let result = observe(f, before);
        if result.is_none() {
            unavailable.skip(Path::new(text(&f["full"])));
        }
        if let Some(j) = prior {
            if let Some(after) = &result {
                occupied.insert(j);
                // v3/v4 libraries gain their first sample without renumbering.
                if before.is_none_or(|v| {
                    v.sample == after.sample
                        || v.recording.as_ref().is_some_and(|recording| {
                            !recording.is_empty() && after.recording.as_ref() == Some(recording)
                        })
                }) {
                    matched[i] = Some(j);
                    used.insert(j);
                }
            } else {
                // A file being written or a failed read is retried next scan.
                used.insert(j);
            }
        }
        current.push(result);
    }
    // A missing mount is not evidence that a file moved somewhere else.
    if !unavailable.paths.is_empty() {
        for (j, r) in old.iter().enumerate() {
            if !occupied.contains(&j) && unavailable.contains(&h.root.join(&r.path)) {
                used.insert(j);
                if !r.retired
                    && r.identity
                        .as_ref()
                        .is_none_or(|f| !f.sample.starts_with("track:"))
                {
                    unavailable.videos.insert(r.id);
                }
            }
        }
    }
    // A restored Windows library may now use Unix separators, or macOS
    // may have decomposed accents. Try the entire path before file numbers
    // (local to one host) and only then the leaf name. Every pass requires
    // matching bytes and unambiguous candidates on both sides.
    for by in [MatchBy::Relative, MatchBy::Physical, MatchBy::Name] {
        if used.len() == old.len() || matched.iter().all(Option::is_some) {
            break;
        }
        let missing = unique(
            old.iter()
                .enumerate()
                .filter(|(j, _)| !used.contains(j))
                .filter_map(|(j, r)| Some((j, pair_key(r.identity.as_ref()?, &r.path, by)?))),
        );
        let fresh = unique(
            current
                .iter()
                .enumerate()
                .filter(|(i, _)| matched[*i].is_none())
                .filter_map(|(i, entry)| {
                    Some((
                        i,
                        pair_key(entry.as_ref()?, text(&pending[i]["relative"]), by)?,
                    ))
                }),
        );
        for (k, i) in fresh {
            if let (Some(i), Some(&Some(j))) = (i, missing.get(&k)) {
                matched[i] = Some(j);
                used.insert(j);
            }
        }
    }

    // Only after all moves have been paired, recognize quality upgrades at
    // the same path by an explicit movie ID or the same series and episode.
    for (i, entry) in current.iter().enumerate() {
        let Some(key) = entry.as_ref().and_then(|e| e.title_key.as_ref()) else {
            continue;
        };
        let Some(&j) = paths.get(text(&pending[i]["relative"])) else {
            continue;
        };
        if matched[i].is_none()
            && !used.contains(&j)
            && old[j].identity.as_ref().and_then(|e| e.title_key.as_ref()) == Some(key)
        {
            matched[i] = Some(j);
            used.insert(j);
        }
    }

    h.db.transaction(|db| {
        publish(
            db,
            pending,
            &old,
            &current,
            &matched,
            occupied.difference(&used).copied(),
        )
    })
}

// Preserve the v4.0.3 download receipt (ID, original relative path and
// original stamp) even across several moves and restarts. Most files never
// move, so only persist exceptions. A quality upgrade can keep the title
// and its watch history, but must never inherit the previous cut's edits.
fn bind_edition(
    db: &Connection,
    file: &mut Value,
    prior: &Prior,
    current: &Identity,
) -> Result<()> {
    let Some(before) = &prior.identity else {
        return Ok(());
    };
    let (stamp, path) = if current.sample != before.sample {
        db.execute("DELETE FROM media_info WHERE id=?", [prior.id])?;
        (
            format!("cut:{}", current.sample),
            text(&file["relative"]).to_owned(),
        )
    } else if let Some(origin) = &prior.edition {
        file["edition"] = json!(origin.0);
        file["editionPath"] = json!(origin.1);
        return Ok(());
    } else if before.stamp != current.stamp || file["relative"] != prior.path {
        (before.stamp.clone(), prior.path.clone())
    } else {
        return Ok(());
    };
    db.execute(
        "INSERT OR REPLACE INTO media_editions(id,stamp,path) VALUES(?,?,?)",
        params![prior.id, stamp, path],
    )?;
    file["edition"] = json!(stamp);
    file["editionPath"] = json!(path);
    Ok(())
}

fn publish(
    db: &Connection,
    pending: &mut [Value],
    old: &[Prior],
    current: &[Option<Identity>],
    matched: &[Option<usize>],
    replaced: impl Iterator<Item = usize>,
) -> Result<()> {
    use rusqlite::OptionalExtension;
    // Evacuate reused slots before assigning any path (including swaps).
    // Keep the old ID and history so an original that returns can reclaim it.
    let mut move_to = db.prepare_cached("UPDATE files SET path=?1 WHERE id=?2")?;
    let moved: Vec<_> = matched
        .iter()
        .enumerate()
        .filter_map(|(i, index)| {
            let j = (*index)?;
            let path = text(&pending[i]["relative"]);
            (old[j].retired || old[j].path != path).then_some((j, path))
        })
        .collect();
    let mut displaced: HashSet<_> = moved.iter().map(|&(j, _)| j).collect();
    displaced.extend(replaced);
    for j in displaced {
        let r = &old[j];
        if !r.retired {
            move_to.execute(params![format!("/retired/{}/{}", r.id, r.path), r.id])?;
        }
    }
    for (j, path) in moved {
        move_to.execute(params![path, old[j].id])?;
    }
    move_series(db, old, current, matched)?;
    let mut save = db.prepare_cached("INSERT OR REPLACE INTO media_identity(id,stamp,sample,physical,series,title_key,recording) VALUES(?,?,?,?,?,?,?)")?;
    let mut info =
        db.prepare_cached("SELECT value FROM media_info WHERE id=? AND fingerprint=?")?;
    for (i, f) in pending.iter_mut().enumerate() {
        let Some(identity) = &current[i] else {
            continue;
        };
        let prior = matched[i].map(|j| &old[j]);
        let id = match prior {
            Some(r) => r.id,
            None => file_id_at(db, text(&f["relative"]))?,
        };
        if prior.and_then(|r| r.identity.as_ref()) != Some(identity) {
            save.execute(params![
                id,
                identity.stamp,
                identity.sample,
                identity.physical,
                identity.series,
                identity.title_key,
                identity.recording
            ])?;
        }
        f["id"] = json!(id);
        if let Some(prior) = prior.filter(|_| f["type"] != "track") {
            bind_edition(db, f, prior, identity)?;
        }
        if let Some(series) = &identity.series {
            let group = file_id_at(db, series)?;
            f["key"] = json!(format!("tv-{group}"));
        } else if f["type"] == "movie" {
            file_id_at(db, &format!("/movie:{id}"))?;
            f["key"] = json!(format!("movie-{id}"));
        }
        let cache: Option<String> = info
            .query_row(params![id, format!("v2:{}", identity.stamp)], |r| r.get(0))
            .optional()?;
        if let Some(value) = cache.and_then(|v| serde_json::from_str(&v).ok()) {
            f["info"] = value;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn host() -> Result<(tempfile::TempDir, Host)> {
        let dir = tempfile::tempdir()?;
        let media = dir.path().join("media");
        fs::create_dir(&media)?;
        let h = Host::open(
            json!({"media":media,"data":dir.path().join("data"),"code":"123456"}),
            0,
        )?;
        Ok((dir, h))
    }

    fn scan(h: &Host, inputs: &[(&str, &[u8])]) -> Result<Vec<Value>> {
        let mut pending = vec![];
        for (name, bytes) in inputs {
            let relative: std::path::PathBuf = name.split('/').collect();
            let file = h.root.join(&relative);
            fs::create_dir_all(file.parent().unwrap())?;
            if !file.exists() {
                fs::write(&file, bytes)?;
            }
            let stamp = fingerprint(&file.metadata()?);
            let mut f = json!({"full":file,"relative":relative,"fingerprint":stamp,"type":"movie"});
            if name.ends_with(".mp3") {
                f["type"] = json!("track");
            }
            if name.ends_with("S01E01.mp4") {
                f["type"] = json!("episode");
                f["title"] = json!("Orbit");
                f["episode"] = json!(1);
                f["season"] = json!(1);
            }
            pending.push(f);
        }
        assign(h, &mut pending, &mut super::super::Unavailable::default())?;
        Ok(pending)
    }

    #[test]
    fn renames_swaps_and_whole_series_moves_keep_the_same_ids() -> Result<()> {
        let (_dir, h) = host()?;
        let before = scan(
            &h,
            &[
                ("a.mp4", b"111"),
                ("b.mp4", b"222"),
                ("TV/Orbit S01E01.mp4", b"333"),
            ],
        )?;
        for (from, to) in [
            ("a.mp4", "tmp"),
            ("b.mp4", "a.mp4"),
            ("tmp", "b.mp4"),
            ("TV", "Shows"),
        ] {
            fs::rename(h.root.join(from), h.root.join(to))?;
        }
        let after = scan(
            &h,
            &[
                ("b.mp4", b""),
                ("a.mp4", b""),
                ("Shows/Orbit S01E01.mp4", b""),
            ],
        )?;
        for (a, b) in before.iter().zip(&after) {
            assert_eq!(a["id"], b["id"]);
            assert_eq!(a["key"], b["key"]);
        }
        fs::rename(h.root.join("b.mp4"), h.root.join("new.mp4"))?;
        let renamed = scan(&h, &[("new.mp4", b""), ("b.mp4", b"444")])?;
        assert_eq!(renamed[0]["id"], before[0]["id"]);
        assert_ne!(renamed[1]["id"], before[0]["id"]);
        h.close();
        Ok(())
    }

    #[test]
    fn recording_survives_tag_edits_but_does_not_pass_history_to_a_replacement() -> Result<()> {
        let (_dir, h) = host()?;
        let name = "album/song.mp3";
        let mut original = vec![42; 96_000];
        original.extend_from_slice(b"TAG");
        original.extend_from_slice(&[0; 125]);
        let first = scan(&h, &[(name, &original)])?;
        *original.last_mut().unwrap() = 4;
        let mut updated = b"ID3\x04\0\0\0\0\0\x03art".to_vec();
        updated.extend_from_slice(&original);
        fs::write(h.root.join(name), &updated)?;
        let edited = scan(&h, &[(name, b"")])?;
        assert_eq!(edited[0]["id"], first[0]["id"]);
        updated[48_000] ^= 1;
        fs::write(h.root.join(name), &updated)?;
        h.db.conn()
            .execute("UPDATE media_identity SET stamp='old'", [])?;
        let replaced = scan(&h, &[(name, b"")])?;
        assert_ne!(replaced[0]["id"], first[0]["id"]);
        h.close();
        Ok(())
    }

    #[test]
    fn matching_timestamps_do_not_reuse_another_files_sample() -> Result<()> {
        let (_dir, h) = host()?;
        let files = scan(&h, &[("left.mp4", b"first"), ("right.mp4", b"other")])?;
        let mut saved = observe(&files[0], None).unwrap();
        let current = observe(&files[1], None).unwrap();
        assert_ne!(saved.sample, current.sample);
        // Simulate a swap on a volume with coarse or preserved timestamps.
        saved.stamp.clone_from(&current.stamp);
        let checked = observe(&files[1], Some(&saved)).unwrap();
        assert_eq!(checked.sample, current.sample);
        assert_eq!(checked.physical, current.physical);
        h.close();
        Ok(())
    }

    #[test]
    fn replacement_at_original_path_does_not_overwrite_the_old_identity() -> Result<()> {
        let (_dir, h) = host()?;
        let first = scan(&h, &[("Main.mp4", b"first")])?;
        fs::rename(h.root.join("Main.mp4"), h.root.join("hold"))?;
        let next = scan(&h, &[("Main.mp4", b"other")])?;
        assert_ne!(first[0]["id"], next[0]["id"]);
        fs::rename(h.root.join("hold"), h.root.join("returned.mp4"))?;
        let both = scan(&h, &[("Main.mp4", b""), ("returned.mp4", b"")])?;
        assert_eq!(both[0]["id"], next[0]["id"]);
        assert_eq!(both[1]["id"], first[0]["id"]);
        h.close();
        Ok(())
    }

    #[test]
    fn restores_foreign_separators_and_accents_without_merging_duplicate_names() -> Result<()> {
        let (_dir, h) = host()?;
        let inputs: &[(&str, &[u8])] = &[
            ("Léa/Main.mp4", b"same"),
            ("B/Main.mp4", b"same"),
            ("C/One.mp4", b"unique"),
        ];
        let before = scan(&h, inputs)?;
        let foreign = if cfg!(windows) { "/" } else { "\\" };
        let paths = [
            format!("Le\u{301}a{foreign}Main.mp4"),
            format!("B{foreign}Main.mp4"),
            format!("Old{foreign}One.mp4"),
        ];
        for (file, path) in before.iter().zip(&paths) {
            h.db.conn().execute(
                "UPDATE files SET path=?1 WHERE id=?2",
                params![path, file["id"].as_i64()],
            )?;
        }
        h.db.conn()
            .execute("UPDATE media_identity SET stamp='old',physical=NULL", [])?;
        let mut unavailable = super::super::Unavailable::default();
        unavailable.skip(&h.root.join("Léa"));
        assign(&h, &mut [], &mut unavailable)?;
        assert_eq!(
            unavailable.videos,
            HashSet::from([before[0]["id"].as_i64().unwrap()])
        );
        for _ in 0..2 {
            let after = scan(&h, inputs)?;
            for (i, file) in after.iter().enumerate() {
                assert_eq!(file["id"], before[i]["id"]);
                assert_eq!(file["editionPath"], paths[i]);
                assert_eq!(file["edition"], "old");
            }
        }
        h.close();
        Ok(())
    }

    #[test]
    fn copy_moves_require_an_unambiguous_match() -> Result<()> {
        let (_dir, h) = host()?;
        let first = scan(
            &h,
            &[
                ("A/Main.mp4", b"same"),
                ("B/Main.mp4", b"same"),
                ("C/Only.mp4", b"unique"),
            ],
        )?;
        // Copies have new file numbers. Keep the old files out of this scan.
        for name in ["A", "B", "C"] {
            fs::rename(h.root.join(name), h.storage.join(name))?;
        }
        let second = scan(&h, &[("D/Main.mp4", b"same"), ("E/Only.mp4", b"unique")])?;
        assert!(!first.iter().any(|f| f["id"] == second[0]["id"]));
        assert_eq!(first[2]["id"], second[1]["id"]);
        h.close();
        Ok(())
    }
}
