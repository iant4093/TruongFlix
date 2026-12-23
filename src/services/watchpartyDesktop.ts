import { create } from 'zustand';
import { useLibraryStore } from '../store/useLibraryStore';
import { allowedForMaturity, episodeTarget } from '../store/selectors';
import type { BuiltinPlayerState, PlaybackSession, PlayTarget } from '../types/media';
import type { TogetherRoomSummary, TogetherState, TogetherTitle } from '../remote/together';
import { TogetherClient, type TogetherPlayer } from '../remote/togetherClient';
import { localMedia } from './libraryHost';
import { serverVideo, type ServerVideo } from './serverVideo';
import { serverTool } from './serverTools';
import { serverParty } from './watchpartyServer';
import { currentPlaybackIntent, playBuiltin, playerCommand, playerSet } from './player';

/** mpv participates in the same server rooms as browser and TV players. */
const local = localMedia(() => {
  const { activeProfile, profileGate } = useLibraryStore.getState();
  if (!activeProfile || profileGate) throw Error('Pick a profile first');
  return activeProfile.id;
});

interface DesktopParty {
  state: TogetherState | null;
  rooms: TogetherRoomSummary[] | null;
  busy: boolean;
  error: string;
}

export const useDesktopParty = create<DesktopParty>(() => ({ state: null, rooms: null, busy: false, error: '' }));

function currentTitle(session: PlaybackSession | null = useLibraryStore.getState().playerSession): TogetherTitle | null {
  const target = session?.target;
  if (!target || target.type === 'live') return null;
  const movie = target.serverVideo;
  const id = movie ? movie.mediaId : target.id;
  if ((movie && !movie.tools) || !id || !Number.isSafeInteger(id) || id <= 0) return null;
  return { type: target.type, id };
}

// Keep the original grant through close, including the short gap between
// two native requests when a room switches to a different title.
let bound: ServerVideo | undefined;
let switching: { from: string; title?: TogetherTitle; timer: ReturnType<typeof setTimeout> } | undefined;
const transport = () => bound ? serverParty(bound).together : local.together;

/** Last player state and when it arrived, to estimate the position between state events. */
let lastState: { state: BuiltinPlayerState; at: number } | null = null;

function position() {
  if (!lastState) return useLibraryStore.getState().playerState?.time ?? 0;
  const { state, at } = lastState;
  return state.paused || !state.loaded || state.buffering ? state.time : state.time + ((Date.now() - at) / 1000) * (state.speed || 1);
}

/** A movie or episode from the library as something the built-in player can open. */
export function targetFor(title: TogetherTitle, start: number): PlayTarget | null {
  const { activeProfile, movies, episodes, series } = useLibraryStore.getState();
  if (!activeProfile) return null;
  const certification = title.type === 'movie'
    ? movies.find((m) => m.id === title.id)?.certification
    : series.find((s) => s.id === episodes.find((e) => e.id === title.id)?.series_id)?.certification;
  if (activeProfile.maturity !== 'all'
    && !allowedForMaturity({ certification: certification ?? null } as import('../types/media').MediaItem, activeProfile.maturity)) return null;
  if (title.type === 'movie') {
    const m = movies.find((x) => x.id === title.id);
    return m ? { type: 'movie', id: m.id, filePath: m.file_path, startTime: start, label: m.title } : null;
  }
  const e = episodes.find((x) => x.id === title.id);
  if (!e) return null;
  return { ...episodeTarget(e, series.find((s) => s.id === e.series_id) ?? { title: e.title }), startTime: start };
}

const player: TogetherPlayer = {
  title: currentTitle,
  position,
  playing: () => !!lastState && !lastState.state.paused,
  buffering: () => {
    const s = lastState?.state;
    return !!switching || !s?.loaded || s.buffering || s.seeking;
  },
  seeking: () => !!switching || !!lastState?.state.seeking,
  rate: () => useLibraryStore.getState().playerState?.speed ?? 1,
  play: () => void playerSet('pause', 'no'),
  pause: () => void playerSet('pause', 'yes'),
  seek: (t) => void playerCommand('seek', t.toFixed(2), 'absolute'),
  setRate: (r) => void playerSet('speed', Number(r.toFixed(3))),
  switchTitle: (title, start, label) => {
    if (switching) return;
    if (bound) {
      const movie = bound;
      preparePartySwitch(movie, title);
      void serverTool<{ ok: boolean }>(movie, 'partySwitch', { ...title, label, resume: Math.max(0, start) })
        .then(result => { if (result?.ok !== true) throw Error('Could not switch titles.'); })
        .catch(() => {
          // A viewer can retire the previous grant before its acknowledgement arrives.
          if (!isPartySwitching(movie) || serverVideo(useLibraryStore.getState().playerSession)?.request !== movie.request) return;
          useLibraryStore.getState().toast('Could not open the watch party title on this server.', 'error');
          void leaveParty();
        });
      return;
    }
    const target = targetFor(title, Math.max(0, start));
    if (!target) {
      useLibraryStore.getState().toast('This watch party is playing something that isn’t in your library', 'error');
      void leaveParty();
      return;
    }
    void playBuiltin(target);
  },
};

const client = new TogetherClient(
  {
    poll: (...args) => transport().poll(...args),
    act: (...args) => transport().act(...args),
    leave: (...args) => transport().leave(...args),
  },
  player,
  {
    onState: (state) => useDesktopParty.setState({ state }),
    onEvent: (e) => useLibraryStore.getState().toast(e.text, 'info'),
    onEnded: (reason) => {
      unwatch();
      if (reason) useLibraryStore.getState().toast(reason, 'info');
    },
  },
);

let unsubscribe: (() => void) | null = null;

function clearSwitch() {
  if (switching) clearTimeout(switching.timer);
  switching = undefined;
}

export function isPartySwitching(movie: ServerVideo) {
  return switching?.from === movie.request;
}

export function preparePartySwitch(movie: ServerVideo, title?: TogetherTitle) {
  if (!client.state || !bound || bound.request !== movie.request || switching) return;
  client.stop();
  switching = {
    from: movie.request,
    title,
    timer: setTimeout(() => void leaveParty(), 25000),
  };
}

function continueParty(movie: ServerVideo, title: TogetherTitle) {
  const room = client.state;
  const expected = switching?.title;
  if (!switching || !room || movie.partyFrom !== switching.from ||
      (expected && (expected.id !== title.id || expected.type !== title.type))) {
    void leaveParty();
    return;
  }
  bound = movie;
  lastState = null;
  client.settle();
  // Discard outstanding responses for the old grant, retain this precise
  // membership and project the room clock over the time spent opening mpv.
  client.start({ ...room, position: client.roomPosition() });
  clearSwitch();
  client.localTitle(title);
}

/** Turns the player's own changes into party events while in a party. */
function watch(movie?: ServerVideo) {
  bound = movie;
  const s = useLibraryStore.getState().playerState;
  lastState = s ? { state: s, at: Date.now() } : null;
  unsubscribe = useLibraryStore.subscribe((state, prev) => {
    if (state.profileGate || !state.activeProfile || state.activeProfile.id !== prev.activeProfile?.id ||
      state.activeProfile.maturity !== prev.activeProfile.maturity) return void leaveParty();
    if (switching && !state.playerSession) return;
    const title = currentTitle(state.playerSession);
    if (!title) return void leaveParty();
    const remote = serverVideo(state.playerSession);
    if (bound?.request !== remote?.request) {
      if (!bound || !remote) return void leaveParty();
      continueParty(remote, title);
      return;
    }
    if (switching) return;
    if (state.playerSession !== prev.playerSession) {
      const before = currentTitle(prev.playerSession);
      if (before?.type !== title.type || before.id !== title.id) client.localTitle(title);
    }
    const now = state.playerState;
    if (now === prev.playerState) return;
    const was = lastState;
    lastState = now ? { state: now, at: Date.now() } : null;
    if (!now?.loaded || now.eof) return client.settle();
    if (!was?.state.loaded || was.state.load_id !== now.load_id || was.state.buffering) {
      client.ready();
      client.follow();
      return;
    }
    if (now.paused !== was.state.paused) client.localPlaying(!now.paused);
    if (Math.abs(now.speed - was.state.speed) > 0.001) client.localRate(now.speed);
    const expected = was.state.paused ? was.state.time : was.state.time + ((Date.now() - was.at) / 1000) * (was.state.speed || 1);
    if (Math.abs(now.time - expected) > 2) client.localSeek();
  });
}

function unwatch() {
  unsubscribe?.();
  unsubscribe = null;
  clearSwitch();
  bound = undefined;
  lastState = null;
}

let intent = 0;
let refresh = 0;

function context() {
  const { activeProfile: profile, playerSession, profileGate } = useLibraryStore.getState();
  const movie = serverVideo(playerSession);
  const playback = currentPlaybackIntent();
  const title = currentTitle(playerSession);
  if (!profile || profileGate || !title) throw Error('Play a movie or episode first');
  return {
    title, movie, party: movie ? serverParty(movie) : local,
    current: () => {
      const s = useLibraryStore.getState();
      return !s.profileGate && s.activeProfile?.id === profile.id && s.activeProfile.maturity === profile.maturity &&
        playback === currentPlaybackIntent() && s.playerSession?.loadId === playerSession?.loadId &&
        serverVideo(s.playerSession)?.request === movie?.request;
    },
  };
}

async function begin(fn: (scope: ReturnType<typeof context>) => Promise<TogetherState>) {
  if (useDesktopParty.getState().busy || client.state) return;
  const request = ++intent;
  ++refresh;
  useDesktopParty.setState({ busy: true, error: '' });
  let scope: ReturnType<typeof context> | undefined;
  try {
    scope = context();
    const state = await fn(scope);
    if (request !== intent || !scope.current()) {
      await scope.party.together.leave(state.code, state.membership).catch(() => {});
      return;
    }
    watch(scope.movie);
    client.start(state);
  } catch (e) {
    if (request === intent && (!scope || scope.current()))
      useDesktopParty.setState({ error: e instanceof Error ? e.message : String(e) });
  } finally {
    if (request === intent) useDesktopParty.setState({ busy: false });
  }
}

/** Starts a party for what the built-in player is playing. */
export function createParty() {
  return begin(({ party, title }) => {
    const s = useLibraryStore.getState().playerState;
    return party.createRoom(title, position(), !!s && !s.paused, s?.speed ?? 1);
  });
}

export function joinParty(code: string) {
  return begin(({ party }) => party.joinRoom(code));
}

export async function leaveParty() {
  ++intent;
  ++refresh;
  const left = client.leave();
  unwatch();
  useDesktopParty.setState({ busy: false, rooms: null, error: '' });
  await left;
}

export function setPartyWait(on: boolean) {
  client.setWaitForAll(on);
}

export async function refreshParties() {
  const request = ++refresh;
  useDesktopParty.setState({ rooms: null, error: '' });
  let scope: ReturnType<typeof context> | undefined;
  try {
    scope = context();
    const rooms = await scope.party.rooms();
    if (request === refresh && scope.current()) useDesktopParty.setState({ rooms });
  } catch (e) {
    if (request === refresh && (!scope || scope.current()))
      useDesktopParty.setState({ rooms: [], error: e instanceof Error ? e.message : String(e) });
  }
}
