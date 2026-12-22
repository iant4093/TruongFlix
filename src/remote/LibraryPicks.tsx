import { useMemo } from 'react';
import { useLibrary } from '../components/library/Provider';
import { showResume } from '../lib/library';
import type { RemoteItem, RemoteLibrary, RemoteRow } from './types';
import { Row, type RemoteWho } from './RemoteBits';
import RemoteFeatured, { asTitle } from './RemoteFeatured';

/** Home for libraries with no external film catalog. Use only titles already visible to this profile. */
export default function LibraryPicks({
  lib,
  kind,
  who,
  open,
  play,
  onListChange,
  blocked,
}: {
  lib: RemoteLibrary;
  kind: RemoteItem['kind'];
  who: RemoteWho;
  open: (key: string) => void;
  play: (key: string) => void;
  onListChange: (item: RemoteItem, added: boolean) => void;
  blocked: boolean;
}) {
  const {
    prefs: { settings },
  } = useLibrary()!;
  const { slides, rows } = useMemo(() => {
    const all = lib.all.filter((item) => item.kind === kind);
    const watching =
      lib.rows
        .find((row) => row.title === 'Continue Watching')
        ?.items.filter((i) => i.kind === kind && showResume(i, settings)) ?? [];
    const interests = new Map<string, number>();
    for (const item of all)
      if (item.watched || item.myList) {
        for (const genre of item.genres) interests.set(genre, (interests.get(genre) ?? 0) + 1);
      }
    const seen = new Set(watching.map((i) => i.key));
    const remaining = all.filter((i) => !seen.has(i.key));
    const unwatched = remaining.filter((i) => !i.watched);
    const score = (i: RemoteItem) => i.genres.reduce((s, g) => s + (interests.get(g) ?? 0), 0);
    const picks = unwatched
      .map((item) => ({ item, affinity: score(item) }))
      .sort((a, b) => b.affinity - a.affinity || (b.item.imdbRating ?? 0) - (a.item.imdbRating ?? 0))
      .map((v) => v.item);
    const rows: RemoteRow[] = [];
    const add = (title: string, items: RemoteItem[]) => {
      if (items.length) rows.push({ title, items: items.slice(0, 32) });
    };
    if (!settings.hidden.includes('continue')) add('Continue Watching', watching);
    add(interests.size ? 'Picks for You' : 'From Your Library', picks);
    if (!settings.hideWatched)
      add(
        'Watch Again',
        remaining.filter((i) => i.watched)
      );
    const candidates = rows.flatMap((row) => row.items);
    const art = candidates.filter((i) => i.backdrop);
    const slides = (art.length ? art : candidates).slice(0, 5).map((local) => ({
      local,
      title: asTitle(local),
      reason: local.genres.slice(0, 3).join(' · ') || 'In your library',
      resume: seen.has(local.key) && !!local.progress,
    }));
    return { rows, slides };
  }, [lib, kind, settings]);
  return (
    <>
      {!settings.noHero && (
        <RemoteFeatured
          slides={slides}
          who={who}
          play={play}
          open={({ local }) => local && open(local.key)}
          blocked={blocked}
          onListChange={onListChange}
          trailers
        />
      )}
      {rows.map((row) => (
        <Row key={kind + row.title} scope={'local-' + kind} row={row} open={open} />
      ))}
      {!rows.length && (
        <p className="px-[4%] py-10 text-nf-secondary">
          No {kind === 'movie' ? 'movies' : 'TV shows'} to suggest yet. Check your library for available titles.
        </p>
      )}
    </>
  );
}
