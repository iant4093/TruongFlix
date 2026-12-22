import { useMemo, type ReactNode } from 'react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { profileSync } from '../../services/profileSync';
import { useProfileSync } from '../../lib/profileStore';
import { libraryClient } from '../../services/library';
import { playQueue } from '../../services/player';
import { isAdmin } from '../../services/profilelock';
import { useMenu } from '../common/ContextMenu';
import { Membership } from './Actions';
import { LibraryProvider } from './Provider';

export default function DesktopLibrary({ children }: { children: ReactNode }) {
  const profile = useLibraryStore((s) => (s.profileGate ? null : s.activeProfile));
  const id = profile?.id;
  const collection = useMenu((s) => s.collection);
  const client = useMemo(
    () =>
      libraryClient(
        () => {
          const s = useLibraryStore.getState();
          if (s.profileGate || !s.activeProfile || s.activeProfile.id !== id) throw Error('Profile changed');
          return s.activeProfile;
        },
        async () => {
          const s = useLibraryStore.getState();
          return { items: s.items, bySeries: s.episodesBySeries };
        }
      ),
    [id]
  );
  const sync = useMemo(() => profileSync(() => {
    const {activeProfile,profileGate} = useLibraryStore.getState();
    if (profileGate || !activeProfile || activeProfile.id !== id) throw Error('Profile changed');
    return activeProfile;
  }, client), [id, client]);
  useProfileSync(id, sync);
  if (!profile) return <>{children}</>;
  return (
    <LibraryProvider
      key={profile.id + profile.maturity + (profile.video_access ?? '')}
      profile={profile.id}
      admin={isAdmin(profile)}
      client={client}
      unrestricted={profile.maturity === 'all'}
      play={(queue) => void playQueue(queue)}
    >
      {children}
      {collection && <Membership item={collection} close={() => useMenu.setState({ collection: undefined })} />}
    </LibraryProvider>
  );
}
