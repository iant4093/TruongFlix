//! Compare episode openings on desktop and in the standalone server's audio worker.

pub const SAMPLE_RATE: usize = 5512;
const FRAME: usize = 2048;
const HOP: usize = 256;
pub const FPS: f64 = SAMPLE_RATE as f64 / HOP as f64; // ≈ 21.5 fingerprints per second
const BANDS: usize = 33;
const MAX_BIT_ERRORS: u32 = 10;
/// Frames too quiet to fingerprint (silence would "match" across any two episodes).
const SILENT: u32 = u32::MAX;
const MIN_INTRO_S: f64 = 15.0;
const MAX_INTRO_S: f64 = 150.0;

pub(crate) fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * std::f32::consts::PI / len as f32;
        let (wr, wi) = (ang.cos(), ang.sin());
        for start in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1.0f32, 0.0f32);
            for k in 0..len / 2 {
                let (a, b) = (start + k, start + k + len / 2);
                let tr = re[b] * cr - im[b] * ci;
                let ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                let ncr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = ncr;
            }
        }
        len <<= 1;
    }
}

/// 32-bit sub-fingerprint per hop from energy differences across 33 log-spaced bands (300–2000 Hz).
pub fn fingerprint(samples: &[i16]) -> Vec<u32> {
    if samples.len() < FRAME * 2 {
        return Vec::new();
    }
    let edges: Vec<usize> = (0..=BANDS)
        .map(|b| {
            let f = 300.0 * (2000.0f64 / 300.0).powf(b as f64 / BANDS as f64);
            (f * FRAME as f64 / SAMPLE_RATE as f64).round() as usize
        })
        .collect();
    let window: Vec<f32> = (0..FRAME)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (FRAME - 1) as f32).cos())
        .collect();
    let (mut re, mut im) = (vec![0f32; FRAME], vec![0f32; FRAME]);
    let mut prev: Option<[f32; BANDS]> = None;
    let mut out = Vec::with_capacity(samples.len() / HOP);
    let mut pos = 0;
    while pos + FRAME <= samples.len() {
        let mut energy_total = 0.0f32;
        for i in 0..FRAME {
            let x = samples[pos + i] as f32 / 32768.0;
            energy_total += x * x;
            re[i] = x * window[i];
            im[i] = 0.0;
        }
        fft(&mut re, &mut im);
        let mut bands = [0f32; BANDS];
        for (b, band) in bands.iter_mut().enumerate() {
            *band = (edges[b]..edges[b + 1].max(edges[b] + 1))
                .map(|k| re[k] * re[k] + im[k] * im[k])
                .sum::<f32>();
        }
        let rms = (energy_total / FRAME as f32).sqrt();
        let fp = match prev {
            Some(p) if rms > 0.003 => {
                let mut bits = 0u32;
                for m in 0..BANDS - 1 {
                    if (bands[m] - bands[m + 1]) - (p[m] - p[m + 1]) > 0.0 {
                        bits |= 1 << m;
                    }
                }
                bits
            }
            _ => SILENT,
        };
        if prev.is_some() {
            out.push(fp);
        }
        prev = Some(bands);
        pos += HOP;
    }
    out
}

/// Keep the span with the most matches above a baseline rate (cost / reward).
/// A cluster of chance hits in a recap must pay for the gap to the opening.
/// Short dropouts within a sustained match can still be bridged.
fn matching_span(hits: &[isize], reward: i64, cost: i64) -> &[isize] {
    let mut best = 0..0;
    let (mut first, mut best_score) = (0, 0);
    for (i, &end) in hits.iter().enumerate() {
        // Discard a prefix as soon as reaching this hit would cost more than it earned.
        if reward * ((i - first) as i64) < cost * ((end - hits[first]) as i64) {
            first = i;
        }
        let score = reward * (i - first + 1) as i64 - cost * (end - hits[first] + 1) as i64;
        if score > best_score {
            best_score = score;
            best = first..i + 1;
        }
    }
    &hits[best]
}

/// Locate noisy openings at 30% density, then refine the edges at two thirds
/// of the measured match rate. Clear themes warrant tighter edges.
fn trim_run(hits: &[isize]) -> Option<(isize, isize, isize)> {
    let span = matching_span(hits, 10, 3);
    let len = span.last()? - span.first()? + 1;
    let edges = matching_span(span, 3 * len as i64, 2 * span.len() as i64);
    Some((*edges.first()?, *edges.last()?, edges.len() as isize))
}

/// A stretch of audio two episodes share: (a_start, a_end, b_start, b_end) seconds.
pub type Shared = (f64, f64, f64, f64);

/// How many shared stretches are kept per pair of episodes.
const MAX_SHARED: usize = 4;

/// Longest stretch of audio shared by two fingerprints.
#[cfg(test)]
pub fn shared_segment(a: &[u32], b: &[u32]) -> Option<Shared> {
    shared_segments(a, b).into_iter().next()
}

/// Stretches of audio shared by two fingerprints, longest first, none overlapping another in
/// either episode. Besides the intro, two episodes can share a recap's clips.
pub fn shared_segments(a: &[u32], b: &[u32]) -> Vec<Shared> {
    let gap_allowed = (FPS * 1.5) as isize;
    let min_len = (FPS * MIN_INTRO_S) as isize;
    let max_len = (FPS * MAX_INTRO_S) as isize;
    let (na, nb) = (a.len() as isize, b.len() as isize);
    let mut runs: Vec<(isize, isize, isize)> = Vec::new(); // (start_a, end_a, shift)
    for shift in -(nb - 1)..na {
        let (lo, hi) = (shift.max(0), na.min(nb + shift));
        if hi - lo < min_len {
            continue;
        }
        let hits: Vec<isize> = (lo..hi)
            .filter(|&i| {
                let (x, y) = (a[i as usize], b[(i - shift) as usize]);
                x != SILENT && y != SILENT && (x ^ y).count_ones() <= MAX_BIT_ERRORS
            })
            .collect();
        if (hits.len() as isize) < min_len * 4 / 10 {
            continue; // can't possibly contain a long-enough dense run
        }
        // Split into runs at gaps, then evaluate each.
        let mut start = 0;
        for k in 1..=hits.len() {
            if k == hits.len() || hits[k] - hits[k - 1] > gap_allowed {
                if let Some((s, e, n)) = trim_run(&hits[start..k]) {
                    let len = e - s + 1;
                    if len >= min_len && len <= max_len && n * 10 >= len * 4 {
                        runs.push((s, e, shift));
                    }
                }
                start = k;
            }
        }
    }
    // Longest first (the earliest shift wins a tie); a near-miss shift of a stretch already taken
    // overlaps it and is dropped.
    runs.sort_by_key(|&(s, e, _)| std::cmp::Reverse(e - s));
    let mut picked: Vec<(isize, isize, isize)> = Vec::new();
    for (s, e, shift) in runs {
        if picked.len() == MAX_SHARED {
            break;
        }
        let apart = |&(ps, pe, pshift): &(isize, isize, isize)| {
            (e < ps || s > pe) && (e - shift < ps - pshift || s - shift > pe - pshift)
        };
        if picked.iter().all(apart) {
            picked.push((s, e, shift));
        }
    }
    let t = |f: isize| f as f64 / FPS;
    picked
        .into_iter()
        .map(|(s, e, shift)| (t(s), t(e + 1), t(s - shift), t(e + 1 - shift)))
        .collect()
}

/// A stretch one episode shares with another: its range here and the matching range there.
struct Match {
    pair: usize,
    here: [f64; 2],
    other: usize,
    there: [f64; 2],
}

fn overlaps(x: [f64; 2], y: [f64; 2]) -> bool {
    let common = x[1].min(y[1]) - x[0].max(y[0]);
    common > 0.5 * (x[1] - x[0]).min(y[1] - y[0])
}

/// Each episode's intro from the stretches it shares with its neighbours (`shared[i]` is between
/// episode i and i + 1). The intro repeats in every episode, while a recap's clips turn up in one
/// or two, and a recap can run for any length before the intro. So a stretch is scored by how many
/// pairs share it, here and in the episode it matched, and only then by length.
pub fn pick_intros(shared: &[Vec<Shared>], episodes: usize) -> Vec<Option<[f64; 2]>> {
    let mut found: Vec<Vec<Match>> = (0..episodes).map(|_| Vec::new()).collect();
    for (pair, list) in shared.iter().enumerate().take(episodes.saturating_sub(1)) {
        for &(a0, a1, b0, b1) in list {
            found[pair].push(Match {
                pair,
                here: [a0, a1],
                other: pair + 1,
                there: [b0, b1],
            });
            found[pair + 1].push(Match {
                pair,
                here: [b0, b1],
                other: pair,
                there: [a0, a1],
            });
        }
    }
    let support = |ep: usize, range: [f64; 2]| {
        let mut pairs: Vec<usize> = found[ep]
            .iter()
            .filter(|m| overlaps(m.here, range))
            .map(|m| m.pair)
            .collect();
        pairs.dedup();
        pairs.len()
    };
    let len = |r: [f64; 2]| r[1] - r[0];
    (0..episodes)
        .map(|ep| {
            let mut best: Option<(usize, [f64; 2])> = None;
            for m in &found[ep] {
                let score = support(ep, m.here) + support(m.other, m.there);
                if best.is_none_or(|(bs, br)| score > bs || (score == bs && len(m.here) > len(br)))
                {
                    best = Some((score, m.here));
                }
            }
            best.map(|(_, r)| r)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_bursts_in_the_recap_and_credits_do_not_extend_the_intro() {
        // Each burst would pass the old local density check. No gap is
        // long enough to split this into separate runs.
        let mut hits: Vec<_> = (24..36).collect();
        hits.extend([56, 77, 90]);
        hits.extend(101..711);
        hits.extend([723, 744, 765]);
        hits.extend(778..790);
        assert_eq!(trim_run(&hits), Some((101, 710, 610)));
    }

    #[test]
    fn a_clear_theme_starts_after_a_partially_matching_recap() {
        let mut hits: Vec<_> = (0..100).step_by(2).collect();
        hits.extend(100..700);
        assert_eq!(trim_run(&hits), Some((100, 699, 600)));
    }

    #[test]
    fn a_dropout_in_a_noisy_opening_preserves_both_halves() {
        // Alternate frames match, apart from a second of different audio.
        let hits: Vec<_> = (0..640)
            .step_by(2)
            .filter(|i| !(300..322).contains(i))
            .collect();
        assert_eq!(trim_run(&hits), Some((0, 638, 309)));
    }
}
