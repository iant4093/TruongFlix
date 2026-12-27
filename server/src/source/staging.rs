//! The copy and the SQLite transaction cannot be atomic together. Keep one
//! durable receipt per active batch, retired in the same commit as the imports.
use super::*;
use serde::{Deserialize, Serialize};
use std::io::ErrorKind;

const AREA: &str = "pendingImports";

#[derive(Serialize, Deserialize)]
struct Receipt {
    workspace: String,
    names: Vec<String>,
    hashes: Vec<String>,
}

fn valid_id(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_name(name: &str) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(stem, ext)| valid_id(stem) && EXTENSIONS.contains(&ext))
}

pub(super) struct Batch<'a> {
    host: &'a Host,
    key: String,
    receipt: Receipt,
    lease: Option<File>,
}

impl<'a> Batch<'a> {
    pub(super) fn begin(h: &'a Host, files: &[Selection]) -> Result<Self> {
        let names = files
            .iter()
            .map(|f| format!("{}.{}", random(), f.asset.ext))
            .collect();
        let receipt = Receipt {
            workspace: h.work.file_name().unwrap().to_string_lossy().into_owned(),
            names,
            hashes: vec![],
        };
        let key = random();
        let lease = File::create_new(h.work.join(&key))?;
        // If a filesystem does not support locks, a concurrent cleanup will
        // likewise fail to claim the lease and leave the workspace alone.
        let _ = lease.try_lock();
        let batch = Self {
            host: h,
            key,
            receipt,
            lease: Some(lease),
        };
        batch.record()?;
        Ok(batch)
    }

    fn record(&self) -> Result<()> {
        let receipt = serde_json::to_value(&self.receipt)?;
        self.host.db.transaction(|db| {
            Store::put_at(db, AREA, 0, &self.key, &receipt)?;
            require(
                Store::read_at(db, AREA, 0, &self.key)? == receipt,
                500,
                "Could not track this download.",
            )
        })
    }

    pub(super) fn name(&self, i: usize) -> &str {
        &self.receipt.names[i]
    }

    pub(super) fn publish(&mut self, records: &mut [Value]) -> Result<()> {
        let folder = self.host.storage.join("downloads");
        self.receipt.hashes = records
            .iter()
            .map(|r| catalog::text(&r["sha256"]).to_owned())
            .collect();
        self.record()?;
        for (record, name) in records.iter_mut().zip(&self.receipt.names) {
            let dest = folder.join(name);
            require(
                matches!(fs::symlink_metadata(&dest), Err(e) if e.kind()==ErrorKind::NotFound),
                409,
                CHANGED,
            )?;
            fs::rename(self.host.work.join(name), &dest)?;
            record["file"]["fingerprint"] = json!(index::fingerprint(&fs::metadata(dest)?));
        }
        Ok(())
    }

    pub(super) fn commit(&self, db: &rusqlite::Connection) -> Result<()> {
        Store::put_at(db, AREA, 0, &self.key, &Value::Null)
    }
}

impl Drop for Batch<'_> {
    fn drop(&mut self) {
        // A successful transaction already cleared this row. For all other
        // exits use the same ownership checks as crash recovery.
        if let Err(e) = rollback(self.host, &self.key, &self.receipt) {
            eprintln!("Could not roll back a download yet: {e}");
        }
        drop(self.lease.take());
        let _ = fs::remove_file(self.host.work.join(&self.key));
    }
}

fn rollback(h: &Host, key: &str, receipt: &Receipt) -> Result<()> {
    if Store::read_at(&h.db.conn(), AREA, 0, key)?.is_null() {
        return Ok(());
    }
    let work = h.storage.join(&receipt.workspace);
    let folder = h.storage.join("downloads");
    for (i, name) in receipt.names.iter().enumerate() {
        if !valid_name(name) {
            continue;
        }
        let scratch = work.join(name);
        if index::current_file(&scratch, None) {
            fs::remove_file(scratch)?;
        }
        // Never deduce ownership from the filename or directory alone.
        let Some(expected) = receipt.hashes.get(i) else {
            continue;
        };
        let committed: bool = h.db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM state WHERE area='imports' AND owner=0 AND json_extract(value,'$.name')=?)",
            [name], |r|r.get(0))?;
        if committed {
            continue;
        }
        let dest = folder.join(name);
        let meta = match fs::symlink_metadata(&dest) {
            Ok(meta) if meta.is_file() => meta,
            Ok(_) => continue,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let stamp = index::fingerprint(&meta);
        let actual = checksum(h, &dest, &stamp).ok_or_else(|| Error::status(409))?;
        if &actual == expected && index::current_file(&dest, Some(&stamp)) {
            fs::remove_file(dest)?;
        }
    }
    h.db.put(AREA, 0, key, &Value::Null)
}

pub(super) fn recover(h: &Host) -> Result<()> {
    for (key, row) in h.db.try_rows(AREA, 0)? {
        let Ok(receipt) = serde_json::from_value::<Receipt>(row) else {
            continue;
        };
        if !valid_id(&key)
            || !receipt
                .workspace
                .strip_prefix("playback-")
                .is_some_and(valid_id)
        {
            continue;
        }
        let marker = h.storage.join(&receipt.workspace).join(&key);
        let lease = match OpenOptions::new().read(true).write(true).open(&marker) {
            Ok(f) if index::current_file(&marker, None) && f.try_lock().is_ok() => Some(f),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            _ => continue,
        };
        if let Err(e) = rollback(h, &key, &receipt) {
            eprintln!("Could not reclaim an interrupted download yet: {e}");
        }
        if lease.is_some() {
            drop(lease);
            let _ = fs::remove_file(marker);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abandoned_batches_only_remove_the_jobs_own_uncommitted_copies() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let media = dir.path().join("media");
        fs::create_dir(&media)?;
        let h = Host::open(
            json!({"media":media,"data":dir.path().join("data"),"code":"123456"}),
            0,
        )?;
        let downloads = h.storage.join("downloads");
        fs::create_dir_all(&downloads)?;
        let workspace = format!("playback-{}", random());
        let old = h.storage.join(&workspace);
        fs::create_dir(&old)?;
        let key = random();
        let marker = File::create_new(old.join(&key))?;
        marker.try_lock().unwrap();
        let names: Vec<_> = (0..4).map(|_| format!("{}.mp4", random())).collect();
        fs::write(old.join(&names[0]), b"partial")?;
        fs::write(downloads.join(&names[1]), b"video")?;
        fs::write(downloads.join(&names[2]), b"other")?;
        fs::write(downloads.join(&names[3]), b"video")?;
        fs::write(downloads.join("personal.mp4"), b"video")?;
        h.db.put("imports", 0, "movie/55/1080p", &json!({"name":names[3]}))?;
        h.db.put(
            AREA,
            0,
            &key,
            &json!({"workspace":workspace,"names":names,"hashes":vec![digest(b"video");4]}),
        )?;
        recover(&h)?;
        assert!(old.join(&names[0]).exists(), "still locked by live worker");
        assert!(downloads.join(&names[1]).exists());
        // A child spawned by a parallel test can briefly share this file
        // description until exec. Release the test lease deterministically.
        marker.unlock()?;
        drop(marker);
        recover(&h)?;
        recover(&h)?;
        assert!(!old.join(&names[0]).exists());
        assert!(!downloads.join(&names[1]).exists());
        assert_eq!(fs::read(downloads.join(&names[2]))?, b"other");
        assert_eq!(fs::read(downloads.join(&names[3]))?, b"video");
        assert_eq!(fs::read(downloads.join("personal.mp4"))?, b"video");
        assert!(h.db.try_rows(AREA, 0)?.is_empty());
        h.close();
        Ok(())
    }
}
