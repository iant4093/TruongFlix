//! Automatic albums can use several independent upload slots. Each peer
//! gets one track at a time, so the quickest senders naturally do more work.
use super::*;

const WIDTH: usize = 4;
const QUEUE: Duration = Duration::from_secs(12);
const STALL: Duration = Duration::from_secs(20);

/// Only combine already matched, complete copies of comparable quality.
/// In particular, keep high-resolution and standard rips separate even
/// when the sharer has not reported the bit depth.
fn compatible(base: &Candidate, other: &Candidate) -> bool {
    base.format == other.format
        && base.files.len() == other.files.len()
        && base.files.iter().zip(&other.files).all(|(a, b)| {
            a.bit_depth == b.bit_depth
                && a.size.abs_diff(b.size) <= a.size.max(b.size) / 8
                && !matches!((a.duration,b.duration), (Some(x),Some(y)) if x.abs_diff(y) > 2)
                && (base.format != "mp3"
                    || a.bitrate.map(|v| v >= 320) == b.bitrate.map(|v| v >= 320))
        })
}

pub(super) fn sources(candidates: &[Candidate]) -> Vec<&Candidate> {
    let Some(first) = candidates.first() else {
        return Vec::new();
    };
    if first.files.len() < 2 || candidates.len() < 2 {
        return Vec::new();
    }
    let mut users = HashSet::new();
    let mut peers = Vec::new();
    for candidate in candidates {
        if !candidate.files[0].free_slot
            || users.contains(&candidate.user)
            || known(&CANT_REACH_US, &candidate.user)
            || kept_us_queued(&candidate.user)
            || load_of(&candidate.user) > 0
            || !compatible(first, candidate)
        {
            continue;
        }
        users.insert(&candidate.user);
        peers.push(candidate);
        if peers.len() == WIDTH.min(first.files.len()) {
            break;
        }
    }
    peers
}

struct Lane<'a> {
    _busy: Busy,
    active: Option<Transfer<'a>>,
    progress: Instant,
    started: Instant,
    speed: f64,
    retired: bool,
}

/// Only give up a trickling tail when another sender has already finished
/// a track, has nothing left to do and would save a substantial wait even
/// starting from zero. Keep most-of-the-way and nearly finished files.
fn slow_tail(elapsed: Duration, received: u64, size: u64, available_speed: f64) -> bool {
    if elapsed < Duration::from_secs(10)
        || received == 0
        || received >= size / 2
        || available_speed <= 0.0
    {
        return false;
    }
    let speed = received as f64 / elapsed.as_secs_f64();
    available_speed >= speed * 4.0
        && (size - received) as f64 / speed > size as f64 / available_speed + 15.0
}

fn pending(files: &[Offer]) -> Vec<usize> {
    let mut order: Vec<_> = (0..files.len()).collect();
    // Pop the largest first to reduce the wait for the last transfer.
    order.sort_by_key(|&i| files[i].size);
    order
}

pub(super) fn download(
    report: &Reporter,
    client: &Client,
    peers: &[&Candidate],
    wants: &[WantTrack],
    cancel: &AtomicBool,
    staging: &Path,
    got: &mut [Option<(PathBuf, u64)>],
) -> Result<(), Stop> {
    run(
        report,
        client,
        peers,
        wants,
        cancel,
        staging,
        got,
        |client, item, dir| Transfer::start(client, item, dir),
    )
}

#[allow(clippy::too_many_arguments)]
fn run(
    report: &Reporter,
    client: &Client,
    peers: &[&Candidate],
    wants: &[WantTrack],
    cancel: &AtomicBool,
    staging: &Path,
    got: &mut [Option<(PathBuf, u64)>],
    mut start: impl for<'a> FnMut(&'a Client, &'a Item, &Path) -> Result<Transfer<'a>, String>,
) -> Result<(), Stop> {
    let mut queue = pending(&peers[0].files);
    let items: Vec<Vec<Item>> = peers
        .iter()
        .map(|peer| {
            peer.files
                .iter()
                .enumerate()
                .map(|(index, offer)| Item {
                    index,
                    offer: offer.clone(),
                    length_ms: wants[index].length_ms,
                })
                .collect()
        })
        .collect();
    let dirs: Vec<_> = (0..peers.len())
        .map(|n| staging.join(format!("peer-{n}")))
        .collect();
    let mut lanes: Vec<_> = peers
        .iter()
        .map(|p| Lane {
            _busy: Busy::new(&p.user),
            active: None,
            progress: Instant::now(),
            started: Instant::now(),
            speed: 0.0,
            retired: false,
        })
        .collect();
    let mut schedule: Vec<_> = (0..peers.len()).collect();
    let mut sizes: Vec<_> = peers[0].files.iter().map(|file| file.size).collect();
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(Stop::Cancelled);
        }
        if client.session_loss().is_some() {
            report.set(|j| j.code = Some("connection".into()));
            return Err(Stop::Failed(LOST_SESSION.into()));
        }
        for (n, lane) in lanes.iter_mut().enumerate() {
            let Some(t) = lane.active.as_mut() else {
                continue;
            };
            t.poll(client, &dirs[n], false);
            let i = t.item.index;
            if t.done {
                lane.speed =
                    t.item.offer.size as f64 / lane.started.elapsed().as_secs_f64().max(0.001);
                got[i] = Some((t.path.clone(), t.item.offer.size));
                lane.active = None;
                continue;
            }
            let bytes = t.received();
            if bytes > t.bytes {
                t.bytes = bytes;
                lane.progress = Instant::now();
            }
            let queued = bytes == 0;
            let expired = lane.progress.elapsed() >= if queued { QUEUE } else { STALL };
            if t.dead.is_some() || expired {
                let user = &peers[n].user;
                if expired && queued {
                    remember_queued(user);
                }
                note(format!("Reassigning track {} from {user}", i + 1));
                // Drop the claim and stop the old transfer before reassigning.
                lane.active = None;
                lane.retired = true;
                queue.push(i);
            }
        }
        schedule.sort_by(|&a, &b| lanes[b].speed.total_cmp(&lanes[a].speed));
        if queue.is_empty() {
            let ready = schedule
                .iter()
                .map(|&i| &lanes[i])
                .find(|l| !l.retired && l.active.is_none())
                .map_or(0.0, |l| l.speed);
            if let Some(lane) = lanes.iter_mut().find(|l| {
                l.active.as_ref().is_some_and(|t| {
                    slow_tail(l.started.elapsed(), t.bytes, t.item.offer.size, ready)
                })
            }) {
                let t = lane.active.take().unwrap();
                queue.push(t.item.index);
                lane.retired = true;
            }
        }
        for &n in &schedule {
            if cancel.load(Ordering::SeqCst) {
                return Err(Stop::Cancelled);
            }
            let lane = &mut lanes[n];
            if lane.retired || lane.active.is_some() {
                continue;
            }
            let Some(i) = queue.pop() else { break };
            match start(client, &items[n][i], &dirs[n]) {
                Ok(t) => {
                    sizes[i] = t.item.offer.size;
                    lane.active = Some(t);
                    lane.progress = Instant::now();
                    lane.started = lane.progress;
                }
                Err(e) => {
                    note(e);
                    lane.retired = true;
                    queue.push(i);
                }
            }
        }
        let count = lanes.iter().filter(|lane| lane.active.is_some()).count();
        let now_idle = count == 0;
        if now_idle || last_emit.elapsed() >= Duration::from_millis(350) {
            let received = got.iter().flatten().map(|(_, size)| size).sum::<u64>()
                + lanes
                    .iter()
                    .filter_map(|l| l.active.as_ref())
                    .map(|t| t.bytes)
                    .sum::<u64>();
            report.set(|j| {
                j.files_done = got.iter().flatten().count();
                j.bytes = received;
                j.total = sizes.iter().sum();
                j.state = if received > 0 {
                    "downloading"
                } else {
                    "queued"
                }
                .into();
                if count > 0 {
                    j.source = Some(Source {
                        user: if count > 1 {
                            format!("{count} people")
                        } else {
                            lanes
                                .iter()
                                .find_map(|l| l.active.as_ref())
                                .unwrap()
                                .item
                                .offer
                                .user
                                .clone()
                        },
                        format: peers[0].format.clone(),
                    });
                }
            });
            last_emit = Instant::now();
        }
        if now_idle {
            // A start failure may have returned a track to the queue after
            // the first idle peer was visited. Give it another pass.
            if queue.is_empty() || lanes.iter().all(|l| l.retired) {
                return Ok(());
            }
        } else {
            std::thread::sleep(Duration::from_millis(80));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copy(name: &str) -> Candidate {
        let files = (0..8)
            .map(|i| Offer {
                user: name.into(),
                path: format!("Album/{i}.mp3"),
                size: 417 * 100,
                duration: Some(3),
                bitrate: Some(128),
                bit_depth: None,
                free_slot: true,
                speed: 1_000_000,
            })
            .collect();
        Candidate {
            user: name.into(),
            folder: "Album".into(),
            format: "mp3".into(),
            files,
            score: 1.0,
        }
    }

    #[test]
    fn only_a_clear_speed_win_can_restart_a_partial_tail() {
        let elapsed = Duration::from_secs(12);
        assert!(slow_tail(elapsed, 1000, 20000, 2000.0));
        assert!(!slow_tail(elapsed, 1000, 20000, 100.0));
        assert!(!slow_tail(elapsed, 1000, 20000, 0.0));
        assert!(!slow_tail(elapsed, 12000, 20000, 8000.0));
        assert!(!slow_tail(Duration::from_secs(1), 100, 20000, 2000.0));
    }

    #[test]
    fn only_independent_available_and_compatible_copies_share_the_work() {
        let mut copies = vec![
            copy("p1"),
            copy("p1"),
            copy("p2"),
            copy("p3"),
            copy("p4"),
            copy("p5"),
            copy("p6"),
        ];
        copies[2].files[0].free_slot = false;
        copies[3].files[1].size *= 2;
        copies[4].files[2].bit_depth = Some(24);
        copies[5].format = "flac".into();
        assert_eq!(
            sources(&copies)
                .iter()
                .map(|c| c.user.as_str())
                .collect::<Vec<_>>(),
            ["p1", "p6"]
        );
        assert!(sources(&copies[..1]).is_empty());
        for i in 7..15 {
            copies.push(copy(&format!("p{i}")));
        }
        assert_eq!(sources(&copies).len(), WIDTH);
    }

    #[test]
    fn cancellation_releases_claims_and_stops_dispatch_immediately() {
        let client = Client::new("listener", "pw");
        let a = copy("cancel-peer");
        let b = copy("never-dispatched");
        let wants = vec![
            WantTrack {
                title: "Test".into(),
                position: 1,
                disc: 1,
                length_ms: None
            };
            8
        ];
        let report = Reporter { app: None, id: "" };
        let cancel = AtomicBool::new(false);
        let mut got = vec![None; wants.len()];
        let result = run(
            &report,
            &client,
            &[&a, &b],
            &wants,
            &cancel,
            Path::new("."),
            &mut got,
            |c, item, _| {
                assert_eq!(item.offer.user, a.user);
                let claim = FileClaim::take(c, &item.offer).unwrap();
                cancel.store(true, Ordering::SeqCst);
                Ok(Transfer {
                    _claim: claim,
                    item,
                    status: std::sync::mpsc::channel().1,
                    last: DownloadStatus::Queued,
                    path: PathBuf::new(),
                    tries: 1,
                    done: false,
                    dead: None,
                    started: false,
                    bytes: 0,
                })
            },
        );
        assert!(matches!(result, Err(Stop::Cancelled)));
        assert!(a
            .files
            .iter()
            .all(|f| FileClaim::take(&client, f).is_some()));
        assert_eq!(load_of(&a.user), 0);
    }

    #[test]
    fn independent_transfers_run_together_and_only_the_failed_track_is_reassigned() {
        let client = Client::new("listener", "pw");
        let a = copy("parallel-a");
        let b = copy("parallel-b");
        let wants = vec![
            WantTrack {
                title: "Test".into(),
                position: 1,
                disc: 1,
                length_ms: Some(3000)
            };
            8
        ];
        let report = Reporter { app: None, id: "" };
        let cancel = AtomicBool::new(false);
        let mut got = vec![None; wants.len()];
        let mut starts = Vec::new();
        let root = std::env::temp_dir().join(format!("tf-transfer-{}", std::process::id()));
        // MPEG-1 layer III frames for the same file verification as a real download.
        let mut frame = vec![0; 417];
        frame[..4].copy_from_slice(&[0xff, 0xfb, 0x90, 0x00]);
        let audio = frame.repeat(100);
        let result = run(
            &report,
            &client,
            &[&a, &b],
            &wants,
            &cancel,
            &root,
            &mut got,
            |c, item, dir| {
                let claim = FileClaim::take(c, &item.offer).unwrap();
                if starts.len() == 1 {
                    // Both claims must coexist before polling a single completion.
                    assert!(FileClaim::take(c, &a.files[starts[0]]).is_none());
                }
                starts.push(item.index);
                let (tx, status) = std::sync::mpsc::channel();
                let path = dir.join(format!("{}.mp3", item.index));
                std::fs::create_dir_all(dir).unwrap();
                if item.offer.user == a.user {
                    tx.send(DownloadStatus::Failed(None)).unwrap();
                } else {
                    std::fs::write(&path, &audio).unwrap();
                    tx.send(DownloadStatus::Completed).unwrap();
                }
                Ok(Transfer {
                    _claim: claim,
                    item,
                    status,
                    last: DownloadStatus::Queued,
                    path,
                    tries: 1,
                    done: false,
                    dead: None,
                    started: false,
                    bytes: 0,
                })
            },
        );
        let _ = std::fs::remove_dir_all(root);
        assert!(result.is_ok());
        assert!(got.iter().all(Option::is_some));
        assert_eq!(starts.len(), 9);
        assert_ne!(starts[0], starts[1]);
        assert_eq!(starts[0], starts[2]);
        assert!(FileClaim::take(&client, &a.files[starts[0]]).is_some());
    }
}
