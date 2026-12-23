import { useLayoutEffect } from 'react';
import { TogetherButton, TogetherPanel } from '../../remote/TogetherPanel';
import { serverVideo } from '../../services/serverVideo';
import { createParty, joinParty, leaveParty, refreshParties, setPartyWait, useDesktopParty } from '../../services/watchpartyDesktop';
import { useLibraryStore } from '../../store/useLibraryStore';

export default function WatchTogetherButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  const count = useDesktopParty(s => s.state?.members.length);
  return <TogetherButton desktop active={active} count={count} onClick={onClick} />;
}

export function WatchTogetherMenu({ onClose }: { onClose: () => void }) {
  const { state, rooms, busy, error } = useDesktopParty();
  const scope = useLibraryStore(s => [s.activeProfile?.id, s.playerSession?.loadId, serverVideo(s.playerSession)?.request].join(':'));
  // Do not paint another viewer’s party names while this list is loading.
  useLayoutEffect(() => { useDesktopParty.setState({ rooms: null, error: '' }); }, [scope]);
  return (
    <TogetherPanel key={scope} desktop state={state} rooms={rooms} busy={busy} error={error}
      onCreate={() => void createParty()} onJoin={code => void joinParty(code)}
      onLeave={() => void leaveParty()} onWait={setPartyWait}
      onRefresh={() => void refreshParties()} onClose={onClose} />
  );
}
