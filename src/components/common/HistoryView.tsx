import { useEffect, useCallback, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { FullScreenOverlay, OverlayCloseButton } from '../common/Dialog';
import SearchField from '../common/SearchField';
import { formatDuration } from '../../lib/format';
import ProfileAvatar from '../common/ProfileAvatar';

import type { ActivityEntry, HistoryClient } from '../../lib/activity';
import type { Profile } from '../../types/media';
import { errorMessage } from '../../lib/errors';

const PAGE = 100;

function label(r: ActivityEntry) {
  if (r.media_type === 'movie') return { title: r.title ?? 'Unknown', sub: '' };
  const code = r.season_number != null ? `Season ${r.season_number}: Episode ${r.episode_number}` : '';
  return {
    title: r.series_title ?? 'Unknown show',
    sub: [code, r.title ? `“${r.title}”` : ''].filter(Boolean).join(' '),
  };
}

export default function HistoryView({
  profile,
  source,
  close,
  open,
}: {
  profile: Pick<Profile, 'id' | 'name' | 'color' | 'maturity'>;
  source: HistoryClient;
  close: () => void;
  open: (row: ActivityEntry) => void;
}) {
  const [log, setLog] = useState<ActivityEntry[]>([]);
  const [query, setQuery] = useState('');
  const [total, setTotal] = useState(0);
  const [count, setCount] = useState(0);
  const [error, fail] = useState('');
  const [loading, setLoading] = useState(true);
  const [removing, setRemoving] = useState(false);
  const busy = loading || removing;
  const page = useRef(0);
  const [retry, refresh] = useState(0);
  const load = useCallback(
    async (offset: number, signal: AbortSignal) => {
      fail('');
      try {
        const result = await source.read(query, offset, PAGE, signal);
        if (signal.aborted) return;
        setLog((rows) => (offset ? [...rows, ...result.rows] : result.rows));
        setTotal(result.total);
        setCount(result.count);
      } catch (e) {
        if (!signal.aborted) fail(errorMessage(e));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [source, query]
  );
  const [more, setMore] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    if (!more) setLog([]);
    page.current++;
    setLoading(true);
    const wait = window.setTimeout(() => void load(more, controller.signal), query && !more ? 220 : 0);
    return () => {
      window.clearTimeout(wait);
      controller.abort();
    };
  }, [load, retry, more]);

  const remove = async (r: ActivityEntry) => {
    if (busy || profile.id !== r.profile_id) return;
    const original = page.current;
    setRemoving(true);
    try {
      await source.remove(r);
      if (original !== page.current) {
        // A new search can also match this entry. Re-read its own counts
        // instead of subtracting a row from a different result set.
        setMore(0);
        refresh(n => n + 1);
        return;
      }
      setLog((rows) => rows.filter((x) => x !== r));
      setCount((n) => n - 1);
      setTotal((n) => n - r.seconds);
    } catch (e) {
      fail(errorMessage(e));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <FullScreenOverlay onClose={close} label="Viewing activity" priority={140}>
      <div className="mx-auto max-w-4xl px-4 sm:px-8 pb-20 pt-10">
        <div className="mb-8 flex items-center gap-4">
          {profile && <ProfileAvatar color={profile.color} maturity={profile.maturity} size={44} />}
          <div className="flex-1">
            <h1 className="text-4xl font-semibold">Viewing activity</h1>
            <p className="text-sm text-nf-secondary">
              {profile?.name} · {count} entr{count === 1 ? 'y' : 'ies'} · {formatDuration(total)} watched
            </p>
          </div>
          <OverlayCloseButton onClose={close} />
        </div>

        <SearchField
          className="mb-4"
          value={query}
          onChange={(value) => {
            setMore(0);
            setQuery(value);
          }}
          ariaLabel="Search your history"
          placeholder="Search your history"
        />

        {error && (
          <div role="alert">
            {error}{' '}
            <button
              className="nf-btn-info"
              onClick={() => {
                setMore(0);
                refresh((n) => n + 1);
              }}
            >
              Try again
            </button>
          </div>
        )}
        {count === 0 ? (
          busy || error ? null : (
            <p className="py-16 text-center text-nf-secondary">
              {query ? 'No matches.' : 'Nothing here yet. Titles appear after you watch them.'}
            </p>
          )
        ) : (
          <div className="divide-y divide-white/10 border-y border-white/10">
            {log.map((r, i) => {
              const l = label(r);
              return (
                <div
                  key={`${r.profile_id}-${r.media_type}-${r.media_id}-${r.day}-${i}`}
                  className="group flex items-center gap-2 py-3 text-sm sm:gap-6"
                >
                  <span className="w-16 shrink-0 sm:w-24 tabular-nums text-nf-secondary">
                    {new Date(`${r.day}T12:00:00`).toLocaleDateString(undefined, {
                      month: 'numeric',
                      day: 'numeric',
                      year: '2-digit',
                    })}
                  </span>
                  <button
                    onClick={() => open(r)}
                    disabled={r.available === false}
                    className="min-w-0 flex-1 truncate text-left hover:underline"
                  >
                    <span className="font-semibold">{l.title}</span>
                    {l.sub && <span className="text-nf-secondary">: {l.sub}</span>}
                  </button>
                  <span className="w-16 shrink-0 text-right tabular-nums text-nf-muted">
                    {formatDuration(r.seconds)}
                  </span>
                  <button
                    onClick={() => void remove(r)}
                    title="Hide from viewing history"
                    aria-label={`Hide ${l.title} from viewing history`}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-nf-muted opacity-0 transition hover:bg-white/10 hover:text-white [@media(hover:none)]:opacity-100 focus-visible:opacity-100 group-hover:opacity-100"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {count > log.length && !error && (
          <div className="mt-6 text-center">
            <button
              disabled={busy}
              onClick={() => setMore(log.length)}
              className="border border-white/30 px-6 py-2 text-sm hover:border-white"
            >
              Show more
            </button>
          </div>
        )}
      </div>
    </FullScreenOverlay>
  );
}
