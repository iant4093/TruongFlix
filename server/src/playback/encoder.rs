//! Produce an MP4 or an EVENT playlist in a private directory per conversion.
use super::{
    plan::{Format, Plan},
    process, text,
};
use crate::{index, require, source::DiskReservation, Error, Host, Result, Value};
use parking_lot::Mutex;
use std::{
    fs,
    io::{BufRead, BufReader},
    path::Path,
    process::{Child, Command},
    sync::{Arc, OnceLock},
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;

mod captions;

pub(super) const TONE_MAP:&str="zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv";
const HLS: &[&str] = &[
    // With sparse tracks, the default 10s interleave window can flush audio
    // into the preceding segment before its video arrives. Allow more skew
    // while keeping the muxer bounded if a track ends early.
    "-max_interleave_delta",
    "30000000",
    "-f",
    "hls",
    "-hls_time",
    "4",
    "-hls_playlist_type",
    "event",
    "-hls_flags",
    "temp_file",
    "-hls_segment_filename",
    "%06d.ts",
    "index.m3u8",
];
const AAC: &[&str] = &["-c:a", "aac", "-b:a", "192k", "-ac", "2"];

struct Filters {
    hdr: bool,
    text: bool,
}
fn filters() -> &'static Filters {
    static FILTERS: OnceLock<Filters> = OnceLock::new();
    FILTERS.get_or_init(|| {
        let data = process::capture(
            Command::new("ffmpeg").args(["-hide_banner", "-filters"]),
            Duration::from_secs(7),
            2 * 1024 * 1024,
        )
        .unwrap_or_default();
        let listing = String::from_utf8_lossy(&data);
        let has = |filter: &str| listing.split_whitespace().any(|s| s == filter);
        Filters {
            hdr: has("zscale") && has("tonemap"),
            text: has("subtitles"),
        }
    })
}

fn appearance(style: &Value) -> String {
    let size = match text(&style["size"]) {
        "small" => 15,
        "large" => 24,
        "xlarge" => 30,
        _ => 19,
    };
    let look = match text(&style["background"]) {
        "shadow" => "BorderStyle=1,Outline=1,Shadow=2",
        "translucent" => "BorderStyle=3,Outline=3,Shadow=0,OutlineColour=&H88000000",
        "solid" => "BorderStyle=3,Outline=3,Shadow=0,OutlineColour=&H00000000",
        _ => "BorderStyle=1,Outline=0,Shadow=0",
    };
    format!("Fontsize={size},{look}")
}

fn caption_alias(file: &Path, dir: &Path, track: Option<u64>, codec: &str) -> Result<String> {
    // User-controlled paths must never be interpolated in a filter expression.
    require(
        index::current_file(file, None),
        404,
        "Subtitle unavailable.",
    )?;
    let extension = file
        .extension()
        .and_then(|s| s.to_str())
        .filter(|s| s.len() <= 16 && s.bytes().all(|c| c.is_ascii_alphanumeric()))
        .ok_or_else(|| Error::new(404, "Subtitle unavailable."))?;
    if let Some(alias) = captions::playback_copy(file, dir, track, codec) {
        return Ok(alias.into());
    }
    let alias = format!("caption.{}", extension.to_ascii_lowercase());
    let path = dir.join(&alias);
    #[cfg(unix)]
    std::os::unix::fs::symlink(file, path)?;
    #[cfg(windows)]
    {
        // Windows users without developer mode may create hard links on the same volume.
        if std::os::windows::fs::symlink_file(file, &path).is_err()
            && fs::hard_link(file, &path).is_err()
        {
            // The service normally cannot create symbolic links, and a library
            // on another drive cannot be hard-linked into the playback folder.
            // Extract just the selected text track instead of copying a movie.
            if let Some(index) = track {
                let subtitles = process::capture(
                    Command::new("ffmpeg")
                        .args([
                            "-nostdin",
                            "-v",
                            "error",
                            "-protocol_whitelist",
                            "file,crypto,data",
                            "-i",
                        ])
                        .arg(file)
                        .arg("-map")
                        .arg(format!("0:s:{index}"))
                        .args(["-c:s", "ass", "-f", "ass", "pipe:1"]),
                    Duration::from_secs(40),
                    super::subtitles::MAX_BYTES as usize,
                )
                .map_err(|_| Error::new(503, "Could not extract the selected text subtitles."))?;
                fs::write(dir.join("caption.ass"), subtitles)?;
                return Ok("caption.ass".into());
            }
            require(
                file.metadata()?.len() <= super::subtitles::MAX_BYTES,
                503,
                "Cannot link subtitle source.",
            )?;
            fs::copy(file, path)?;
        }
    }
    Ok(match track {
        Some(index) => format!("{alias}:si={index}"),
        None => alias,
    })
}

fn valid_fps(fps: &str) -> bool {
    let Some((a, b)) = fps.split_once('/') else {
        return false;
    };
    let parse = |s: &str| {
        s.parse::<u32>()
            .ok()
            .filter(|_| s.len() <= 8 && s.bytes().all(|b| b.is_ascii_digit()))
    };
    match (parse(a), parse(b)) {
        (Some(a), Some(b)) if b != 0 => (1.0..=120.).contains(&(a as f64 / b as f64)),
        _ => false,
    }
}

fn audio_filters(plan: &Plan, lead: f64, start: f64, duration: f64) -> Vec<String> {
    let mut sound = vec![];
    if plan.audio.is_null() {
        return sound;
    }
    if plan.audio_delay != 0. || lead != 0. {
        let trim = lead - plan.audio_delay;
        if trim > 0. {
            sound.push(format!("atrim=start={trim}"));
            sound.push("asetpts=PTS-STARTPTS".into());
        }
        if trim < 0. {
            sound.push(format!("adelay={}:all=1", (-trim * 1000.).round() as u64));
        }
        if plan.audio_delay != 0. && duration > start {
            let remaining = duration - start;
            // Advanced audio needs silence at the tail. Delayed audio already
            // extends past the video, and combining adelay with apad can stall FFmpeg 8.
            if plan.audio_delay < 0. {
                sound.push(format!("apad=whole_dur={remaining}"));
            }
            sound.push(format!("atrim=duration={remaining}"));
        }
    }
    if plan.speed != 1. {
        sound.push(format!("atempo={}", plan.speed));
        sound.push("asetpts=PTS-STARTPTS".into());
    }
    sound
}

fn command(
    source: &Value,
    dir: &Path,
    plan: &Plan,
    start: f64,
    duration: f64,
    vod: bool,
) -> Result<Command> {
    let bitmap = matches!(
        text(&plan.sub["codec"]),
        "dvd_subtitle" | "hdmv_pgs_subtitle" | "dvb_subtitle" | "xsub"
    );
    // A Matroska seek can land after the audio packets for the selected
    // video frame. On a missing-audio retry, decode a bounded lead-in and
    // trim both tracks to the requested time before rendering subtitles.
    let preroll = if plan.audio_preroll && !vod { 30. } else { 0. };
    let lead = start.min(
        plan.audio_delay
            .max(if bitmap { plan.sub_delay } else { 0. })
            .max(preroll),
    );
    let sound = plan.audio["id"].as_u64().unwrap_or(1).saturating_sub(1);
    let audio_map = format!("0:a:{sound}?");
    let maps = [
        "-map",
        audio_map.as_str(),
        "-sn",
        "-dn",
        "-map_metadata",
        "-1",
    ];
    let mut cmd = Command::new("ffmpeg");
    cmd.current_dir(dir).args([
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-progress",
        "pipe:1",
    ]);
    if plan.remux.is_some() {
        cmd.args([
            "-stats_period",
            "0.1",
            "-copyts",
            "-start_at_zero",
            "-noaccurate_seek",
        ]);
    }
    cmd.args(["-protocol_whitelist", "file,crypto,data", "-ss"])
        .arg((start - lead).to_string())
        .arg("-i")
        .arg(text(&source["full"]));
    if let Some(remux) = plan.remux {
        cmd.args(["-map", "0:V:0"])
            .args(maps)
            .args(["-c:v", "copy"]);
        if remux == "copy" {
            cmd.args(["-c:a", "copy"]);
        } else {
            cmd.args(AAC);
        }
        cmd.args([
            "-avoid_negative_ts",
            "disabled",
            "-hls_segment_options",
            "mpegts_copyts=1",
        ])
        .args(HLS);
        return Ok(cmd);
    }
    let mut video = Vec::new();
    if lead != 0. {
        video.push(format!("trim=start={lead}"));
        video.push(format!("setpts=PTS-{lead}/TB"));
    }
    if plan.tone_map {
        require(
            filters().hdr,
            503,
            "Install FFmpeg with zscale and tonemap on the server for HDR conversion.",
        )?;
        video.push(TONE_MAP.into());
    }
    if plan.width > 0 && plan.height > 0 {
        video.push(format!(
            "scale={}:{}:force_original_aspect_ratio=decrease:force_divisible_by=2",
            plan.width, plan.height
        ));
    }
    let sid = plan.sub["id"].as_u64().unwrap_or(1).saturating_sub(1);
    if !plan.sub.is_null() && !bitmap {
        require(
            filters().text,
            503,
            "Install FFmpeg with libass on the server to display text subtitles.",
        )?;
        let external = plan.sub["file"].as_str();
        let alias = caption_alias(
            Path::new(external.unwrap_or_else(|| text(&source["full"]))),
            dir,
            external.is_none().then_some(sid),
            text(&plan.sub["codec"]),
        )?;
        let offset = start - plan.sub_delay;
        video.push(format!("setpts=PTS+({offset})/TB"));
        video.push(format!(
            "subtitles=filename={alias}:force_style='{}'",
            appearance(&plan.style)
        ));
        video.push(format!("setpts=PTS-({offset})/TB"));
    }
    if plan.speed != 1. {
        video.push(format!("setpts=(PTS-STARTPTS)/{}", plan.speed));
        let fps = text(&source["info"]["fps"]);
        if valid_fps(fps) {
            video.push(format!("fps={fps}"));
        }
    }
    if bitmap {
        let overlay = if plan.sub_delay != 0. {
            format!(
                "[0:s:{sid}]setpts=PTS+({})/TB[caption];[0:V:0][caption]",
                plan.sub_delay
            )
        } else {
            format!("[0:V:0][0:s:{sid}]")
        };
        video.insert(0, format!("{overlay}overlay=eof_action=pass"));
        cmd.arg("-filter_complex")
            .arg(format!("{}[v]", video.join(",")))
            .args(["-map", "[v]"]);
    } else {
        cmd.args(["-map", "0:V:0"]);
        if !video.is_empty() {
            cmd.arg("-vf").arg(video.join(","));
        }
    }
    cmd.args(maps).args([
        "-c:v", "libx264", "-preset", "veryfast", "-threads", "4", "-pix_fmt", "yuv420p",
    ]);
    if plan.bitrate > 0 {
        let peak = plan.bitrate * 3 / 2;
        cmd.arg("-b:v")
            .arg(format!("{}k", plan.bitrate))
            .arg("-maxrate")
            .arg(format!("{peak}k"))
            .arg("-bufsize")
            .arg(format!("{}k", 2 * peak));
    }
    if vod || plan.no_b_frames || plan.speed != 1. {
        cmd.args(["-bf", "0"]);
    }
    if plan.speed != 1. {
        cmd.args(["-fps_mode", "cfr"]);
    }
    let filters = audio_filters(plan, lead, start, duration);
    if !filters.is_empty() {
        cmd.arg("-af").arg(filters.join(","));
    }
    cmd.args(AAC);
    if plan.format == Format::Hls {
        if vod {
            // Keep MPEG-TS timestamps on the same clock after a random seek.
            cmd.arg("-output_ts_offset").arg(start.to_string());
        }
        cmd.args(["-force_key_frames", "expr:gte(t,n_forced*4)"])
            .args(HLS);
    } else {
        cmd.args(["-movflags", "+faststart", "-f", "mp4", "video.mp4"]);
    }
    Ok(cmd)
}

fn remux_offset(dir: &Path, start: f64, check: &impl Fn() -> Result<()>) -> Result<f64> {
    if start == 0. {
        return Ok(0.);
    }
    // A copy starts at the actual keyframe. Matroska B-frames can make the
    // timestamp inferred from the input differ from the first output packet.
    let bytes = process::capture_until(
        Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-protocol_whitelist",
                "file",
                "-select_streams",
                "V:0",
                "-read_intervals",
                "%+#1",
                "-show_entries",
                "packet=pts_time",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
            ])
            .arg(dir.join("000000.ts")),
        Duration::from_secs(5),
        64 * 1024,
        || check().is_err(),
    );
    check()?;
    let offset = bytes
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok())
        .filter(|&v| v.is_finite() && v >= -0.25 && v <= start + 0.25)
        .ok_or_else(|| Error::new(503, "Cannot locate first keyframe."))?;
    Ok(if offset < 0.1 { 0. } else { offset.min(start) })
}

struct Job {
    // Keep the process group alive even while we suspend FFmpeg between
    // requests. Closing the server's pipe also kills a stopped encoder.
    child: Option<(Child, crate::process::Guard)>,
    status: &'static str,
    encoded: f64,
    demand: f64,
    suspended: bool,
    space: Option<DiskReservation>,
    disk_full: bool,
    ends: Option<Vec<f64>>,
    requested: Option<usize>,
}

impl Job {
    fn check_space(&mut self) -> bool {
        if self.space.as_ref().is_some_and(|s| !s.has_room()) {
            self.disk_full = true;
            self.cancel();
        }
        !self.disk_full
    }
    fn poll(&mut self) {
        if let Some((child, _)) = self.child.as_mut() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    self.status = if status.success() { "ready" } else { "failed" };
                    self.child = None;
                    self.check_space();
                    self.space = None;
                }
                Err(_) => self.cancel(),
                Ok(None) => {}
            }
        }
    }
    fn cancel(&mut self) {
        if let Some((mut child, _guard)) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.status = "failed";
        self.space = None;
    }
    fn suspend(&mut self, stop: bool) {
        #[cfg(unix)]
        if let Some((child, _)) = self.child.as_ref() {
            let signal = if stop { libc::SIGSTOP } else { libc::SIGCONT };
            // The job lock also guards wait/reaping: this PID cannot be reused
            // by another process between checking the child and sending a signal.
            if unsafe { libc::kill(child.id() as libc::pid_t, signal) } == 0 {
                self.suspended = stop;
            }
        }
        #[cfg(windows)]
        if let Some((child, _)) = self.child.as_ref() {
            use std::os::windows::io::{AsRawHandle, RawHandle};
            // FFmpeg has multiple worker threads. Suspend them together via the
            // handle owned by this job, never by looking up a process by name.
            #[link(name = "ntdll")]
            extern "system" {
                fn NtSuspendProcess(process: RawHandle) -> i32;
                fn NtResumeProcess(process: RawHandle) -> i32;
            }
            let handle = child.as_raw_handle();
            let status = unsafe {
                if stop {
                    NtSuspendProcess(handle)
                } else {
                    NtResumeProcess(handle)
                }
            };
            if status >= 0 {
                self.suspended = stop;
            }
        }
    }
    fn demand(&mut self, index: usize) {
        let time = if let Some(ref ends) = self.ends {
            self.requested = Some(self.requested.unwrap_or_default().max(index));
            // A fast copy may publish another segment before suspension.
            ends.get(index).copied().unwrap_or(self.encoded)
        } else {
            4. * index as f64
        };
        self.demand = self.demand.max(time);
        if self.suspended && self.demand + 40. > self.encoded && self.check_space() {
            self.suspend(false);
        }
    }
    fn progress(&mut self, time: f64, manifest: Option<Vec<f64>>, hls: bool) {
        if self.status != "converting" || self.suspended || !self.check_space() {
            return;
        }
        if self.ends.is_some() {
            let Some(ends) = manifest else { return };
            self.encoded = ends.last().copied().unwrap_or_default();
            if let Some(index) = self.requested.take() {
                self.demand = self
                    .demand
                    .max(ends.get(index).copied().unwrap_or(self.encoded));
            }
            self.ends = Some(ends);
        } else {
            self.encoded = time;
        }
        if hls && self.encoded > self.demand + 90. {
            self.suspend(true);
        }
    }
}

// The duration of a copied segment depends on keyframe spacing. Only count
// complete segments, so even a very long GOP is served before throttling.
fn ends(manifest: &str) -> Vec<f64> {
    let mut elapsed = 0.;
    manifest
        .lines()
        .filter_map(|line| {
            let duration = line
                .strip_prefix("#EXTINF:")?
                .split_once(',')?
                .0
                .parse::<f64>()
                .ok()?;
            elapsed += duration;
            Some(elapsed)
        })
        .collect()
}

// Reserve a full MP4, or the initial segment window for streaming. A seek
// shortens that window, but the source byte count covers the entire video.
fn reservation_bytes(plan: &Plan, source: &Value, duration: f64, start: f64) -> u64 {
    let hls = plan.format == Format::Hls;
    let seconds = if !hls {
        duration
    } else if duration > 0. {
        // Match the final quarter-second allowed by the seek endpoint.
        (duration - start).clamp(0.25, 120.)
    } else {
        120.
    };
    let size = source["bytes"].as_u64().unwrap_or_default();
    let mut bytes = super::plan::estimate(plan.bitrate, seconds)
        .as_u64()
        .unwrap_or(size);
    if plan.remux.is_some() && duration > 0. {
        bytes = bytes.max((size as f64 * seconds / duration) as u64);
    }
    bytes.saturating_add(bytes / if hls { 5 } else { 10 })
}

pub(super) struct Encoder {
    dir: TempDir,
    job: Mutex<Job>,
}
impl Drop for Encoder {
    fn drop(&mut self) {
        self.job.get_mut().cancel();
    }
}
impl Encoder {
    pub fn new(h: &Host, plan: &Plan, source: &Value, duration: f64) -> Result<Arc<Self>> {
        Self::new_at(h, plan, source, duration, 0.)
    }
    pub fn new_at(
        h: &Host,
        plan: &Plan,
        source: &Value,
        duration: f64,
        start: f64,
    ) -> Result<Arc<Self>> {
        let space = crate::source::reserve(h, reservation_bytes(plan, source, duration, start))?;
        let dir = tempfile::Builder::new()
            .prefix("encode-")
            .tempdir_in(&h.work)?;
        Ok(Arc::new(Self {
            dir,
            job: Mutex::new(Job {
                child: None,
                status: "converting",
                encoded: 0.,
                demand: 0.,
                suspended: false,
                space: Some(space),
                disk_full: false,
                ends: plan.remux.map(|_| Vec::new()),
                requested: None,
            }),
        }))
    }
    pub fn dir(&self) -> &Path {
        self.dir.path()
    }
    pub fn stop(&self) {
        self.job.lock().cancel();
    }
    pub fn status(&self) -> (&'static str, f64) {
        let mut job = self.job.lock();
        job.poll();
        (job.status, job.encoded)
    }
    pub fn demand(&self, index: usize) {
        self.job.lock().demand(index);
    }
    pub fn start(
        self: &Arc<Self>,
        source: &Value,
        plan: &Plan,
        start: f64,
        duration: f64,
        vod: bool,
        check: impl Fn() -> Result<()>,
    ) -> Result<f64> {
        check()?;
        let mut args = command(source, self.dir(), plan, start, duration, vod)?;
        check()?;
        let output = {
            let mut job = self.job.lock();
            require(
                job.status == "converting" && job.child.is_none(),
                409,
                "Playback changed.",
            )?;
            let (mut child, guard) = process::spawn(&mut args)
                .map_err(|_| Error::new(503, "Could not start FFmpeg on the server."))?;
            let out = child.stdout.take().expect("stdout is piped");
            job.child = Some((child, guard));
            out
        };
        let hls = plan.format == Format::Hls;
        let remux = plan.remux.is_some();
        let weak = Arc::downgrade(self);
        thread::Builder::new()
            .name("video-progress".into())
            .spawn(move || {
                for line in BufReader::new(output).lines().map_while(|l| l.ok()) {
                    let Some(raw) = line.strip_prefix("out_time_us=") else {
                        continue;
                    };
                    let Some(encoder) = weak.upgrade() else { break };
                    let time = raw.parse::<u64>().unwrap_or_default() as f64 / 1e6;
                    let manifest = if remux {
                        fs::read_to_string(encoder.dir().join("index.m3u8"))
                            .ok()
                            .map(|s| ends(&s))
                    } else {
                        None
                    };
                    encoder.job.lock().progress(time, manifest, hls);
                }
                // Reap promptly even if the player never polls for progress.
                while let Some(encoder) = weak.upgrade() {
                    if encoder.status().0 != "converting" {
                        if encoder.job.lock().disk_full {
                            // A failed download can stay registered for another
                            // half hour. Reclaim its private partial output now.
                            let _ = fs::remove_dir_all(encoder.dir());
                        }
                        break;
                    }
                    drop(encoder);
                    thread::sleep(Duration::from_millis(25));
                }
            })?;
        if !hls {
            return Ok(start);
        }
        let started = Instant::now();
        let playlist = self.dir().join("index.m3u8");
        while started.elapsed() < Duration::from_secs(30) {
            check()?;
            if self.status().0 == "failed" {
                break;
            }
            if playlist.is_file() {
                let offset = if remux {
                    remux_offset(self.dir(), start, &check)?
                } else {
                    start
                };
                require(
                    !self.job.lock().disk_full,
                    409,
                    "Not enough free space on the server.",
                )?;
                require(
                    self.status().0 != "failed",
                    503,
                    "Could not start the video.",
                )?;
                return Ok(offset);
            }
            thread::sleep(Duration::from_millis(50));
        }
        require(
            !self.job.lock().disk_full,
            409,
            "Not enough free space on the server.",
        )?;
        Err(Error::new(
            503,
            "Could not convert this video. Check FFmpeg on the server.",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{json, playback::plan::AUDIO_KBPS};

    #[test]
    fn remux_reserves_only_the_streaming_window_after_a_seek() {
        // Two hours at 1 MB/s, above the plan's converted bitrate.
        let source = json!({"bytes": 7_200_000_000_u64});
        let mut plan = Plan::optimized(&source, 480);
        plan.format = Format::Hls;
        plan.bitrate = 4000;
        for mode in ["copy", "audio"] {
            plan.remux = Some(mode);
            let reserve = |start| reservation_bytes(&plan, &source, 7200., start);
            assert_eq!(reserve(0.), 144_000_000);
            assert_eq!(reserve(3600.), 144_000_000);
            assert_eq!(reserve(7140.), 72_000_000);
            assert_eq!(reserve(7199.75), 300_000);
        }
    }

    #[test]
    fn conversions_reserve_the_full_mp4_or_a_bounded_hls_window() {
        let source = json!({"bytes": 7_200_000_000_u64});
        let mut plan = Plan::optimized(&source, 480);
        plan.bitrate = 4000 - AUDIO_KBPS; // 500 kB/s including audio
        assert_eq!(reservation_bytes(&plan, &source, 7200., 0.), 3_960_000_000);
        assert_eq!(reservation_bytes(&plan, &source, 0., 0.), 7_920_000_000);
        plan.format = Format::Hls;
        assert_eq!(reservation_bytes(&plan, &source, 7200., 7140.), 36_000_000);
        assert_eq!(reservation_bytes(&plan, &source, 0., 0.), 72_000_000);
    }

    #[cfg(unix)]
    fn wait_for_worker_stop(job: &Job) {
        // Sending SIGSTOP can return before the echo thread has stopped.
        // Only this test waits on its child, so consume the stop notification
        // before probing the socket or testing cancellation.
        let pid = job.child.as_ref().unwrap().0.id() as libc::pid_t;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let mut status = 0;
            let result =
                unsafe { libc::waitpid(pid, &mut status, libc::WUNTRACED | libc::WNOHANG) };
            if result == pid {
                assert!(libc::WIFSTOPPED(status), "worker exited before suspending");
                assert_eq!(libc::WSTOPSIG(status), libc::SIGSTOP);
                return;
            }
            if result < 0 {
                let err = std::io::Error::last_os_error();
                assert_eq!(err.kind(), std::io::ErrorKind::Interrupted, "{err}");
            }
            assert!(Instant::now() < deadline, "worker did not suspend");
            thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn stream_worker_stops_ahead_and_wakes_for_the_next_segment() {
        use std::{
            io::{Read, Write},
            net::{TcpListener, TcpStream},
        };
        const ADDR: &str = "TRUONGFLIX_TEST_THROTTLE";
        if let Ok(addr) = std::env::var(ADDR) {
            let mut socket = TcpStream::connect(addr).unwrap();
            let mut signal = [0];
            while socket.read_exact(&mut signal).is_ok() {
                socket.write_all(&signal).unwrap();
            }
            return;
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args(["--exact", "playback::encoder::tests::stream_worker_stops_ahead_and_wakes_for_the_next_segment"])
            .env(ADDR, listener.local_addr().unwrap().to_string());
        let mut job = Job {
            child: Some(crate::process::spawn(&mut command).unwrap()),
            status: "converting",
            encoded: 0.,
            demand: 0.,
            suspended: false,
            space: None,
            disk_full: false,
            ends: None,
            requested: None,
        };
        let started = Instant::now();
        let mut socket = loop {
            if let Ok((socket, _)) = listener.accept() {
                break socket;
            }
            assert!(started.elapsed() < Duration::from_secs(10));
            thread::sleep(Duration::from_millis(10));
        };
        socket.set_nonblocking(false).unwrap();
        job.progress(91., None, false); // MP4 conversions are never throttled.
        assert!(!job.suspended);
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut response = [0];
        socket.write_all(&[17]).unwrap();
        socket.read_exact(&mut response).unwrap();
        assert_eq!(response, [17]);
        job.progress(91., None, true);
        assert!(job.suspended);
        job.demand(5);
        assert!(job.suspended);
        #[cfg(unix)]
        wait_for_worker_stop(&job);
        socket
            .set_read_timeout(Some(Duration::from_millis(180)))
            .unwrap();
        socket.write_all(&[42]).unwrap();
        let err = socket.read_exact(&mut response).unwrap_err();
        assert!(matches!(
            err.kind(),
            std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
        ));
        job.demand(15);
        assert!(!job.suspended);
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        socket.read_exact(&mut response).unwrap();
        assert_eq!(response, [42]);
        job.progress(151., None, true);
        assert!(job.suspended);
        #[cfg(unix)]
        wait_for_worker_stop(&job);
        job.cancel();
        assert!(job.child.is_none());
    }

    #[test]
    fn missing_audio_retry_seeks_early_and_trims_both_tracks() {
        let mut plan = Plan::optimized(&Value::Null, 480);
        plan.format = Format::Hls;
        plan.audio = json!({"id":2});
        for (retry, vod, start, seek, trim) in [
            (false, false, 75., "75", None),
            (true, true, 75., "75", None),
            (true, false, 75., "45", Some("30")),
            (true, false, 12., "0", Some("12")),
        ] {
            plan.audio_preroll = retry;
            let cmd = command(&Value::Null, Path::new("."), &plan, start, 120., vod).unwrap();
            let args: Vec<_> = cmd.get_args().map(|arg| arg.to_str().unwrap()).collect();
            assert!(args.windows(2).any(|pair| pair == ["-ss", seek]));
            assert!(args.contains(&"0:a:1?"));
            let filters = args.join(" ");
            if let Some(lead) = trim {
                assert!(filters.contains(&format!("trim=start={lead},setpts=")));
                assert!(filters.contains(&format!("atrim=start={lead},asetpts=")));
            } else {
                assert!(!filters.contains("trim=start="));
            }
        }
    }

    #[test]
    fn delayed_audio_is_trimmed_without_padding() {
        let mut plan = Plan::optimized(&Value::Null, 480);
        plan.audio = json!({"id":1});
        plan.audio_delay = 0.5;
        assert_eq!(
            audio_filters(&plan, 0., 0., 8.),
            ["adelay=500:all=1", "atrim=duration=8"]
        );
        assert_eq!(audio_filters(&plan, 0.5, 2., 8.), ["atrim=duration=6"]);
        plan.audio_delay = -0.5;
        plan.speed = 1.25;
        assert_eq!(
            audio_filters(&plan, 0., 2., 8.),
            [
                "atrim=start=0.5",
                "asetpts=PTS-STARTPTS",
                "apad=whole_dur=6",
                "atrim=duration=6",
                "atempo=1.25",
                "asetpts=PTS-STARTPTS"
            ]
        );
    }

    #[test]
    fn remux_accounts_for_variable_segment_lengths() {
        assert_eq!(ends("#EXTM3U\n#EXTINF:10.000,\n000000.ts\n#EXTINF:8.125,\n000001.ts\n#EXTINF:3.500,\n000002.ts"),[10.,18.125,21.625]);
    }
}
