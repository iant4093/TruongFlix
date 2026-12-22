import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { INTRO_CHECK_VERSION, withAudioIntro, segmentsFromChapters } from '../src/services/mediainfo.ts';
import { currentFile, runFile } from './indexer.mjs';
import { digest } from './state.mjs';

// A worker keeps the FFT and season comparisons off the request thread. Only
// one episode is decoded at a time, with the same ten-minute limit as desktop.
const seconds = 600;
const available = existsSync(new URL('./audio.wasm', import.meta.url));
function identify(f) {
  return f && [f.id, f.fingerprint];
}
function apply(file, range) {
  const chapters = segmentsFromChapters(file.info.info);
  file.info.segments = range ? (withAudioIntro(chapters, range) ?? chapters) : chapters;
}

export function createIntros(store, shutdown, enabled) {
  let current;
  const stop = () => current?.abort();
  shutdown.addEventListener('abort', stop, { once: true });
  function reset(files) {
    stop();
    for (const [id, old] of store.rows('intros')) {
      const file = files.get(Number(id));
      if (!file || file.fingerprint !== old.fingerprint) store.put('intros', 0, id, null);
      else if (enabled && file.info?.info) apply(file, old.range);
    }
  }
  function backlog(files) {
    const seasons = new Map();
    for (const file of files.values()) {
      if (file.type !== 'episode' || file.season === 0 || file.info?.duration < 15 || !file.info?.info?.audio?.length)
        continue;
      const key = file.key + '/' + file.season;
      if (!seasons.has(key)) seasons.set(key, new Map());
      const group = seasons.get(key);
      if (!group.has(file.episode)) group.set(file.episode, file);
    }
    const groups = [];
    for (const season of seasons.values()) {
      const list = [...season.values()].sort((a, b) => a.episode - b.episode);
      if (list.length < 2) continue;
      // A new or replaced neighbour can make a previously undetectable intro clear.
      const work = list.map((file, i) => {
        const scope = digest(JSON.stringify([INTRO_CHECK_VERSION, ...[list[i - 1], file, list[i + 1]].map(identify)]));
        return { file, scope, pending: store.read('intros', 0, file.id)?.scope !== scope };
      });
      let batch = [];
      for (const [i, entry] of work.entries()) {
        if (entry.pending || work[i - 1]?.pending || work[i + 1]?.pending) batch.push(entry);
        else if (batch.length) {
          groups.push(batch);
          batch = [];
        }
      }
      if (batch.length) groups.push(batch);
    }
    return groups;
  }
  async function analyze(files) {
    if (!available || !enabled || shutdown.aborted) return;
    const groups = backlog(files);
    if (!groups.length) return;
    const job = (current = new AbortController());
    const { signal } = job;
    const worker = new Worker(new URL('./audio-worker.mjs', import.meta.url), { execArgv: [] });
    // Always listen, including between requests and while cancelling a scan.
    worker.on('error', (e) => job.abort(e));
    const receive = async () => (await once(worker, 'message', { signal }))[0];
    try {
      const rate = await receive();
      for (const group of groups) {
        const decoded = [];
        for (const { file } of group) {
          signal.throwIfAborted();
          let pcm;
          if (await currentFile(file.full, file.fingerprint)) {
            try {
              const { stdout } = await runFile(
                'ffmpeg',
                [
                  '-nostdin',
                  '-v',
                  'error',
                  '-protocol_whitelist',
                  'file',
                  '-threads',
                  '1',
                  '-i',
                  file.full,
                  '-t',
                  String(seconds),
                  '-vn',
                  '-sn',
                  '-dn',
                  '-ac',
                  '1',
                  '-ar',
                  String(rate),
                  '-f',
                  's16le',
                  'pipe:1',
                ],
                { signal, timeout: 90000, maxBuffer: seconds * rate * 2 + 65536, encoding: 'buffer' }
              );
              pcm = stdout.subarray(0, seconds * rate * 2);
            } catch (e) {
              if (e.code === 'ENOENT') return;
            }
          }
          signal.throwIfAborted();
          decoded.push(!!pcm?.length);
          worker.postMessage({ pcm: pcm ?? new Uint8Array() });
          await receive();
        }
        worker.postMessage({ count: group.length });
        const ranges = await receive();
        signal.throwIfAborted();
        for (const [i, { file, scope, pending }] of group.entries()) {
          if (!pending || !decoded[i]) continue;
          const range = ranges[i * 2 + 1] > 0 ? [ranges[i * 2], ranges[i * 2 + 1]] : null;
          if (!range && [decoded[i - 1], decoded[i + 1]].includes(false)) continue;
          apply(file, range);
          store.put('intros', 0, file.id, { fingerprint: file.fingerprint, scope, range });
        }
      }
    } finally {
      if (current === job) current = undefined;
      await worker.terminate();
    }
  }
  return { reset, analyze };
}
