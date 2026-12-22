import type { MusicLibrary, MusicLyrics, MusicTrack } from '../../music/types';
import type { MusicTransfer } from '../../services/musicCatalogRoute';
import type {
  CatalogAlbum,
  CatalogArtist,
  CatalogRelease,
  CatalogSong,
  ChartSong,
  ArtistPage,
} from '../../services/musicCatalog';
import { parseLrc } from '../../music/lrc.ts';
import {
  action,
  folder,
  grid,
  id,
  line,
  link,
  page,
  prompt,
  refresh,
  text,
  type Page,
  type Reply,
  type Row,
  type TvApi,
} from './menu.ts';

type Status = { allowed: boolean; configured: boolean; enabled: boolean; jobs: MusicTransfer[] };
const cover = (key?: string | null) => (key ? '/music-art/' + key : null);
const edit = (label: string, view: string, params: Page | Record<string, unknown>) => ({
  ...action(label, view, params),
  ask: label,
});
const play = (label: string, tracks: number[], shuffle = false): Row => ({
  label,
  command: 'songs',
  data: { tracks, shuffle },
});
const numberOfSongs = (n: number) => n + (n === 1 ? ' song' : ' songs');
const albumTile = (a: CatalogAlbum): Row => ({
  ...link(a.title, 'music.release', { id: a.id }),
  poster: a.cover,
  badge: a.artist,
  note: line(a.artist, a.year),
});
const albumGrid = (name: string, albums: CatalogAlbum[]) => ({ label: name, group: grid(name, albums.map(albumTile)) });

export async function musicMenu(api: TvApi, input: Page): Promise<Reply> {
  const view = input.view;
  if (view === 'music.lyrics') {
    const words = await api.get<MusicLyrics | null>('/music/lyrics', { id: id(api, input.id) });
    if (!words?.text || words.instrumental)
      return { lines: [], synced: false, message: words?.instrumental ? 'Instrumental' : 'No lyrics available' };
    const lyrics = parseLrc(words.text);
    return {
      synced: lyrics.synced,
      lines: lyrics.lines
        .slice(0, 1500)
        .map((l) => ({ seconds: Number.isFinite(l.time) ? l.time : 0, text: l.text.slice(0, 300) })),
    };
  }
  if (view === 'music.create') {
    await api.post('/music/playlists/create', {
      name: text(input.text, 100),
      trackIds: input.track ? [id(api, input.track)] : [],
    });
    return refresh('Playlist created', true);
  }
  if (view === 'music.add') {
    await api.post('/music/playlists/add', { id: id(api, input.id), trackIds: [id(api, input.track)] });
    return { back: true, message: 'Added to playlist', changed: true };
  }
  if (view === 'music.pin') {
    await api.post('/music/pin', { kind: input.kind, id: id(api, input.id), value: input.value === true });
    return refresh('Pins updated', true);
  }
  if (view === 'music.rename' || view === 'music.description' || view === 'music.delete') {
    const target = { id: id(api, input.id) };
    if (view === 'music.delete') {
      await api.post('/music/playlists/delete', target);
      return { back: true, message: 'Playlist deleted', changed: true };
    }
    if (view === 'music.rename') await api.post('/music/playlists/rename', { ...target, name: text(input.text, 100) });
    else await api.post('/music/playlists/description', { ...target, description: text(input.text, 500) });
    return refresh('Playlist updated', true);
  }
  if (
    view.startsWith('music.store') ||
    ['music.artist', 'music.release', 'music.download', 'music.cancel', 'music.save'].includes(view)
  )
    return storeMenu(api, input);
  const lib = await api.get<MusicLibrary>('/music/library');
  const songs = new Map(lib.tracks.map((s) => [s.id, s]));
  const trackRow = (s: MusicTrack): Row => ({
    ...link(line(s.title, s.artist), 'music.song', { id: s.id }),
    note: line(s.album, s.year, s.genre),
  });
  const playlist = (list: MusicLibrary['playlists'][number]) =>
    link(line(list.name, numberOfSongs(list.trackIds.length)), 'music.playlist', { id: list.id });
  const pins = lib.pins ?? [];
  const pin = (kind: string, groupId: number) => {
    const pinned = pins.some((p) => p.kind === kind && p.id === groupId);
    return action(pinned ? 'Unpin from Listen Now' : 'Pin to Listen Now', 'music.pin', {
      id: groupId,
      kind,
      value: !pinned,
    });
  };
  if (view === 'music.listen') {
    const rows: Row[] = [];
    for (const p of pins) {
      if (p.kind === 'album') {
        const a = lib.albums.find((a) => a.id === p.id);
        if (a) rows.push(link(line(a.title, a.artist), 'music.album', { id: a.id }));
      } else {
        const list = lib.playlists.find((l) => l.id === p.id);
        if (list) rows.push(playlist(list));
      }
    }
    for (const [field, title] of [
      ['lastPlayed', 'Recently played'],
      ['addedAt', 'Recently added'],
      ['plays', 'Most played'],
    ] as const) {
      const tracks = lib.tracks
        .filter((t) => t[field])
        .sort((a, b) => (b[field] ?? 0) - (a[field] ?? 0))
        .slice(0, 80);
      if (tracks.length)
        rows.push(
          folder(title, [
            play(
              'Play all',
              tracks.map((t) => t.id)
            ),
            ...tracks.map(trackRow),
          ])
        );
    }
    const genres = [...new Set(lib.tracks.map((t) => t.genre).filter(Boolean))].sort();
    if (genres.length)
      rows.push(
        folder(
          'Genres',
          genres.map((genre) => link(genre!, 'music.genre', { genre }))
        )
      );
    rows.push(link('Manage playlists', 'music.playlists'));
    return { title: 'Listen Now', rows };
  }
  if (view === 'music.genre') {
    const tracks = lib.tracks.filter((t) => t.genre === input.genre);
    const ids = tracks.map((t) => t.id);
    return {
      title: text(input.genre),
      rows: [play('Play all', ids), play('Shuffle', ids, true), ...tracks.map(trackRow)],
    };
  }
  if (view === 'music.playlists')
    return {
      title: 'Playlists',
      rows: [edit('Create a playlist', 'music.create', {}), ...lib.playlists.map(playlist)],
    };
  const key = id(api, input.id);
  if (view === 'music.song') {
    const s = songs.get(key);
    if (!s) return api.fail('This song is no longer available', 404);
    const rows = [
      play('Play', [key]),
      folder('Add to playlist', [
        edit('New playlist', 'music.create', { track: key }),
        ...lib.playlists.map((l) => action(l.name, 'music.add', { track: key, id: l.id })),
      ]),
    ];
    if (s.albumId) rows.push(link('Go to album', 'music.album', { id: s.albumId }));
    rows.push({
      label: 'Song details',
      info: line(
        s.genre,
        s.year,
        s.codec.toUpperCase(),
        s.bitrate && s.bitrate + ' kbps',
        s.bitDepth && s.bitDepth + ' bit',
        s.sampleRate && s.sampleRate + ' Hz',
        s.plays + ' plays'
      ),
    });
    return {
      title: s.title,
      rows,
      header: { poster: cover(s.art), eyebrow: s.artist, caption: line(s.album, s.year) },
    };
  }
  if (view === 'music.album') {
    const album = lib.albums.find((a) => a.id === key);
    if (!album) return api.fail('Album unavailable', 404);
    const ids = album.trackIds;
    return {
      title: album.title,
      header: {
        poster: cover(album.art),
        eyebrow: album.artist,
        caption: line(numberOfSongs(ids.length), album.genre, album.year),
      },
      rows: [
        play('Play album', ids),
        play('Shuffle album', ids, true),
        pin('album', key),
        ...ids.flatMap((k) => (songs.has(k) ? [trackRow(songs.get(k)!)] : [])),
      ],
    };
  }
  const list = lib.playlists.find((l) => l.id === key);
  if (!list) return api.fail('Playlist unavailable', 404);
  const ids = list.trackIds;
  if (view === 'music.reorder' || view === 'music.from') {
    const from = Number(input.index);
    if (!Number.isInteger(from) || from < 0 || ids[from] !== input.track || list.updatedAt !== input.version)
      api.fail('Playlist changed. Open it again.', 409);
    if (view === 'music.from') return { songs: ids.slice(from), title: list.name };
    if (!['up', 'down', 'remove'].includes(String(input.move))) return api.fail('Unknown playlist operation');
    const next = [...ids];
    const [song] = next.splice(from, 1);
    if (input.move !== 'remove') next.splice(input.move === 'up' ? Math.max(0, from - 1) : from + 1, 0, song);
    await api.post('/music/playlists/tracks', { id: key, trackIds: next, expected: ids });
    return { back: true, changed: true, message: 'Playlist updated' };
  }
  if (view !== 'music.playlist') return api.fail('Unknown music action');
  const rows: Row[] = [];
  if (ids.length) rows.push(play('Play all', ids), play('Shuffle', ids, true));
  rows.push(
    pin('playlist', key),
    edit('Rename playlist', 'music.rename', { id: key }),
    edit('Edit description', 'music.description', { id: key }),
    {
      ...action('Delete playlist', 'music.delete', { id: key }),
      confirm: 'Delete this playlist? Your songs will stay in the library.',
    }
  );
  ids.forEach((track, index) => {
    const s = songs.get(track);
    if (!s) return;
    const move = (label: string, move: string) =>
      action(label, 'music.reorder', { id: key, track, index, move, version: list.updatedAt });
    const options = [action('Play from here', 'music.from', { id: key, track, index, version: list.updatedAt })];
    if (index > 0) options.push(move('Move up', 'up'));
    if (index + 1 < ids.length) options.push(move('Move down', 'down'));
    options.push(move('Remove from playlist', 'remove'));
    rows.push(folder(line(index + 1, s.title, s.artist), options));
  });
  return {
    title: list.name,
    rows,
    header: {
      caption: numberOfSongs(ids.length),
      poster: cover(list.cover || songs.get(ids[0])?.art),
      eyebrow: 'Playlist',
      overview: list.description,
    },
  };
}

async function storeMenu(api: TvApi, input: Page): Promise<Reply> {
  if (!api.adult) return api.fail('Music discovery is unavailable for this profile', 403);
  const view = input.view;
  if (view === 'music.store')
    return {
      title: 'Discover music',
      rows: [
        prompt('Search music', 'music.store.search'),
        link('Top songs', 'music.store.songs'),
        link('Top albums', 'music.store.albums'),
        link('New releases', 'music.store.new'),
        link('Saved albums', 'music.store.saved'),
        link('Server downloads', 'music.store.jobs'),
      ],
    };
  if (view === 'music.store.search') {
    const data = await api.get<{ albums: CatalogAlbum[]; artists: CatalogArtist[]; songs: CatalogSong[] }>(
      '/music/catalog',
      { view: 'search', q: text(input.text, 150) }
    );
    return {
      title: 'Music search',
      rows: [
        albumGrid('Albums', data.albums),
        folder(
          'Artists',
          data.artists.map((a) => link(a.name, 'music.artist', { id: a.id, name: a.name }))
        ),
        folder(
          'Songs',
          data.songs.flatMap((s) =>
            s.album ? [link(line(s.title, s.artist), 'music.release', { id: s.album.id })] : []
          )
        ),
      ],
    };
  }
  if (view === 'music.artist') {
    const a = await api.get<ArtistPage>('/music/catalog', { view: 'artist', q: text(input.name), id: text(input.id) });
    return {
      title: a.artist.name,
      rows: [
        albumGrid('Popular', a.popular),
        albumGrid('Albums', a.albums),
        albumGrid('EPs', a.eps),
        albumGrid('Singles', a.singles),
      ],
    };
  }
  if (view === 'music.store.songs') {
    const songs = await api.get<ChartSong[]>('/music/catalog', { view: 'songs' });
    return grid(
      'Top songs',
      songs.map((s) => ({
        ...link(s.title, 'music.release', { id: s.albumId }),
        poster: s.cover,
        badge: s.artist,
        note: line(s.rank, s.artist),
      }))
    );
  }
  if (view === 'music.store.albums' || view === 'music.store.new') {
    const albums = await api.get<CatalogAlbum[]>('/music/catalog', { view: 'albums' });
    if (view.endsWith('.new'))
      albums.sort((a, b) => (b.released || String(b.year)).localeCompare(a.released || String(a.year)));
    return grid(view.endsWith('.new') ? 'Newest chart releases' : 'Top albums', albums.map(albumTile));
  }
  if (view === 'music.store.jobs') {
    const status = await api.get<Status>('/music/downloads');
    const rows: Row[] = [{ label: 'Refresh', command: 'refresh' }];
    for (const job of status.jobs) {
      const label = line(
        job.album,
        job.artist,
        job.state,
        job.total > 0 && Math.floor((100 * job.bytes) / job.total) + '%'
      );
      if (['done', 'cancelled', 'failed'].includes(job.state)) rows.push({ label, info: label });
      else rows.push({ ...action(label, 'music.cancel', { id: job.id }), confirm: 'Cancel this download?' });
    }
    return { title: 'Music downloads', rows, hint: !status.jobs.length ? 'No current downloads.' : undefined };
  }
  if (view === 'music.cancel') {
    await api.post('/music/cancel', { id: text(input.id) });
    return refresh('Download cancelled');
  }
  const releaseId = text(input.id, 24);
  if (view === 'music.download') {
    await api.post('/music/download', { id: releaseId, track: input.track, quality: input.quality });
    return { redirect: page('music.store.jobs') };
  }
  const state = await api.get<{ choices: { albums?: CatalogAlbum[] } }>('/sync');
  const saved = state.choices.albums ?? [];
  if (view === 'music.store.saved') return grid('Saved albums', saved.map(albumTile));
  if (view !== 'music.release' && view !== 'music.save') return api.fail('Unknown music action');
  const release = await api.get<CatalogRelease>('/music/catalog', { view: 'album', id: releaseId });
  const { artist, artistId, cover, title, year, type, tracks } = release;
  if (view === 'music.save') {
    const albums = saved.filter((a) => a.id !== releaseId);
    if (input.save === true) albums.unshift({ id: releaseId, artist, artistId, cover, title, year, type });
    await api.post('/sync', { changes: { albums: albums.slice(0, 2000) } });
    return refresh('Saved albums updated');
  }
  const status = await api.get<Status>('/music/downloads');
  const can = status.enabled && status.allowed && status.configured;
  const keep = !saved.some((a) => a.id === releaseId);
  const choices = (name: string, track?: string) =>
    ['lossless', 'mp3', 'any'].map((quality) => ({
      ...action(
        quality === 'lossless' ? 'Lossless' : quality === 'mp3' ? 'MP3' : 'Any available quality',
        'music.download',
        { id: releaseId, track, quality }
      ),
      confirm: 'Download ' + name + ' on the server?',
    }));
  const rows: Row[] = [
    action(keep ? 'Save album' : 'Remove from saved albums', 'music.save', { id: releaseId, save: keep }),
  ];
  if (can) rows.push(folder('Download album', choices(title)));
  if (artistId) rows.push(link('More from ' + artist, 'music.artist', { id: artistId, name: artist }));
  for (const t of tracks) {
    const label = line(t.position, t.title);
    rows.push(
      can && t.id ? folder(label, choices(t.title, t.id)) : { label, info: line(t.title, t.artist, release.label) }
    );
  }
  return {
    title,
    rows,
    header: {
      poster: cover,
      caption: line(release.type, year, numberOfSongs(tracks.length)),
      eyebrow: artist,
      overview: release.genres.join('   ·   '),
    },
  };
}
