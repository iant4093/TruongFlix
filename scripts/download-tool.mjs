import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// A transient release-host outage can otherwise discard an entire native build.
// Retry transport failures only. Verify each executable before writing to disk.
export async function download(url, path, expected) {
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Missing or invalid checksum: ${path}`);
  if (existsSync(path) && hash(readFileSync(path)) === expected) return;
  for (let attempt = 0; ; attempt++) {
    let bytes;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error(`Download failed: HTTP ${response.status} for ${url}`), { status: response.status });
      }
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      const status = error.status;
      if (attempt >= 3 || (status && status < 500 && status !== 408 && status !== 429)) throw error;
      console.warn(`Retrying ${url} after ${error.message}`);
      await delay(1000 * 2 ** attempt);
      continue;
    }
    if (hash(bytes) !== expected) throw new Error(`Checksum mismatch: ${path}`);
    writeFileSync(path, bytes);
    return;
  }
}
