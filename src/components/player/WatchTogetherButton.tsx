import { Users } from 'lucide-react';
import { TogetherPanel } from '../../remote/TogetherPanel';
import { createParty, joinParty, leaveParty, refreshParties, setPartyWait, useDesktopParty } from '../../services/watchpartyDesktop';

export default function WatchTogetherButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  const state = useDesktopParty(s => s.state);
  const count = state?.members.length ?? 0;
  return (
    <button type="button" aria-expanded={active} onClick={onClick}
      aria-label={state ? `Watch together: ${count} watching` : 'Watch together'} title="Watch together"
      className={`flex h-12 items-center justify-center gap-1.5 rounded-full text-white transition-transform duration-150 hover:scale-125 ${active ? 'scale-110' : ''} ${state ? 'bg-white/15 px-3' : 'w-12'}`}>
      <Users className="h-8 w-8" />
      {state && <span className="text-base font-semibold tabular-nums">{count}</span>}
    </button>
  );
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
