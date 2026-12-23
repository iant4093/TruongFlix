import { api, qs } from './api';
import { mediaClient, type MediaTransport } from '../lib/mediaClient';
import type { RemoteWho } from './RemoteBits';

const http: MediaTransport = {
  get: (path, query, options) => api(path + qs(query), options),
  post: (path, body, options) => api(path, { body, ...options }),
};

export function remoteMedia(viewer: () => { profile: number; key?: string }) {
  return mediaClient(http, viewer);
}

export function browserLibrary(who: RemoteWho) {
  return remoteMedia(() => ({ profile: who.id, key: who.key })).shelves;
}
