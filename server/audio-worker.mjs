import { parentPort } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';

const { instance } = await WebAssembly.instantiate(await readFile(new URL('./audio.wasm', import.meta.url)));
const wasm = instance.exports;
parentPort.on('message', ({ pcm, count }) => {
  if (pcm) {
    const offset = wasm.samples(pcm.byteLength / 2);
    new Uint8Array(wasm.memory.buffer, offset, pcm.byteLength).set(pcm);
    wasm.add_episode();
    parentPort.postMessage(true);
  } else {
    const offset = wasm.finish(count);
    parentPort.postMessage(new Float64Array(wasm.memory.buffer, offset, 2 * count));
  }
});
parentPort.postMessage(wasm.rate());
