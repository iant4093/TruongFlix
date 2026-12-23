import { invoke } from '@tauri-apps/api/core';
import { ApiError } from '../lib/apiError';
import { mediaClient, type ClientOptions, type MediaTransport } from '../lib/mediaClient';
import type { ReadPath, WritePath } from '../lib/serverTypes';

async function request<T>(method: 'GET' | 'POST', path: ReadPath | WritePath, input: Record<string, unknown>, options?: ClientOptions) {
  options?.signal?.throwIfAborted();
  try {
    const result = await invoke<T>('library_request', { method, path, input });
    options?.signal?.throwIfAborted();
    return result;
  } catch (err) {
    if (err && typeof err === 'object' && 'status' in err && 'error' in err)
      throw new ApiError(Number(err.status), String(err.error));
    throw err;
  }
}

export const libraryHost: MediaTransport = {
  get: (path, query, options) => request('GET', path, query, options),
  post: (path, input, options) => request('POST', path, input, options),
};
export function localMedia(profile: () => number) {
  return mediaClient(libraryHost, () => ({ profile: profile() }));
}
