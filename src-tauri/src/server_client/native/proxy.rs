//! The player only sees the local capability, never a remote session or
//! even the server's opaque stream token. Each replacement has its own URL.
use super::{
    vod::{Vod, MAX_MANIFEST},
    *,
};
use std::io;
use tokio::sync::watch;

const MANIFEST: &str = "index.m3u8";
const MAX_CAPTION: usize = 8 * 1024 * 1024;

pub(super) struct Source {
    origin: Url,
    local: String,
    files: Vec<String>,
    vod: Option<Arc<Vod>>,
    closed: watch::Sender<bool>,
}

impl Drop for Source {
    fn drop(&mut self) {
        self.closed.send_replace(true);
    }
}

impl Source {
    pub(super) fn new(port: u16, origin: Url, files: Vec<String>, vod: Option<Vod>) -> Self {
        let local = format!(
            "http://127.0.0.1:{port}/_play/{}/",
            crate::stream::random_token()
        );
        Self {
            origin,
            local,
            files,
            vod: vod.map(Arc::new),
            closed: watch::channel(false).0,
        }
    }

    fn name(&self) -> &'static str {
        if self.vod.is_some() {
            MANIFEST
        } else {
            "file"
        }
    }

    pub(super) fn path(&self) -> String {
        format!("{}{}", self.local, self.name())
    }

    pub(super) fn matches(&self, path: &str) -> bool {
        path.strip_prefix(&self.local) == Some(self.name())
    }

    pub(super) fn tracks(&self) -> Vec<String> {
        self.files
            .iter()
            .map(|f| format!("{}{f}", self.local))
            .collect()
    }

    pub(super) fn closed(&self) -> watch::Receiver<bool> {
        self.closed.subscribe()
    }

    fn asset(&self, path: &str) -> Option<(Asset, watch::Receiver<bool>)> {
        let (_, prefix) = self.local.split_once("/_play/")?;
        let name = path.strip_prefix(prefix)?;
        let asset = if let Some(vod) = &self.vod {
            if name == MANIFEST {
                Asset::Playlist(vod.clone())
            } else if vod.contains(name) {
                Asset::Segment(self.origin.join(name).ok()?)
            } else {
                return None;
            }
        } else if name == "file" {
            Asset::File(self.origin.join(name).ok()?)
        } else if self.files.iter().any(|f| f == name) {
            Asset::Caption(self.origin.join(name).ok()?)
        } else {
            return None;
        };
        Some((asset, self.closed()))
    }
}

enum Asset {
    File(Url),
    Segment(Url),
    Caption(Url),
    Playlist(Arc<Vod>),
}

async fn limited(mut response: reqwest::Response, limit: usize) -> Option<Vec<u8>> {
    if response.status().as_u16() != 200
        || response.content_length().is_some_and(|n| n > limit as u64)
    {
        return None;
    }
    let mut body = Vec::new();
    while let Some(bytes) = response.chunk().await.ok()? {
        if body.len() + bytes.len() > limit {
            return None;
        }
        body.extend_from_slice(&bytes);
    }
    Some(body)
}

/// Fetch and validate the whole finite manifest before staging a stream.
/// Keeping this copy avoids a second, potentially different, upstream response.
pub(super) async fn manifest(client: &reqwest::Client, origin: &Url) -> Option<Vod> {
    let response = client
        .get(origin.join(MANIFEST).ok()?)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .ok()?;
    let bytes = limited(response, MAX_MANIFEST).await?;
    Vod::parse(std::str::from_utf8(&bytes).ok()?)
}

async fn reply(conn: &mut TcpStream, mime: &str, body: &[u8], head: bool) -> io::Result<()> {
    let headers = format!("HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", body.len());
    conn.write_all(headers.as_bytes()).await?;
    if !head {
        conn.write_all(body).await?;
    }
    Ok(())
}

async fn unavailable(conn: &mut TcpStream) -> io::Result<()> {
    conn.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
        .await
}

async fn transmit(
    conn: &mut TcpStream,
    client: reqwest::Client,
    asset: Asset,
    head: bool,
    range: Option<&str>,
) -> io::Result<()> {
    let (source, segment) = match asset {
        Asset::Playlist(vod) => {
            return reply(
                conn,
                "application/vnd.apple.mpegurl",
                vod.manifest.as_bytes(),
                head,
            )
            .await;
        }
        Asset::Caption(url) => {
            let Ok(response) = client
                .get(url.clone())
                .timeout(Duration::from_secs(25))
                .send()
                .await
            else {
                return unavailable(conn).await;
            };
            let Some(body) = limited(response, MAX_CAPTION)
                .await
                .filter(|b| !b.contains(&0))
            else {
                return unavailable(conn).await;
            };
            let mime = match url.path().rsplit('.').next() {
                Some("srt") => "application/x-subrip",
                Some("vtt") => "text/vtt",
                _ => "text/plain",
            };
            return reply(conn, mime, &body, head).await;
        }
        Asset::Segment(url) => (url, true),
        Asset::File(url) => (url, false),
    };
    let mut request = if head {
        client.head(source)
    } else {
        client.get(source)
    };
    if !segment {
        if let Some(r) = range.filter(|v| v.len() < 100 && v.starts_with("bytes=")) {
            request = request.header("Range", r);
        }
    }
    let mut res = match request.send().await {
        Ok(r)
            if r.status().as_u16() == 200
                || (!segment && matches!(r.status().as_u16(), 206 | 416)) =>
        {
            r
        }
        _ => return unavailable(conn).await,
    };
    // FFmpeg opens VOD segments itself. Require an MPEG transport stream
    // before forwarding any payload, even if the upstream MIME says video.
    let mut prefix = Vec::new();
    if segment && !head {
        while prefix.len() < 377 {
            let Some(bytes) = res.chunk().await.map_err(io::Error::other)? else {
                return unavailable(conn).await;
            };
            prefix.extend_from_slice(&bytes);
        }
        if [0, 188, 376].iter().any(|&index| prefix[index] != 0x47) {
            return unavailable(conn).await;
        }
    }
    let mime = if segment {
        "video/mp2t"
    } else {
        "application/octet-stream"
    };
    let mut headers = format!(
        "HTTP/1.1 {}\r\nCache-Control: no-store\r\nContent-Type: {mime}\r\nConnection: close\r\n",
        res.status()
    );
    for key in ["content-length", "content-range", "accept-ranges"] {
        if let Some(v) = res.headers().get(key).and_then(|s| s.to_str().ok()) {
            headers += &format!("{key}: {v}\r\n");
        }
    }
    headers += "\r\n";
    conn.write_all(headers.as_bytes()).await?;
    if !head {
        conn.write_all(&prefix).await?;
        while let Some(bytes) = res.chunk().await.map_err(io::Error::other)? {
            conn.write_all(&bytes).await?;
        }
    }
    Ok(())
}

/// Only called by the loopback-only /_play/ branch of the desktop HTTP server.
pub(crate) async fn serve(
    conn: &mut TcpStream,
    path: &str,
    head: bool,
    range: Option<&str>,
) -> io::Result<()> {
    let asset = GRANT.lock().unwrap().as_ref().and_then(|g| {
        let (asset, closed) = g.sources().find_map(|s| s.asset(path))?;
        Some((g.client.clone(), asset, closed))
    });
    let Some((client, asset, mut closed)) = asset else {
        return conn
            .write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
            .await;
    };
    tokio::select! {
        biased;
        _ = closed.changed() => Ok(()),
        result = transmit(conn, client, asset, head, range) => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server_client::native::tests::listen;
    use std::collections::HashMap;
    use tokio::{io::AsyncReadExt, net::TcpListener};

    const VOD:&str = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.000000,\n000000.ts\n#EXT-X-ENDLIST\n";

    fn get(source: &Source, name: &str) -> Option<Asset> {
        let path = source.local.split_once("/_play/").unwrap().1;
        source.asset(&format!("{path}{name}")).map(|a| a.0)
    }

    async fn read(asset: Asset, head: bool, range: Option<&str>) -> (String, Vec<u8>) {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut input = TcpStream::connect(socket.local_addr().unwrap())
            .await
            .unwrap();
        let (mut output, _) = socket.accept().await.unwrap();
        transmit(&mut output, client().unwrap(), asset, head, range)
            .await
            .unwrap();
        drop(output);
        let mut bytes = Vec::new();
        input.read_to_end(&mut bytes).await.unwrap();
        let split = bytes.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        (
            String::from_utf8(bytes[..split].to_vec()).unwrap(),
            bytes[split + 4..].to_vec(),
        )
    }

    #[tokio::test]
    async fn only_the_checked_manifest_and_its_transport_segments_are_served() {
        let home = listen(Some(HashMap::from([
            ("index.m3u8".into(), VOD.as_bytes().to_vec()),
            ("000000.ts".into(), b"unexpected data".to_vec()),
        ])))
        .await;
        let client = client().unwrap();
        assert!(manifest(&client, &home.join("/redirect/").unwrap())
            .await
            .is_none());
        let vod = manifest(&client, &home).await.unwrap();
        let source = Source::new(1234, home, vec![], Some(vod));
        let (header, body) = read(get(&source, MANIFEST).unwrap(), false, None).await;
        assert!(header.contains("application/vnd.apple.mpegurl"));
        assert_eq!(body, VOD.as_bytes());
        for invalid in [
            "file",
            "0.ts",
            "seg0.ts",
            "000001.ts",
            "000000.ts?x",
            "sub-1.srt",
            "../index.m3u8",
        ] {
            assert!(get(&source, invalid).is_none());
        }
        let (header, _) = read(get(&source, "000000.ts").unwrap(), false, None).await;
        assert!(header.starts_with("HTTP/1.1 502 "));
    }

    #[tokio::test]
    async fn direct_grants_forward_byte_ranges_and_only_their_text_captions() {
        let home = listen(Some(HashMap::from([
            ("file".into(), b"0123456789".to_vec()),
            ("sub-1.srt".into(), b"Caption".to_vec()),
            ("sub-2.vtt".into(), vec![0u8; 8]),
        ])))
        .await;
        let source = Source::new(
            1234,
            home,
            vec!["sub-1.srt".into(), "sub-2.vtt".into()],
            None,
        );
        for name in [
            MANIFEST,
            "000000.ts",
            "sub-9.srt",
            "sub-1.srt?test",
            "file/other",
        ] {
            assert!(get(&source, name).is_none());
        }
        let (header, body) = read(get(&source, "file").unwrap(), false, Some("bytes=4-6")).await;
        assert!(header.starts_with("HTTP/1.1 206 "));
        assert!(header.contains("bytes 4-6/10"));
        assert_eq!(body, b"456");
        let (header, body) = read(get(&source, "file").unwrap(), true, None).await;
        assert!(header.contains("content-length: 10") && body.is_empty());
        let (header, body) = read(get(&source, "sub-1.srt").unwrap(), false, None).await;
        assert!(header.contains("application/x-subrip"));
        assert_eq!(body, b"Caption");
        let (header, _) = read(get(&source, "sub-2.vtt").unwrap(), false, None).await;
        assert!(header.starts_with("HTTP/1.1 502 "));
    }
}
