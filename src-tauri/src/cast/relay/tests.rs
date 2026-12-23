use super::*;
use tokio::sync::mpsc;

const MANIFEST:&str = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.000000,\nseg0.ts\n#EXTINF:4.000000,\nseg1.ts\n#EXTINF:1.000000,\nseg2.ts\n#EXT-X-ENDLIST\n";

async fn fixture(name: &str) -> (Url, mpsc::UnboundedReceiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = Url::parse(&format!(
        "http://{}/stream/secret/{name}",
        listener.local_addr().unwrap()
    ))
    .unwrap();
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((mut conn, _)) = listener.accept().await {
            let req = read_headers(&mut conn).await.unwrap();
            let path = req.split_whitespace().nth(1).unwrap();
            let body = match path.rsplit('/').next().unwrap() {
                "file" => "ABC",
                "index.m3u8" if req.contains("/invalid/") => {
                    "#EXTM3U\nhttp://unrelated.test/secret"
                }
                "index.m3u8" => MANIFEST,
                "seg0.ts" => "first",
                "seg1.ts" => "next",
                "seg2.ts" => "end",
                _ => panic!("unexpected asset: {path}"),
            };
            let status = if req.contains("/redirect/") {
                "302 Found\r\nLocation: /stream/secret/file"
            } else if req.to_lowercase().contains("range: bytes=0-2") {
                "206 Partial Content\r\nContent-Range: bytes 0-2/30"
            } else {
                "200 OK"
            };
            let reply=format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nSet-Cookie: secret\r\nConnection: close\r\n\r\n{body}",body.len());
            if tx.send(req).is_err() {
                break;
            }
            let _ = conn.write_all(reply.as_bytes()).await;
        }
    });
    (url, rx)
}

async fn local(
    relay: Relay,
) -> (
    String,
    watch::Sender<bool>,
    watch::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}{}", listener.local_addr().unwrap(), relay.prefix);
    let (close, closed) = watch::channel(false);
    let (stop, stopped) = watch::channel(());
    let task = tokio::spawn(relay.run_until_closed(
        listener,
        "127.0.0.1".parse().unwrap(),
        closed,
        stopped,
    ));
    (base, close, stop, task)
}

#[tokio::test]
async fn direct_relay_forwards_only_ranges_and_revokes_on_stop() {
    let (source, mut requests) = fixture("file").await;
    let (relay, _) = Relay::prepare(source, false, Some("text/html"), 0.)
        .await
        .unwrap();
    let (base, _close, stop, task) = local(relay).await;
    assert!(!base.contains("secret"));
    let http = Client::builder().no_proxy().build().unwrap();
    for suffix in ["sub-1.srt", "file?x", "seg0.ts", "index.m3u8"] {
        let response = http.get(format!("{base}{suffix}")).send().await.unwrap();
        assert_eq!(response.status(), 404);
    }
    assert!(!valid_range("bytes=1-2,3-5"));
    let play = http
        .get(format!("{base}file"))
        .header("Range", "bytes=0-2")
        .header("Authorization", "Bearer fake-auth")
        .header("Cookie", "sid=private")
        .send()
        .await
        .unwrap();
    assert_eq!(play.status(), 206);
    assert_eq!(play.headers()["content-type"], "video/mp4");
    assert_eq!(play.headers()["content-range"], "bytes 0-2/30");
    assert!(play.headers().get("set-cookie").is_none());
    assert_eq!(play.text().await.unwrap(), "ABC");
    let req = requests.recv().await.unwrap().to_lowercase();
    assert!(req.contains("/stream/secret/file") && req.contains("range: bytes=0-2"));
    assert!(!req.contains("authorization") && !req.contains("cookie"));
    drop(stop);
    timeout(Duration::from_secs(1), task)
        .await
        .unwrap()
        .unwrap();
    assert!(http.get(format!("{base}file")).send().await.is_err());
}

#[tokio::test]
async fn vod_permits_listed_segments_only_and_dlna_retains_short_final_segment() {
    let (source, mut requests) = fixture("index.m3u8").await;
    let (relay, offset) = Relay::prepare(source.clone(), false, None, 6.5)
        .await
        .unwrap();
    assert_eq!(offset, 0.);
    let (base, close, _stop, task) = local(relay).await;
    let http = Client::builder().no_proxy().build().unwrap();
    let list = http
        .get(format!("{base}index.m3u8"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(list, MANIFEST);
    for suffix in [
        "file",
        "seg3.ts",
        "000001.ts",
        "seg1.ts?cmd",
        "other/seg1.ts",
    ] {
        assert_eq!(
            http.get(format!("{base}{suffix}"))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }
    assert_eq!(
        http.get(format!("{base}seg2.ts"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "end"
    );
    close.send(true).unwrap();
    timeout(Duration::from_secs(1), task)
        .await
        .unwrap()
        .unwrap();
    let (relay, offset) = Relay::prepare(source, true, None, 6.5).await.unwrap();
    assert_eq!(offset, 4.);
    let (base, _close, _stop, _task) = local(relay).await;
    let bytes = http
        .get(format!("{base}video.ts"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(bytes, "nextend");
    for expected in ["index.m3u8", "seg2.ts", "index.m3u8", "seg1.ts", "seg2.ts"] {
        let request = requests.recv().await.unwrap();
        assert!(request.starts_with(&format!("GET /stream/secret/{expected} ")));
    }
}

#[tokio::test]
async fn rejects_untrusted_manifests_and_redirects() {
    let (source, _requests) = fixture("index.m3u8").await;
    for path in [
        "/invalid/index.m3u8",
        "/redirect/index.m3u8",
        "/secret/other",
    ] {
        assert!(Relay::prepare(source.join(path).unwrap(), false, None, 0.)
            .await
            .is_err());
    }
}
