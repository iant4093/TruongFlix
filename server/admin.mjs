import { cpus, freemem, totalmem } from 'node:os';
import { requireValue } from './state.mjs';

function cpuTime() {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.idle + times.user + times.nice + times.sys + times.irq;
  }
  return { idle, total };
}

export function createAdmin({ index, auth, playback, scan }) {
  const connections = new Set();
  let sent = 0;
  let last = cpuTime();
  // Sample active sockets on demand. Account for a closed connection just once,
  // including partial transfers, without tracking the client's address.
  function connected(socket) {
    connections.add(socket);
    socket.once('close', () => {
      sent += socket.bytesWritten;
      connections.delete(socket);
    });
  }
  async function route(path, ctx) {
    const { p, user, body, authorize } = ctx;
    requireValue(p.role === 'admin' && p.maturity === 'all', 403, 'Choose the owner profile.');
    if (path === '/admin/status') {
      auth.rateLimit(user, 'server-status', 40, 60000);
      const current = cpuTime();
      const delta = current.total - last.total;
      const busy = delta - (current.idle - last.idle);
      last = current;
      const total = totalmem();
      let bytes = sent;
      for (const socket of connections) bytes += socket.bytesWritten;
      let videoCount = 0;
      for (const f of index.files.values()) if (f.type !== 'track' && index.allowed(f, p)) videoCount++;
      return {
        streams: playback.activeStreams(),
        cpu: delta > 0 ? Math.min(100, Math.max(0, Math.round((busy / delta) * 100))) : undefined,
        used: Math.max(0, total - freemem()),
        total,
        sent: bytes,
        videoCount,
        scanning: index.scanning,
      };
    }
    if (path === '/admin/stop') {
      requireValue(typeof body.id === 'string' && body.id, 400, 'Choose a stream.');
      return playback.stopStream(body.id);
    }
    if (path === '/admin/markers') {
      auth.rateLimit(user, 'admin-markers', 30, 60000);
      return playback.markers(ctx);
    }
    if (path === '/admin/scan') {
      auth.rateLimit(user, 'admin-scan', 2, 60000);
      authorize();
      if (!index.scanning) void scan().catch(() => console.warn('Scan failed. Check the media mount.'));
      return { ok: true };
    }
    requireValue(false, 404);
  }
  return { connected, route };
}
