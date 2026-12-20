import { TogetherButton, TogetherPanel } from '../../remote/TogetherPanel';
import { createParty, joinParty, leaveParty, refreshParties, setPartyWait, useDesktopParty } from '../../services/watchpartyDesktop';

export default function WatchTogetherButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  const count = useDesktopParty(s => s.state?.members.length);
  return <TogetherButton desktop active={active} count={count} onClick={onClick} />;
}

export function WatchTogetherMenu({ onClose }: { onClose: () => void }) {
  const { state, rooms, busy, error } = useDesktopParty();
  return (
    <TogetherPanel desktop state={state} rooms={rooms} busy={busy} error={error}
      onCreate={() => void createParty()} onJoin={code => void joinParty(code)}
      onLeave={() => void leaveParty()} onWait={setPartyWait}
      onRefresh={() => void refreshParties()} onClose={onClose} />
  );
}
