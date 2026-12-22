//! Small, dependency-free WebAssembly interface to the same analysis used by the desktop player.
#[path = "../src-tauri/src/intro.rs"]
mod intro;

use std::cell::RefCell;

#[derive(Default)]
struct Season {
    pcm: Vec<i16>,
    previous: Option<Vec<u32>>,
    shared: Vec<Vec<intro::Shared>>,
    ranges: Vec<[f64; 2]>,
}

thread_local! {
    static SEASON: RefCell<Season> = RefCell::default();
}

#[no_mangle]
pub fn rate() -> usize {
    intro::SAMPLE_RATE
}

// The worker fills this slice and calls add_episode before requesting another.
// Only the last fingerprint and short matching ranges survive each episode.
#[no_mangle]
pub fn samples(length: usize) -> *mut i16 {
    assert!(length <= rate() * 600);
    SEASON.with_borrow_mut(|s| {
        s.pcm.resize(length, 0);
        s.pcm.as_mut_ptr()
    })
}

#[no_mangle]
pub fn add_episode() {
    SEASON.with_borrow_mut(|s| {
        let fp = intro::fingerprint(&s.pcm);
        if let Some(last) = s.previous.replace(fp) {
            s.shared
                .push(intro::shared_segments(&last, s.previous.as_ref().unwrap()));
        }
    });
}

#[no_mangle]
pub fn finish(episodes: usize) -> *const [f64; 2] {
    SEASON.with_borrow_mut(|s| {
        assert_eq!(episodes, s.shared.len() + 1);
        s.ranges = intro::pick_intros(&s.shared, episodes)
            .into_iter()
            .map(Option::unwrap_or_default)
            .collect();
        s.previous = None;
        s.shared.clear();
        s.ranges.as_ptr()
    })
}
