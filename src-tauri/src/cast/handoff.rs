//! The main player chooses a previously discovered television. The hosted
//! viewer can provide only a stream grant for its own, already open title.
use super::*;
use crate::server_client::native;
use std::net::IpAddr;
use tokio::sync::watch;

static DEVICES: Mutex<Vec<CastDevice>> = Mutex::new(Vec::new());

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Media {
    title: String,
    subtitle: Option<String>,
    mime: Option<String>,
    start: f64,
    duration: f64,
}

fn lan(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V4(addr) if addr.is_private() || addr.is_link_local())
}

pub(super) fn local_endpoint(address: &str, peer: IpAddr) -> bool {
    lan(peer)
        && tauri::Url::parse(address).is_ok_and(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.host_str().and_then(|host| host.parse().ok()) == Some(peer)
                && u.username().is_empty()
                && u.password().is_none()
                && u.fragment().is_none()
                && u.port() != Some(0)
        })
}

fn valid_device(d: &CastDevice) -> bool {
    let Ok(peer) = d.host.parse::<IpAddr>() else {
        return false;
    };
    if !lan(peer) || d.port == 0 || d.id.is_empty() {
        return false;
    }
    match d.kind.as_str() {
        "chromecast" => true,
        "dlna" => {
            d.av_transport
                .as_deref()
                .is_some_and(|v| local_endpoint(v, peer))
                && d.rendering
                    .as_deref()
                    .is_none_or(|v| local_endpoint(v, peer))
        }
        _ => false,
    }
}

pub(super) fn remember(devices: &[CastDevice]) {
    *DEVICES.lock().unwrap() = devices
        .iter()
        .filter(|d| valid_device(d))
        .cloned()
        .collect();
}

pub(super) async fn start(
    app: AppHandle,
    cast_id: u32,
    request: &str,
    device_id: &str,
    media: Media,
) -> Result<(), String> {
    if !(0.0..=604800.).contains(&media.start)
        || !(0.0..=604800.).contains(&media.duration)
        || media.title.len() > 1024
        || media.subtitle.as_ref().is_some_and(|s| s.len() > 1024)
    {
        return Err("Invalid playback details.".into());
    }
    let device = DEVICES
        .lock()
        .unwrap()
        .iter()
        .find(|d| d.id == device_id)
        .cloned()
        .ok_or("Choose a TV on your local network and try again.")?;
    let (source, closed) = native::cast_source(request).ok_or("The server stream expired.")?;
    let (lease, stopped) = watch::channel(());
    let rx = replace(cast_id, Some(lease));
    let report = reporter(app, cast_id);
    let published = relay::publish(
        &device,
        source,
        closed,
        stopped,
        media.mime.as_deref(),
        media.start,
    )
    .await;
    let Ok(published) = published else {
        let _ = cast_control("stop".into(), None, Some(cast_id));
        return Err(
            "The TV stream could not be prepared. Check your network and try again.".into(),
        );
    };
    if cancelled_before_play(&rx) {
        return Ok(());
    }
    let offset = published.offset;
    let duration = media.duration;
    let sender: Reporter = std::sync::Arc::new(move |state, time, _, message| {
        report(state, time + offset, duration, message);
    });
    let item = CastMedia {
        url: published.url,
        content_type: published.mime.into(),
        title: media.title,
        subtitle: media.subtitle,
        image: None,
        start: if published.continuous {
            0.
        } else {
            media.start
        },
        duration: (duration - offset).max(0.),
    };
    launch(sender, device, item, rx);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacement_revokes_the_old_relay_and_rejects_late_controls() {
        let (first, previous) = watch::channel(());
        let a = replace(100, Some(first));
        let (next, current) = watch::channel(());
        let b = replace(101, Some(next));
        assert!(previous.has_changed().is_err());
        assert!(matches!(a.try_recv(), Ok(Command::Replaced)));
        assert!(cast_control("stop".into(), None, Some(100)).is_err());
        assert!(cast_control("play".into(), None, None).is_err());
        assert!(current.has_changed().is_ok());
        cast_control("stop".into(), None, Some(101)).unwrap();
        assert!(matches!(b.try_recv(), Ok(Command::Stop)));
        assert!(current.has_changed().is_err());
    }
    #[test]
    fn handoff_accepts_only_the_discovered_device_and_private_control_endpoints() {
        let ip = "192.168.1.8";
        let mut d = CastDevice {
            id: "tv".into(),
            kind: "dlna".into(),
            host: ip.into(),
            name: "TV".into(),
            port: 1453,
            av_transport: Some(format!("http://{ip}:234/av")),
            model: None,
            rendering: None,
        };
        assert!(valid_device(&d));
        for invalid in [
            "https://public.example/api",
            "http://192.168.1.9/other",
            "http://user:password@192.168.1.8/test",
            "file:///movie",
            "http://127.0.0.1/",
        ] {
            d.rendering = Some(invalid.into());
            assert!(!valid_device(&d));
        }
        d.kind = "chromecast".into();
        d.host = "8.8.8.8".into();
        assert!(!valid_device(&d));
        for field in ["url", "token", "path", "host", "file"] {
            let mut payload = json!({"title":"Sample","duration":120,"start":0});
            payload[field] = json!("not allowed");
            assert!(serde_json::from_value::<Media>(payload).is_err());
        }
    }
}
