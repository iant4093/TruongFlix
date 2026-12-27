use super::*;
use crate::index::portable_path;

#[derive(Default)]
pub(super) struct Files {
    keys: HashMap<String, Option<String>>,
    editions: HashMap<String, Vec<String>>,
    roots: Vec<String>,
    folders: HashMap<String, Option<String>>,
    pub count: usize,
    pub skipped: usize,
}

fn normalized(path: &str) -> String {
    portable_path(path).trim_end_matches('/').to_lowercase()
}
fn root_name(root: &str) -> &str {
    root.rsplit('/').next().unwrap_or("")
}
fn insert<K: std::hash::Hash + Eq, T: PartialEq>(
    map: &mut HashMap<K, Option<T>>,
    key: K,
    value: T,
) {
    map.entry(key)
        .and_modify(|prior| {
            if prior.as_ref() != Some(&value) {
                *prior = None;
            }
        })
        .or_insert(Some(value));
}

struct Entry {
    kind: &'static str,
    old: i64,
    series: i64,
    tmdb: i64,
    file: usize,
    root: Option<String>,
    top_level: bool,
}

impl Files {
    pub fn match_all(src: &Backup, files: &[Value]) -> Result<Self> {
        let mut index = HashMap::new();
        for (n, f) in files.iter().enumerate() {
            for field in ["full", "relative"] {
                insert(&mut index, normalized(text(&f[field])), n);
            }
        }
        let mut matched = Self::default();
        let mut candidates = vec![];
        let mut occupied = HashMap::new();
        let roots = |name| -> Result<Vec<String>> {
            let mut paths: Vec<_> = src
                .roots(name)?
                .iter()
                .map(|p| normalized(p))
                .filter(|p| !p.is_empty())
                .collect();
            paths.sort_by_key(|s| std::cmp::Reverse(s.len()));
            paths.dedup();
            Ok(paths)
        };
        matched.roots = roots("media_directories")?;
        let music = roots("music_directories")?;
        for (table, kind) in [
            ("movies", "movie"),
            ("episodes", "episode"),
            ("music_tracks", "track"),
        ] {
            if !src.tables.contains(table) {
                continue;
            }
            let columns = src
                .db
                .prepare("SELECT name FROM pragma_table_info(?)")?
                .query_map([table], |r| r.get(0))?
                .collect::<rusqlite::Result<HashSet<String>>>()?;
            let size = if columns.contains("file_size") {
                "a.file_size"
            } else {
                "NULL"
            };
            let extra = match kind {
                "episode" => "a.series_id,b.tmdb_id,a.season_number,a.episode_number",
                "movie" => "0,a.tmdb_id,NULL,NULL",
                _ => "0,0,NULL,NULL",
            };
            let join = if kind == "episode" {
                "LEFT JOIN tv_series b ON b.id=a.series_id"
            } else {
                ""
            };
            let mut read = src.db.prepare(&format!(
                "SELECT a.id,a.file_path,{size},{extra} FROM {table} a {join}"
            ))?;
            let mut rows = read.query([])?;
            let dirs = if kind == "track" {
                &music
            } else {
                &matched.roots
            };
            while let Some(row) = rows.next()? {
                matched.skipped += 1;
                let old: i64 = row.get(0)?;
                let path = normalized(&row.get::<_, String>(1)?);
                if old <= 0 || path.split('/').any(|s| s == ".." || s == ".") {
                    continue;
                }
                let root = dirs.iter().find(|r| {
                    path.strip_prefix(r.as_str())
                        .is_some_and(|s| s.starts_with('/'))
                });
                let relative = root.map(|r| &path[r.len() + 1..]);
                // Prefer an unchanged full path. With a new media parent,
                // preserve the desktop root name when it is present. Never
                // search the rest of the drive for a matching file name.
                let entry = index.get(&path).or_else(|| {
                    let (r, rel) = (root?, relative?);
                    index
                        .get(&format!("{}/{rel}", root_name(r)))
                        .or_else(|| index.get(rel))
                });
                let Some(&Some(file)) = entry else {
                    continue;
                };
                let f = &files[file];
                let size: Option<i64> = row.get(2)?;
                let tmdb = row.get::<_, Option<i64>>(4)?.unwrap_or(0);
                let actual = id(&f["local"]["tmdbId"]);
                if f["type"] != kind
                    || size.is_some_and(|v| v > 0 && v != id(&f["bytes"]))
                    || (tmdb > 0 && actual > 0 && tmdb != actual)
                    || (kind == "episode"
                        && (id(&f["season"]) != row.get::<_, i64>(5)?
                            || id(&f["episode"]) != row.get::<_, i64>(6)?))
                {
                    continue;
                }
                let top_level = root.zip(relative).is_some_and(|(r, rel)| {
                    normalized(text(&f["relative"])) == format!("{}/{rel}", root_name(r))
                });
                *occupied.entry(file).or_insert(0) += 1;
                candidates.push(Entry {
                    kind,
                    old,
                    series: row.get(3)?,
                    tmdb,
                    file,
                    root: root.cloned(),
                    top_level,
                });
            }
        }
        candidates.sort_by_key(|entry| entry.old);
        for entry in candidates {
            if occupied[&entry.file] != 1 {
                continue;
            }
            let file = &files[entry.file];
            let title = text(&file["key"]);
            let new = id(&file["id"]);
            let kind = entry.kind;
            if kind != "track" {
                if let Some(r) = entry.root {
                    let folder = if entry.top_level {
                        text(&file["relative"])
                            .split(std::path::MAIN_SEPARATOR)
                            .next()
                            .unwrap_or("")
                    } else {
                        ""
                    };
                    insert(&mut matched.folders, r, folder.to_owned());
                }
                if kind == "episode" {
                    insert(
                        &mut matched.keys,
                        format!("tv-{}", entry.series),
                        title.to_owned(),
                    );
                }
                if entry.tmdb > 0 {
                    if kind == "movie" {
                        matched
                            .editions
                            .entry(format!("movie:{}", entry.tmdb))
                            .or_default()
                            .push(title.to_owned());
                    }
                    let group = if kind == "episode" { "tv" } else { "movie" };
                    insert(
                        &mut matched.keys,
                        format!("{group}:{}", entry.tmdb),
                        title.to_owned(),
                    );
                }
            }
            insert(
                &mut matched.keys,
                format!("{kind}-{}", entry.old),
                format!("{kind}-{new}"),
            );
            matched.count += 1;
            matched.skipped -= 1;
        }
        Ok(matched)
    }

    /// Desktop collections use one TMDB key for all editions. Before online
    /// matching, the server can expose each verified file as its own title.
    /// Leave file-specific mappings (queue, progress, history) unambiguous.
    pub fn title_keys(&self, old: &str) -> Vec<&str> {
        if let Some(editions) = self.editions.get(old) {
            return editions.iter().map(String::as_str).collect();
        }
        self.key(old).into_iter().collect()
    }

    pub fn key(&self, old: &str) -> Option<&str> {
        self.keys.get(old)?.as_deref()
    }
    pub fn number(&self, kind: &str, old: i64) -> Option<i64> {
        self.key(&format!("{kind}-{old}"))?
            .split_once('-')?
            .1
            .parse()
            .ok()
    }

    // A desktop allowlist uses absolute roots. An equivalent server rule
    // requires distinct top-level folders. Refuse to silently widen access.
    pub fn allowed_folders(&self, allowed: &[String]) -> Result<Vec<String>> {
        allowed.iter().map(|root| {
            let root=normalized(root);
            let count=self.roots.iter().filter(|r|root_name(r)==root_name(&root)).count();
            self.folders.get(&root).cloned().flatten().filter(|f|!f.is_empty() && count==1)
                .ok_or_else(||Error::bad("A viewer's folder restriction could not be preserved. Place each desktop library in its own matching top-level folder under TF_MEDIA."))
        }).collect()
    }
}
