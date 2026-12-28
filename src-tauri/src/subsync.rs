//! Automatic subtitle sync: lines subtitle timing up with the dialogue in the audio.
//!
//! 1. Decode the soundtrack (mono, 8 kHz) with a headless mpv core and mark 10 ms frames that
//!    look like speech (speech-band energy above an adaptive threshold).
//! 2. Mark the frames where the subtitle file shows text.
//! 3. Cross-correlate the two (FFT) for every plausible frame-rate mismatch and keep the best
//!    offset; only confident matches are applied.
//! 4. Rewrite the timestamps in place (byte-level, so the file's encoding is untouched), keeping
//!    a backup for undo.

use crate::media::{fft, Core};
use crate::player::mpv;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const RATE: usize = 8000;
/// Activity is compared in 10 ms steps.
const STEP: usize = RATE / 100;
const STEPS_PER_SEC: f64 = 100.0;
/// Largest shift considered (subtitles from a release with a different intro, etc.).
const MAX_OFFSET_S: f64 = 600.0;
/// Common frame-rate mixups: subtitles timed for 25 fps (PAL) on a 23.976 fps video and so on.
const RATIOS: &[f64] = &[
    1.0,
    25.0 / 23.976,
    23.976 / 25.0,
    25.0 / 24.0,
    24.0 / 25.0,
    24.0 / 23.976,
    23.976 / 24.0,
];
/// How far the best peak must stand out from the rest of the correlation (in standard deviations).
const MIN_CONFIDENCE: f64 = 6.0;

// ---------------------------------------------------------------------------
// Subtitle files
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
enum Format {
    Srt,
    Vtt,
    Ass,
}

fn format_of(path: &Path) -> Option<Format> {
    match path.extension()?.to_string_lossy().to_lowercase().as_str() {
        "srt" => Some(Format::Srt),
        "vtt" => Some(Format::Vtt),
        "ass" | "ssa" => Some(Format::Ass),
        _ => None,
    }
}

/// Parses "HH:MM:SS,mmm", "HH:MM:SS.mmm", "MM:SS.mmm" (VTT) or "H:MM:SS.cc" (ASS) into seconds.
fn parse_time(s: &str) -> Option<f64> {
    let s = s.trim();
    let (hms, frac) = match s.rfind([',', '.']) {
        Some(i) => (&s[..i], &s[i + 1..]),
        None => (s, ""),
    };
    let parts: Vec<&str> = hms.split(':').collect();
    let (h, m, sec) = match parts.as_slice() {
        [h, m, s] => (
            h.parse::<f64>().ok()?,
            m.parse::<f64>().ok()?,
            s.parse::<f64>().ok()?,
        ),
        [m, s] => (0.0, m.parse::<f64>().ok()?, s.parse::<f64>().ok()?),
        _ => return None,
    };
    let frac = if frac.is_empty() {
        0.0
    } else {
        frac.parse::<f64>().ok()? / 10f64.powi(frac.len() as i32)
    };
    Some(h * 3600.0 + m * 60.0 + sec + frac)
}

fn format_time(t: f64, format: Format, template: &str) -> String {
    let t = t.max(0.0);
    match format {
        Format::Ass => {
            let cs = (t * 100.0).round() as u64;
            format!(
                "{}:{:02}:{:02}.{:02}",
                cs / 360_000,
                (cs / 6000) % 60,
                (cs / 100) % 60,
                cs % 100
            )
        }
        _ => {
            let ms = (t * 1000.0).round() as u64;
            let sep = if format == Format::Srt { ',' } else { '.' };
            // VTT allows "MM:SS.mmm"; keep the short form when the original used it and it fits.
            if format == Format::Vtt && template.trim().matches(':').count() == 1 && ms < 3_600_000
            {
                format!(
                    "{:02}:{:02}.{:03}",
                    ms / 60_000,
                    (ms / 1000) % 60,
                    ms % 1000
                )
            } else {
                format!(
                    "{:02}:{:02}:{:02}{sep}{:03}",
                    ms / 3_600_000,
                    (ms / 60_000) % 60,
                    (ms / 1000) % 60,
                    ms % 1000
                )
            }
        }
    }
}

/// Byte range of the start and end times on one line, if it's a cue timing line.
fn timing_ranges(line: &[u8], format: Format) -> Option<[(usize, usize); 2]> {
    match format {
        Format::Srt | Format::Vtt => {
            let arrow = line.windows(3).position(|w| w == b"-->")?;
            let start_begin = line[..arrow]
                .iter()
                .position(|b| !b.is_ascii_whitespace())?;
            let start_end = arrow
                - line[..arrow]
                    .iter()
                    .rev()
                    .take_while(|b| b.is_ascii_whitespace())
                    .count();
            let after = arrow + 3;
            let end_begin = after
                + line[after..]
                    .iter()
                    .position(|b| !b.is_ascii_whitespace())?;
            let end_end = end_begin
                + line[end_begin..]
                    .iter()
                    .position(|b| b.is_ascii_whitespace())
                    .unwrap_or(line.len() - end_begin);
            Some([(start_begin, start_end), (end_begin, end_end)])
        }
        Format::Ass => {
            if !line.starts_with(b"Dialogue:") {
                return None;
            }
            // Dialogue: Layer,Start,End,...
            let commas: Vec<usize> = line
                .iter()
                .enumerate()
                .filter(|(_, b)| **b == b',')
                .map(|(i, _)| i)
                .take(3)
                .collect();
            if commas.len() < 3 {
                return None;
            }
            Some([(commas[0] + 1, commas[1]), (commas[1] + 1, commas[2])])
        }
    }
}

fn split_lines(bytes: &[u8]) -> Vec<&[u8]> {
    bytes.split(|b| *b == b'\n').collect()
}

fn text(bytes: &[u8], (a, b): (usize, usize)) -> String {
    String::from_utf8_lossy(&bytes[a..b]).into_owned()
}

/// Cue (start, end) times in seconds.
fn read_cues(bytes: &[u8], format: Format) -> Vec<(f64, f64)> {
    split_lines(bytes)
        .into_iter()
        .filter_map(|line| {
            let [s, e] = timing_ranges(line, format)?;
            let (start, end) = (parse_time(&text(line, s))?, parse_time(&text(line, e))?);
            (end > start).then_some((start, end))
        })
        .collect()
}

/// Rewrites every cue as `t * ratio + offset`, leaving all other bytes untouched.
fn retime(bytes: &[u8], format: Format, ratio: f64, offset: f64) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 64);
    let lines = split_lines(bytes);
    for (i, line) in lines.iter().enumerate() {
        match timing_ranges(line, format) {
            Some(ranges) => {
                let mut cursor = 0;
                for (a, b) in ranges {
                    out.extend_from_slice(&line[cursor..a]);
                    let original = text(line, (a, b));
                    match parse_time(&original) {
                        Some(t) => out.extend_from_slice(
                            format_time(t * ratio + offset, format, &original).as_bytes(),
                        ),
                        None => out.extend_from_slice(&line[a..b]),
                    }
                    cursor = b;
                }
                out.extend_from_slice(&line[cursor..]);
            }
            None => out.extend_from_slice(line),
        }
        if i + 1 < lines.len() {
            out.push(b'\n');
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Speech activity
// ---------------------------------------------------------------------------

/// Per-10 ms speech likelihood from 8 kHz mono PCM: speech-band (≈200–3400 Hz) energy compared
/// with an adaptive threshold between the quiet and loud parts of the soundtrack.
fn speech_activity(mut pcm: impl Read) -> Vec<f32> {
    let mut energies = Vec::new();
    let mut buf = vec![0u8; STEP * 2 * 100];
    let (mut hp_prev_in, mut hp_prev_out) = (0f32, 0f32);
    let alpha = 0.86f32; // one-pole high-pass ≈ 180 Hz at 8 kHz
    let mut frame_energy = 0f32;
    let mut in_frame = 0usize;
    loop {
        let n = match pcm.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        for c in buf[..n - n % 2].chunks_exact(2) {
            let x = i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0;
            let y = alpha * (hp_prev_out + x - hp_prev_in);
            hp_prev_in = x;
            hp_prev_out = y;
            frame_energy += y * y;
            in_frame += 1;
            if in_frame == STEP {
                energies.push((frame_energy / STEP as f32 + 1e-10).log10());
                frame_energy = 0.0;
                in_frame = 0;
            }
        }
    }
    if energies.is_empty() {
        return energies;
    }
    let mut sorted = energies.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let pct = |p: f64| sorted[((sorted.len() - 1) as f64 * p) as usize];
    let threshold = pct(0.25) + 0.45 * (pct(0.92) - pct(0.25));
    // Smooth over ~150 ms so short pauses between words don't break up a line.
    let raw: Vec<f32> = energies
        .iter()
        .map(|e| if *e > threshold { 1.0 } else { 0.0 })
        .collect();
    let w = 7;
    (0..raw.len())
        .map(|i| {
            let (a, b) = (i.saturating_sub(w), (i + w + 1).min(raw.len()));
            if raw[a..b].iter().sum::<f32>() >= 3.0 {
                1.0
            } else {
                0.0
            }
        })
        .collect()
}

fn cue_activity(cues: &[(f64, f64)], ratio: f64, len: usize) -> Vec<f32> {
    let mut v = vec![0f32; len];
    for &(s, e) in cues {
        let (a, b) = (
            (s * ratio * STEPS_PER_SEC) as usize,
            ((e * ratio * STEPS_PER_SEC) as usize).min(len),
        );
        for x in v.iter_mut().take(b).skip(a.min(b)) {
            *x = 1.0;
        }
    }
    v
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Alignment {
    /// Seconds to add to every (rescaled) subtitle time.
    pub offset: f64,
    pub ratio: f64,
    /// Peak height in standard deviations above the other candidate shifts.
    pub confidence: f64,
}

/// Best (offset, ratio) to line `cues` up with `speech` (both at 100 steps per second).
pub fn align(speech: &[f32], cues: &[(f64, f64)]) -> Option<Alignment> {
    if speech.len() < 1000 || cues.len() < 5 {
        return None;
    }
    let mean = |v: &[f32]| v.iter().sum::<f32>() / v.len() as f32;
    let a_mean = mean(speech);
    let max_shift = (MAX_OFFSET_S * STEPS_PER_SEC) as isize;
    // Cues past the end of the audio can't be matched anyway; one broken timestamp
    // (99:59:59) used to size the buffers for it: gigabytes, or a failed allocation and a crash.
    let limit = speech.len() as f64 / STEPS_PER_SEC + MAX_OFFSET_S;
    let cues: Vec<(f64, f64)> = cues
        .iter()
        .copied()
        .filter(|c| c.0.is_finite() && c.1.is_finite() && c.0 <= limit)
        .map(|(s, e)| (s, e.min(limit)))
        .collect();
    if cues.len() < 5 {
        return None;
    }
    let cues = cues.as_slice();
    let last_cue = cues.iter().map(|c| c.1).fold(0.0, f64::max);
    let sub_len =
        ((last_cue * RATIOS.iter().cloned().fold(1.0, f64::max) * STEPS_PER_SEC) as usize + 100)
            .max(speech.len())
            .min(speech.len() + 2 * max_shift as usize + 100);
    let n = (speech.len() + sub_len).next_power_of_two();
    // Only these lags overlap in a linear correlation. On short clips the
    // ten-minute search could otherwise wrap around the FFT several times
    // and choose an earlier copy of the real peak.
    let first = (-max_shift).max(1 - sub_len as isize);
    let last = max_shift.min(speech.len() as isize - 1);

    let (mut are, mut aim) = (vec![0f32; n], vec![0f32; n]);
    for (i, x) in speech.iter().enumerate() {
        are[i] = x - a_mean;
    }
    fft(&mut are, &mut aim);

    let mut best: Option<Alignment> = None;
    for &ratio in RATIOS {
        let s = cue_activity(cues, ratio, sub_len);
        let s_mean = mean(&s);
        let (mut sre, mut sim) = (vec![0f32; n], vec![0f32; n]);
        for (i, x) in s.iter().enumerate() {
            sre[i] = x - s_mean;
        }
        fft(&mut sre, &mut sim);
        // corr[k] = Σ a[t]·s[t−k]  ⇔  IFFT(A · conj(S)); inverse via conj → FFT → conj.
        let (mut cre, mut cim) = (vec![0f32; n], vec![0f32; n]);
        for i in 0..n {
            let (ar, ai, sr, si) = (are[i], aim[i], sre[i], -sim[i]);
            cre[i] = ar * sr - ai * si;
            cim[i] = -(ar * si + ai * sr);
        }
        fft(&mut cre, &mut cim);
        let corr = |k: isize| cre[k.rem_euclid(n as isize) as usize] / n as f32;
        let values: Vec<(isize, f64)> = (first..=last).map(|k| (k, corr(k) as f64)).collect();
        let m = values.iter().map(|v| v.1).sum::<f64>() / values.len() as f64;
        let sd = (values.iter().map(|v| (v.1 - m).powi(2)).sum::<f64>() / values.len() as f64)
            .sqrt()
            .max(1e-12);
        let (k, peak) =
            values
                .iter()
                .cloned()
                .fold((0, f64::MIN), |acc, v| if v.1 > acc.1 { v } else { acc });
        let candidate = Alignment {
            offset: k as f64 / STEPS_PER_SEC,
            ratio,
            confidence: (peak - m) / sd,
        };
        // Prefer no rescaling: a frame-rate fix must fit clearly better (on short clips the
        // ratios are nearly indistinguishable).
        let score = |a: &Alignment| {
            if a.ratio == 1.0 {
                a.confidence
            } else {
                a.confidence / 1.08
            }
        };
        if best.is_none_or(|b| score(&candidate) > score(&b)) {
            best = Some(candidate);
        }
    }
    best
}

// ---------------------------------------------------------------------------
// Audio decode
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize)]
struct Progress {
    fraction: f64,
}

/// Decodes the whole soundtrack to 8 kHz mono PCM, reporting progress.
fn decode(app: Option<&AppHandle>, video: &str, out: &Path) -> Result<(), String> {
    let file = out.to_string_lossy().into_owned();
    let rate = RATE.to_string();
    let core = Core::new(&[
        ("vo", "null"),
        ("vid", "no"),
        ("sid", "no"),
        ("ao", "pcm"),
        ("ao-pcm-file", &file),
        ("ao-pcm-waveheader", "no"),
        ("audio-format", "s16"),
        ("audio-channels", "mono"),
        ("audio-samplerate", &rate),
        ("untimed", "yes"),
        ("hwdec", "no"),
        ("keep-open", "no"),
    ])?;
    core.api.command(core.h, &["loadfile", video, "replace"])?;
    let started = Instant::now();
    let mut last_report = Instant::now();
    loop {
        let ev = unsafe { &*(core.api.wait_event)(core.h, 0.25) };
        if ev.event_id == mpv::EVENT_END_FILE {
            if !ev.data.is_null()
                && unsafe { &*(ev.data as *const mpv::EventEndFile) }.reason
                    == mpv::END_FILE_REASON_ERROR
            {
                return Err("The video’s audio couldn’t be read".into());
            }
            break;
        }
        if ev.event_id == mpv::EVENT_SHUTDOWN || started.elapsed() > Duration::from_secs(30 * 60) {
            return Err("Reading the audio took too long".into());
        }
        if last_report.elapsed() > Duration::from_millis(400) {
            last_report = Instant::now();
            let num = |n: &str| core.get(n).and_then(|v| v.parse::<f64>().ok());
            if let (Some(app), Some(pos), Some(dur)) = (app, num("time-pos"), num("duration")) {
                let _ = app.emit(
                    "subsync-progress",
                    Progress {
                        fraction: (pos / dur.max(1.0)).clamp(0.0, 1.0) * 0.9,
                    },
                );
            }
        }
    }
    drop(core); // flushes the PCM file
    Ok(())
}

// Serialize the short publish / undo / delete operations, never the decode.
pub(super) static CAPTION_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(super) fn backup_path(sub: &Path) -> PathBuf {
    let mut name = sub.file_name().unwrap_or_default().to_os_string();
    name.push(".tfx-orig");
    sub.with_file_name(name)
}

// The receipt travels with the backup (including on export and relocation).
// Repeated syncs always retain the first original.
const BACKUP_HEADER: &[u8] = b"TruongFlix subtitle sync v1\n";

fn verified_original<'a>(sub: &Path, saved: &'a [u8], current: &[u8]) -> Option<&'a [u8]> {
    if let Some(record) = saved.strip_prefix(BACKUP_HEADER) {
        let (proof, original) = record.split_at_checked(64)?;
        return (proof[..32] == Sha256::digest(current)[..]
            && proof[32..] == Sha256::digest(original)[..])
            .then_some(original);
    }
    // Pre-receipt originals are plain text. Accept only timing changes to
    // the same subtitle cues, never unrelated text at a reused filename.
    let format = format_of(sub)?;
    (!read_cues(saved, format).is_empty()
        && retime(saved, format, 0., 0.) == retime(current, format, 0., 0.))
    .then_some(saved)
}

fn checked_backup(sub: &Path) -> Option<(Vec<u8>, Vec<u8>)> {
    let backup = backup_path(sub);
    if !backup.symlink_metadata().ok()?.is_file() || !sub.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let saved = std::fs::read(backup).ok()?;
    let current = std::fs::read(sub).ok()?;
    verified_original(sub, &saved, &current)?;
    Some((saved, current))
}

// Compare the bytes we downloaded, even if our own timing adjustment
// subsequently changed the file. Never follow a replacement symlink.
pub(super) fn download_hash(sub: &Path) -> Option<String> {
    let read = |path: &Path| {
        let info = path.symlink_metadata().ok()?;
        if !info.is_file() || info.len() > 32 * 1024 * 1024 {
            return None;
        }
        std::fs::read(path).ok()
    };
    let current = read(sub)?;
    let backup = read(&backup_path(sub));
    let original = backup
        .as_deref()
        .filter(|bytes| bytes.starts_with(BACKUP_HEADER))
        .and_then(|bytes| verified_original(sub, bytes, &current))
        .unwrap_or(&current);
    Some(format!("{:x}", Sha256::digest(original)))
}

pub(super) fn delete_download(sub: &Path, expected: Option<&str>) -> std::io::Result<()> {
    let _write = CAPTION_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(expected) = expected {
        if download_hash(sub).as_deref() != Some(expected) {
            return Ok(()); // Forget the registration only. The file changed or cannot be verified.
        }
    }
    let ours = checked_backup(sub).is_some_and(|(saved, _)| saved.starts_with(BACKUP_HEADER));
    std::fs::remove_file(sub)?;
    if ours {
        let _ = std::fs::remove_file(backup_path(sub));
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct SyncResult {
    offset: f64,
    ratio: f64,
    confidence: f64,
    applied: bool,
    message: String,
}

fn sync_inner(
    app: Option<&AppHandle>,
    video: &str,
    sub: &Path,
    tmp: &Path,
) -> Result<SyncResult, String> {
    let format = format_of(sub).ok_or("Only SRT, VTT and ASS subtitle files can be synced")?;
    let bytes = std::fs::read(sub).map_err(|e| e.to_string())?;
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return Err("UTF-16 subtitle files aren’t supported".into());
    }
    let cues = read_cues(&bytes, format);
    if cues.len() < 5 {
        return Err("The subtitle file has too few lines to sync".into());
    }
    decode(app, video, tmp)?;
    let speech = speech_activity(BufReader::new(
        std::fs::File::open(tmp).map_err(|e| e.to_string())?,
    ));
    let _ = std::fs::remove_file(tmp);
    let best = align(&speech, &cues).ok_or("Not enough dialogue to compare")?;
    apply_alignment(
        sub,
        &bytes,
        format,
        &cues,
        speech.len() as f64 / STEPS_PER_SEC,
        best,
    )
}

fn apply_alignment(
    sub: &Path,
    bytes: &[u8],
    format: Format,
    cues: &[(f64, f64)],
    duration: f64,
    best: Alignment,
) -> Result<SyncResult, String> {
    let rescaled = (best.ratio - 1.0).abs() > 1e-6;
    let mut result = SyncResult {
        offset: best.offset,
        ratio: best.ratio,
        confidence: best.confidence,
        applied: false,
        message: String::new(),
    };
    let visible = cues
        .iter()
        .filter(|&&(s, e)| {
            s * best.ratio + best.offset < duration && e * best.ratio + best.offset > 0.0
        })
        .count();
    if !best.confidence.is_finite()
        || best.confidence < MIN_CONFIDENCE
        || visible < cues.len().div_ceil(2)
    {
        result.message =
            "Couldn’t find a confident match between the subtitles and the dialogue".into();
    } else if best.offset.abs() < 0.08 && !rescaled {
        result.message = "Subtitles are already in sync".into();
    } else {
        let target = sub.canonicalize().map_err(|e| e.to_string())?;
        let dir = target.parent().ok_or("Missing subtitle folder")?;
        let mut output = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
        let synced = retime(bytes, format, best.ratio, best.offset);
        output.write_all(&synced).map_err(|e| e.to_string())?;
        let _write = CAPTION_WRITE.lock().unwrap_or_else(|e| e.into_inner());
        let permissions = target.metadata().map_err(|e| e.to_string())?.permissions();
        if permissions.readonly() || std::fs::read(&target).map_err(|e| e.to_string())? != bytes {
            return Err("The subtitle file changed or is read-only".into());
        }
        output
            .as_file()
            .set_permissions(permissions.clone())
            .map_err(|e| e.to_string())?;
        let backup = backup_path(sub);
        let previous = if backup.try_exists().map_err(|e| e.to_string())? {
            Some(
                checked_backup(sub)
                    .ok_or("The subtitle no longer matches its sync backup")?
                    .0,
            )
        } else {
            None
        };
        let first = match previous.as_deref() {
            Some(saved) => verified_original(sub, saved, bytes).ok_or("The subtitle changed")?,
            None => bytes,
        };
        let mut original = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
        for data in [
            BACKUP_HEADER,
            &Sha256::digest(&synced)[..],
            &Sha256::digest(first)[..],
            first,
        ] {
            original.write_all(data).map_err(|e| e.to_string())?;
        }
        original
            .as_file()
            .set_permissions(permissions)
            .map_err(|e| e.to_string())?;
        if previous.is_some() {
            original.persist(&backup).map_err(|e| e.to_string())?;
        } else {
            original
                .persist_noclobber(&backup)
                .map_err(|e| e.to_string())?;
        }
        output.persist(target).map_err(|e| e.to_string())?;
        result.applied = true;
        result.message = if rescaled {
            format!(
                "Retimed for a different frame rate and shifted {:+.1} s",
                best.offset
            )
        } else {
            format!("Shifted {:+.1} s", best.offset)
        };
    }
    Ok(result)
}

/// Lines a subtitle file up with the video's dialogue (rewriting it in place, with a backup).
#[tauri::command]
pub async fn sync_subtitle(
    app: AppHandle,
    video_path: String,
    subtitle_path: String,
) -> Result<SyncResult, String> {
    // One file per run: an automatic sync and one started in the player used to share (and
    // truncate) the same decoded audio.
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = crate::storage::paths(&app)
        .cache
        .join(format!("subsync-{stamp}.pcm"));
    if let Some(dir) = tmp.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let res = sync_inner(Some(&app), &video_path, Path::new(&subtitle_path), &tmp);
        let _ = std::fs::remove_file(&tmp); // also when decoding failed (it can be ~100 MB)
        let _ = app.emit("subsync-progress", Progress { fraction: 1.0 });
        res
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Restores the subtitle file as it was before the first sync.
// Runs off the UI thread: a sleeping NAS can take a minute to answer, and a plain command
// would freeze the whole window meanwhile.
#[tauri::command]
pub async fn undo_subtitle_sync(subtitle_path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || undo_sync_blocking(subtitle_path))
        .await
        .map_err(|e| e.to_string())?
}

fn undo_sync_blocking(subtitle_path: String) -> Result<bool, String> {
    let sub = Path::new(&subtitle_path);
    let _write = CAPTION_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let Some((saved, current)) = checked_backup(sub) else {
        return Ok(false);
    };
    let Some(original) = verified_original(sub, &saved, &current) else {
        return Ok(false);
    };
    let mut output =
        tempfile::NamedTempFile::new_in(sub.parent().ok_or("Missing subtitle folder")?)
            .map_err(|e| e.to_string())?;
    output.write_all(original).map_err(|e| e.to_string())?;
    let permissions = sub.metadata().map_err(|e| e.to_string())?.permissions();
    if permissions.readonly() || std::fs::read(sub).map_err(|e| e.to_string())? != current {
        return Ok(false);
    }
    output
        .as_file()
        .set_permissions(permissions)
        .map_err(|e| e.to_string())?;
    output.persist(sub).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(backup_path(sub));
    Ok(true)
}

// Runs off the UI thread: a sleeping NAS can take a minute to answer, and a plain command
// would freeze the whole window meanwhile.
#[tauri::command]
pub async fn subtitle_sync_backup_exists(subtitle_path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || backup_exists_blocking(subtitle_path))
        .await
        .unwrap_or(false)
}

pub(super) fn has_backup(path: &Path) -> bool {
    checked_backup(path).is_some()
}

fn backup_exists_blocking(subtitle_path: String) -> bool {
    has_backup(Path::new(&subtitle_path))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SRT: &str = "1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\n\r\n2\r\n00:01:02,250 --> 00:01:04,000 X1:10\r\nWorld\r\n";

    #[test]
    fn parses_and_retimes_srt_vtt_ass_keeping_other_bytes() {
        let cues = read_cues(SRT.as_bytes(), Format::Srt);
        assert_eq!(cues, vec![(1.0, 2.5), (62.25, 64.0)]);
        let out = String::from_utf8(retime(SRT.as_bytes(), Format::Srt, 1.0, 1.5)).unwrap();
        assert_eq!(
            out,
            SRT.replace(
                "00:00:01,000 --> 00:00:02,500",
                "00:00:02,500 --> 00:00:04,000"
            )
            .replace(
                "00:01:02,250 --> 00:01:04,000",
                "00:01:03,750 --> 00:01:05,500"
            )
        );

        let vtt = "WEBVTT\n\n01:02.500 --> 01:04.000 align:start\nHi\n";
        assert_eq!(read_cues(vtt.as_bytes(), Format::Vtt), vec![(62.5, 64.0)]);
        let out = String::from_utf8(retime(vtt.as_bytes(), Format::Vtt, 1.0, -2.0)).unwrap();
        assert_eq!(out, "WEBVTT\n\n01:00.500 --> 01:02.000 align:start\nHi\n");

        let ass = "[Events]\nDialogue: 0,0:00:10.50,0:00:12.00,Default,,0,0,0,,Text, with comma\n";
        assert_eq!(read_cues(ass.as_bytes(), Format::Ass), vec![(10.5, 12.0)]);
        let out = String::from_utf8(retime(ass.as_bytes(), Format::Ass, 1.0, 0.25)).unwrap();
        assert_eq!(
            out,
            "[Events]\nDialogue: 0,0:00:10.75,0:00:12.25,Default,,0,0,0,,Text, with comma\n"
        );

        // Non-UTF-8 text (Windows-1252 "é") survives untouched.
        let mut latin = b"1\n00:00:01,000 --> 00:00:02,000\nCaf".to_vec();
        latin.push(0xE9);
        let out = retime(&latin, Format::Srt, 1.0, 1.0);
        assert_eq!(*out.last().unwrap(), 0xE9);
    }

    /// Deterministic pseudo-random "dialogue": 1–4 s lines separated by 0.5–6 s gaps.
    fn dialogue(seconds: f64, seed: u64) -> Vec<(f64, f64)> {
        let mut state = seed;
        let mut rnd = move || {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (state >> 33) as f64 / (1u64 << 31) as f64
        };
        let (mut t, mut out) = (5.0, Vec::new());
        while t < seconds - 10.0 {
            let len = 1.0 + rnd() * 3.0;
            out.push((t, t + len));
            t += len + 0.5 + rnd() * 5.5;
        }
        out
    }

    #[test]
    fn short_clips_use_the_real_offset_in_both_directions() {
        for seconds in [56, 120, 154] {
            let truth = dialogue(seconds as f64, 3);
            let speech = cue_activity(&truth, 1.0, seconds * 100);
            for delay in [0.0, 2.8, -2.8] {
                let shifted: Vec<_> = truth.iter().map(|(s, e)| (s + delay, e + delay)).collect();
                let a = align(&speech, &shifted).unwrap();
                assert!(
                    (a.offset + delay).abs() < 0.05 && a.ratio == 1.0,
                    "{seconds}s {delay}: {a:?}"
                );
                assert!(a.confidence >= MIN_CONFIDENCE, "{a:?}");
            }
        }
    }

    #[test]
    fn only_usable_timings_are_written_and_undo_restores_original_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("clip.srt");
        let bytes = SRT.repeat(3).into_bytes();
        let cues = read_cues(&bytes, Format::Srt);
        std::fs::write(&sub, &bytes).unwrap();
        let apply = |offset| {
            apply_alignment(
                &sub,
                &bytes,
                Format::Srt,
                &cues,
                120.0,
                Alignment {
                    offset,
                    ratio: 1.0,
                    confidence: 12.0,
                },
            )
        };
        for bad in [-330.56, 327.68, 0.0] {
            assert!(!apply(bad).unwrap().applied);
            assert_eq!(std::fs::read(&sub).unwrap(), bytes);
            assert!(!backup_path(&sub).exists());
        }
        assert!(apply(2.8).unwrap().applied);
        assert_eq!(
            std::fs::read(&sub).unwrap(),
            retime(&bytes, Format::Srt, 1.0, 2.8)
        );
        assert!(apply(4.0).is_err());
        assert!(undo_sync_blocking(sub.to_string_lossy().into_owned()).unwrap());
        assert_eq!(std::fs::read(&sub).unwrap(), bytes);
    }

    #[test]
    fn undo_only_applies_to_our_sync_and_not_a_new_download_or_external_edit() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("clip.srt");
        let name = || sub.to_string_lossy().into_owned();
        let bytes = SRT.repeat(3).into_bytes();
        let sync = |input: &[u8]| {
            apply_alignment(
                &sub,
                input,
                Format::Srt,
                &read_cues(input, Format::Srt),
                120.,
                Alignment {
                    offset: 1.2,
                    ratio: 1.,
                    confidence: 12.,
                },
            )
            .unwrap()
        };
        std::fs::write(&sub, &bytes).unwrap();
        sync(&bytes);
        sync(&std::fs::read(&sub).unwrap());
        let done = std::fs::read(&sub).unwrap();
        assert!(backup_exists_blocking(name()));
        std::fs::write(&sub, retime(&bytes, Format::Srt, 1., 3.)).unwrap();
        assert!(!backup_exists_blocking(name()));
        assert!(!undo_sync_blocking(name()).unwrap());
        std::fs::write(&sub, &done).unwrap();
        assert!(undo_sync_blocking(name()).unwrap());
        assert_eq!(std::fs::read(&sub).unwrap(), bytes);
        sync(&bytes);
        let hash = format!("{:x}", Sha256::digest(&bytes));
        assert_eq!(download_hash(&sub), Some(hash.clone()));
        delete_download(&sub, Some(&hash)).unwrap();
        assert!(!backup_path(&sub).exists());
        std::fs::write(&sub, b"replacement download").unwrap();
        delete_download(&sub, Some(&hash)).unwrap();
        assert_eq!(std::fs::read(&sub).unwrap(), b"replacement download");
        std::fs::write(backup_path(&sub), &bytes).unwrap();
        assert!(!undo_sync_blocking(name()).unwrap());
        assert_eq!(std::fs::read(&sub).unwrap(), b"replacement download");
        std::fs::write(&sub, &done).unwrap();
        assert!(undo_sync_blocking(name()).unwrap());
    }

    #[test]
    fn finds_offsets_and_frame_rate_mismatches() {
        let truth = dialogue(1500.0, 3);
        let mut speech = cue_activity(&truth, 1.0, 150_000);
        // Noise: miss some speech and add false detections (music, effects).
        for (i, x) in speech.iter_mut().enumerate() {
            if i % 97 < 9 {
                *x = 1.0 - *x;
            }
        }
        // Subtitles 4.3 s late.
        let late: Vec<(f64, f64)> = truth.iter().map(|(s, e)| (s + 4.3, e + 4.3)).collect();
        let a = align(&speech, &late).unwrap();
        assert!((a.offset + 4.3).abs() < 0.05 && a.ratio == 1.0, "{a:?}");
        assert!(a.confidence > MIN_CONFIDENCE, "{a:?}");
        // Timed for 25 fps on a 23.976 fps video, plus 2 s early.
        let pal: Vec<(f64, f64)> = truth
            .iter()
            .map(|(s, e)| (s * 23.976 / 25.0 - 2.0, e * 23.976 / 25.0 - 2.0))
            .collect();
        let a = align(&speech, &pal).unwrap();
        assert!((a.ratio - 25.0 / 23.976).abs() < 1e-9, "{a:?}");
        assert!((a.offset - 2.0 * 25.0 / 23.976).abs() < 0.1, "{a:?}");
        // Unrelated subtitles: low confidence.
        let other = dialogue(1500.0, 99);
        let a = align(&speech, &other).unwrap();
        assert!(a.confidence < MIN_CONFIDENCE, "{a:?}");
    }

    /// Real pipeline: `TRUONGFLIX_SUBSYNC_TEST="video.mkv|subs.srt" cargo test -- --ignored real_subsync --nocapture`
    #[test]
    #[ignore]
    fn real_subsync() {
        let spec = std::env::var("TRUONGFLIX_SUBSYNC_TEST").expect("set TRUONGFLIX_SUBSYNC_TEST");
        let (video, sub) = spec.split_once('|').unwrap();
        let tmp = std::env::temp_dir().join("truongflix-subsync.pcm");
        let copy = std::env::temp_dir().join(format!(
            "truongflix-subsync-test.{}",
            Path::new(sub).extension().unwrap().to_string_lossy()
        ));
        std::fs::copy(sub, &copy).unwrap();
        let t = Instant::now();
        let res = sync_inner(None, video, &copy, &tmp).unwrap();
        println!("{res:?} in {:?}", t.elapsed());
        let _ = std::fs::remove_file(backup_path(&copy));
    }
}
