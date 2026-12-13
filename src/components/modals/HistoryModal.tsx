import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import type { WatchLogRow } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import { FullScreenOverlay, OverlayCloseButton } from '../common/Dialog';
import SearchField from '../common/SearchField';
import { deleteWatchLogEntry, listWatchLog } from '../../services/db';
import { formatDuration } from '../../lib/format';
import { invalidateDiscovery } from '../../hooks/useDiscovery';
import ProfileAvatar from '../common/ProfileAvatar';

const PAGE = 100;

function label(r: WatchLogRow) {
  if (r.media_type === 'movie') return { title: r.title ?? 'Unknown', sub: '' };
  const code = r.season_number != null ? `Season ${r.season_number}: Episode ${r.episode_number}` : '';
  return { title: r.series_title ?? 'Unknown show', sub: [code, r.title ? `“${r.title}”` : ''].filter(Boolean).join(' ') };
}

/** Netflix's "Viewing Activity": everything this profile watched, newest first. */
export default function HistoryModal() {
  const setOverlay = useLibraryStore((s) => s.setOverlay);
  const profile = useLibraryStore((s) => s.activeProfile);
  const items = useLibraryStore((s) => s.items);
  const openDetail = useLibraryStore((s) => s.openDetail);
  const [log, setLog] = useState<WatchLogRow[]>([]);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);

  useEffect(() => {
    let active = true;
    setLog([]);
    if (profile) void listWatchLog(profile.id).then(rows => {
      if (active) setLog(rows);
    });
    return () => { active = false; };
  }, [profile?.id]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = q ? log.filter((r) => `${r.title} ${r.series_title}`.toLowerCase().includes(q)) : log;
    return rows.filter(r => r.profile_id === profile?.id).sort((a, b) => b.day.localeCompare(a.day));
  }, [log, query, profile?.id]);
  const total = filtered.reduce((n, r) => n + r.seconds, 0);

  const open = (r: WatchLogRow) => {
    const key = r.media_type === 'movie' ? items.find((i) => i.kind === 'movie' && i.versions.some((v) => v.id === r.media_id))?.key : `tv-${r.series_id}`;
    if (key && items.some((i) => i.key === key)) {
      setOverlay(null);
      openDetail(key);
    }
  };

  const remove = async (r: WatchLogRow) => {
    if (!profile || profile.id !== r.profile_id) return;
    await deleteWatchLogEntry(r.media_type, r.media_id, r.day, profile.id);
    invalidateDiscovery(profile);
    setLog((l) => l.filter((x) => !(x.profile_id === r.profile_id && x.media_type === r.media_type && x.media_id === r.media_id && x.day === r.day)));
  };

  return (
    <FullScreenOverlay onClose={() => setOverlay(null)} label="Viewing activity" priority={140}>
      <div className="mx-auto max-w-4xl px-8 pb-20 pt-10">
        <div className="mb-8 flex items-center gap-4">
          {profile && <ProfileAvatar color={profile.color} maturity={profile.maturity} size={44} />}
          <div className="flex-1">
            <h1 className="text-4xl font-semibold">Viewing activity</h1>
            <p className="text-sm text-nf-secondary">
              {profile?.name} · {filtered.length} entr{filtered.length === 1 ? 'y' : 'ies'} · {formatDuration(total)} watched
            </p>
          </div>
          <OverlayCloseButton onClose={() => setOverlay(null)} />
        </div>

        <SearchField className="mb-4" value={query} onChange={setQuery} ariaLabel="Search your history" placeholder="Search your history" />

        {filtered.length === 0 ? (
          <p className="py-16 text-center text-nf-secondary">{log.length ? 'No matches.' : 'Nothing here yet. Titles appear after you watch them in the built-in player or VLC.'}</p>
        ) : (
          <div className="divide-y divide-white/10 border-y border-white/10">
            {filtered.slice(0, limit).map((r, i) => {
              const l = label(r);
              return (
                <div key={`${r.profile_id}-${r.media_type}-${r.media_id}-${r.day}-${i}`} className="group flex items-center gap-6 py-3 text-sm">
                  <span className="w-24 shrink-0 tabular-nums text-nf-secondary">
                    {new Date(`${r.day}T12:00:00`).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric', year: '2-digit' })}
                  </span>
                  <button onClick={() => open(r)} className="min-w-0 flex-1 truncate text-left hover:underline">
                    <span className="font-semibold">{l.title}</span>
                    {l.sub && <span className="text-nf-secondary">: {l.sub}</span>}
                  </button>
                  <span className="w-16 shrink-0 text-right tabular-nums text-nf-muted">{formatDuration(r.seconds)}</span>
                  <button
                    onClick={() => void remove(r)}
                    title="Hide from viewing history"
                    aria-label={`Hide ${l.title} from viewing history`}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-nf-muted opacity-0 transition hover:bg-white/10 hover:text-white focus-visible:opacity-100 group-hover:opacity-100"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {filtered.length > limit && (
          <div className="mt-6 text-center">
            <button onClick={() => setLimit(limit + PAGE)} className="border border-white/30 px-6 py-2 text-sm hover:border-white">
              Show more
            </button>
          </div>
        )}
      </div>
    </FullScreenOverlay>
  );
}
