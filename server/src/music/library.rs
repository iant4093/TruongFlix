use super::*;

#[derive(Default)]
struct Ids(HashMap<String, i64>);
impl Ids {
    fn lookup(&mut self, h: &Host, path: String) -> Result<i64> {
        if let Some(&n) = self.0.get(&path) {
            return Ok(n);
        }
        let n = index::file_id(h, &path)?;
        self.0.insert(path, n);
        Ok(n)
    }
}

fn sort_key(s: &str) -> (String, String) {
    // Match the viewer's case-insensitive, accent-aware order while keeping
    // accented variants as deterministic tie breakers.
    let lower = s.to_lowercase();
    let name = lower.strip_prefix("the ").unwrap_or(&lower);
    (matching::album_key(name), name.to_owned())
}

pub fn track_codec(f: &Value) -> String {
    if let Some(code) = f["info"]["codec"].as_str() {
        return if code.starts_with("pcm_") {
            "wav".into()
        } else {
            code.into()
        };
    }
    Path::new(text(&f["full"]))
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase()
}

fn make(
    h: &Host,
    f: &Value,
    mut tags: Value,
    album: Option<&str>,
    stats: &Value,
    ids: &mut Ids,
) -> Result {
    let mut artist = text(&tags["albumArtist"]).to_owned();
    if artist.is_empty() {
        artist = album
            .map(str::to_owned)
            .unwrap_or_else(|| matching::primary(text(&tags["artist"])));
    }
    let album_artist_id = ids.lookup(h, format!("/artist/{}", matching::name_key(&artist)))?;
    let artist_id = ids.lookup(
        h,
        format!("/artist/{}", matching::name_key(text(&tags["artist"]))),
    )?;
    let album_id = ids.lookup(
        h,
        format!(
            "/album/{album_artist_id}/{}",
            matching::album_key(text(&tags["album"]))
        ),
    )?;
    let info = &f["info"];
    let positive = |field: &str| info[field].as_f64().filter(|v| *v > 0.);
    let has_lyrics = [
        &f["lyrics"],
        &info["tags"]["lyrics"],
        &info["tags"]["syncedlyrics"],
    ]
    .iter()
    .any(|v| !text(v).is_empty());
    let added = chrono::DateTime::parse_from_rfc3339(text(&f["added"]))
        .ok()
        .map(|d| d.timestamp_millis());
    let extra = json!({"id":f["id"],"artistId":artist_id,"albumArtist":artist,"albumArtistId":album_artist_id,"albumId":album_id,
        "genre":info["tags"]["genre"],"duration":info["duration"].as_f64().unwrap_or_default(),
        "codec":track_codec(f),"sampleRate":positive("rate"),"bitDepth":positive("depth"),
        "bitrate":positive("bitrate").map(|v|(v/1000.).round() as i64),"art":artwork(h,f),
        "hasLyrics":has_lyrics,"addedAt":added,"favourite":stats["favourite"]==true,"plays":id(&stats["plays"]),"lastPlayed":stats["lastPlayed"]});
    tags.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    Ok(tags)
}

pub fn single(h: &Host, f: &Value) -> Result {
    make(
        h,
        f,
        matching::resolve(f).data,
        None,
        &Value::Null,
        &mut Ids::default(),
    )
}

fn assemble(mut tracks: Vec<Value>, mut playlists: Vec<Value>, pins: Vec<Value>) -> Value {
    let mut albums = HashMap::<i64, Value>::new();
    let mut artists = HashMap::<i64, (Value, HashSet<i64>)>::new();
    tracks.sort_by_cached_key(|v| {
        (
            v["discNo"].as_i64().unwrap_or(1),
            v["trackNo"].as_i64().unwrap_or(9999),
            text(&v["title"]).to_lowercase(),
        )
    });
    for t in &tracks {
        let album_id = id(&t["albumId"]);
        let al=albums.entry(album_id).or_insert_with(||json!({"id":album_id,"title":t["album"],"artist":t["albumArtist"],
            "artistId":t["albumArtistId"],"year":t["year"],"genre":t["genre"],"art":t["art"],"trackIds":[],
            "duration":0,"addedAt":t["addedAt"],"lastPlayed":null,"plays":0}));
        al["trackIds"].as_array_mut().unwrap().push(t["id"].clone());
        al["duration"] = json!(
            al["duration"].as_f64().unwrap_or_default()
                + t["duration"].as_f64().unwrap_or_default()
        );
        for k in ["art", "year", "genre"] {
            if al[k].is_null() {
                al[k] = t[k].clone();
            }
        }
        al["addedAt"] = json!(id(&al["addedAt"]).min(id(&t["addedAt"])));
        al["plays"] = json!(id(&al["plays"]).saturating_add(id(&t["plays"])));
        if id(&t["lastPlayed"]) > id(&al["lastPlayed"]) {
            al["lastPlayed"] = t["lastPlayed"].clone();
        }
        for (field, artist) in [("albumArtistId", "albumArtist"), ("artistId", "artist")] {
            let n = id(&t[field]);
            if field == "artistId" && t["artistId"] == t["albumArtistId"] {
                continue;
            }
            let (ar, owned) = artists.entry(n).or_insert_with(|| {
                (
                    json!({"id":n,"name":t[artist],"art":null,"trackCount":0}),
                    HashSet::new(),
                )
            });
            ar["trackCount"] = json!(id(&ar["trackCount"]) + 1);
            if ar["art"].is_null() {
                ar["art"] = t["art"].clone();
            }
            if field == "albumArtistId" {
                owned.insert(album_id);
            }
        }
    }
    let mut artists = artists
        .into_values()
        .map(|(mut ar, owned)| {
            let mut ids = owned.into_iter().collect::<Vec<_>>();
            ids.sort_by_cached_key(|n| {
                (
                    std::cmp::Reverse(id(&albums[n]["year"])),
                    sort_key(text(&albums[n]["title"])),
                    *n,
                )
            });
            ar["albumIds"] = json!(ids);
            ar
        })
        .collect::<Vec<_>>();
    let mut albums = albums.into_values().collect::<Vec<_>>();
    albums.sort_by_cached_key(|v| (sort_key(text(&v["title"])), id(&v["id"])));
    artists.sort_by_cached_key(|v| (sort_key(text(&v["name"])), id(&v["id"])));
    tracks.sort_by_cached_key(|v| sort_key(text(&v["title"])));
    playlists.sort_by_key(|v| std::cmp::Reverse(id(&v["updatedAt"])));
    json!({"tracks":tracks,"albums":albums,"artists":artists,"playlists":playlists,"pins":pins})
}

pub fn library(c: &Context, private: bool) -> Result {
    let h = &c.h;
    let files: Vec<_> = h
        .index
        .files
        .read()
        .values()
        .filter(|f| allowed(f, &c.p))
        .cloned()
        .collect();
    let mut entries = Vec::with_capacity(files.len());
    let mut groups = HashMap::<String, Vec<String>>::new();
    let mut loaded = 0;
    for mut f in files {
        if private && f["info"].is_null() && loaded < 4 {
            index::load_info(h, &mut f)?;
            loaded += 1;
        }
        let matching::Tags { data, group } = matching::resolve(&f);
        let artist = if text(&data["albumArtist"]).is_empty() {
            text(&data["artist"])
        } else {
            text(&data["albumArtist"])
        };
        groups.entry(group.clone()).or_default().push(artist.into());
        entries.push((f, data, group));
    }
    c.authorize()?;
    let artists = groups
        .into_iter()
        .map(|(k, names)| (k, matching::settle(&names)))
        .collect::<HashMap<_, _>>();
    let stats =
        h.db.rows("song", c.profile())
            .into_iter()
            .collect::<HashMap<_, _>>();
    let mut tracks = Vec::with_capacity(entries.len());
    let mut identity = Ids::default();
    let mut ids = HashSet::new();
    for (file, tags, group) in entries {
        let n = id(&file["id"]);
        let state = stats.get(&n.to_string()).unwrap_or(&Value::Null);
        tracks.push(make(
            h,
            &file,
            tags,
            Some(&artists[&group]),
            state,
            &mut identity,
        )?);
        ids.insert(n);
    }
    let mut playlists = vec![];
    for (_, mut list) in h.db.rows("playlist", c.profile()) {
        if private && !list["cover"].is_null() {
            list["cover"] = private_cover(c, &list);
        }
        if let Some(track_ids) = list["trackIds"].as_array_mut() {
            track_ids.retain(|v| ids.contains(&id(v)));
        }
        playlists.push(list);
    }
    let pins =
        h.db.rows("pins", c.profile())
            .into_iter()
            .map(|(_, v)| v)
            .collect();
    c.authorize()?;
    Ok(assemble(tracks, playlists, pins))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accent_and_article_do_not_change_primary_artist_order() {
        assert!(sort_key("The Bánd") < sort_key("Blue"));
        assert_eq!(sort_key("THE BÁND"), sort_key("Bánd"));
    }
}
