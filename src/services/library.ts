import { companions, optimize, localMetadata } from './companions';
import { updateMovieMetadata, upsertSeries, getDb } from './db';
import { getMovieDetails, getSeriesDetails, artworkOptions } from './tmdb';
import { playTargetFor } from '../store/selectors';
import { useLibraryStore } from '../store/useLibraryStore';
import type { EpisodeRow, MediaItem, Profile } from '../types/media';
import { identity, type LibraryClient, type Mutation } from '../lib/library';
import { localMedia } from './libraryHost';

const check = (ok: unknown) => {
  if (!ok) throw new Error('Invalid library selection');
};
const strings = (v: unknown, n: number): v is string[] =>
  Array.isArray(v) && v.length <= n && v.every((x) => typeof x === 'string' && x.length <= 200);
type Catalog = { items: MediaItem[]; bySeries: Map<number, EpisodeRow[]> };
const parse = <T>(data: string | undefined, fallback: T): T => {
  try {
    return data ? (JSON.parse(data) ?? fallback) : fallback;
  } catch {
    return fallback;
  }
};
const admin = (p: Profile) => p.role === 'admin' && p.maturity === 'all';

/** Operations that require access to this machine's media or configured TMDB account. */
export async function refreshMetadata(authorize: () => Profile, catalog: () => Promise<Catalog>, change: Mutation) {
  const db = await getDb();
  const profile = authorize();
  switch (change.action) {
    case 'local': {
      check(admin(profile));
      const { items, bySeries } = await catalog();
      const item = items.find((i) => identity(i) === change.key);
      const target = item && playTargetFor(item, bySeries, useLibraryStore.getState().incompleteFiles);
      if (!item || !target) throw Error('Video unavailable.');
      const { edits, art } = await localMetadata(target.filePath, item.kind === 'tv');
      for (const [table, fields] of [
        ['metadata_overrides', edits],
        ['artwork_overrides', art],
      ] as const) {
        check(admin(authorize()));
        if (!Object.keys(fields).length) continue;
        const [old] = await db.select<{ data: string }[]>('SELECT data FROM ' + table + ' WHERE item=$1', [change.key]);
        await db.execute('INSERT OR REPLACE INTO ' + table + '(item,data) VALUES($1,$2)', [
          change.key,
          JSON.stringify({ ...fields, ...parse(old?.data, {}) }),
        ]);
      }
      break;
    }
    case 'refresh': {
      check(admin(profile) && strings(change.keys, 3000) && change.keys.length);
      const index = new Map((await catalog()).items.map((i) => [identity(i), i]));
      for (const key of new Set(change.keys)) {
        const item = index.get(key);
        if (!item) throw Error('Title unavailable');
        check(admin(authorize()));
        if (!item.tmdbId || item.tmdbId < 1) continue;
        if (item.kind === 'movie') {
          const details = await getMovieDetails(item.tmdbId);
          check(admin(authorize()));
          for (const v of item.versions) await updateMovieMetadata(v.id, details);
        } else {
          const details = await getSeriesDetails(item.tmdbId);
          check(admin(authorize()));
          await upsertSeries(details, null);
        }
      }
      break;
    }
    default:
      throw Error('Unknown metadata action');
  }
  return { ok: true };
}

export function libraryClient(authorize: () => Profile, catalog: () => Promise<Catalog>): LibraryClient {
  const { shelves } = localMedia(() => authorize().id);
  return {
    async files(key, height) {
      const { items, bySeries } = await catalog();
      const item = items.find((i) => identity(i) === key);
      const state = useLibraryStore.getState();
      const target = item && playTargetFor(item, bySeries, state.incompleteFiles);
      if (!item || !target || state.incompleteFiles.has(target.filePath)) throw Error('Video unavailable.');
      if (height !== undefined) {
        check(admin(authorize()) && (height === 480 || height === 720));
        const row = (target.type === 'movie' ? state.movies : state.episodes).find((r) => r.id === target.id);
        if (!row) throw Error('Source unavailable');
        optimize(row, height);
      }
      const files = await companions(target.filePath);
      const user = authorize();
      return files
        .filter((f) => f.optimized || user.maturity === 'all')
        .map((f) => ({
          id: target.id,
          key,
          type: target.type,
          label: f.label,
          alternate: f.id,
          resume: f.optimized ? target.startTime : 0,
        }));
    },
    async read(since) {
      const value = await shelves.read(since);
      authorize();
      return value;
    },
    async save(change) {
      const value = await shelves.save(change);
      authorize();
      if (['local', 'art', 'reset', 'edit', 'refresh'].includes(change.action))
        await useLibraryStore.getState().reload();
      return value;
    },
    async index() {
      const value = await shelves.index();
      authorize();
      return value;
    },
    async artwork(key) {
      check(admin(authorize()));
      const item = (await catalog()).items.find((i) => identity(i) === key);
      if (!item?.tmdbId || item.tmdbId < 0) throw Error('Match this title first.');
      return artworkOptions(item.kind, item.tmdbId);
    },
    async queue(query) {
      const tracks = await shelves.queue(query);
      authorize();
      return tracks;
    },
  };
}
