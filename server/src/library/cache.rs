//! Share a projection across concurrent library, shelves, detail and playback
//! requests. Only the builder waits for a cold projection. No reader holds the
//! entries lock while taking a database, metadata or filesystem lock.
use super::*;
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Default)]
pub(crate) struct Cache {
    generation: AtomicU64,
    versions: Mutex<HashMap<i64, u64>>,
    entries: Mutex<VecDeque<Entry>>,
    builder: Mutex<()>,
}

#[derive(Clone, Copy, PartialEq)]
struct Generation {
    index: u64,
    database: i64,
}

struct Entry {
    generation: Generation,
    view: Arc<Library>,
}

impl Cache {
    // Newly probed tracks and intro markers affect subsequent lookups without
    // triggering a full refresh on all clients for each individual file.
    pub(crate) fn invalidate(&self) {
        self.generation.fetch_add(1, Ordering::Release);
    }
    pub(crate) fn changed(&self, profile: i64) {
        *self.versions.lock().entry(profile).or_default() += 1;
    }
    pub(crate) fn version(&self, profile: i64) -> u64 {
        self.versions.lock().get(&profile).copied().unwrap_or(0)
    }
    fn generation(&self, h: &Host) -> Result<Generation> {
        // The host has a single connection. data_version detects commits made
        // through other connections without invalidating on unrelated writes
        // (session heartbeats, playback history, etc.) through our own.
        Ok(Generation {
            index: self.generation.load(Ordering::Acquire),
            database: h
                .db
                .conn()
                .query_row("PRAGMA data_version", [], |r| r.get(0))?,
        })
    }
    fn find(&self, p: &Value, generation: Generation) -> Option<Arc<Library>> {
        self.entries
            .lock()
            .iter()
            .find(|e| e.generation == generation && e.view.profile == *p)
            .map(|e| e.view.clone())
    }
}

pub(crate) fn build(h: &Host, p: &Value) -> Result<Arc<Library>> {
    let views = &h.index.views;
    let owner = id(&p["id"]);
    let version = h.revision(owner);
    if let Some(view) = views.find(p, views.generation(h)?) {
        if view.revision == version {
            return Ok(view);
        }
    }
    // Serialize cold builds to bound peak RAM when several clients sign in.
    // A waiting caller must recheck the exact profile, including folder grants,
    // maturity and epoch, before using a projection prepared by another caller.
    let _building = views.builder.lock();
    let version = h.revision(owner);
    let generation = views.generation(h)?;
    let previous = views.find(p, generation);
    if let Some(view) = &previous {
        if view.revision == version {
            return Ok(view.clone());
        }
    }
    {
        let mut entries = views.entries.lock();
        entries.retain(|e| e.generation == generation && id(&e.view.profile["id"]) != owner);
        // At most two recent profiles. Large libraries keep a single view.
        while entries.len() >= 2
            || entries
                .front()
                .is_some_and(|e| e.view.files.0.len() > 10_000)
        {
            entries.pop_front();
        }
    }
    let view = Arc::new(project(h, p, version, previous.as_deref())?);
    if generation == views.generation(h)? && view.revision == h.revision(owner) {
        let mut entries = views.entries.lock();
        if view.files.0.len() > 10_000 {
            entries.clear();
        }
        entries.push_back(Entry {
            generation,
            view: view.clone(),
        });
    }
    Ok(view)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_views_share_records_and_only_changed_titles_are_rebuilt() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let media = tmp.path().join("media");
        std::fs::create_dir(&media)?;
        let h = Host::open(
            json!({"media":media,"data":tmp.path().join("data"),"code":"123456"}),
            0,
        )?;
        let p = json!({"id":1,"maturity":"all","epoch":"a"});
        for n in 1..=2 {
            h.index.files.write().insert(
                n,
                json!({
                    "id":n, "type":"movie", "key":format!("movie-{n}"),
                    "relative":format!("Film {n}.mp4"), "title":format!("Film {n}"),
                    "info":{"duration":100}
                }),
            );
        }
        let views = std::thread::scope(|scope| {
            let requests: Vec<_> = (0..6).map(|_| scope.spawn(|| build(&h, &p))).collect();
            requests
                .into_iter()
                .map(|r| r.join().unwrap())
                .collect::<Result<Vec<_>>>()
        })?;
        let first = &views[0];
        assert!(views.iter().all(|view| Arc::ptr_eq(view, first)));
        assert!(std::ptr::eq(
            first.file(1, "movie")?,
            current(first.title("movie-1")?)
        ));
        h.db.conn()
            .execute("INSERT INTO progress VALUES (1,1,45,100,5000)", [])?;
        h.profile_changed(1);
        let next = build(&h, &p)?;
        assert_eq!(next.file(1, "movie")?["resume"], 45.);
        assert_eq!(first.file(1, "movie")?["resume"], 0.);
        assert!(Arc::ptr_eq(&first.values[1], &next.values[1]));
        assert!(!Arc::ptr_eq(&first.values[0], &next.values[0]));
        h.db.put("listed", 1, "movie-2", &json!(true))?;
        h.profile_changed(1);
        let listed = build(&h, &p)?;
        assert!(Arc::ptr_eq(&next.values[0], &listed.values[0]));
        assert_eq!(listed.title("movie-2")?["item"]["myList"], true);
        let mut restricted = p.clone();
        restricted["folders"] = json!(["Kids"]);
        assert!(build(&h, &restricted)?.all.is_empty());
        restricted["folders"] = Value::Null;
        restricted["maturity"] = json!("kids");
        assert!(build(&h, &restricted)?.all.is_empty());
        assert_eq!(build(&h, &p)?.all.len(), 2);
        h.index.files.write().remove(&1);
        h.index.views.invalidate();
        assert_eq!(build(&h, &p)?.all.len(), 1);
        h.close();
        Ok(())
    }
}
