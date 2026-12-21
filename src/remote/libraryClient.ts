import { api, qs } from './api';
import type { LibraryClient } from '../lib/library';
import type { RemoteWho } from './RemoteBits';

export function browserLibrary(who: RemoteWho): LibraryClient {
  const auth = { profile: who.id, key: who.key };
  return {
    files: (item, height) => api('/shelves/files', { body: { ...auth, item, height } }),
    read: (since) => api('/shelves' + qs({ ...auth, since })),
    index: () => api('/shelves/index' + qs(auth)),
    artwork: (item) => api('/shelves/artwork' + qs({ ...auth, item })),
    save: (change) => api('/shelves/change', { body: { ...auth, change } }),
    queue: (query) => api('/shelves/queue', { body: { ...auth, query } }),
  };
}
