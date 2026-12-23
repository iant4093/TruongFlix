//! A direct remote file and its captions are media, never playlists. Only
//! a previously validated VOD manifest may refer to other resources, and
//! its segments are rewritten and served by our own loopback listener.
use super::mpv;
use crate::server_client::native::NativeSource;

pub(super) fn is_proxy(path: &str) -> bool {
    path.starts_with("http://127.0.0.1:") && path.contains("/_play/")
}

/// Apply pause exactly once before loadfile. A temporarily unpaused core
/// can emit sound before a paused quality change displays its first frame.
pub(crate) fn initial_pause(
    source: Option<NativeSource>,
    options: &[(String, String)],
) -> &'static str {
    if source.is_some()
        && options
            .iter()
            .rev()
            .find(|(name, value)| name == "pause" && super::yes_no(value))
            .is_some_and(|(_, value)| value == "yes")
    {
        "yes"
    } else {
        "no"
    }
}

pub(super) fn first_frame(api: &mpv::Api, h: *mut mpv::Handle, state: &mut super::PlayerState) {
    let seconds = |name| {
        api.get_property(h, name)
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.)
    };
    if let Some(value) = seconds("time-pos") {
        state.time = value;
    }
    if let Some(value) = seconds("duration") {
        state.duration = value;
    }
    if let Some(value) = api.get_property(h, "pause") {
        state.paused = value == "yes";
    }
}

pub(crate) fn configure(
    api: &mpv::Api,
    handle: *mut mpv::Handle,
    source: Option<NativeSource>,
) -> Result<(), String> {
    let hls = source == Some(NativeSource::Vod);
    let remote = source.is_some();
    for (option, value) in [
        ("autoload-files", if remote { "no" } else { "yes" }),
        ("sub-auto", if remote { "no" } else { "fuzzy" }),
        (
            "access-references",
            if source == Some(NativeSource::File) {
                "no"
            } else {
                "yes"
            },
        ),
        // Our generated .m3u8 identifies itself to libavformat. Forcing
        // demuxer-lavf-format breaks the next file on mpv 0.37, which
        // interprets clearing the property as an empty format name.
        ("demuxer", if hls { "+lavf" } else { "" }),
        (
            "demuxer-lavf-o",
            if hls {
                "protocol_whitelist=[http,tcp]"
            } else {
                ""
            },
        ),
    ] {
        api.set_property(handle, option, value)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::Core;

    #[test]
    fn a_paused_remote_stream_stays_paused_during_replacement() {
        let mut options = vec![
            ("pause".into(), "yes".into()),
            ("pause".into(), "invalid".into()),
        ];
        assert_eq!(initial_pause(None, &options), "no");
        for source in [NativeSource::File, NativeSource::Vod] {
            assert_eq!(initial_pause(Some(source), &[]), "no");
            assert_eq!(initial_pause(Some(source), &options), "yes");
        }
        options.push(("pause".into(), "no".into()));
        assert_eq!(initial_pause(Some(NativeSource::Vod), &options), "no");
    }

    #[test]
    #[ignore = "requires the bundled libmpv"]
    fn real_mpv_reuses_one_core_for_vod_direct_and_local_playback() {
        let core = Core::new(&[("vo", "null"), ("ao", "null")]).unwrap();
        for source in [Some(NativeSource::Vod), Some(NativeSource::File), None] {
            configure(core.api, core.h, source).unwrap();
            assert_eq!(
                core.get("options/access-references").as_deref(),
                Some(if source == Some(NativeSource::File) {
                    "no"
                } else {
                    "yes"
                })
            );
            assert_eq!(
                core.get("options/autoload-files").as_deref(),
                Some(if source.is_some() { "no" } else { "yes" })
            );
            assert_eq!(
                core.get("options/demuxer").as_deref(),
                Some(if source == Some(NativeSource::Vod) {
                    "+lavf"
                } else {
                    ""
                })
            );
        }
    }
}
