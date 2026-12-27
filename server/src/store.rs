use crate::*;
use parking_lot::{Mutex, MutexGuard};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

/// The v3 server's SQLite layout is also the v4 on-disk format. A desktop
/// database has its own adapter; it must never be opened as a server share.
pub struct Store {
    conn: Mutex<Connection>,
    pub generation: String,
}
impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute_batch("
          PRAGMA busy_timeout=5000;
          PRAGMA journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY,path TEXT UNIQUE);
          CREATE TABLE IF NOT EXISTS media_identity(id INTEGER PRIMARY KEY, stamp TEXT, sample TEXT, physical TEXT, series TEXT, title_key TEXT, recording TEXT);
          CREATE TABLE IF NOT EXISTS media_editions(id INTEGER PRIMARY KEY, stamp TEXT NOT NULL, path TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS progress(profile INTEGER,id INTEGER,seconds REAL,duration REAL,stamp INTEGER,PRIMARY KEY(profile,id));
          CREATE TABLE IF NOT EXISTS preferences(profile INTEGER PRIMARY KEY,value TEXT);
          CREATE TABLE IF NOT EXISTS media_info(id INTEGER PRIMARY KEY, fingerprint TEXT, value TEXT);
          CREATE TABLE IF NOT EXISTS state(area TEXT, owner INTEGER, key TEXT, value TEXT, PRIMARY KEY(area,owner,key));
          CREATE TABLE IF NOT EXISTS history(profile INTEGER,id INTEGER,day TEXT,seconds REAL,metadata TEXT,hidden INTEGER DEFAULT 0,excluded_seconds REAL NOT NULL DEFAULT 0,PRIMARY KEY(profile,id,day));
          CREATE INDEX IF NOT EXISTS history_date ON history(profile,day);
        ")?;
        let mut store = Self {
            conn: Mutex::new(conn),
            generation: String::new(),
        };
        // Hidden time still counts toward the daily limit. A later viewing
        // should only contribute the seconds watched after the last hide.
        store.transaction(|db| {
            if !Self::has_column(db, "media_identity", "recording")? {
                db.execute_batch("ALTER TABLE media_identity ADD COLUMN recording TEXT;")?;
            }
            if !Self::has_column(db, "history", "excluded_seconds")? {
                db.execute_batch(
                    "ALTER TABLE history ADD COLUMN excluded_seconds REAL NOT NULL DEFAULT 0;
                    UPDATE history SET excluded_seconds=seconds WHERE hidden=1;",
                )?;
            }
            Ok(())
        })?;
        store.generation = store.identifier("generation", 40)?;
        Ok(store)
    }

    pub(crate) fn has_column(db: &Connection, table: &str, column: &str) -> Result<bool> {
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?) WHERE name=?)",
            [table, column],
            |r| r.get(0),
        )?)
    }

    pub fn identifier(&self, area: &str, len: usize) -> Result<String> {
        self.transaction(|db| {
            if let Some(saved) = Self::read_at(db, area, 0, "")?
                .as_str()
                .filter(|s| s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                return Ok(saved.to_string());
            }
            let key = random()[..len].to_owned();
            Self::put_at(db, area, 0, "", &json!(key))?;
            Ok(key)
        })
    }
    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock()
    }
    pub fn transaction<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let result = f(&tx)?;
        tx.commit()?;
        Ok(result)
    }
    pub fn read_at(conn: &Connection, area: &str, owner: i64, key: impl ToString) -> Result<Value> {
        let text = conn
            .prepare_cached("SELECT value FROM state WHERE area=? AND owner=? AND key=?")?
            .query_row(params![area, owner, key.to_string()], |row| {
                row.get::<_, String>(0)
            })
            .optional()?;
        Ok(match text {
            Some(t) => serde_json::from_str(&t)?,
            None => Value::Null,
        })
    }
    pub fn read(&self, area: &str, owner: i64, key: impl ToString) -> Value {
        Self::read_at(&self.conn(), area, owner, key).unwrap_or_else(|err| {
            eprintln!("Could not read {area}: {err}");
            Value::Null
        })
    }
    pub fn try_rows(&self, area: &str, owner: i64) -> Result<Vec<(String, Value)>> {
        let db = self.conn();
        let mut stmt = db.prepare_cached(
            "SELECT key,value FROM state WHERE area=? AND owner=? ORDER BY rowid DESC",
        )?;
        let rows = stmt.query_map(params![area, owner], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (k, v) = row?;
            Ok((k, serde_json::from_str(&v)?))
        })
        .collect()
    }
    pub fn rows(&self, area: &str, owner: i64) -> Vec<(String, Value)> {
        self.try_rows(area, owner).unwrap_or_else(|err| {
            eprintln!("Could not read {area}: {err}");
            vec![]
        })
    }
    pub fn put_at(
        db: &Connection,
        area: &str,
        owner: i64,
        key: impl ToString,
        value: &Value,
    ) -> Result<()> {
        if value.is_null() {
            db.prepare_cached("DELETE FROM state WHERE area=? AND owner=? AND key=?")?
                .execute(params![area, owner, key.to_string()])?;
        } else {
            db.prepare_cached("INSERT OR REPLACE INTO state VALUES(?,?,?,?)")?
                .execute(params![area, owner, key.to_string(), value.to_string()])?;
        }
        Ok(())
    }
    pub fn put(&self, area: &str, owner: i64, key: impl ToString, value: &Value) -> Result<()> {
        Self::put_at(&self.conn(), area, owner, key, value)
    }
    pub fn trim(&self, area: &str, owner: i64, limit: usize) -> Result<()> {
        Self::trim_at(&self.conn(), area, owner, limit)
    }
    pub(crate) fn trim_at(db: &Connection, area: &str, owner: i64, limit: usize) -> Result<()> {
        db.execute("DELETE FROM state WHERE rowid IN (SELECT rowid FROM state WHERE area=? AND owner=? ORDER BY rowid DESC LIMIT -1 OFFSET ?)",params![area,owner,limit as i64])?;
        Ok(())
    }
    pub fn assert_generation(&self, generation: &Value) -> Result<()> {
        require(
            generation.is_null() || generation == &self.generation,
            409,
            "The library changed. Open the title again.",
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn share_identity_progress_and_preferences_survive_an_upgrade() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("server.sqlite");
        let db = Connection::open(&path)?;
        db.execute_batch("CREATE TABLE state(area TEXT, owner INTEGER, key TEXT, value TEXT, PRIMARY KEY(area,owner,key));
        INSERT INTO state VALUES('serverId',0,'','\"12345678123456781234567812345678\"'),('generation',0,'','\"abcdef1234abcdef1234abcdef1234abcdef1234\"');
        CREATE TABLE progress(profile INTEGER,id INTEGER,seconds REAL,duration REAL,stamp INTEGER,PRIMARY KEY(profile,id));
        INSERT INTO progress VALUES(1,12,33.5,200,1234);")?;
        drop(db);
        let s = Store::open(&path)?;
        assert_eq!(s.identifier("serverId", 32)?, "12345678".repeat(4));
        assert_eq!(s.generation, "abcdef1234".repeat(4));
        assert_eq!(
            s.conn().query_row(
                "SELECT seconds FROM progress WHERE profile = 1 AND id = 12",
                [],
                |r| r.get::<_, f64>(0)
            )?,
            33.5
        );
        s.put("prefs", 1, "", &json!({"a":true}))?;
        let failed: Result<()> = s.transaction(|db| {
            Store::put_at(db, "prefs", 1, "", &Value::Null)?;
            Err(Error::status(400))
        });
        assert!(failed.is_err());
        drop(s);
        let s = Store::open(&path)?;
        assert_eq!(s.read("prefs", 1, ""), json!({"a":true}));
        Ok(())
    }
}
