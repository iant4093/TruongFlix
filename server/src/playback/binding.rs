//! Binding between an existing video and a replacement rendition or receiver.
//! Both registries perform this check under lock immediately before registration.
use super::*;
use crate::models::MediaType;

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct VideoBinding {
    pub profile: i64,
    pub kind: MediaType,
    pub id: i64,
    pub version: String,
    pub casting: bool,
}

impl VideoBinding {
    pub fn permits(&self, owner: (&str, &Path), next: &Self, target: (&str, &Path)) -> bool {
        !self.casting
            && !owner.0.is_empty()
            && !owner.1.as_os_str().is_empty()
            && owner == target
            && self.profile > 0
            && self.profile == next.profile
            && self.kind == next.kind
            && self.id > 0
            && self.id == next.id
            && !self.version.is_empty()
            && self.version == next.version
    }
}

impl Session {
    pub(super) fn binding(&self) -> VideoBinding {
        VideoBinding {
            profile: id(&self.profile["id"]),
            kind: if self.file["type"] == "movie" {
                MediaType::Movie
            } else {
                MediaType::Episode
            },
            id: id(&self.file["id"]),
            version: format!(
                "{}:{}",
                text(&self.file["fingerprint"]),
                text(&self.source["fingerprint"])
            ),
            casting: self.cast_parent.is_some(),
        }
    }
    pub(super) fn origin(&self) -> (&str, &Path) {
        (&self.session, Path::new(text(&self.source["full"])))
    }
}

pub(crate) fn validate_pair(body: &Value) -> Result<()> {
    let Some(token) = body.get("pairedToken") else {
        return require(body["casting"] != true, 403, CHANGED);
    };
    require(
        token.as_str().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        }) && body["prevToken"].is_null()
            && matches!(body["type"].as_str(), Some("movie" | "episode"))
            && id(&body["id"]) > 0,
        403,
        CHANGED,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_same_active_file_can_be_replaced_or_cast() {
        let current = VideoBinding {
            profile: 2,
            kind: MediaType::Episode,
            id: 5,
            version: "file1".into(),
            casting: false,
        };
        let origin = ("session", Path::new("source"));
        let next = VideoBinding {
            casting: true,
            ..current.clone()
        };
        assert!(current.permits(origin, &current, origin));
        assert!(current.permits(origin, &next, origin));
        assert!(!next.permits(origin, &current, origin));
        assert!(!current.permits(origin, &next, ("other", origin.1)));
        assert!(!current.permits(origin, &next, (origin.0, Path::new("other"))));
        for changed in [
            VideoBinding {
                profile: 3,
                ..next.clone()
            },
            VideoBinding {
                kind: MediaType::Movie,
                ..next.clone()
            },
            VideoBinding {
                id: 6,
                ..next.clone()
            },
            VideoBinding {
                version: "file2".into(),
                ..next.clone()
            },
        ] {
            assert!(!current.permits(origin, &changed, origin));
        }
    }
}
