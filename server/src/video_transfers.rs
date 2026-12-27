use crate::{
    source::{Owner, Selection, Transfer},
    *,
};
use parking_lot::Mutex;
use std::{collections::HashMap, sync::Arc};

#[derive(Default)]
pub struct Queue(Mutex<Jobs>);

type Device = (String, i64);

#[derive(Default)]
struct Jobs {
    pending: HashMap<Device, Arc<Job>>,
    opening: HashMap<Device, Arc<Job>>,
    active: HashMap<String, Arc<Job>>,
}

impl Jobs {
    fn list(&mut self, stream: bool) -> &mut HashMap<Device, Arc<Job>> {
        if stream {
            &mut self.opening
        } else {
            &mut self.pending
        }
    }
}

struct Job {
    transfer: Arc<Transfer>,
    selection: Value,
    request: Value,
    temporary: bool,
    state: Mutex<State>,
}

#[derive(Default)]
struct Plan {
    files: Vec<Selection>,
    keep: Vec<Value>,
}

struct State {
    message: String,
    expires: i64,
    status: &'static str,
    copy: Value,
    plan: Option<Plan>,
    done: bool,
}

impl Job {
    fn view(&self) -> Value {
        let s = self.state.lock();
        json!({"id":self.transfer.id,"message":s.message,"selection":self.selection,"copy":s.copy,
            "confirm":s.plan.is_some(), "done":s.done,"started":matches!(s.status,"Downloading"|"Complete")})
    }
    fn progress(&self) -> Value {
        let p = self.transfer.progress();
        let s = self.state.lock();
        let speed = if s.status == "Downloading" {
            (p.bytes as f64 / (((now() - p.started) as f64 / 1000.).max(1.))) as u64
        } else {
            0
        };
        let d = &self.selection;
        let mut result = json!({
            "title":d["title"], "kind":d["kind"], "tmdbId":d["tmdbId"],"status":s.status,
            "bytes":p.bytes,"total":p.total,"speed":speed,
            "percent":if p.total > 0 { (100 * p.bytes as u128 / p.total as u128) as u64 } else { 0 }
        });
        if speed > 0 {
            result["eta"] = json!(((p.total - p.bytes) as f64 / speed as f64).round() as u64);
        }
        result
    }
    fn finish(&self, message: &str, status: &'static str) {
        let mut state = self.state.lock();
        state.message = message.into();
        state.status = status;
        state.plan = None;
        state.done = true;
        state.expires = now() + 600_000;
    }
}

fn device(c: &Context) -> Device {
    (c.session.clone(), c.profile())
}

pub fn revoke(h: &Host, session: Option<&str>, profile: Option<i64>) {
    let mut queue = h.catalog.transfers.0.lock();
    for stream in [false, true] {
        queue.list(stream).retain(|_, j| {
            let revoke = j.transfer.matches(session, profile);
            if revoke {
                j.transfer.cancel();
            }
            !revoke
        });
    }
    for job in queue.active.values() {
        if job.transfer.matches(session, profile) {
            job.transfer.cancel();
        }
    }
}

pub fn sweep(h: &Host) {
    let mut queue = h.catalog.transfers.0.lock();
    for stream in [false, true] {
        queue.list(stream).retain(|_, j| {
            let s = j.state.lock();
            let expire = s.expires <= now() && s.status != "Downloading";
            if expire {
                j.transfer.cancel();
            }
            !expire
        });
    }
}

pub fn close(h: &Host) {
    let mut q = h.catalog.transfers.0.lock();
    for job in q
        .active
        .values()
        .chain(q.opening.values())
        .chain(q.pending.values())
    {
        job.transfer.cancel();
    }
    q.pending.clear();
    q.opening.clear();
}

pub fn status(c: &Context) -> Value {
    let q = c.h.catalog.transfers.0.lock();
    let job = q.pending.get(&device(c)).map(|j| j.view());
    let active = q
        .active
        .values()
        .filter(|j| j.transfer.profile == c.profile())
        .map(|j| j.progress());
    let history =
        c.h.db
            .rows("transfers", c.profile())
            .into_iter()
            .map(|(_, v)| v);
    let transfers = active.chain(history).take(30).collect::<Vec<_>>();
    json!({"job":job,"transfers":transfers})
}

fn run(owner: &Owner<'_>, job: &Arc<Job>, plan: Plan) -> Result<Vec<Value>> {
    let h = owner.h;
    let kind = catalog::text(&job.selection["kind"]);
    {
        let mut q = h.catalog.transfers.0.lock();
        let mut state = job.state.lock();
        require(!state.done && !job.transfer.cancelled(), 409, "Cancelled")?;
        state.status = "Downloading";
        state.message = "Adding to Library…".into();
        q.active.insert(job.transfer.id.clone(), job.clone());
    }
    let result = source::start(
        owner,
        &job.transfer,
        kind,
        &plan.files,
        &plan.keep,
        job.temporary,
    );
    let mut q = h.catalog.transfers.0.lock();
    let outcome = match result {
        Ok(files) => {
            job.finish("Added to Library", "Complete");
            Ok(files)
        }
        Err(e) if job.transfer.cancelled() => {
            job.finish("Cancelled", "Cancelled");
            Err(Error::new(e.status, "Cancelled"))
        }
        Err(e) => {
            job.finish(&e.message, "Needs attention");
            Err(e)
        }
    };
    q.active.remove(&job.transfer.id);
    if !h.stopped() && !job.temporary && !job.transfer.cancelled() {
        h.db.put(
            "transfers",
            job.transfer.profile,
            &job.transfer.id,
            &job.progress(),
        )?;
        h.db.trim("transfers", job.transfer.profile, 30)?;
    }
    outcome
}

pub fn action(c: &Context) -> Result {
    if c.path == "/catalog/status" {
        return Ok(status(c));
    }
    let transfer = &c.h.catalog.transfers.0;
    let request = &c.body["request"];
    if c.path == "/catalog/decision" {
        let job = transfer
            .lock()
            .pending
            .get(&device(c))
            .cloned()
            .ok_or_else(|| Error::new(409, "Request expired."))?;
        let mut state = job.state.lock();
        require(
            request == &job.transfer.id
                && !state.done
                && (state.status == "Downloading" || state.expires > now()),
            409,
            "Request expired.",
        )?;
        if c.body["accept"] == false {
            job.transfer.cancel();
            drop(state);
            job.finish("Cancelled", "Cancelled");
        } else {
            require(
                c.body["accept"] == true && state.plan.is_some(),
                409,
                "Check the current download request.",
            )?;
            source::authorize(&c.h, &c.p, catalog::text(&job.selection["kind"]), false)?;
            let plan = state.plan.take().unwrap();
            drop(state);
            let ctx = c.clone();
            let worker = job.clone();
            if let Err(e) = std::thread::Builder::new()
                .name("video-import".into())
                .spawn(move || {
                    let _ = run(&Owner::viewer(&ctx), &worker, plan);
                })
            {
                job.finish("Could not start downloading. Try again.", "Needs attention");
                return Err(e.into());
            }
        }
        return Ok(json!({"ok":true}));
    }
    let Some(job) = transfer
        .lock()
        .opening
        .get(&device(c))
        .filter(|j| j.request == *request)
        .cloned()
    else {
        return Ok(json!({}));
    };
    if c.path == "/catalog/stream/status" {
        let progress = job.progress();
        let message = if id(&progress["total"]) != 0 {
            format!("Preparing to play · {}%", progress["percent"])
        } else {
            job.state.lock().message.clone()
        };
        return Ok(json!({"message":message}));
    }
    job.transfer.cancel();
    Ok(json!({"ok":true}))
}

fn find(h: &Host, job: &Job, d: &Value, ep: &Value) -> Result<Selection> {
    let tv = d["kind"] == "tv";
    let season = &ep["season_number"];
    let number = &ep["episode_number"];
    let root = if tv {
        format!("tv/{}/{season}/{number}", d["id"])
    } else {
        format!("movie/{}", d["id"])
    };
    let quality = catalog::text(&job.selection["quality"]);
    let mut paths = vec![];
    for level in ["1080p", "4K"] {
        if quality != "Auto" && quality != level {
            continue;
        }
        for ext in ["mp4", "mkv", "webm"] {
            paths.push(format!("{root}/{level}.{ext}"));
        }
    }
    let asset = source::lookup(h, &job.transfer, paths)?;
    let people: Vec<_> = catalog::list(&d["cast"])
        .iter()
        .map(|p| {
            json!({"name":p["name"],"id":p["id"],"photo":p["profile_path"],
            "role": if catalog::text(&p["job"]).is_empty(){ &p["character"] } else { &p["job"] } })
        })
        .collect();
    let mut local = json!({"tmdbId":d["id"], "people":people});
    for field in [
        "title",
        "year",
        "imdbId",
        "genres",
        "poster",
        "logo",
        "backdrop",
        "overview",
        "voteAverage",
        "certification",
        "runtime",
    ] {
        if let Some(value) = d.get(field) {
            local[field] = value.clone();
        }
    }
    let mut fields = json!({"type":"movie","title":d["title"],"year":d["year"],"label":d["title"],"local":local});
    if tv {
        fields["type"] = json!("episode");
        fields["season"] = season.clone();
        fields["episode"] = number.clone();
        fields["label"] = json!(format!(
            "{} · S{season} E{number}",
            catalog::text(&d["title"])
        ));
        fields["episodeName"] = ep["title"].clone();
        fields["episodeData"] = ep.clone();
    }
    Ok(Selection { asset, fields })
}

pub fn acquire(
    owner: &Owner<'_>,
    d: &Value,
    episodes: &[Value],
    quality: &str,
    stream: bool,
    pack: bool,
) -> Result {
    let h = owner.h;
    let automatic = owner.context.is_none();
    owner.check_start()?;
    let kind = catalog::text(&d["kind"]);
    owner.authorize(kind)?;
    require(
        matches!(quality, "1080p" | "4K") || (automatic && quality == "Auto"),
        400,
        "Choose a quality.",
    )?;
    let tv = kind == "tv";
    require(
        !tv || (1..=200).contains(&episodes.len()),
        409,
        "Choose an episode from this season.",
    )?;
    let first = episodes.first().unwrap_or(&Value::Null);
    let selection = json!({"kind":kind,"tmdbId":d["id"],"title":d["title"],"quality":quality,
        "season":id(&first["season_number"]),"episode":if pack {0} else {id(&first["episode_number"])}});
    let job = Arc::new(Job {
        transfer: Transfer::new(owner),
        selection,
        request: owner
            .context
            .map_or(Value::Null, |c| c.body["request"].clone()),
        temporary: stream,
        state: Mutex::new(State {
            message: "Finding a copy…".into(),
            expires: now() + 600_000,
            status: "Searching",
            copy: Value::Null,
            plan: None,
            done: false,
        }),
    });
    if let Some(c) = owner.context {
        let mut queue = h.catalog.transfers.0.lock();
        let list = queue.list(stream);
        let key = device(c);
        require(
            list.get(&key).is_none_or(|j| j.state.lock().done),
            409,
            "Finish your current request first.",
        )?;
        list.insert(key, job.clone());
    }
    let result = (|| {
        let lib = owner.library()?;
        let local = lib.titles.get(&catalog::key(d));
        let mut plan = Plan::default();
        let mut existing = Value::Null;
        let preferred = format!("/{quality}");
        for ep in if tv {
            episodes
        } else {
            std::slice::from_ref(&Value::Null)
        } {
            let matching = local
                .into_iter()
                .flat_map(|t| catalog::list(&t["files"]))
                .filter(|f| {
                    !tv || (crate::episodes::Slot {
                        season: id(&ep["season_number"]),
                        episode: id(&ep["episode_number"]),
                    })
                    .covered_by(f)
                });
            let preferred_copy = matching
                .clone()
                .find(|f| catalog::text(&f["importKey"]).ends_with(&preferred));
            if let Some(file) = preferred_copy.or_else(|| {
                matching
                    .into_iter()
                    .next()
                    .filter(|_| stream || pack || automatic)
            }) {
                existing = file.clone();
                if !stream && !file["expires"].is_null() {
                    plan.keep.push(file.clone());
                }
                continue;
            }
            plan.files.push(find(h, &job, d, ep)?);
            owner.check()?;
            require(!job.transfer.cancelled(), 409, "Cancelled")?;
        }
        owner.check()?;
        require(!job.transfer.cancelled(), 409, "Cancelled")?;
        if plan.files.is_empty() {
            source::retain(h, &plan.keep)?;
            job.finish("Already in Library", "Complete");
            return Ok(if stream {
                existing
            } else {
                json!({"job":job.view()})
            });
        }
        if stream || automatic {
            owner.check_start()?;
            return run(owner, &job, plan)?
                .into_iter()
                .next()
                .ok_or_else(|| Error::status(409));
        }
        let bytes = plan.files.iter().map(|s| s.asset.size).sum::<u64>();
        let mut state = job.state.lock();
        require(!state.done && !job.transfer.cancelled(), 409, "Cancelled")?;
        state.copy = json!({"resolution":quality,"bytes":bytes});
        if pack {
            state.copy["episodes"] = json!(plan.files.len());
            state.copy["skipped"] = json!(episodes.len() - plan.files.len());
        }
        state.plan = Some(plan);
        state.message = "Confirm download".into();
        drop(state);
        Ok(json!({"job":job.view()}))
    })();
    if stream || result.is_err() {
        if let Some(c) = owner.context {
            let mut queue = h.catalog.transfers.0.lock();
            let list = queue.list(stream);
            let key = device(c);
            if list
                .get(&key)
                .is_some_and(|current| Arc::ptr_eq(current, &job))
            {
                list.remove(&key);
            }
        }
    }
    result
}
