//! Discovery is a hint. Never use an address supplied in a packet, or a server ID as a credential.
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, Ipv4Addr},
    path::Path,
    time::Duration,
};
use tokio::net::UdpSocket;

use truongflix_server::discovery::{self, PORT, QUERY};
const LIMIT: usize = 32;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Description {
    #[serde(rename = "type")]
    kind: String,
    version: u8,
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) port: u16,
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn friendly(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|c| !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        .take(64)
        .collect()
}

impl Description {
    pub(crate) fn local(data: &Path, name: &str, port: u16) -> Self {
        let path = data.join("server-id");
        let id = std::fs::read_to_string(&path)
            .ok()
            .filter(|s| valid_id(s))
            .unwrap_or_else(|| {
                let id = crate::stream::random_token();
                let _ = std::fs::write(path, &id);
                id
            });
        let mut name = friendly(name);
        if name.is_empty() {
            name = friendly(crate::stream::pc_name());
        }
        if name.is_empty() {
            name = "TruongFlix".into();
        }
        Self {
            kind: "truongflix".into(),
            version: 1,
            id,
            name,
            port,
        }
    }

    pub(crate) fn parse(bytes: &[u8]) -> Option<Self> {
        let mut info: Self = serde_json::from_slice(bytes).ok()?;
        info.name = friendly(&info.name);
        (info.kind == "truongflix"
            && info.version == 1
            && valid_id(&info.id)
            && !info.name.is_empty()
            && info.port != 0)
            .then_some(info)
    }
}

#[derive(Serialize)]
pub(crate) struct Found {
    address: String,
    name: String,
    id: String,
}

fn interfaces() -> Vec<if_addrs::Ifv4Addr> {
    discovery::interfaces(Ipv4Addr::UNSPECIFIED.into(), true)
}

fn local_peer(peer: IpAddr, nets: &[if_addrs::Ifv4Addr]) -> bool {
    discovery::local_peer(peer, nets, true)
}

pub(crate) async fn advertise() -> std::io::Result<tokio::task::JoinHandle<()>> {
    discovery::advertise(Ipv4Addr::UNSPECIFIED.into(), true, || {
        crate::stream::public_info(true).map(String::into_bytes)
    })
    .await
}

/// Run only while selecting a server. Broadcast once on each LAN, never enumerate IPs.
#[tauri::command]
pub(crate) async fn nearby_servers() -> Vec<Found> {
    let nets = interfaces();
    if nets.is_empty() {
        return Vec::new();
    }
    let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await else {
        return Vec::new();
    };
    if socket.set_broadcast(true).is_err() {
        return Vec::new();
    }
    let mut broadcasts: Vec<_> = nets.iter().filter_map(|net| net.broadcast).collect();
    broadcasts.sort_unstable();
    broadcasts.dedup();
    if broadcasts.is_empty() {
        broadcasts.push(Ipv4Addr::BROADCAST);
    }
    for ip in broadcasts {
        let _ = socket.send_to(QUERY, (ip, PORT)).await;
    }
    let mut found = Vec::<Found>::new();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(1450);
    let mut buf = [0; 1024];
    let own = crate::stream::public_info(false).and_then(|s| Description::parse(s.as_bytes()));
    while found.len() < LIMIT && tokio::time::Instant::now() < deadline {
        let Ok(Ok((n, source))) =
            tokio::time::timeout_at(deadline, socket.recv_from(&mut buf)).await
        else {
            break;
        };
        if !local_peer(source.ip(), &nets) || n == buf.len() {
            continue;
        }
        let Some(info) = Description::parse(&buf[..n]) else {
            continue;
        };
        if own.as_ref().is_some_and(|o| o.id == info.id) || found.iter().any(|f| f.id == info.id) {
            continue;
        }
        found.push(Found {
            address: format!("http://{}:{}", source.ip(), info.port),
            name: info.name,
            id: info.id,
        });
    }
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn discovery_reports_a_stable_public_identity_without_any_secrets() {
        let data = tempfile::tempdir().unwrap();
        let a = Description::local(data.path(), " Living\nRoom \u{202e}TV", 8732);
        let b = Description::local(data.path(), "New Name", 6234);
        assert_eq!(a.id, b.id);
        let json = serde_json::to_value(&a).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 5);
        assert_eq!(
            Description::parse(&serde_json::to_vec(&a).unwrap())
                .unwrap()
                .name,
            "Living Room TV"
        );
        for (key, value) in [
            ("version", serde_json::json!(2)),
            ("type", serde_json::json!("http")),
            ("port", serde_json::json!(0)),
            ("name", serde_json::json!("  ")),
            ("id", serde_json::json!("foo")),
        ] {
            let mut bad = json.clone();
            bad[key] = value;
            assert!(Description::parse(&serde_json::to_vec(&bad).unwrap()).is_none());
        }
    }
    #[test]
    fn discovery_stays_on_the_attached_private_subnet() {
        let nets = [if_addrs::Ifv4Addr {
            ip: Ipv4Addr::new(192, 168, 1, 9),
            netmask: Ipv4Addr::new(255, 255, 255, 0),
            broadcast: None,
            prefixlen: 24,
        }];
        for (ip, allowed) in [
            ("192.168.1.10", true),
            ("192.168.1.0", false),
            ("192.168.1.255", false),
            ("192.168.10.5", false),
            ("8.8.8.8", false),
            ("127.0.0.1", false),
            ("100.64.1.1", false),
        ] {
            assert_eq!(local_peer(ip.parse().unwrap(), &nets), allowed);
        }
    }
}
