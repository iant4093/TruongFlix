//! The next playable episode is not necessarily the next file on disk.
//! These decisions use only the episode numbers, guide and availability.
//! Each host retains responsibility for access, file choice and acquisition.
use crate::{catalog::list, id, json, Value};
use chrono::{Local, NaiveDate, TimeZone};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(crate) struct Slot {
    pub season: i64,
    pub episode: i64,
}

impl Slot {
    pub fn of(file: &Value) -> Self {
        Self {
            season: id(&file["season"]),
            episode: id(&file["episode"]),
        }
    }

    pub fn covered_by(self, file: &Value) -> bool {
        self.season == id(&file["season"])
            && (self.episode == id(&file["episode"])
                || list(&file["combined"])
                    .iter()
                    .any(|n| self.episode == id(n)))
    }

    pub fn after(file: &Value) -> Self {
        let mut slot = Self::of(file);
        if !slot.regular() {
            return slot;
        }
        // A combined file covers contiguous episodes. Do not skip an
        // unlisted episode just because a file name has another number.
        for n in list(&file["combined"]) {
            if slot.episode.checked_add(1) == Some(id(n)) {
                slot.episode = id(n);
            }
        }
        slot
    }

    pub fn regular(self) -> bool {
        self.season > 0 && self.episode > 0
    }

    /// Before fetching any guide, accept an immediate local successor. A
    /// metadata-backed show must confirm its season boundary in the guide.
    pub fn local(self, candidate: &Value, guided: bool) -> Option<i64> {
        let next = Self::of(candidate);
        if !self.regular() || candidate["blocked"] == true || candidate["partial"] == true {
            return None;
        }
        let same = next.season == self.season && Some(next.episode) == self.episode.checked_add(1);
        let rollover =
            !guided && Some(next.season) == self.season.checked_add(1) && next.episode == 1;
        let key = id(&candidate["id"]);
        ((same || rollover) && key > 0).then_some(key)
    }

    pub fn successor(self, guide: &Value) -> Option<Self> {
        if !self.regular() {
            return None;
        }
        let seasons = list(&guide["seasons"]);
        let count = seasons
            .iter()
            .find(|s| s["number"] == self.season)
            .map_or(0, |s| id(&s["count"]));
        if count == 0 || self.episode < count {
            return Some(Self {
                episode: self.episode.checked_add(1)?,
                ..self
            });
        }
        let season = self.season.checked_add(1)?;
        (count == self.episode && seasons.iter().any(|s| s["number"] == season))
            .then_some(Self { season, episode: 1 })
    }

    pub fn name(self) -> String {
        format!("S{} E{}", self.season, self.episode)
    }

    /// Return an explanation instead of starting an acquisition when the
    /// guide, an existing transfer or the host's permissions prevent it.
    pub fn unavailable(
        self,
        entry: &Value,
        now: i64,
        blocked: bool,
        allowed: bool,
    ) -> Option<Value> {
        let name = self.name();
        let date = entry["air_date"].as_str().unwrap_or_default();
        let at = NaiveDate::parse_from_str(date, "%Y-%m-%d")
            .ok()
            .and_then(|day| {
                if entry["airTime"].is_null() {
                    Local
                        .from_local_datetime(&day.and_hms_opt(0, 0, 0)?)
                        .earliest()
                        .map(|time| time.timestamp_millis())
                } else {
                    entry["airTime"].as_i64()
                }
            });
        let Some(at) = at else {
            return Some(json!({"message":format!("{name} · Release date unconfirmed")}));
        };
        if at > now {
            return Some(json!({"message":format!("{name} arrives {date}"),"upcoming":true}));
        }
        if blocked {
            return Some(json!({"message":format!("{name} is downloading"),"retry":true}));
        }
        (!allowed).then(|| json!({"message":format!("{name} isn’t in your library")}))
    }
}

pub fn finished(guide: &Value) -> Value {
    match guide["status"].as_str() {
        Some("Ended" | "Canceled") => json!({"message":"Series complete"}),
        _ => json!({"message":"You’re caught up"}),
    }
}

/// The desktop host already selects copies by quality and file access.
/// Only their slot, id and availability cross the boundary.
pub fn initial(input: &Value) -> Option<i64> {
    Slot::after(input).local(&input["candidate"], input["guided"] == true)
}

/// Only called by the local shell for episode preparation. This pure
/// decision never grants access to media or starts a transfer.
pub fn desktop(input: &Value) -> Value {
    let current = &input["current"];
    let guide = &input["guide"];
    if guide.is_null() {
        return json!({"nextId":initial(current)});
    }
    let Some(slot) = Slot::after(current).successor(guide) else {
        return finished(guide);
    };
    let Some(entry) = input.get("entry") else {
        return json!({"slot":{"season":slot.season,"episode":slot.episode}});
    };
    slot.unavailable(
        entry,
        input["now"].as_i64().unwrap_or_else(crate::now),
        input["blocked"] == true,
        input["allowed"] == true,
    )
    .unwrap_or_else(|| json!({"acquire":true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combined_files_own_named_episodes_but_do_not_skip_gaps() {
        let file = json!({"season":1,"episode":4,"combined":[4,5,7]});
        let owns = |season, episode| Slot { season, episode }.covered_by(&file);
        assert!(owns(1, 4) && owns(1, 5) && owns(1, 7));
        assert!(!owns(1, 6) && !owns(2, 5));
        assert_eq!(Slot::after(&file).episode, 5);
    }

    #[test]
    fn direct_successors_require_adjacency_and_ready_copies() {
        let mut input =
            json!({"season":1,"episode":2,"candidate":{"season":1,"episode":3,"id":27}});
        assert_eq!(initial(&input), Some(27));
        input["candidate"]["partial"] = json!(true);
        assert_eq!(initial(&input), None);
        input["candidate"] = json!({"season":1,"episode":4,"id":28});
        assert_eq!(initial(&input), None);
        input["combined"] = json!([2, 3]);
        assert_eq!(initial(&input), Some(28));
        input["candidate"] = json!({"season":2,"episode":1,"id":29});
        assert_eq!(initial(&input), Some(29));
        input["guided"] = json!(true);
        assert_eq!(initial(&input), None);
    }

    #[test]
    fn a_guide_must_confirm_a_season_boundary() {
        let guide = json!({"seasons":[{"number":1,"count":3},{"number":2,"count":2}]});
        let after = |season, episode| Slot { season, episode }.successor(&guide);
        assert_eq!(after(0, 1), None);
        assert_eq!(after(1, 0), None);
        assert_eq!(
            after(1, 2),
            Some(Slot {
                season: 1,
                episode: 3
            })
        );
        assert_eq!(
            after(1, 3),
            Some(Slot {
                season: 2,
                episode: 1
            })
        );
        assert_eq!(after(1, 4), None);
        assert_eq!(after(2, 2), None);
    }

    #[test]
    fn preparation_waits_for_confirmed_airtime_and_authorization() {
        let slot = Slot {
            season: 1,
            episode: 2,
        };
        assert!(slot
            .unavailable(&json!({"air_date":"2026-02-31"}), i64::MAX, false, true)
            .is_some());
        let entry = json!({"air_date":"2026-01-01","airTime":1000});
        assert_eq!(
            slot.unavailable(&entry, 999, false, true).unwrap()["upcoming"],
            true
        );
        assert_eq!(
            slot.unavailable(&entry, 1000, true, true).unwrap()["retry"],
            true
        );
        assert!(slot.unavailable(&entry, 1000, false, false).is_some());
        assert!(slot.unavailable(&entry, 1000, false, true).is_none());
    }
}
