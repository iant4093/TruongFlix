import dgram from 'node:dgram';
import os from 'node:os';
import { isIPv4 } from 'node:net';

const probe = Buffer.from('TruongFlix/1 discover', 'ascii');
const bits = (ip) => ip.split('.').reduce((n, octet) => (n << 8) | Number(octet), 0);
function privateAddress(address) {
  if (!isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function networks(binding) {
  const result = [];
  for (const entry of Object.values(os.networkInterfaces()).flat()) {
    if (!entry || entry.internal || !privateAddress(entry.address) || !isIPv4(entry.netmask)) continue;
    if (binding !== '0.0.0.0' && binding !== '::' && binding !== entry.address) continue;
    const mask = bits(entry.netmask);
    const hosts = ~mask >>> 0;
    if (!mask || (hosts & (hosts + 1)) !== 0) continue;
    result.push({ base: bits(entry.address) & mask, mask, hosts });
  }
  return result;
}

// A UDP socket bound to a single unicast address can miss LAN broadcasts.
// Listen once, then reply only to private peers on a subnet served by HTTP.
export async function startDiscovery(binding, info, signal) {
  const wildcard = binding === '0.0.0.0' || binding === '::';
  if (!wildcard && !privateAddress(binding)) return;
  let socket;
  function unavailable() {
    if (signal.aborted) return;
    socket?.close();
    console.warn('LAN discovery unavailable. Connect using the server address.');
  }
  try {
    // A wildcard server can start before Wi-Fi. Recheck interfaces on
    // discovery requests so a later connection needs no restart or timer.
    let allowed = wildcard ? [] : networks(binding);
    if (!wildcard && !allowed.length) return;
    let checked = wildcard ? 0 : Date.now();
    const response = Buffer.from(JSON.stringify(info));
    const counts = new Map();
    let until = 0;
    let total = 0;
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true, signal });
    socket.on('message', (data, peer) => {
      if (signal.aborted || !peer.port || !data.equals(probe) || !privateAddress(peer.address)) return;
      const now = Date.now();
      if (now >= until) {
        until = now + 5000;
        total = 0;
        counts.clear();
      }
      const count = counts.get(peer.address) ?? 0;
      if (total >= 64 || count >= 3) return;
      if (now - checked >= 2000) {
        checked = now;
        try {
          allowed = networks(binding);
        } catch {
          allowed = [];
        }
      }
      const ip = bits(peer.address);
      const local = allowed.some(({ base, mask, hosts }) => {
        const host = ip & ~mask;
        return (ip & mask) === base && (hosts <= 1 || (host !== 0 && host !== hosts));
      });
      if (!local) return;
      counts.set(peer.address, count + 1);
      total++;
      // A TV disappearing between its request and our reply is harmless.
      socket.send(response, peer.port, peer.address, () => {});
    });
    await new Promise((resolve) => {
      socket.on('error', () => {
        unavailable();
        resolve();
      });
      socket.bind(8733, '0.0.0.0', resolve);
    });
    socket.unref();
  } catch {
    unavailable();
  }
}
