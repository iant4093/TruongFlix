use crate::{
    catalog::{list, text},
    music::store,
    source::{Owner, Selection, Transfer},
    *,
};
use parking_lot::Mutex;
use std::sync::Arc;

#[derive(Default)]
pub struct Queue(Mutex<Vec<Arc<Job>>>);

struct Job {
    transfer: Arc<Transfer>,
    release: String,
    summary: Mutex<Value>,
}
impl Job {
    fn summary(&self) -> Value {
        let mut value = self.summary.lock().clone();
        let progress = self.transfer.progress();
        value["bytes"] = json!(progress.bytes);
        value["total"] = json!(progress.total);
        value["filesDone"] = json!(progress.files);
        value
    }
}

pub fn revoke(h: &Host, session: Option<&str>, profile: Option<i64>) {
    for job in h.music.transfers.0.lock().iter() {
        if job.transfer.matches(session, profile) {
            job.transfer.cancel();
        }
    }
}
pub fn close(h: &Host) {
    for job in h.music.transfers.0.lock().iter() {
        job.transfer.cancel();
    }
}

fn collect(c: &Context, job: &Job, release: &Value, tracks: Vec<Value>) -> Result<()> {
    let owner = Owner::viewer(c);
    let extensions = &match text(&c.body["quality"]) {
        "lossless" => &["flac"][..],
        "mp3" => &["mp3"][..],
        _ => &["flac", "mp3", "m4a", "opus"][..],
    };
    let album = job
        .release
        .strip_prefix("itunes:")
        .ok_or_else(|| Error::status(400))?;
    let mut files = vec![];
    for song in tracks {
        require(!job.transfer.cancelled(), 409, "Cancelled")?;
        owner.authorize("music")?;
        let track = text(&song["id"]);
        check(store::valid_id(track))?;
        let stem = format!("music/{album}/{track}");
        if source::stored(&c.h, &stem) {
            continue;
        }
        let asset = source::lookup(
            &c.h,
            &job.transfer,
            extensions.iter().map(|ext| format!("{stem}.{ext}")),
        )?;
        let fields = json!({"type":"track","trackTags":{
            "title":song["title"],"artist":song["artist"],"album_artist":release["artist"],"album":release["title"],
            "track":song["position"],"disc":song["disc"],"genre":release["genres"][0],"year":release["year"]
        }});
        files.push(Selection { asset, fields });
    }
    require(!job.transfer.cancelled(), 409, "Cancelled")?;
    job.summary.lock()["filesTotal"] = json!(files.len());
    if !files.is_empty() {
        job.summary.lock()["state"] = json!("downloading");
        source::start(&owner, &job.transfer, "music", &files, &[], false)?;
    }
    Ok(())
}

fn run(c: Context, job: Arc<Job>, release: Value, tracks: Vec<Value>) {
    let result = collect(&c, &job, &release, tracks);
    let state = if result.is_ok() {
        "done"
    } else if job.transfer.cancelled() {
        "cancelled"
    } else {
        "failed"
    };
    let mut q = c.h.music.transfers.0.lock();
    job.summary.lock()["state"] = json!(state);
    if !c.h.stopped() {
        let _ =
            c.h.db
                .put("musicJobs", c.profile(), &job.transfer.id, &job.summary());
        let _ = c.h.db.trim("musicJobs", c.profile(), 40);
    }
    q.retain(|j| !Arc::ptr_eq(j, &job));
}

pub fn route(c: &Context) -> Result {
    let h = &c.h;
    let queue = &h.music.transfers.0;
    if c.path == "/music/downloads" {
        let q = queue.lock();
        let mut jobs = q
            .iter()
            .filter(|j| j.transfer.profile == c.profile())
            .map(|j| j.summary())
            .collect::<Vec<_>>();
        jobs.extend(
            h.db.rows("musicJobs", c.profile())
                .into_iter()
                .map(|(_, v)| v),
        );
        return Ok(
            json!({"allowed":source::allowed(&c.p,"music"),"enabled":true,"configured":source::enabled(h),
            "quality":"any","country":store::country(),"jobs":jobs}),
        );
    }
    if c.path == "/music/cancel" {
        let q = queue.lock();
        let job = q
            .iter()
            .find(|j| j.transfer.profile == c.profile() && j.transfer.id == c.body["id"])
            .ok_or_else(|| Error::new(404, "Download not found."))?;
        job.transfer.cancel();
        return Ok(json!({"ok":true}));
    }
    require(c.path == "/music/download", 404, "Invalid request")?;
    let owner = Owner::viewer(c);
    owner.authorize("music")?;
    c.rate("music-downloads", 20, 60_000)?;
    let album = text(&c.body["id"]);
    let track = &c.body["track"];
    let quality = c.body.get("quality").map_or("any", text);
    check(
        store::valid_id(album)
            && (track.is_null() || store::valid_id(text(track)))
            && matches!(quality, "lossless" | "mp3" | "any"),
    )?;
    let release = store::release(h, album).unwrap_or_default();
    c.authorize()?;
    require(
        release["id"] == format!("itunes:{album}"),
        404,
        "This album is no longer available.",
    )?;
    let tracks = list(&release["tracks"])
        .iter()
        .filter(|t| track.is_null() || &t["id"] == track)
        .cloned()
        .collect::<Vec<_>>();
    require((1..=200).contains(&tracks.len()), 404, "No matching songs.")?;
    let transfer = Transfer::new(&owner);
    let summary = json!({"id":transfer.id,"artist":release["artist"],"releaseId":release["id"],
        "kind":if track.is_null(){"album"}else{"song"},"album":if track.is_null(){&release["title"]}else{&tracks[0]["title"]},
        "state":"searching","filesTotal":tracks.len(),"bytes":0,"total":0,"filesDone":0});
    let mut q = queue.lock();
    require(
        q.len() < 8
            && !q
                .iter()
                .any(|j| j.transfer.profile == c.profile() && j.release == release["id"]),
        409,
        "An album is already downloading. Check the transfer list.",
    )?;
    let job = Arc::new(Job {
        transfer,
        release: text(&release["id"]).into(),
        summary: Mutex::new(summary.clone()),
    });
    q.push(job.clone());
    let ctx = c.clone();
    if let Err(e) = std::thread::Builder::new()
        .name("music-import".into())
        .spawn(move || run(ctx, job, release, tracks))
    {
        q.pop();
        return Err(e.into());
    }
    Ok(summary)
}
