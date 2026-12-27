use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{fs, io::Write};

pub(super) fn valid_cover(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    stem.len() == 40
        && stem.bytes().all(|c| c.is_ascii_hexdigit())
        && matches!(ext, "png" | "jpg" | "webp")
}

fn picture(bytes: &[u8]) -> Result<&'static str> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Ok("jpg")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("png")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Ok("webp")
    } else {
        Err(Error::bad("Choose a JPEG, PNG or WebP image."))
    }
}

struct Upload(Option<PathBuf>);
impl Drop for Upload {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = fs::remove_file(p);
        }
    }
}

fn tracks(ids: &Value, available: impl Fn(&Value) -> bool) -> Result<Vec<Value>> {
    require(
        ids.as_array().is_some_and(|rows| {
            rows.len() <= 10_000 && rows.iter().all(|v| valid_id(v) && available(v))
        }),
        400,
        "Check the selected tracks.",
    )?;
    Ok(list(ids).to_vec())
}

pub(super) fn pin(c: &Context) -> Result {
    let b = &c.body;
    let kind = text(&b["kind"]);
    check(valid_id(&b["id"]) && matches!(kind, "playlist" | "album") && b["value"].is_boolean())?;
    let n = id(&b["id"]);
    let exists = if kind == "album" {
        list(&library::library(c, false)?["albums"])
            .iter()
            .any(|v| v["id"] == n)
    } else {
        true
    };
    let _edit = c.h.music.playlist_edit.lock();
    require(
        exists && (kind == "album" || !c.h.db.read("playlist", c.profile(), n).is_null()),
        404,
        "Invalid request",
    )?;
    c.authorize()?;
    let value = if b["value"] == true {
        json!({"kind":kind,"id":n})
    } else {
        Value::Null
    };
    c.h.db
        .put("pins", c.profile(), format!("{kind}:{n}"), &value)?;
    c.h.db.trim("pins", c.profile(), 100)?;
    Ok(json!({"ok":true}))
}

pub(super) fn edit(c: &Context) -> Result {
    let h = &c.h;
    let p = c.profile();
    let b = &c.body;
    let action = c.path.trim_start_matches("/music/playlists/");
    let create = action == "create";
    let _edit = h.music.playlist_edit.lock();
    let n = if create {
        id(&h.db.read("lastPlaylist", 0, "")).saturating_add(1)
    } else {
        check(valid_id(&b["id"]))?;
        id(&b["id"])
    };
    check((1..=i32::MAX as i64).contains(&n))?;
    let mut playlist = if create {
        json!({"id":n,"trackIds":[],"description":"","cover":null})
    } else {
        h.db.read("playlist", p, n)
    };
    require(!playlist.is_null(), 404, "Playlist not found")?;
    let mut reply = json!({"ok":true});
    let mut remove = Value::Null;
    let mut upload = Upload(None);
    match action {
        "create" | "rename" => {
            let name = text(&b["name"]);
            require(
                !name.trim().is_empty() && name.encode_utf16().count() <= 120,
                400,
                "Enter a playlist name.",
            )?;
            playlist["name"] = json!(name.trim());
            if create && !b["trackIds"].is_null() {
                let files = h.index.files.read();
                playlist["trackIds"] = Value::Array(tracks(&b["trackIds"], |v| {
                    files.get(&id(v)).is_some_and(|f| allowed(f, &c.p))
                })?);
            }
        }
        "description" => {
            let value = text(&b["description"]);
            check(b["description"].is_string() && value.encode_utf16().count() <= 300)?;
            playlist["description"] = json!(value.trim());
            reply = json!({"description":playlist["description"]});
        }
        "tracks" | "add" => {
            let files = h.index.files.read();
            let available = |v: &Value| files.get(&id(v)).is_some_and(|f| allowed(f, &c.p));
            let saved = list(&playlist["trackIds"]);
            let visible: Vec<_> = saved.iter().filter(|v| available(v)).cloned().collect();
            if action == "tracks" && !b["expected"].is_null() {
                require(
                    b["expected"].as_array() == Some(&visible),
                    409,
                    "This playlist changed. Open it again.",
                )?;
            }
            let mut ids = tracks(&b["trackIds"], available)?;
            let mut stored = Vec::new();
            if action == "add" {
                stored.extend_from_slice(saved);
                stored.extend_from_slice(&ids);
                ids = visible.into_iter().chain(ids).collect();
            } else {
                // Preserve unavailable entries in their slots. Only replace
                // the subsequence the caller could actually see and edit.
                let mut edited = ids.iter();
                stored.extend(
                    saved
                        .iter()
                        .filter_map(|v| if available(v) { edited.next() } else { Some(v) })
                        .cloned(),
                );
                stored.extend(edited.cloned());
            }
            require(stored.len() <= 10_000, 400, "This playlist is full.")?;
            playlist["trackIds"] = Value::Array(stored);
            reply = json!({"trackIds":ids});
        }
        "cover" => {
            remove = playlist["cover"].take();
            if !b["image"].is_null() {
                let image = b["image"]
                    .as_str()
                    .filter(|s| s.len() <= 2_800_000)
                    .ok_or_else(|| Error::status(400))?;
                let bytes = STANDARD
                    .decode(image)
                    .map_err(|_| Error::bad("Choose a JPEG, PNG or WebP image."))?;
                let ext = picture(&bytes)?;
                let dir = h.storage.join("covers");
                fs::create_dir_all(&dir)?;
                require(
                    !fs::symlink_metadata(&dir)?.is_symlink(),
                    409,
                    "Invalid cover directory.",
                )?;
                let name = format!("{}.{ext}", random());
                let path = dir.join(&name);
                let mut file = fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(&path)?;
                upload.0 = Some(path);
                file.write_all(&bytes)?;
                playlist["cover"] = json!(name);
            }
            playlist["customCover"] = json!(!playlist["cover"].is_null());
        }
        "delete" => remove = playlist["cover"].clone(),
        _ => return Err(Error::status(404)),
    }
    c.authorize()?;
    playlist["updatedAt"] = json!(now().max(id(&playlist["updatedAt"]).saturating_add(1)));
    h.db.transaction(|db| {
        if create {
            Store::put_at(db, "lastPlaylist", 0, "", &json!(n))?;
        }
        if action == "delete" {
            Store::put_at(db, "pins", p, format!("playlist:{n}"), &Value::Null)?;
        }
        Store::put_at(
            db,
            "playlist",
            p,
            n,
            if action == "delete" {
                &Value::Null
            } else {
                &playlist
            },
        )
    })?;
    upload.0 = None;
    if let Some(name) = remove.as_str().filter(|s| valid_cover(s)) {
        for grant in h.music.grants.lock().values_mut() {
            grant.files.remove(name);
        }
        let old = h.storage.join("covers").join(name);
        if index::current_file(&old, None) {
            let _ = fs::remove_file(old);
        }
    }
    if action == "cover" {
        reply = json!({"cover":private_cover(c,&playlist),"customCover":playlist["customCover"]});
    }
    Ok(if create { playlist } else { reply })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cover_name_is_a_single_owned_file() {
        assert!(valid_cover(&format!("{}.jpg", "a".repeat(40))));
        assert!(!valid_cover("../a.jpg"));
        assert!(!valid_cover(&format!("{}.js", "a".repeat(40))));
    }
}
