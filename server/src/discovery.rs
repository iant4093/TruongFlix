//! UDP is only a hint. Clients re-read the public identity over the chosen
//! HTTP connection before using a saved credential. No credentials go in a reply.
use if_addrs::Ifv4Addr;
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    time::{Duration, Instant},
};
use tokio::net::UdpSocket;

pub const PORT: u16 = 8733;
pub const QUERY: &[u8] = b"TruongFlix/1 discover";

fn private(ip: Ipv4Addr, link: bool) -> bool {
    ip.is_private() || (link && ip.is_link_local())
}

pub fn interfaces(binding: IpAddr, link: bool) -> Vec<Ifv4Addr> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|i| {
            if let if_addrs::IfAddr::V4(v) = i.addr {
                if private(v.ip, link) && (binding.is_unspecified() || binding == v.ip) {
                    return Some(v);
                }
            }
            None
        })
        .collect()
}

pub fn local_peer(peer: IpAddr, nets: &[Ifv4Addr], link: bool) -> bool {
    let IpAddr::V4(ip) = peer else { return false };
    private(ip, link)
        && nets.iter().any(|net| {
            let mask = u32::from(net.netmask);
            let hosts = !mask;
            let host = u32::from(ip) & hosts;
            private(net.ip, link)
                && mask != 0
                && hosts & hosts.wrapping_add(1) == 0
                && u32::from(ip) & mask == u32::from(net.ip) & mask
                && (hosts <= 1 || (host != 0 && host != hosts))
        })
}

struct Window {
    start: Instant,
    counts: HashMap<IpAddr, u8>,
    total: usize,
    desktop: bool,
}
impl Window {
    fn permit(&mut self, from: SocketAddr, bytes: &[u8], nets: &[Ifv4Addr], time: Instant) -> bool {
        if from.port() == 0 || bytes != QUERY || !local_peer(from.ip(), nets, self.desktop) {
            return false;
        }
        let (seconds, max, per_peer) = if self.desktop { (1, 32, 1) } else { (5, 64, 3) };
        if time.duration_since(self.start) >= Duration::from_secs(seconds) {
            self.counts.clear();
            self.start = time;
            self.total = 0;
        }
        if self.total >= max {
            return false;
        }
        let count = self.counts.entry(from.ip()).or_default();
        if *count >= per_peer {
            return false;
        }
        *count += 1;
        self.total += 1;
        true
    }
}

/// Start the listener only for the interfaces served by HTTP. Refresh
/// addresses on demand so a wildcard listener can start before Wi-Fi.
pub async fn advertise(
    binding: IpAddr,
    desktop: bool,
    info: impl Fn() -> Option<Vec<u8>> + Send + 'static,
) -> std::io::Result<tokio::task::JoinHandle<()>> {
    let mut nets = interfaces(binding, desktop);
    if !binding.is_unspecified() && nets.is_empty() {
        return Ok(tokio::spawn(async {}));
    }
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, PORT)).await?;
    Ok(tokio::spawn(async move {
        let mut window = Window {
            start: Instant::now(),
            counts: HashMap::new(),
            total: 0,
            desktop,
        };
        let mut refresh = Instant::now();
        let mut packet = [0; 64];
        while let Ok((count, from)) = socket.recv_from(&mut packet).await {
            if &packet[..count] != QUERY {
                continue;
            }
            let at = Instant::now();
            if at >= refresh {
                nets = interfaces(binding, desktop);
                refresh = at + Duration::from_secs(2);
            }
            if window.permit(from, &packet[..count], &nets, at) {
                if let Some(reply) = info() {
                    let _ = socket.send_to(&reply, from).await;
                }
            }
        }
    }))
}
#[cfg(test)]
mod tests {
    use super::*;
    fn network(ip: &str, mask: &str) -> Ifv4Addr {
        Ifv4Addr {
            ip: ip.parse().unwrap(),
            netmask: mask.parse().unwrap(),
            prefixlen: 24,
            broadcast: None,
        }
    }
    #[test]
    fn restrict_to_private_http_interfaces_refresh_and_limit_responses() {
        let initial = Instant::now();
        let mut window = Window {
            start: initial,
            counts: HashMap::new(),
            total: 0,
            desktop: false,
        };
        let mut networks = vec![
            network("192.168.5.1", "255.255.255.0"),
            network("10.8.1.3", "255.255.0.0"),
            network("172.18.1.2", "255.255.255.0"),
            network("203.0.113.42", "255.255.255.0"),
        ];
        let ip = |s: &str| SocketAddr::new(s.parse().unwrap(), 23546);
        for p in [
            "127.0.0.1",
            "192.168.5.0",
            "192.168.5.255",
            "192.168.9.5",
            "10.9.2.2",
            "203.0.113.43",
            "::1",
        ] {
            assert!(!window.permit(ip(p), QUERY, &networks, initial))
        }
        for s in [
            "TruongFlix/1 discover\n",
            "TruongFlix/2 discover",
            "",
            "TruongFlix/1 discover\0",
        ] {
            assert!(!window.permit(ip("192.168.5.2"), s.as_bytes(), &networks, initial))
        }
        for s in ["192.168.5.2", "10.8.66.44", "172.18.1.18"] {
            assert!(window.permit(ip(s), QUERY, &networks, initial))
        }
        for i in 0..10 {
            assert_eq!(
                window.permit(ip("192.168.5.2"), QUERY, &networks, initial),
                i < 2
            );
        }
        for i in 10..100 {
            window.permit(ip(&format!("192.168.5.{i}")), QUERY, &networks, initial);
        }
        assert_eq!(window.total, 64);
        let t = initial + Duration::from_millis(5001);
        assert!(window.permit(ip("192.168.5.2"), QUERY, &networks, t));
        networks[0] = network("192.168.6.1", "255.255.255.0");
        assert!(!window.permit(ip("192.168.5.2"), QUERY, &networks, t));
        assert!(window.permit(ip("192.168.6.2"), QUERY, &networks, t));
        let wired = &networks[1..2];
        assert!(!window.permit(ip("172.18.1.3"), QUERY, wired, t));
        assert!(window.permit(ip("10.8.3.17"), QUERY, wired, t));
        assert!(!window.permit(ip("10.8.4.23"), QUERY, &[], t));
        assert!(window.permit(ip("10.8.4.23"), QUERY, wired, t));
    }
}
