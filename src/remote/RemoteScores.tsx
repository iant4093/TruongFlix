import { useEffect, useState } from 'react';
import type { RatingSlugs } from '../lib/ratingLinks';
import RatingLink from '../components/common/RatingLink';
import CriticScores from '../components/common/CriticScores';
import { api, qs } from './api';
import type { RemoteWho } from './RemoteBits';
import type { RemoteItem } from './types';

type Scores = RatingSlugs & { imdbId?: string | null; imdb?: number | null; rt?: number | null; metacritic?: number | null; letterboxd?: number | null };
const recent = new Map<string, { at: number; data: Scores }>();
const pending = new Map<string, Promise<Scores>>();

// Only mounted for the featured title and the open sheet. Never fan out per row.
function read(path: string) {
  const saved = recent.get(path);
  if (saved && Date.now() - saved.at < 300_000) return Promise.resolve(saved.data);
  const running = pending.get(path);
  if (running) return running;
  const task = api<Scores>(path, { timeout: 15_000 }).then(data => {
    recent.delete(path);
    recent.set(path, { at: Date.now(), data });
    if (recent.size > 100) recent.delete(recent.keys().next().value!);
    return data;
  }).finally(() => pending.delete(path));
  pending.set(path, task);
  return task;
}

export function RemoteScores({ who, kind, id, item, title }: {
  who: RemoteWho; kind: RemoteItem['kind']; id?: number | null; item?: RemoteItem; title?: string;
}) {
  const path = id ? '/scores' + qs({ profile: who.id, key: who.key, kind, id, item: item?.key, imdb: item?.imdbRating == null ? 1 : 0 }) : '';
  const [result, setResult] = useState<{ path: string; data: Scores }>();
  useEffect(() => {
    if (!path) return;
    let alive = true;
    void read(path).then(data => { if (alive) setResult({ path, data }); }).catch(() => {});
    return () => { alive = false; };
  }, [path]);
  const data = result?.path === path ? result.data : recent.get(path)?.data;
  const rating = item?.imdbRating ?? data?.imdb;
  const imdbId = item?.imdbId ?? data?.imdbId;
  const href = imdbId && /^tt[0-9]+$/.test(imdbId) ? 'https://www.imdb.com/title/' + imdbId + '/' : undefined;
  return <>
    {rating != null && <RatingLink site="IMDb" href={href} title={`IMDb: ${rating.toFixed(1)}/10`} className="inline-flex items-center gap-1.5">
      <span className="rounded-[3px] bg-[#f5c518] px-1 text-[11px] font-black leading-4 text-black">IMDb</span>
      <span className="font-semibold text-white">{rating.toFixed(1)}</span>
    </RatingLink>}
    <CriticScores item={{ kind, tmdbId: id, title: title ?? item?.title ?? '' }} ids={data}
      rt={item?.rtScore ?? data?.rt ?? null} metacritic={item?.metacritic ?? data?.metacritic ?? null} letterboxd={data?.letterboxd} />
  </>;
}
