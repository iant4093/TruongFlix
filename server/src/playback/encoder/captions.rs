//! FFmpeg burns every gap into the video, including the 24 ms clear packets
//! between ordinary MP4 captions. Bridge those gaps in the private encode job.
use crate::playback::{process, subtitles::MAX_BYTES};
use chrono::NaiveTime;
use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
    process::Command,
    time::Duration,
};

fn time(stamp: &[u8]) -> Option<i64> {
    let t = NaiveTime::parse_from_str(std::str::from_utf8(stamp).ok()?, "%H:%M:%S,%3f").ok()?;
    Some((t - NaiveTime::MIN).num_milliseconds())
}

fn bridge_gaps(srt: &mut [u8]) -> bool {
    let bom = if srt.starts_with(b"\xef\xbb\xbf") {
        3
    } else {
        0
    };
    let mut previous: Option<(&mut [u8], i64)> = None;
    let mut header = true;
    let mut changed = false;
    for line in srt[bom..].split_mut(|&b| b == b'\n') {
        let len = line.len() - usize::from(line.last() == Some(&b'\r'));
        let line = &mut line[..len];
        if line.is_empty() {
            header = true;
            continue;
        }
        // Don't mistake a timestamp in the dialogue for a new cue.
        if !header || line.iter().all(u8::is_ascii_digit) {
            continue;
        }
        header = false;
        // Only standard SRT ranges. Leave positioned cues, short effects,
        // intentional overlaps, and longer pauses alone.
        if len != 29 || &line[12..17] != b" --> " {
            previous = None;
            continue;
        }
        let (left, end) = line.split_at_mut(17);
        let start = &left[..12];
        let Some((from, to)) = time(start).zip(time(end)) else {
            previous = None;
            continue;
        };
        if to - from < 400 {
            previous = None;
            continue;
        }
        if let Some((stamp, until)) = previous {
            if (1..=40).contains(&(from - until)) {
                stamp.copy_from_slice(start);
                changed = true;
            }
        }
        previous = Some((end, to));
    }
    changed
}

/// A missing converter, unsupported format or slow source must still use
/// the original playback path. Never write through an alias to the library.
pub(super) fn playback_copy(
    file: &Path,
    dir: &Path,
    track: Option<u64>,
    codec: &str,
) -> Option<&'static str> {
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    let mut srt = match track {
        Some(index) if codec == "mov_text" && matches!(ext.as_str(), "mp4" | "m4v" | "mov") => {
            // Skip audio/video samples in the MP4 index. Preserve the original
            // time origin, including when resuming playback well into a film.
            process::capture(
                Command::new("ffmpeg")
                    .args([
                        "-nostdin",
                        "-v",
                        "error",
                        "-protocol_whitelist",
                        "file,crypto,data",
                    ])
                    .args(["-copyts", "-discard:v", "all", "-discard:a", "all", "-i"])
                    .arg(file)
                    .arg("-map")
                    .arg(format!("0:s:{index}"))
                    .args(["-c:s", "srt", "-f", "srt", "pipe:1"]),
                Duration::from_secs(4),
                MAX_BYTES as usize,
            )
            .ok()?
        }
        None if ext == "srt" => {
            let mut bytes = Vec::new();
            File::open(file)
                .ok()?
                .take(MAX_BYTES + 1)
                .read_to_end(&mut bytes)
                .ok()?;
            bytes
        }
        _ => return None,
    };
    if srt.len() as u64 > MAX_BYTES || !bridge_gaps(&mut srt) {
        return None;
    }
    let alias = "playback.srt";
    File::create_new(dir.join(alias))
        .ok()?
        .write_all(&srt)
        .ok()?;
    Some(alias)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const SAMPLE: &[u8] = include_bytes!("../../../../.github/scripts/fixtures/captions.srt");

    #[test]
    fn only_tiny_gaps_between_full_cues_are_bridged_in_the_private_copy() {
        let input = concat!(
            "\u{feff}1\r\n00:00:58,000 --> 00:00:59,976\r\nLine one\r\nLine two\r\n\r\n",
            "2\r\n00:01:00,000 --> 00:01:01,000\r\n<i>Next</i>\r\n\r\n",
            "3\r\n00:01:01,041 --> 00:01:03,000\r\nPause\r\n\r\n",
            "4\r\n00:01:02,900 --> 00:01:04,000\r\nOverlap\r\n\r\n",
            "5\r\n00:01:04,024 --> 00:01:04,300\r\nShort\r\n\r\n",
            "6\r\n00:01:04,324 --> 00:01:06,000\r\nLast\r\n"
        );
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("original.SRT");
        fs::write(&source, input).unwrap();
        let output = playback_copy(&source, temp.path(), None, "srt").unwrap();
        assert_eq!(fs::read_to_string(&source).unwrap(), input);
        assert_eq!(
            fs::read_to_string(temp.path().join(output)).unwrap(),
            input.replace("00:00:59,976", "00:01:00,000")
        );
    }

    #[test]
    fn malformed_or_styled_cues_and_existing_files_are_untouched() {
        let mut invalid = b"00:00:00,100 --> 00:00:01,000\n00:00:01,024 --> 00:00:03,000\n\n00:00:01,024 --> 00:00:03,000 X1:30\n\n00:00:02,024 --> invalid\n".to_vec();
        assert!(!bridge_gaps(&mut invalid));
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("playback.srt");
        fs::write(&file, SAMPLE).unwrap();
        assert!(playback_copy(&file, temp.path(), None, "srt").is_none());
        assert_eq!(fs::read(&file).unwrap(), SAMPLE);
    }

    #[test]
    fn mp4_burn_in_uses_the_chosen_track_and_keeps_its_starts() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        fs::write(
            dir.join("other.srt"),
            "1\n00:00:00,100 --> 00:00:06,000\nOther\n",
        )
        .unwrap();
        fs::write(dir.join("selected.srt"), SAMPLE).unwrap();
        let result = process::capture(
            Command::new("ffmpeg").current_dir(dir).args([
                "-nostdin",
                "-v",
                "error",
                "-i",
                "other.srt",
                "-i",
                "selected.srt",
                "-map",
                "0:s",
                "-map",
                "1:s",
                "-c:s",
                "mov_text",
                "test.mp4",
            ]),
            Duration::from_secs(10),
            4096,
        );
        if result
            .as_ref()
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            return; // CI installs FFmpeg, some local Rust toolchains don't.
        }
        result.unwrap();
        let source = dir.join("test.mp4");
        assert!(playback_copy(&source, dir, Some(0), "mov_text").is_none());
        let alias = playback_copy(&source, dir, Some(1), "mov_text").unwrap();
        let mut expected = SAMPLE.to_vec();
        assert!(bridge_gaps(&mut expected));
        let actual = fs::read_to_string(dir.join(alias)).unwrap();
        // FFmpeg versions may emit different line endings and font markup.
        fn ranges(srt: &str) -> Vec<&str> {
            srt.lines().filter(|s| s.contains(" --> ")).collect()
        }
        assert!(actual.contains("Single caption.") && actual.contains("Second on two lines."));
        assert_eq!(
            ranges(&actual),
            ranges(std::str::from_utf8(&expected).unwrap())
        );
    }
}
