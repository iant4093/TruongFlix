use super::*;
use serde_json::json;
use std::collections::HashMap;
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;

#[test]
fn native_handoff_allows_only_a_token_and_known_text_tracks() {
    let mut data = serde_json::json!({"token":"f".repeat(40),"request":"4".repeat(32),"title":"Example","subtitle":null,
            "start":3.5,"speed":1,"aid":1,"sid":0,"next":null,"skip":true,"segments":[],"sidecars":["sub-1.srt"],"path":"file:///etc/passwd"});
    let movie = decode(&data.to_string()).unwrap();
    assert_eq!(movie.path, "");
    assert!(serde_json::to_value(movie).unwrap().get("token").is_none());
    let style = serde_json::json!({"size":"large","background":"solid"});
    data["subStyle"] = style.clone();
    data["subStyle"]["font"] = serde_json::json!("/private/font");
    let movie = decode(&data.to_string()).unwrap();
    assert_eq!(serde_json::to_value(movie).unwrap()["subStyle"], style);
    for field in ["size", "background"] {
        data["subStyle"] = style.clone();
        data["subStyle"][field] = serde_json::json!("invalid");
        assert!(decode(&data.to_string()).is_none());
    }
    data["subStyle"] = style;
    for name in [
        "../../host",
        "sub-1.exe",
        "sub-0.srt?a",
        "https://site",
        "sub-.ass",
    ] {
        data["sidecars"] = serde_json::json!([name]);
        assert!(decode(&data.to_string()).is_none());
    }
    data["sidecars"] = serde_json::json!([]);
    data["token"] = serde_json::json!("../".repeat(12));
    assert!(decode(&data.to_string()).is_none());
}

pub(super) fn grant() -> Grant {
    let home = Url::parse("http://127.0.0.1:12345/").unwrap();
    let origin = home.join(&format!("stream/{}/", "a".repeat(32))).unwrap();
    Grant {
        viewer: Viewer::default(),
        home,
        port: 9876,
        client: client().unwrap(),
        request: "1".repeat(32),
        tools: Some(Tools::default()),
        active: Source::new(9876, origin, vec!["sub-2.srt".into()], None),
    }
}

#[test]
fn mini_can_resume_paused_with_an_elapsed_timer_but_not_arbitrary_options() {
    let mut data = json!({
        "token":"f".repeat(40),"request":"4".repeat(32),"title":"Example","speed":1,"start":3.5,
        "sid":0,"skip":false,"segments":[],"sidecars":[], "paused":true, "delay":-1.5,
        "sleep":{"mode":"minutes","minutes":30,"endsAt":10}
    });
    let result = serde_json::to_value(decode(&data.to_string()).unwrap()).unwrap();
    assert_eq!(result["paused"], true);
    assert_eq!(result["delay"], -1.5);
    assert_eq!(result["sleep"], data["sleep"]);
    data["sleep"] = json!({"mode":"episode"});
    assert!(decode(&data.to_string()).is_some());
    for (field, invalid) in [
        ("paused", json!("true")),
        ("delay", json!(40)),
        ("sleep", json!({"mode":"minutes","minutes":2,"endsAt":3})),
        (
            "sleep",
            json!({"mode":"minutes","minutes":15,"endsAt":u64::MAX}),
        ),
        ("sleep", json!({"mode":"episode","path":"/private"})),
    ] {
        let mut bad = data.clone();
        bad[field] = invalid;
        assert!(decode(&bad.to_string()).is_none());
    }
}

#[test]
fn native_metadata_distinguishes_an_initial_vod_from_a_regular_file() {
    let mut data = json!({
        "token":"f".repeat(40),"request":"4".repeat(32),"title":"Example","speed":1,"start":3.5,
        "sid":0,"skip":false,"segments":[],"sidecars":[]});
    let legacy = decode(&data.to_string()).unwrap();
    assert!(!legacy.tools && !legacy.hls && legacy.media_id.is_none());
    data["hls"] = json!(true);
    assert!(decode(&data.to_string()).is_none());
    data["tools"] = json!(true);
    data["mediaId"] = json!(5);
    assert!(decode(&data.to_string()).is_none());
    data["mediaType"] = json!("episode");
    data["partyFrom"] = json!("a".repeat(32));
    let movie = serde_json::to_value(decode(&data.to_string()).unwrap()).unwrap();
    for key in ["hls", "tools", "mediaId", "mediaType", "partyFrom"] {
        assert_eq!(movie[key], data[key]);
    }
    for (field, bad) in [
        ("mediaId", json!(0)),
        ("mediaId", json!(-1)),
        ("mediaId", json!(9_007_199_254_740_992_u64)),
        ("mediaType", json!("music")),
        ("mediaType", json!("../")),
        ("partyFrom", json!("a".repeat(31))),
        ("partyFrom", data["request"].clone()),
        ("sidecars", json!(["sub-12.srt"])),
    ] {
        let mut input = data.clone();
        input[field] = bad;
        assert!(decode(&input.to_string()).is_none(), "accepted {field}");
    }
}

type Files = HashMap<String, Vec<u8>>;

/// Simulate only the two local HTTP hops. No sign-in or media library is required.
pub(super) async fn listen(files: Option<Files>) -> Url {
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let files = files.map(Arc::new);
    tokio::spawn(async move {
        while let Ok((mut conn, _)) = socket.accept().await {
            let files = files.clone();
            tokio::spawn(async move {
                let mut input = vec![];
                while input.len() < 8192 && !input.ends_with(b"\r\n\r\n") {
                    let Ok(ch) = conn.read_u8().await else { return };
                    input.push(ch);
                }
                let request = String::from_utf8(input).unwrap();
                let mut words = request.split_whitespace();
                let head = words.next() == Some("HEAD");
                let path = words.next().unwrap();
                let range = request.lines().find_map(|l| {
                    let (key, value) = l.split_once(':')?;
                    key.eq_ignore_ascii_case("range").then_some(value.trim())
                });
                let Some(files) = files else {
                    if let Some(path) = path.strip_prefix("/_play/") {
                        let _ = serve(&mut conn, path, head, range).await;
                    }
                    return;
                };
                let name = path.rsplit('/').next().unwrap();
                if name == "redirect" || path.starts_with("/redirect/") {
                    let _ = conn.write_all(b"HTTP/1.1 302 Found\r\nLocation: /index.m3u8\r\nContent-Length: 0\r\n\r\n").await;
                    return;
                }
                let Some(body) = files.get(name) else {
                    let _ = conn
                        .write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
                        .await;
                    return;
                };
                let size = body.len();
                let (status, body) = if let Some(bytes) = range
                    .and_then(|r| r.strip_prefix("bytes="))
                    .and_then(|r| r.split_once('-'))
                {
                    let start = bytes.0.parse().unwrap_or(0usize);
                    let end = bytes.1.parse().unwrap_or(size - 1).min(size - 1);
                    if start > end {
                        return;
                    }
                    (
                        format!("206 Partial Content\r\nContent-Range: bytes {start}-{end}/{size}"),
                        &body[start..=end],
                    )
                } else {
                    ("200 OK".into(), body.as_slice())
                };
                let headers=format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",body.len());
                let _ = conn.write_all(headers.as_bytes()).await;
                if !head {
                    let _ = conn.write_all(body).await;
                }
            });
        }
    });
    Url::parse(&format!("http://{addr}/")).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the bundled libmpv and FFmpeg with H.264"]
async fn real_mpv_seeks_on_paused_proxy_vod_and_returns_to_direct_with_sidecars() {
    use crate::{
        media::Core,
        player::{connected, mpv},
    };
    let video = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../.github/scripts/fixtures/client.mp4");
    let tmp = tempfile::tempdir().unwrap();
    // The original has two silent audio tracks and an embedded subtitle.
    // The converted stream carries just one audio track and no subtitles.
    let original = tmp.path().join("original.mkv");
    std::fs::write(
        tmp.path().join("one.srt"),
        "1\n00:00:00,000 --> 00:00:24,000\nOne\n",
    )
    .unwrap();
    assert!(std::process::Command::new("ffmpeg")
        .current_dir(tmp.path())
        .args(["-loglevel", "error", "-i"])
        .arg(video)
        .args([
            "-f",
            "lavfi",
            "-i",
            "anullsrc=d=28",
            "-i",
            "one.srt",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "1:a",
            "-map",
            "2:s",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-c:s",
            "srt",
            "-metadata:s:a:0",
            "language=eng",
            "-metadata:s:a:1",
            "language=fra",
        ])
        .arg(&original)
        .status()
        .unwrap()
        .success());
    let status = std::process::Command::new("ffmpeg")
        .current_dir(tmp.path())
        .args(["-loglevel", "error", "-i"])
        .arg(&original)
        .args([
            "-map",
            "0:v",
            "-map",
            "0:a:1",
            "-c:a",
            "aac",
            "-c:v",
            "libx264",
            "-bf",
            "0",
            "-force_key_frames",
            "expr:gte(t,n_forced*4)",
            "-f",
            "hls",
            "-hls_time",
            "4",
            "-hls_playlist_type",
            "vod",
            "-hls_segment_filename",
            "seg%d.ts",
            "index.m3u8",
        ])
        .status()
        .unwrap();
    assert!(status.success());
    let mut files: Files = std::fs::read_dir(tmp.path())
        .unwrap()
        .map(|x| {
            let f = x.unwrap();
            (
                f.file_name().into_string().unwrap(),
                std::fs::read(f.path()).unwrap(),
            )
        })
        .collect();
    files.insert("file".into(), std::fs::read(original).unwrap());
    files.insert(
        "sub-1.srt".into(),
        b"1\n00:00:00,000 --> 00:00:25,000\nCaption\n".to_vec(),
    );
    let home = listen(Some(files)).await;
    let port = listen(None).await.port().unwrap();
    let core = Core::new(&[
        ("vo", "null"),
        ("ao", "null"),
        ("pause", "yes"),
        ("keep-open", "yes"),
    ])
    .unwrap();
    for (hls, aid, sid) in [(false, "1", "no"), (true, "auto", "no"), (false, "2", "1")] {
        let mut grant = grant();
        let origin = home.join("stream/valid/").unwrap();
        let (vod, files) = if hls {
            (
                Some(proxy::manifest(&grant.client, &origin).await.unwrap()),
                vec![],
            )
        } else {
            (None, vec!["sub-1.srt".into()])
        };
        grant.active = Source::new(port, origin, files, vod);
        let path = grant.active.path();
        let sub = grant.active.tracks().pop();
        *GRANT.lock().unwrap() = Some(grant);
        assert!(player_source(&path, Some("/tmp/private")).is_err());
        assert!(player_source(&(path.clone() + "?file"), None).is_err());
        let native = player_source(&path, sub.as_deref()).unwrap();
        connected::configure(core.api, core.h, native).unwrap();
        let pause = connected::initial_pause(native, &[("pause".into(), "yes".into())]);
        core.api.set_property(core.h, "pause", pause).unwrap();
        core.api.set_property(core.h, "start", "19").unwrap();
        let tracks = [("aid".into(), aid.into()), ("sid".into(), sid.into())];
        connected::load_file(core.api, core.h, &path, &tracks).unwrap();
        assert!(
            core.wait_for(&[mpv::EVENT_PLAYBACK_RESTART], Duration::from_secs(12))
                .is_some(),
            "first frame for HLS={hls}"
        );
        assert_eq!(core.get("path").as_deref(), Some(path.as_str()));
        assert_eq!(core.get("pause").as_deref(), Some("yes"));
        assert_eq!(
            core.get("aid").as_deref(),
            Some(if hls { "1" } else { aid })
        );
        assert_eq!(core.get("sid").as_deref(), Some(sid));
        if aid == "2" {
            assert_eq!(
                core.get("current-tracks/audio/lang").as_deref(),
                Some("fra")
            );
        }
        let position = || core.get("time-pos").unwrap().parse::<f64>().unwrap();
        assert!(
            (position() - 19.).abs() < 0.5,
            "resume was {} for HLS={hls}",
            position()
        );
        if let Some(sub) = sub {
            core.api
                .command(core.h, &["sub-add", &sub, "select"])
                .unwrap();
            assert_eq!(core.get("track-list/4/type").as_deref(), Some("sub"));
            assert_eq!(
                core.get("track-list/4/external-filename").as_deref(),
                Some(sub.as_str())
            );
        }
        core.api
            .command(core.h, &["seek", "4", "absolute+exact"])
            .unwrap();
        assert!(core
            .wait_for(&[mpv::EVENT_PLAYBACK_RESTART], Duration::from_secs(12))
            .is_some());
        assert!(
            (position() - 4.).abs() < 0.5,
            "seek was {} for HLS={hls}",
            position()
        );
        assert_eq!(core.get("pause").as_deref(), Some("yes"));
        end(&"1".repeat(32));
        assert!(player_source(&path, None).is_err());
    }
}
