//! Ephemeral media-only relay. The renderer gets a fresh local URL, never
//! the upstream stream token, user credentials, cookies or server address.
use super::CastDevice;
use crate::server_client::native::{cast_manifest, cast_segment};
use reqwest::{Client, Response};
use std::{io, net::IpAddr, sync::Arc, time::Duration};
use tauri::Url;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::watch,
    task::JoinSet,
    time::timeout,
};

const COMMON: &str = "Cache-Control: no-store\r\nConnection: close\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range\r\ntransferMode.dlna.org: Streaming\r\ncontentFeatures.dlna.org: DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000\r\n";
const TRANSPORT: &str = "video/mp2t";
const HLS: &str = "application/x-mpegurl";

pub(super) struct Published {
    pub url: String,
    pub mime: &'static str,
    pub continuous: bool,
    pub offset: f64,
}

enum Mode {
    File,
    Playlist {
        body: String,
        names: std::collections::HashSet<String>,
    },
    // DLNA renderers often accept MPEG-TS, but not HLS. Stream the same
    // segments in order from the latest segment boundary before the seek.
    Continuous(Vec<String>),
}

struct Relay {
    client: Client,
    source: Url,
    mode: Mode,
    mime: &'static str,
    prefix: String,
    asset: &'static str,
}

fn mime_type(value: Option<&str>) -> &'static str {
    match value {
        Some("video/webm") => "video/webm",
        Some("video/x-matroska") => "video/x-matroska",
        Some("video/x-msvideo") => "video/x-msvideo",
        Some("video/mp2t") => TRANSPORT,
        Some("video/mpeg") => "video/mpeg",
        Some("video/quicktime") => "video/quicktime",
        _ => "video/mp4",
    }
}

fn invalid() -> io::Error {
    io::Error::other("Unavailable video")
}

fn segments(body: &str, start: f64) -> Option<(Vec<String>, f64)> {
    let mut offset = 0.;
    let mut names = vec![];
    let mut length = None;
    for line in body.lines() {
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let n = rest.split(',').next()?.parse::<f64>().ok()?;
            if !n.is_finite() || n <= 0. {
                return None;
            }
            length = Some(n);
        } else if !line.starts_with('#') && !line.is_empty() {
            if !cast_segment(line) {
                return None;
            }
            let seconds = length.take()?;
            if names.is_empty() && offset + seconds <= start {
                offset += seconds;
            } else {
                names.push(line.to_owned());
            }
        }
    }
    (!names.is_empty()).then_some((names, offset))
}

async fn playlist(client: &Client, source: &Url) -> io::Result<String> {
    let mut reply = client
        .get(source.clone())
        .send()
        .await
        .map_err(|_| invalid())?;
    if reply.status() != 200 {
        return Err(invalid());
    }
    let mut bytes = vec![];
    while let Some(part) = reply.chunk().await.map_err(|_| invalid())? {
        if bytes.len() + part.len() > 4 * 1024 * 1024 {
            return Err(invalid());
        }
        bytes.extend_from_slice(&part);
    }
    let body = std::str::from_utf8(&bytes).map_err(|_| invalid())?;
    cast_manifest(body).ok_or_else(invalid)
}

impl Relay {
    async fn prepare(
        source: Url,
        dlna: bool,
        mime: Option<&str>,
        start: f64,
    ) -> io::Result<(Self, f64)> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .read_timeout(Duration::from_secs(60))
            .build()
            .map_err(|_| invalid())?;
        let (mode, mime, asset, offset) = if source.path().ends_with("/file") {
            (Mode::File, mime_type(mime), "file", 0.)
        } else if source.path().ends_with("/index.m3u8") {
            let body = timeout(Duration::from_secs(20), playlist(&client, &source))
                .await
                .map_err(|_| invalid())??;
            let (names, offset) =
                segments(&body, if dlna { start } else { 0. }).ok_or_else(invalid)?;
            if dlna {
                (Mode::Continuous(names), TRANSPORT, "video.ts", offset)
            } else {
                (
                    Mode::Playlist {
                        body,
                        names: names.into_iter().collect(),
                    },
                    HLS,
                    "index.m3u8",
                    0.,
                )
            }
        } else {
            return Err(invalid());
        };
        let prefix = format!("/{}/", crate::stream::random_token());
        Ok((
            Self {
                client,
                source,
                mode,
                mime,
                prefix,
                asset,
            },
            offset,
        ))
    }

    async fn run(self, listener: TcpListener, peer: IpAddr) {
        let relay = Arc::new(self);
        // Dropping this task also aborts outstanding upstream reads.
        let mut clients = JoinSet::new();
        loop {
            tokio::select! {
                _ = clients.join_next(), if !clients.is_empty() => {},
                incoming = listener.accept() => {
                    let Ok((conn,addr))=incoming else {break};
                    if addr.ip()!=peer || clients.len()>=12 {continue;}
                    let source = relay.clone();
                    clients.spawn(async move { let _ = source.serve(conn).await; });
                }
            }
        }
    }

    async fn run_until_closed(
        self,
        listener: TcpListener,
        peer: IpAddr,
        mut closed: watch::Receiver<bool>,
        mut stopped: watch::Receiver<()>,
    ) {
        tokio::select! {
            _=self.run(listener,peer)=>{},
            _=closed.changed()=>{},
            _=stopped.changed()=>{},
        }
    }

    async fn serve(&self, mut socket: TcpStream) -> io::Result<()> {
        let data = timeout(Duration::from_secs(6), read_headers(&mut socket))
            .await
            .map_err(|_| invalid())??;
        let mut lines = data.lines();
        let mut start = lines.next().ok_or_else(invalid)?.split_whitespace();
        let method = start.next().ok_or_else(invalid)?;
        let name = start
            .next()
            .and_then(|s| s.strip_prefix(&self.prefix))
            .unwrap_or_default();
        let is_segment = matches!(&self.mode,Mode::Playlist{names,..} if names.contains(name));
        if (!is_segment && name != self.asset) || !matches!(method, "GET" | "HEAD" | "OPTIONS") {
            return simple(&mut socket, "404 Not Found").await;
        }
        if method == "OPTIONS" {
            return simple(&mut socket, "204 No Content").await;
        }
        let head = method == "HEAD";
        let range = lines
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.eq_ignore_ascii_case("Range"))
            .map(|(_, v)| v.trim());
        if range.is_some_and(|s| !valid_range(s)) {
            return simple(&mut socket, "416 Range Not Satisfiable").await;
        }
        match &self.mode {
            Mode::Playlist { body, .. } if !is_segment => {
                let headers = format!(
                    "HTTP/1.1 200 OK\r\n{COMMON}Content-Type: {HLS}\r\nContent-Length: {}\r\n\r\n",
                    body.len()
                );
                socket.write_all(headers.as_bytes()).await?;
                if !head {
                    socket.write_all(body.as_bytes()).await?;
                }
                Ok(())
            }
            Mode::Continuous(names) => {
                let headers = format!("HTTP/1.1 200 OK\r\n{COMMON}Content-Type: {TRANSPORT}\r\nTransfer-Encoding: chunked\r\n\r\n");
                socket.write_all(headers.as_bytes()).await?;
                if head {
                    return Ok(());
                }
                for name in names {
                    let mut reply = self.fetch(name, false, None).await?;
                    if reply.status() != 200 {
                        return Err(invalid());
                    }
                    while let Some(chunk) = reply.chunk().await.map_err(|_| invalid())? {
                        if chunk.is_empty() {
                            continue;
                        }
                        socket
                            .write_all(format!("{:X}\r\n", chunk.len()).as_bytes())
                            .await?;
                        socket.write_all(&chunk).await?;
                        socket.write_all(b"\r\n").await?;
                    }
                }
                socket.write_all(b"0\r\n\r\n").await
            }
            _ => {
                let Ok(mut reply) = self.fetch(name, head, range).await else {
                    return simple(&mut socket, "502 Bad Gateway").await;
                };
                let mime = if is_segment { TRANSPORT } else { self.mime };
                let mut headers = format!(
                    "HTTP/1.1 {}\r\n{COMMON}Content-Type: {mime}\r\n",
                    reply.status()
                );
                for field in ["content-length", "content-range", "accept-ranges"] {
                    if let Some(v) = reply.headers().get(field).and_then(|v| v.to_str().ok()) {
                        headers += &format!("{field}: {v}\r\n");
                    }
                }
                headers += "\r\n";
                socket.write_all(headers.as_bytes()).await?;
                if !head {
                    while let Some(chunk) = reply.chunk().await.map_err(|_| invalid())? {
                        socket.write_all(&chunk).await?;
                    }
                }
                Ok(())
            }
        }
    }

    async fn fetch(&self, name: &str, head: bool, range: Option<&str>) -> io::Result<Response> {
        let url = if name == "file" {
            self.source.clone()
        } else if cast_segment(name) {
            self.source.join(name).map_err(|_| invalid())?
        } else {
            return Err(invalid());
        };
        let mut request = if head {
            self.client.head(url)
        } else {
            self.client.get(url)
        };
        if let Some(bytes) = range {
            request = request.header("Range", bytes);
        }
        request
            .send()
            .await
            .ok()
            .filter(|r| matches!(r.status().as_u16(), 200 | 206 | 416))
            .ok_or_else(invalid)
    }
}

fn valid_range(raw: &str) -> bool {
    raw.len() <= 64
        && raw
            .strip_prefix("bytes=")
            .and_then(|s| s.split_once('-'))
            .is_some_and(|(a, b)| {
                (!a.is_empty() || !b.is_empty())
                    && a.bytes().chain(b.bytes()).all(|c| c.is_ascii_digit())
            })
}

async fn read_headers(stream: &mut TcpStream) -> io::Result<String> {
    let mut data = vec![];
    let mut buf = [0; 1024];
    while data.len() < 16384 {
        let n = stream.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buf[..n]);
        if let Some(end) = data.windows(4).position(|s| s == b"\r\n\r\n") {
            data.truncate(end);
            return String::from_utf8(data).map_err(|_| invalid());
        }
    }
    Err(invalid())
}

async fn simple(conn: &mut TcpStream, status: &str) -> io::Result<()> {
    let response = format!("HTTP/1.1 {status}\r\n{COMMON}Content-Length: 0\r\n\r\n");
    conn.write_all(response.as_bytes()).await
}

pub(super) async fn publish(
    device: &CastDevice,
    source: Url,
    mut closed: watch::Receiver<bool>,
    mut stopped: watch::Receiver<()>,
    mime: Option<&str>,
    start: f64,
) -> io::Result<Published> {
    let peer = device.host.parse::<IpAddr>().map_err(|_| invalid())?;
    let local = crate::stream::local_ip_for(&device.host).ok_or_else(invalid)?;
    if *closed.borrow() || peer == local {
        return Err(invalid());
    }
    let listener = TcpListener::bind((local, 0)).await?;
    let (relay, offset) = tokio::select! {
        p=Relay::prepare(source,device.kind=="dlna",mime,start)=>p?,
        _=closed.changed()=>return Err(invalid()),
        _=stopped.changed()=>return Err(invalid()),
    };
    let published = Published {
        url: format!(
            "http://{}{}{}",
            listener.local_addr()?,
            relay.prefix,
            relay.asset
        ),
        mime: relay.mime,
        continuous: matches!(&relay.mode, Mode::Continuous(_)),
        offset,
    };
    tauri::async_runtime::spawn(relay.run_until_closed(listener, peer, closed, stopped));
    Ok(published)
}

#[cfg(test)]
mod tests;
