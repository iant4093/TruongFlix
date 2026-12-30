// This entry is loaded by the isolated desktop CI example, never by a shipped app.
import { invoke } from '@tauri-apps/api/core';
import { hashPin } from '../src/services/pin';
import { checkSharedHost } from './shared-host.mjs';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}

async function exercise() {
  const db = await import('../src/services/db');
  const { initRemoteApi } = await import('../src/services/remoteapi');
  const { useLibraryStore } = await import('../src/store/useLibraryStore');
  const { localMedia } = await import('../src/services/libraryHost');
  let token = '';
  const request = async (path: string, body?: unknown, expected = 200) => {
    const result = await invoke<{ status: number; value: any }>('fixture_request', { path, body, token });
    assert(result.status === expected, path.split('?')[0] + ' returned ' + result.status + ' ' + JSON.stringify(result.value));
    return result.value;
  };
  const sql = await db.getDb();
  const file = await invoke<string>('fixture_file');
  await sql.execute("INSERT INTO movies(id,title,file_path,raw_filename,file_mtime,certification) VALUES (1,'Waves',$1,'Waves.mp4',1,'G')", [file]);
  const profiles = await db.listProfiles();
  const owner = profiles[0];
  assert(owner?.role === 'admin' && owner.id === 1, 'Fresh library did not create its owner');
  const app = useLibraryStore.getState();
  useLibraryStore.setState({
    profiles, activeProfile: owner, profileGate: null, incompleteFiles: new Set(),
    settings: { ...app.settings, remote_access: true, server_name: 'Test desktop' },
  });
  await initRemoteApi();
  await invoke('configure_library_host', { settings: { incompleteFiles: [], catalogConfigured: false } });
  const desktop = localMedia(() => owner.id);
  await request('/profiles', undefined, 401);
  token = (await request('/login', { code: '592376' })).token;
  assert(token, 'Missing session');
  const [webProfile] = await request('/profiles');
  assert(webProfile.name === owner.name && webProfile.generation, 'Profiles differ');
  assert(!('pin' in webProfile), 'Private profile data in response');
  const write = await desktop.sync({ changes: { speed: 1.25, queue: ['movie-1'] } });
  const read = await request('/sync?profile=1');
  assert(write && read.revision === write.revision && read.choices.speed === 1.25, 'Preferences differ');
  assert(write.queue?.[0].id === 1 && read.queue[0]?.id === 1 && !JSON.stringify(read).includes(file),
    'Desktop and browser queues did not resolve safely');
  const edited = await request('/sync', {
    profile: 1, changes: { speed: 1.5, queue: [] }, expectedQueueRevision: read.queueRevision,
  });
  assert(edited.queue.length === 0 && (await desktop.sync({}))?.choices.speed === 1.5, 'Remote settings did not reach desktop');
  await request('/sync', { profile: 1, changes: { queue: ['movie-1'] }, expectedQueueRevision: read.queueRevision }, 409);
  const collection = { id: 0, owner: 1, version: 0, name: 'Weekend', shared: false,
    members: ['movie-1'], description: '' };
  const created = await desktop.shelves.save({ action: 'save', list: collection });
  const webShelves = await request('/shelves?profile=1');
  assert(created.lists[0].id === webShelves.lists[0].id, 'Collection missing on browser');
  const renamed = await request('/shelves/change', {
    profile: 1, change: { action: 'save', list: { ...webShelves.lists[0], name: 'Movie night' } },
  });
  const changed = await desktop.shelves.read(created.revision);
  assert(changed?.lists[0].name === 'Movie night' && changed.revision === renamed.revision,
    'Browser edits did not reach desktop');
  await request('/shelves/change', { profile: 1, change: { action: 'save', list: created.lists[0] } }, 409);
  const index = await desktop.shelves.index();
  const webIndex = await request('/shelves/index?profile=1');
  assert(index.facts['movie-1'].bytes === webIndex.facts['movie-1'].bytes && !JSON.stringify(webIndex).includes(file),
    'Library filters differ or include a local file path');
  // Refreshing an unmatched title exercises the shell bridge without calling
  // external providers. The returning event reads the same library over SQL.
  await useLibraryStore.getState().reload();
  const refreshed = await request('/shelves/change', {
    profile: 1, change: { action: 'refresh', keys: ['movie-1'] },
  });
  assert(refreshed.artVersion !== renamed.artVersion, 'Application action did not complete');
  const localQueue = await desktop.shelves.queue({ keys: ['movie-1'] });
  assert(localQueue[0]?.id === 1 && !JSON.stringify(localQueue).includes(file), 'Unsafe local queue');
  await db.recordProgress('movie', 1, 53, 120, 1);
  const home = await request('/library?profile=1');
  const resume = home.rows.find((r: { title: string }) => r.title === 'Continue Watching');
  assert(resume?.items[0]?.title === 'Waves', 'Desktop resume did not appear on Home');
  assert((await request('/title?profile=1&item=movie-1')).play.resume === 53, 'Wrong resume position');
  const room = await desktop.createRoom({ type: 'movie', id: 1 }, 53, false, 1);
  const guest = await request('/together/join', { profile: 1, code: room.code });
  assert(guest.members.length === 2, 'Web and desktop joined different parties');
  const state = await desktop.together.poll(room.code, { buffering: false, since: 0, membership: room.membership });
  assert(state.members.length === 2 && state.title.id === 1, 'Party state differs');
  await desktop.together.leave(room.code, room.membership);
  await request('/watched', { type: 'movie', id: 1, profile: 1, generation: webProfile.generation, watched: true });
  const after = await db.loadLibrary(owner.id);
  assert(after.movies[0]?.watched === 1, 'Browser change did not reach desktop');
  await sql.execute('UPDATE profiles SET pin=$1 WHERE id=1', [await hashPin('7204')]);
  const protectedProfiles = await db.listProfiles();
  useLibraryStore.setState({ profiles: protectedProfiles, activeProfile: protectedProfiles[0] });
  await checkSharedHost(request, (path: string) => invoke('fixture_stream', { path }));
  await request('/logout', {});
  await request('/profiles', undefined, 401);

  const { listenForTray } = await import('../src/services/tray');
  useLibraryStore.setState({ ready: true, downloadsOpen: false });
  const stop = listenForTray();
  try {
    if (await invoke<boolean>('fixture_tray', { open: true })) {
      for (let i = 0; i < 100 && !useLibraryStore.getState().downloadsOpen; i++) {
        await new Promise(resolve => setTimeout(resolve, 125));
        await invoke('fixture_tray', { open: false });
      }
      assert(useLibraryStore.getState().downloadsOpen, 'The native mini menu did not open Downloads');
      await invoke('background_mode_set', { enabled: false });
    }
  } finally { stop(); }
}

exercise().then(() => invoke('fixture_done')).catch(e => invoke('fixture_done', {
  error: e instanceof Error ? e.message + ' ' + e.stack : JSON.stringify(e),
}));
