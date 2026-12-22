import type { RemoteNowPlaying } from '../../remote/types';
import { action, current, folder, id, line, refresh, type Page, type Reply, type Row, type TvApi } from './menu.ts';

export async function pcMenu(api: TvApi, input: Page): Promise<Reply> {
  if (api.standalone) return api.fail('Connect to a desktop to control playback', 404);
  if (input.view === 'pc.play') {
    if (input.type !== 'movie' && input.type !== 'episode') return api.fail('Unknown title');
    await api.post('/remote/play', { id: id(api, input.id), type: input.type });
    return { redirect: { view: 'pc.state' } };
  }
  if (input.view === 'pc.control') {
    if (input.type !== 'movie' && input.type !== 'episode') return api.fail('Unknown title');
    await api.post('/remote/command', {
      action: input.action,
      value: input.value,
      expect: { id: id(api, input.id), type: input.type },
    });
    return refresh('Sent to computer');
  }
  if (input.view !== 'pc.state') return api.fail('Unknown playback option');
  const state = await api.get<RemoteNowPlaying>('/remote/state');
  const title = state.pc || 'Computer';
  const update = { label: 'Refresh', command: 'refresh' };
  if (!state.active || state.type === 'live')
    return { title, rows: [update], hint: 'Choose Play on computer from a movie or episode.' };
  const send = (label: string, name: string, value?: unknown) =>
    action(label, 'pc.control', { type: state.type, id: state.id, action: name, value });
  const rows: Row[] = [send(state.paused ? 'Play' : 'Pause', state.paused ? 'play' : 'pause')];
  if (state.can?.skip) rows.push(send('Back 10 seconds', 'skip', -10), send('Forward 30 seconds', 'skip', 30));
  if (state.can?.next) rows.push(send(line('Next', state.next), 'next'));
  if (state.can?.volume) {
    const v = state.volume ?? 50;
    rows.push(
      folder(line('Volume', v + '%'), [
        send('Louder', 'volume', v + 5),
        send('Quieter', 'volume', v - 5),
        send(state.muted ? 'Unmute' : 'Mute', 'mute', !state.muted),
      ])
    );
  }
  if (state.can?.tracks) {
    if (state.audioTracks?.length)
      rows.push(
        folder(
          'Audio',
          state.audioTracks.map((t) => send(current(line(t.label, t.detail), t.selected), 'audio', t.id))
        )
      );
    if (state.subTracks?.length)
      rows.push(
        folder('Subtitles', [
          send('Off', 'subtitle', 0),
          ...state.subTracks.map((t) => send(current(line(t.label, t.detail), t.selected), 'subtitle', t.id)),
        ])
      );
  }
  if (state.can?.fullscreen) rows.push(send(state.fullscreen ? 'Exit full screen' : 'Full screen', 'fullscreen'));
  rows.push(send('Stop', 'stop'), update);
  return {
    title: state.title || title,
    rows,
    hint: state.prompt || '✱   Refresh',
    header: {
      eyebrow: 'PLAYING ON ' + title.toUpperCase(),
      poster: state.poster,
      backdrop: state.art,
      caption: line(state.subtitle, state.paused ? 'Paused' : 'Playing', Math.floor((state.time ?? 0) / 60) + ' min'),
    },
  };
}
