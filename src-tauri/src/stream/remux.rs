//! Repackage compatible H.264 for a browser without decoding the picture.
//! FFmpeg reports actual keyframe boundaries in its single-file playlist. Read
//! that file's bytes through a pipe so an idle browser backpressures the muxer
//! on every OS. Only publish complete segments and keep the playback window.
use super::*;
use std::io;
use std::process::Stdio;
use tokio::process::Command;
use tokio::sync::oneshot;

const FAILED: &str = "Direct streaming unavailable";
const MAX_SEGMENT: usize = 64 * 1024 * 1024;
const MAX_PLAYLIST: u64 = 4 * 1024 * 1024;

fn executable() -> Option<PathBuf> {
    let name = format!("ffmpeg{}", std::env::consts::EXE_SUFFIX);
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let base = if cfg!(target_os = "linux") {
        dir.parent()?.join("libexec/TruongFlix")
    } else if cfg!(target_os = "macos") {
        dir.parent()?.join("Resources")
    } else {
        dir.to_owned()
    };
    let path = base.join("remux-runtime").join(&name);
    if path.is_file() {
        return Some(path);
    }
    #[cfg(debug_assertions)]
    {
        let local = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("bin/remux-runtime")
            .join(name);
        if local.is_file() {
            return Some(local);
        }
    }
    None
}

pub(super) fn validate(options: &StreamOptions, path: &Path) -> Result<(), String> {
    if options.format != "hls"
        || !matches!(options.remux.as_deref(), Some("copy" | "audio"))
        || !path.is_absolute()
        || options.tone_map
        || options.reshape_dv
        || options.no_b_frames
        || options.hls_speed != 1.0
        || options.sub_delay != 0.0
        || options.audio_delay != 0.0
        || options.sid.is_some()
        || options.subtitle_file.is_some()
        || options.aid.is_some_and(|n| n < 1)
        || !matches!(
            path.extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
                .as_str(),
            "mkv" | "mp4" | "m4v"
        )
        || executable().is_none()
    {
        return Err(FAILED.into());
    }
    Ok(())
}

// Read just the first video PES timestamp. MPEG-TS PTS is a 33-bit time in
// 90kHz ticks. Seeking a stream copy lands at the preceding keyframe.
fn first_pts(bytes: &[u8]) -> Option<f64> {
    for packet in bytes.chunks_exact(188) {
        if packet[0] != 0x47 || packet[1] & 0xc0 != 0x40 || packet[3] & 0x10 == 0 {
            continue;
        }
        let start = if packet[3] & 0x20 != 0 {
            5 + usize::from(packet[4])
        } else {
            4
        };
        let Some(p) = packet.get(start..start + 14) else {
            continue;
        };
        if p[..3] != [0, 0, 1] || p[3] & 0xf0 != 0xe0 || p[7] & 0x80 == 0 || p[8] < 5 {
            continue;
        }
        let ticks = (u64::from(p[9] & 0x0e) << 29)
            | (u64::from(p[10]) << 22)
            | (u64::from(p[11] & 0xfe) << 14)
            | (u64::from(p[12]) << 7)
            | u64::from(p[13] >> 1);
        return Some(ticks as f64 / 90000.);
    }
    None
}

#[derive(Default)]
struct Playlist {
    lengths: Vec<usize>,
    durations: Vec<f64>,
    end: bool,
}
impl Playlist {
    fn parse(text: &str) -> Option<Self> {
        let mut list = Self::default();
        let mut offset = 0u64;
        let mut duration = None;
        for line in text.lines() {
            if let Some(s) = line.strip_prefix("#EXTINF:") {
                let t = s.split(',').next()?.parse::<f64>().ok()?;
                if !t.is_finite() || !(0.0..=600.0).contains(&t) {
                    return None;
                }
                duration = Some(t);
            } else if let Some(s) = line.strip_prefix("#EXT-X-BYTERANGE:") {
                let (n, start) = s.split_once('@')?;
                let n = n.parse::<usize>().ok()?;
                if n == 0 || n > MAX_SEGMENT || start.parse::<u64>().ok()? != offset {
                    return None;
                }
                offset += n as u64;
                list.lengths.push(n);
                list.durations.push(duration.take()?);
            } else if line == "#EXT-X-ENDLIST" {
                list.end = true;
            }
        }
        Some(list)
    }

    async fn read(path: &Path) -> Option<Self> {
        if tokio::fs::metadata(path).await.ok()?.len() > MAX_PLAYLIST {
            return None;
        }
        Self::parse(&tokio::fs::read_to_string(path).await.ok()?)
    }

    fn manifest(&self, available: usize) -> String {
        use std::fmt::Write;
        let target = self.durations.iter().copied().fold(1.0, f64::max).ceil() as u32;
        let mut body=format!("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:{target}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n");
        for (i, t) in self.durations.iter().take(available).enumerate() {
            let _ = writeln!(body, "#EXTINF:{t:.6},\nseg{i}.ts");
        }
        if self.end && available >= self.lengths.len() {
            body.push_str("#EXT-X-ENDLIST\n");
        }
        body
    }
}

pub(super) async fn serve(
    conn: &mut TcpStream,
    job: &Job,
    name: &str,
    head: bool,
) -> io::Result<()> {
    let available = job.frontier.load(Ordering::Acquire);
    if !job.cancel.load(Ordering::Acquire) && job.error.lock().unwrap().is_none() {
        if name == "index.m3u8" {
            if let Some(list) = Playlist::read(&job.dir.join("index.m3u8")).await {
                let body = list.manifest(available as usize);
                return respond(
                    conn,
                    200,
                    "application/vnd.apple.mpegurl",
                    "Cache-Control: no-store\r\n",
                    body.as_bytes(),
                    head,
                )
                .await;
            }
        } else if let Some(n) = broadcast_segment(name).filter(|n| *n < available) {
            job.request_segment(n);
            return send_segment(conn, &job.dir.join(format!("seg{n}.ts")), head).await;
        }
    }
    respond(conn, 404, "text/plain", "", b"Segment unavailable", head).await
}

pub(super) fn start(
    path: &Path,
    options: &StreamOptions,
    dir: &Path,
    at: f64,
) -> (Job, oneshot::Receiver<f64>) {
    let id = random_token()[..12].to_string();
    let job = Job {
        dir: dir.join(&id),
        id,
        start: at,
        start_seg: 0,
        frontier: Arc::default(),
        requested: Some(Arc::default()),
        cancel: Arc::default(),
        done: Arc::default(),
        eof: Arc::default(),
        error: Arc::default(),
    };
    let (send, ready) = oneshot::channel();
    let (source, opts, worker) = (path.to_owned(), options.clone(), job.clone());
    tokio::spawn(async move {
        let _done = DoneOnDrop(worker.done.clone());
        match run(&worker, &source, &opts, send).await {
            Ok(()) => worker.eof.store(true, Ordering::Release),
            Err(_) => *worker.error.lock().unwrap() = Some(FAILED.into()),
        }
    });
    (job, ready)
}

async fn run(
    job: &Job,
    path: &Path,
    opts: &StreamOptions,
    send: oneshot::Sender<f64>,
) -> io::Result<()> {
    let fail = || io::Error::other(FAILED);
    tokio::fs::create_dir_all(&job.dir).await?;
    let mut cmd = Command::new(executable().ok_or_else(fail)?);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.current_dir(&job.dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    cmd.args([
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file",
        "-copyts",
        "-start_at_zero",
        "-noaccurate_seek",
    ]);
    if job.start > 0.0 {
        cmd.args(["-ss", &format!("{:.6}", job.start)]);
    }
    cmd.arg("-i").arg(path).args(["-map", "0:V:0", "-map"]);
    if let Some(track) = opts.aid {
        cmd.arg(format!("0:a:{}", track - 1));
    } else {
        cmd.arg("0:a:0?");
    }
    cmd.args(["-map_metadata", "-1", "-map_chapters", "-1", "-c:v", "copy"]);
    if opts.remux.as_deref() == Some("audio") {
        cmd.args(["-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "192k"]);
    } else {
        cmd.args(["-c:a", "copy"]);
    }
    cmd.args([
        "-avoid_negative_ts",
        "disabled",
        "-f",
        "hls",
        "-hls_segment_options",
        "mpegts_copyts=1",
        "-hls_time",
        "4",
        "-hls_playlist_type",
        "event",
        "-hls_flags",
        "single_file+temp_file",
        "-hls_segment_filename",
        "pipe:1",
        "index.m3u8",
    ]);
    let (mut child, _guard) = crate::process::spawn_async(&mut cmd)?;
    let mut stdout = child.stdout.take().ok_or_else(fail)?;
    let mut ready = Some(send);
    let mut pending = Vec::new();
    let mut chunk = vec![0u8; 128 * 1024];
    let playlist = job.dir.join("index.m3u8");
    let mut list = Playlist::default();
    let mut idx = 0usize;
    let mut received = 0;
    let mut finished = false;
    let mut last_read = Instant::now();
    let mut checked = None;
    let mut last_demand = 0;
    while !job.cancel.load(Ordering::Acquire) {
        let demand = job.requested.as_ref().unwrap().load(Ordering::Acquire);
        if demand != last_demand {
            prune_hls_segments(&job.dir, demand);
            last_demand = demand;
        }
        if idx as u32 > demand.saturating_add(BUFFER_AHEAD_SEGS) {
            tokio::time::sleep(Duration::from_millis(120)).await;
            continue;
        }
        if let Some(&length) = list.lengths.get(idx).filter(|&&n| pending.len() >= n) {
            if checked.is_none_or(|t: Instant| t.elapsed() > Duration::from_millis(500)) {
                if stream_space_error(false, crate::disk::available(&job.dir)?).is_some() {
                    return Err(fail());
                }
                checked = Some(Instant::now());
            }
            let bytes = &pending[..length];
            tokio::fs::write(job.dir.join(format!("seg{idx}.ts")), bytes).await?;
            idx += 1;
            job.frontier.store(idx as u32, Ordering::Release);
            if let Some(sender) = ready.take() {
                let pts = first_pts(bytes)
                    .filter(|t| *t <= job.start + 1.0)
                    .ok_or_else(fail)?;
                sender.send(pts.min(job.start)).map_err(|_| fail())?;
            }
            pending.drain(..length);
            if pending.is_empty() && pending.capacity() > 8 * 1024 * 1024 {
                pending = Vec::new();
            }
            continue;
        }
        if finished {
            if !pending.is_empty()
                || !list.end
                || idx != list.lengths.len()
                || idx == 0
                || !child.wait().await?.success()
            {
                return Err(fail());
            }
            return Ok(());
        }
        let n = tokio::time::timeout(Duration::from_millis(180), stdout.read(&mut chunk)).await;
        if let Ok(n) = n {
            let n = n?;
            finished = n == 0;
            if pending.len() + n > MAX_SEGMENT + chunk.len() {
                return Err(fail());
            }
            pending.extend_from_slice(&chunk[..n]);
            received += n;
        }
        if finished
            || (idx >= list.lengths.len()
                && (received >= 1024 * 1024 || last_read.elapsed() > Duration::from_millis(70)))
        {
            if let Some(updated) = Playlist::read(&playlist).await {
                list = updated;
            }
            received = 0;
            last_read = Instant::now();
        }
    }
    Err(fail())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_publish_complete_segments_with_their_own_durations() {
        let text = "#EXTM3U\n#EXTINF:6.250,\n#EXT-X-BYTERANGE:188@0\npipe:1\n#EXTINF:2.750,\n#EXT-X-BYTERANGE:376@188\npipe:1\n#EXT-X-ENDLIST\n";
        let list = Playlist::parse(text).unwrap();
        assert_eq!(list.lengths, [188, 376]);
        let first = list.manifest(1);
        assert!(first.contains("#EXTINF:6.250000,\nseg0.ts"));
        assert!(
            !first.contains("ENDLIST") && !first.contains("pipe") && !first.contains("seg1.ts")
        );
        assert!(list.manifest(2).ends_with("seg1.ts\n#EXT-X-ENDLIST\n"));
        assert!(Playlist::parse(&text.replace("@188", "@189")).is_none());
        assert!(Playlist::parse(&text.replace("6.250", "NaN")).is_none());
        assert!(Playlist::parse(&text.replace("376@", "9999999999@")).is_none());
        assert_eq!(first_pts(&[0; 188]), None);
    }

    #[test]
    fn ts_video_timestamps_with_and_without_adaptation_fields() {
        let mut packet = [0u8; 188];
        packet[..5].copy_from_slice(&[0x47, 0x41, 0, 0x30, 3]);
        let pes = [0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, 0x21, 0, 5, 0xbf, 0x21];
        packet[8..22].copy_from_slice(&pes);
        assert_eq!(first_pts(&packet), Some(1.0));
        packet[3] = 0x10;
        packet[4..18].copy_from_slice(&pes);
        assert_eq!(first_pts(&packet), Some(1.0));
        packet[7] = 0xc0;
        assert_eq!(first_pts(&packet), None);
    }

    #[tokio::test]
    #[ignore = "CI supplies a 38 second H264/AAC fixture, ffmpeg and the packaged helper"]
    async fn real_remux_preserves_video() {
        let video = PathBuf::from(std::env::var("TRUONGFLIX_STREAM_TEST").unwrap());
        let dir = tempfile::tempdir().unwrap();
        let hash = |path: &Path| {
            let check = std::process::Command::new("ffmpeg")
                .args(["-nostdin", "-v", "error", "-i"])
                .arg(path)
                .args(["-map", "0:v:0", "-frames:v", "1", "-f", "md5", "-"])
                .output()
                .unwrap();
            assert!(
                check.status.success(),
                "{}",
                String::from_utf8_lossy(&check.stderr)
            );
            assert!(!check.stdout.is_empty());
            check.stdout
        };
        for (mode, at) in [("copy", 0.0), ("audio", 12.5)] {
            let opts = StreamOptions {
                format: "hls".into(),
                remux: Some(mode.into()),
                aid: Some(1),
                hls_speed: 1.0,
                ..Default::default()
            };
            validate(&opts, &video).unwrap();
            let (job, ready) = start(&video, &opts, dir.path(), at);
            let offset = tokio::time::timeout(Duration::from_secs(10), ready)
                .await
                .unwrap()
                .unwrap();
            assert!(offset <= at && offset >= 0.0 && at - offset < 12.0);
            let first = job.dir.join("seg0.ts");
            assert_eq!(
                first_pts(&std::fs::read(&first).unwrap()).unwrap().min(at),
                offset
            );
            if at == 0.0 {
                assert_eq!(hash(&video), hash(&first));
            }
            tokio::time::sleep(Duration::from_millis(350)).await;
            assert!(job.frontier.load(Ordering::Acquire) <= BUFFER_AHEAD_SEGS + 1);
            let deadline = Instant::now() + Duration::from_secs(12);
            while !job.done.load(Ordering::Acquire) && Instant::now() < deadline {
                job.request_segment(job.frontier.load(Ordering::Acquire).saturating_sub(1));
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
            assert!(job.finished_ok());
            let list = Playlist::read(&job.dir.join("index.m3u8")).await.unwrap();
            assert!(list.end && list.lengths.len() > 1);
            for (idx, n) in list.lengths.iter().enumerate() {
                assert_eq!(
                    std::fs::metadata(job.dir.join(format!("seg{idx}.ts")))
                        .unwrap()
                        .len(),
                    *n as u64
                );
            }
        }
    }
}
