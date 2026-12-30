import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../lib/errors';
import { catalogPage, type GameCatalog } from '../discovery';
import { fetchGameGenres, fetchNewest, fetchPopular } from '../source';

const FRESH_MS = 10 * 60_000;
const dayNumber = () => Math.floor(Date.now() / 86_400_000);
// Only the most recent source is kept. The cache contains public metadata, never profile picks.
let cache: { origin: string; time: number; day: number; seed: number; catalog: GameCatalog } | null = null;

async function initialCatalog(origin: string): Promise<GameCatalog> {
  const [popular, latest] = await Promise.allSettled([fetchPopular(origin), fetchNewest(origin)]);
  const rows = popular.status === 'fulfilled' ? popular.value : [];
  const newest = latest.status === 'fulfilled' ? latest.value.games : [];
  if (!rows.some(row => row.games.length) && !newest.length) {
    if (latest.status === 'rejected') throw latest.reason;
    if (popular.status === 'rejected') throw popular.reason;
    throw new Error('The game source returned no games.');
  }
  return { popular: rows, newest, page: 1, pages: latest.status === 'fulfilled' ? latest.value.totalPages : 1,
    sample: [], tags: [] };
}

export default function useGameCatalog(origin: string, searching: boolean) {
  const saved = cache?.origin === origin ? cache : null;
  const [catalog, setCatalog] = useState<GameCatalog | null>(saved?.catalog ?? null);
  const [seed, setSeed] = useState(saved?.seed ?? dayNumber());
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    if (!origin || searching) return;
    const current = ++generation.current;
    const cancel = () => { generation.current++; };
    const day = dayNumber();
    setError('');
    if (cache?.origin === origin && cache.day === day && Date.now() - cache.time < FRESH_MS) {
      setCatalog(cache.catalog);
      setSeed(cache.seed);
      setLoading(false);
      return cancel;
    }
    setLoading(true);
    // A search or a quick tab switch can supersede this render before the IPC calls start.
    void Promise.resolve().then(async () => {
      if (generation.current !== current) return;
      const base = await initialCatalog(origin);
      if (generation.current !== current) return;
      setCatalog(base);
      setSeed(day);
      // Show the first page immediately. Prefetch the next page and just one rotating
      // page further back, so the size of the catalog never dictates startup cost.
      const page = catalogPage(base.pages, day);
      const [next, sample, tags] = await Promise.all([
        base.pages > 1 ? fetchNewest(origin, 2).catch(() => null) : null,
        page ? fetchNewest(origin, page).catch(() => null) : null,
        fetchGameGenres(origin).catch(() => []),
      ]);
      if (generation.current !== current) return;
      const catalog = { ...base, page: next ? 2 : 1, newest: [...base.newest, ...(next?.games ?? [])],
        sample: sample?.games ?? [], tags };
      cache = { origin, time: Date.now(), catalog, day, seed: day };
      setCatalog(catalog);
    }).catch(e => {
      if (generation.current === current) setError(errorMessage(e));
    }).finally(() => { if (generation.current === current) setLoading(false); });
    return cancel;
  }, [origin, searching, reload]);

  const shuffle = async () => {
    if (loading || !catalog) return;
    const current = ++generation.current;
    const page = catalogPage(catalog.pages, seed + 1);
    setLoading(true);
    const sample = page && catalog.pages > 3 ? await fetchNewest(origin, page).catch(() => null) : null;
    if (generation.current !== current) return;
    const next = sample?.games.length ? { ...catalog, sample: sample.games } : catalog;
    if (cache?.origin === origin) cache = { ...cache, catalog: next, seed: seed + 1 };
    setSeed(seed + 1);
    setCatalog(next);
    setLoading(false);
  };
  return { catalog, seed, shuffle, loading, error, retry: () => setReload(value => value + 1) };
}
