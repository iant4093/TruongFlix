//! Expire only server-created, unused renditions. Neither the directory nor
//! looking like a variant filename is evidence that a file belongs to us.
use super::{id, index, json, now, snapshot, text, Host, Result, HOUR};
use crate::{require, Value};
use std::{fs, io::ErrorKind, path::Path};

const AREA: &str = "optimizedFiles";
const RETENTION: i64 = 30 * 24 * HOUR;

fn sample(mut file: fs::File) -> std::io::Result<String> {
    let size = file.metadata()?.len();
    index::content_sample(&mut file, size)
}

pub(super) fn publish(h: &Host, key: &str, output: &Path) -> Result<()> {
    let folder = h.storage.join("optimized");
    let dest = folder.join(format!("{key}.mp4"));
    let file = fs::File::open(output)?;
    let sample = sample(file.try_clone()?)?;
    let _guard = h.playback.optimized.lock();
    require(
        folder.canonicalize()? == folder,
        409,
        "Invalid optimized directory.",
    )?;
    tempfile::TempPath::try_from_path(output)?
        .persist_noclobber(&dest)
        .map_err(|e| e.error)?;
    // Publishing may update ctime. Obtain the final stamp from the original
    // open file, never from a replacement that happened to reuse its name.
    let stamp = index::fingerprint(&file.metadata()?);
    require(
        index::current_file(&dest, Some(&stamp)),
        409,
        "Optimized file changed during publication.",
    )?;
    let receipt = json!({"sample": sample, "stamp": stamp, "used": now()});
    if let Err(err) = h.db.put(AREA, 0, key, &receipt) {
        if index::current_file(&dest, Some(&stamp)) {
            let _ = fs::remove_file(&dest);
        }
        return Err(err);
    }
    Ok(())
}

pub(super) fn touch(h: &Host, key: &str) -> Result<()> {
    let _guard = h.playback.optimized.lock();
    let mut row = h.db.read(AREA, 0, key);
    if row.is_object() && id(&row["used"]) < now() - HOUR {
        row["used"] = json!(now());
        h.db.put(AREA, 0, key, &row)?;
    }
    Ok(())
}

pub(crate) fn clean(h: &Host) -> Result<()> {
    let cutoff = now() - RETENTION;
    for (key, row) in h.db.try_rows(AREA, 0)? {
        if key.len() != 64
            || !key.bytes().all(|b| b.is_ascii_hexdigit())
            || !row["used"].as_i64().is_some_and(|t| t < cutoff)
        {
            continue;
        }
        let path = h.storage.join("optimized").join(format!("{key}.mp4"));
        let _guard = h.playback.optimized.lock();
        if h.db.read(AREA, 0, &key) != row
            || snapshot(h)
                .iter()
                .any(|s| Path::new(text(&s.source["full"])) == path)
        {
            continue;
        }
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() && index::fingerprint(&meta) == row["stamp"] => {
                let stamp = index::fingerprint(&meta);
                if !index::current_file(&path, Some(&stamp)) {
                    continue;
                }
                let Ok(observed) = fs::File::open(&path).and_then(sample) else {
                    continue;
                };
                if observed == row["sample"]
                    && index::current_file(&path, Some(&stamp))
                    && fs::remove_file(&path).is_err()
                {
                    continue;
                }
            }
            // Ownership ends when the file is edited or replaced.
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            _ => continue,
        }
        h.db.put(AREA, 0, key, &Value::Null)?;
    }
    Ok(())
}
