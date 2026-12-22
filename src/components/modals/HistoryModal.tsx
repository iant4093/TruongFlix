import { useMemo } from 'react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { deleteWatchLogEntry, listWatchLog } from '../../services/db';
import { historyPage, type HistoryClient } from '../../lib/activity';
import { invalidateDiscovery } from '../../hooks/useDiscovery';
import HistoryView from '../common/HistoryView';

export default function HistoryModal() {
  const setOverlay = useLibraryStore((s) => s.setOverlay);
  const profile = useLibraryStore((s) => s.activeProfile);
  const source = useMemo<HistoryClient | undefined>(() => {
    if (!profile) return;
    let data: ReturnType<typeof listWatchLog> | undefined;
    return {
      read: async (q, offset, limit) => {
        data ??= listWatchLog(profile.id);
        return historyPage(
          (await data).filter((r) => r.profile_id === profile.id),
          q,
          offset,
          limit
        );
      },
      remove: async (r) => {
        await deleteWatchLogEntry(r.media_type, r.media_id, r.day, profile.id);
        invalidateDiscovery(profile);
        data = undefined;
      },
    };
  }, [profile]);
  if (!profile || !source) return null;
  return (
    <HistoryView
      key={profile.id}
      profile={profile}
      source={source}
      close={() => setOverlay(null)}
      open={(r) => {
        const { items, openDetail } = useLibraryStore.getState();
        const key =
          r.media_type === 'movie'
            ? items.find((i) => i.kind === 'movie' && i.versions.some((v) => v.id === r.media_id))?.key
            : 'tv-' + r.series_id;
        if (key && items.some((i) => i.key === key)) {
          setOverlay(null);
          openDetail(key);
        }
      }}
    />
  );
}
