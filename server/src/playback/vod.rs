//! A native player seeks by asking for a segment of a complete timeline.
//! A browser can also move its playback window with /seek. Keep both on
//! the same encoder and the same stream permissions and conversion budget.
use super::*;
use std::time::{Duration, Instant};

const SEGMENT: f64 = 4.;
const LIMIT: f64 = 604800.;

pub fn playlist(count: u32, length: f64, last: f64, desktop_names: bool) -> String {
    use std::fmt::Write;
    let target = length.max(last).ceil() as u32;
    let mut out = String::with_capacity(160 + count as usize * 32);
    let _ = writeln!(
        out,
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:{}\n#EXT-X-MEDIA-SEQUENCE:0",
        target.max(1)
    );
    for i in 0..count {
        let len = if i + 1 == count { last } else { length };
        let _ = writeln!(out, "#EXTINF:{len:.6},");
        if desktop_names {
            let _ = writeln!(out, "seg{i}.ts");
        } else {
            let _ = writeln!(out, "{i:06}.ts");
        }
    }
    out.push_str("#EXT-X-ENDLIST\n");
    out
}

struct Window {
    base: usize,
    first_retained: usize,
    last_seek: i64,
    seeks: u32,
}

pub(super) struct Vod {
    count: u32,
    tail: f64,
    window: Mutex<Window>,
}

impl Vod {
    pub(super) fn new(duration: f64) -> Result<Self> {
        require(
            duration > 0. && duration <= LIMIT,
            409,
            "Unknown video duration.",
        )?;
        // A probe may include a few milliseconds of audio beyond the last video frame.
        let count = (((duration - 0.15) / SEGMENT).ceil() as u32).max(1);
        Ok(Self {
            count,
            tail: duration - SEGMENT * (count - 1) as f64,
            window: Mutex::new(Window {
                base: 0,
                first_retained: 0,
                last_seek: 0,
                seeks: 0,
            }),
        })
    }

    pub(super) fn resource(&self, h: &Host, s: &Session, name: &str) -> Result<Resource> {
        if name == "index.m3u8" {
            return Ok(Resource::Bytes(
                playlist(self.count, SEGMENT, self.tail, false).into_bytes(),
                "application/vnd.apple.mpegurl".into(),
            ));
        }
        let index = name
            .strip_suffix(".ts")
            .filter(|n| n.len() == 6 && n.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|n| n.parse::<usize>().ok())
            .filter(|&i| i < self.count as usize)
            .ok_or_else(|| Error::status(404))?;
        let mut w = self
            .window
            .try_lock_for(Duration::from_secs(15))
            .ok_or_else(|| Error::status(503))?;
        let valid = || {
            require(
                !s.cancelled.load(Ordering::Acquire) && !h.stopped(),
                409,
                CHANGED,
            )
        };
        valid()?;
        let encoder = || {
            s.state
                .lock()
                .encoder
                .clone()
                .ok_or_else(|| Error::status(409))
        };
        let mut e = encoder()?;
        let (status, encoded) = e.status();
        let outside = index < w.first_retained
            || (index.saturating_sub(w.base) as f64 * SEGMENT > encoded + 12.);
        if outside || status == "failed" {
            let now = now();
            if now - w.last_seek >= 60_000 {
                w.seeks = 0;
                w.last_seek = now;
            }
            require(w.seeks < 45, 429, "Too many seeks.")?;
            w.seeks += 1;
            require(current(&s.source), 404, MISSING)?;
            // Reserve the slot before retiring the old encoder. No registry
            // or session lock is held while waiting for a process.
            {
                let registry = h.playback.registry.lock();
                require(registry.slots(Some(&s.token)) < 3, 429, BUSY)?;
                valid()?;
                s.state.lock().encoder.take();
            }
            e.stop();
            stream::launch(h, s, index as f64 * SEGMENT, "", valid)?;
            w.base = index;
            w.first_retained = index;
            e = encoder()?;
        }
        let relative = index - w.base;
        let file = e.dir().join(format!("{relative:06}.ts"));
        e.demand(relative);
        let started = Instant::now();
        while !file.is_file() {
            valid()?;
            require(
                e.status().0 == "converting" && started.elapsed() < Duration::from_secs(30),
                503,
                "Could not convert the selected segment.",
            )?;
            std::thread::sleep(Duration::from_millis(30));
        }
        // Keep a short rewind buffer. A longer jump starts a fresh window.
        while w.first_retained + 24 < index {
            let _ =
                std::fs::remove_file(e.dir().join(format!("{:06}.ts", w.first_retained - w.base)));
            w.first_retained += 1;
        }
        require(s.available(h), 404, MISSING)?;
        Ok(Resource::File(file))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_vod_timeline_keeps_the_fractional_tail() {
        for invalid in [0., -1., LIMIT + 1., f64::NAN] {
            assert!(Vod::new(invalid).is_err());
        }
        for (duration, count) in [(0.05, 1), (4., 1), (8.04, 2), (8.8, 3), (LIMIT, 151200)] {
            let v = Vod::new(duration).unwrap();
            assert_eq!(v.count, count);
            assert_eq!(SEGMENT * (count - 1) as f64 + v.tail, duration);
        }
        assert!(
            playlist(2, 4., 0.8, false).ends_with("#EXTINF:0.800000,\n000001.ts\n#EXT-X-ENDLIST\n")
        );
        assert!(
            playlist(2, 4., 0.8, true).ends_with("#EXTINF:0.800000,\nseg1.ts\n#EXT-X-ENDLIST\n")
        );
    }
}
