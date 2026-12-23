import { useMemo } from 'react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { localMedia } from '../../services/libraryHost';
import type { HistoryClient } from '../../lib/activity';
import { invalidateDiscovery } from '../../hooks/useDiscovery';
import HistoryView from '../common/HistoryView';

export default function HistoryModal() {
  const setOverlay = useLibraryStore((s) => s.setOverlay);
  const profile = useLibraryStore((s) => s.activeProfile);
  const source = useMemo<HistoryClient | undefined>(() => {
    if (!profile) return;
    const { history } = localMedia(() => profile.id);
    return {
      read: history.read,
      remove: async (r) => {
        await history.remove(r);
        invalidateDiscovery(profile);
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
        if (r.key && items.some((i) => i.key === r.key)) {
          setOverlay(null);
          openDetail(r.key);
        }
      }}
    />
  );
}
