//! Remember volume boundaries between media folders. Unmounting
//! a disk can leave an empty, readable directory while its siblings stay online.
use super::{fs, json, text, BTreeMap, Host, Metadata, Path, PathBuf, Result, Unavailable, Value};
use std::os::unix::fs::MetadataExt;

#[derive(Default)]
pub(super) struct Mounts {
    device: Option<u64>,
    nested: BTreeMap<PathBuf, (u64, u64)>,
}

impl Mounts {
    pub fn observe(&mut self, root: &Path, dir: &Path, file: &Metadata) {
        if root == dir {
            return;
        }
        // Reuse the scanner's file stat. Only walk parents on first finding
        // a different device, never for every folder on a large NAS.
        let Some(device) = self
            .device
            .or_else(|| fs::metadata(root).ok().map(|m| m.dev()))
        else {
            return;
        };
        self.device = Some(device);
        if file.dev() == device
            || self
                .nested
                .iter()
                .any(|(path, (dev, _))| *dev == file.dev() && dir.starts_with(path))
        {
            return;
        }
        let mut volume = None;
        for path in dir.ancestors().take_while(|p| *p != root) {
            let Ok(meta) = fs::metadata(path) else { return };
            if meta.dev() != file.dev() {
                break;
            }
            volume = Some((path, meta.ino()));
        }
        if let Some((path, inode)) = volume {
            self.nested.insert(path.to_owned(), (file.dev(), inode));
        }
    }

    pub fn check(&mut self, h: &Host, files: &[Value], missing: &mut Unavailable) -> Result<()> {
        let Ok(root) = fs::metadata(&h.root) else {
            return Ok(());
        };
        let previous = h.db.read("mountedRoot", 0, "");
        if previous[0] == json!(h.root) {
            if files.is_empty() && (previous[1] != root.dev() || previous[2] != root.ino()) {
                missing.skip(&h.root);
                return Ok(());
            }
            let prior: BTreeMap<PathBuf, (u64, u64)> =
                serde_json::from_value(previous[3].clone()).unwrap_or_default();
            for (path, identity) in prior {
                // A renamed mount, a repopulated directory, or an actual
                // deletion on a still-mounted drive is a normal library change.
                if !path.starts_with(&h.root)
                    || self.nested.contains_key(&path)
                    || self.nested.values().any(|id| *id == identity)
                {
                    continue;
                }
                if !missing.contains(&path) {
                    if files
                        .iter()
                        .any(|f| Path::new(text(&f["full"])).starts_with(&path))
                        || still_mounted(&path)
                    {
                        continue;
                    }
                    missing.skip(&path);
                }
                self.nested.insert(path, identity);
            }
        }
        let current = json!([h.root, root.dev(), root.ino(), self.nested]);
        if previous != current && (!files.is_empty() || previous[0] == current[0]) {
            h.db.put("mountedRoot", 0, "", &current)?;
        }
        Ok(())
    }
}

fn still_mounted(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    matches!((path.symlink_metadata(), parent.metadata()), (Ok(m), Ok(p)) if m.is_dir() && m.dev() != p.dev())
}

#[test]
fn a_nested_volume_can_disappear_while_its_sibling_is_online() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let media = tmp.path().join("media");
    let disk = media.join("Removable");
    let dir = disk.join("Films");
    fs::create_dir_all(&dir)?;
    fs::write(dir.join("Outside.mp4"), b"outside")?;
    fs::write(media.join("Local.mp4"), b"local")?;
    let h = Host::open(
        json!({"media":media,"data":tmp.path().join("data"),"code":"123456"}),
        0,
    )?;
    let id = super::file_id(&h, "Removable/Films/Outside.mp4")?;
    let sibling = super::file_id(&h, "Local.mp4")?;
    assert!(h.index.get(id).is_some());
    // Simulate a device boundary without requiring mount privileges in CI.
    let info = dir.join("Outside.mp4").metadata()?;
    let mut mounts = Mounts {
        device: Some(info.dev() ^ 1),
        ..Mounts::default()
    };
    mounts.observe(&h.root, &dir.canonicalize()?, &info);
    assert!(mounts.nested.contains_key(&disk.canonicalize()?));
    mounts.check(&h, &[h.index.get(id).unwrap()], &mut Unavailable::default())?;
    let detached = tmp.path().join("detached");
    fs::rename(&disk, &detached)?;
    for empty in [false, true] {
        if empty {
            fs::create_dir(&disk)?;
        }
        h.scan()?;
        assert_eq!(h.index.warnings(), 1);
        assert!(h.index.unavailable(id));
        assert!(h.index.get(sibling).is_some());
    }
    fs::remove_dir(&disk)?;
    fs::rename(detached, &disk)?;
    h.scan()?;
    assert_eq!(h.index.warnings(), 0);
    assert!(h.index.get(id).is_some());
    fs::remove_file(dir.join("Outside.mp4"))?;
    h.scan()?;
    assert!(h.index.get(id).is_none());
    assert!(!h.index.incomplete());
    h.close();
    Ok(())
}
