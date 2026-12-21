import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import useCatalogQuery from '../../../hooks/useCatalogQuery';
import { useSectionState } from '../../../lib/sectionMemory';
import {
  albumKey, artistsFrom, inGenre, musicSources, recentFrom,
  type CatalogAlbum, type CatalogArtist, type ChartSong, type MusicBatch,
} from '../../../services/musicCatalog';
import { artistKey, explorationMix, musicPicks, spreadArtists, suggestible, type Example } from '../../../services/musicDiscovery';
import { MusicCatalogClient } from './CatalogClient';
import { AutoMore, MusicGrid } from './MusicArt';

interface StreamProps {
  page: string;
  initial?: ReactNode[];
  publicPool: CatalogAlbum[];
  shown: CatalogAlbum[];
  hits?: ChartSong[];
  examples: Example[];
  blocked: Set<string>;
  owned: Set<string>;
  tiles: (albums: CatalogAlbum[]) => ReactNode[];
  bubbles: (artists: CatalogArtist[]) => ReactNode[];
  songs: (hits: ChartSong[]) => ReactNode[];
}

// Only cache public metadata across views. This local ordering is discarded
// when the listener changes and earlier batches aren't scored again on scroll.
function batchRanker(page: string, examples: Example[], blocked: Set<string>, owned: Set<string>) {
  const cache = new WeakMap<MusicBatch, CatalogAlbum[]>();
  return (batch: MusicBatch) => {
    const previous = cache.get(batch);
    if (previous) return previous;
    const pool = batch.albums.filter(a => suggestible(a) && !blocked.has(artistKey(a.artist)));
    let ordered: CatalogAlbum[];
    switch (page) {
      case 'picks': ordered = musicPicks(examples, pool, owned, pool.length, true); break;
      case 'discover': ordered = explorationMix(examples, pool, owned); break;
      case 'new': ordered = recentFrom(pool).sort((a, b) => b.released!.localeCompare(a.released!)); break;
      case 'albums': case 'artists': ordered = pool; break;
      default: ordered = spreadArtists(pool.filter(a => inGenre(a, page)));
    }
    cache.set(batch, ordered);
    return ordered;
  };
}

function continuation({ page, shown, hits, blocked }: Pick<StreamProps, 'page' | 'shown' | 'hits' | 'blocked'>,
  batches: MusicBatch[], order: ReturnType<typeof batchRanker>) {
  const ids = new Set((hits ?? shown).map(a => a.id));
  const keys = new Set((hits ?? shown).map(a => albumKey(a.title, a.artist)));
  function unseen(a: CatalogAlbum | ChartSong) {
    if (ids.has(a.id)) return false;
    const key = albumKey(a.title, a.artist);
    if (keys.has(key)) return false;
    keys.add(key);
    ids.add(a.id);
    return true;
  }
  const albums: CatalogAlbum[] = [];
  const songs: ChartSong[] = [];
  const artists: CatalogArtist[] = [];
  const known = page === 'artists' ? artistsFrom(shown) : [];
  const names = new Set(known.map(a => artistKey(a.name)));
  const artistIds = new Set(known.map(a => a.id));
  let empty = 0;
  for (const batch of batches) {
    const before = albums.length + artists.length + songs.length;
    if (page === 'songs') {
      songs.push(...batch.songs.filter(a => !blocked.has(artistKey(a.artist)) && unseen(a)));
    } else if (page === 'artists') {
      for (const artist of artistsFrom(order(batch))) {
        const name = artistKey(artist.name);
        if (names.has(name) || artistIds.has(artist.id) || blocked.has(name)) continue;
        names.add(name);
        artistIds.add(artist.id);
        artists.push(artist);
      }
    } else {
      albums.push(...order(batch).filter(unseen));
    }
    empty = before === albums.length + artists.length + songs.length ? empty + 1 : 0;
  }
  return { albums, artists, songs, empty };
}

export function MusicStream(props: StreamProps) {
  const { page, publicPool, shown, hits, examples, blocked, owned } = props;
  const { chartCountry, moreMusic } = useContext(MusicCatalogClient);
  const country = chartCountry().toLowerCase();
  const sources = useMemo(() => musicSources(page, publicPool, country), [page, publicPool, country]);
  const name = 'stream:' + page + ':' + country;
  const [pages, setPages] = useSectionState<{ source: string; batch: MusicBatch }[]>('music:' + name, []);
  const [request, setRequest] = useState<string>();
  const result = useCatalogQuery(request ? 'music:' + country + ':' + request : null, () => moreMusic(request!), 3 * 3600_000);
  useEffect(() => {
    if (!request || !result.data) return;
    const batch = result.data;
    setPages(old => [...old, { source: request, batch }]);
    setRequest(undefined);
  }, [request, result.data, setPages]);
  const loaded = new Set(pages.map(p => p.source));
  const next = sources.find(source => !loaded.has(source));
  const order = useMemo(() => batchRanker(page, examples, blocked, owned), [page, examples, blocked, owned]);
  const more = useMemo(() => continuation({ page, shown, hits, blocked }, pages.map(p => p.batch), order),
    [page, shown, hits, blocked, pages, order]);
  // After a run of duplicate releases a manual request should restart
  // automatic paging, even if the next market also overlaps.
  const [resumeAt, setResumeAt] = useState(0);
  const paused = more.empty >= 3 && pages.length - resumeAt >= 3;
  const footer = result.error ? <div role="alert" className="flex items-center justify-center gap-3 py-6 text-sm text-white/65">
    Couldn’t load more music.
    <button type="button" className="nf-btn-ghost" onClick={result.retry}>Retry</button>
    <button type="button" className="nf-btn-ghost" onClick={() => {
      setPages(old => [...old, { source: request!, batch: { albums: [], songs: [] } }]);
      setRequest(undefined);
    }}>Skip</button>
  </div> : request ? <p role="status" className="py-6 text-center text-sm text-white/60">Loading more music…</p> :
    next && <>
      {paused && <p role="status" className="mt-6 text-center text-sm text-white/60">No new music in the last three batches.</p>}
      <AutoMore key={next} auto={!paused} load={() => {
        if (paused) setResumeAt(pages.length);
        setRequest(next);
      }} />
    </>;
  const list = useMemo(() => page === 'artists' ? props.bubbles(more.artists) :
    page === 'songs' ? props.songs(more.songs) : props.tiles(more.albums), [page, more, props.bubbles, props.songs, props.tiles]);
  // Continuations share the same grid tracks and reveal limit. Starting a
  // second grid strands the last few tiles on a row of their own.
  if (page !== 'songs' && page !== 'albums') return <MusicGrid name={name} items={[...(props.initial ?? []), ...list]}
    artists={page === 'artists'} footer={footer} />;
  if (!list.length) return footer;
  return <div className="mt-8 [overflow-anchor:none]">
    <h3 className="nf-row-title mb-4">Around the world</h3>
    <MusicGrid name={name} items={list} songs={page === 'songs'} footer={footer} />
  </div>;
}
