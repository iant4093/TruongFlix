import { useState, type ReactNode } from 'react';
import { ShieldCheck, Smartphone } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import type { CheckClient } from '../../lib/following';
import { PhoneCode } from '../../remote/RemoteVerification';
import { useTvMode } from '../../lib/tvMode';
import AutoChecks, { type CheckPanelProps } from '../common/AutoChecks';
import Dialog from '../common/Dialog';
import SourceVerification from '../browse/SourceVerification';

const localCheck: CheckClient = async (action, request) =>
  (await import('../../services/autoCheck')).localCheck(action, request);

function DesktopPanel({ status, close, retry }: CheckPanelProps) {
  const [phone, setPhone] = useState(
    () => !!status.phoneOrigin && (useTvMode.getState().keyboard || useTvMode.getState().setting === 'on')
  );
  return (
    <Dialog title="Verify auto-downloads" priority={210} size="xl" icon={<ShieldCheck size={20} />} onClose={close}>
      {phone && status.phoneOrigin ? (
        <PhoneCode origin={status.phoneOrigin} token={status.token!} />
      ) : (
        <SourceVerification requestId={status.native!} onRetry={retry} onCancel={close} />
      )}
      {status.phoneOrigin && (
        <div className="mt-4 flex gap-2">
          <button className="nf-btn-info" onClick={() => setPhone(!phone)}>
            <Smartphone size={16} />
            {phone ? 'Verify here' : 'Use phone'}
          </button>
          {phone && (
            <button className="nf-btn-ghost" onClick={retry}>
              Retry verification
            </button>
          )}
        </div>
      )}
    </Dialog>
  );
}

export default function DesktopChecks({ children, quiet }: { children: ReactNode; quiet: boolean }) {
  const profile = useLibraryStore((s) =>
    !s.profileGate && s.activeProfile?.maturity === 'all' ? s.activeProfile.id : undefined
  );
  return (
    <AutoChecks client={localCheck} profile={profile} quiet={quiet} panel={(props) => <DesktopPanel {...props} />}>
      {children}
    </AutoChecks>
  );
}
