import { useEffect, useMemo, useState } from 'react';
import { useBackToClose } from './backStack';
import { remoteMedia } from './libraryClient';
import { errorMessage } from '../lib/errors';
import type { RemoteProfile } from './types';
import type { YearSummary } from '../lib/activity';
import HistoryView from '../components/common/HistoryView';
import { WrappedView } from '../components/common/WrappedView';

export default function RemoteActivity({
  kind,
  who,
  open,
  close,
  onAuthError,
}: {
  kind: 'history' | 'wrapped';
  who: { id: number; key?: string; profile: RemoteProfile };
  open: (key: string) => void;
  close: () => void;
  onAuthError: (error: unknown) => void;
}) {
  const dismiss = useBackToClose(true, close);
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [summary, show] = useState<YearSummary>();
  const [error, fail] = useState('');
  const [retry, refresh] = useState(0);
  const viewer = useMemo(() => remoteMedia(() => ({ profile: who.id, key: who.key })), [who.id, who.key]);
  const { history } = viewer;
  useEffect(() => {
    if (kind !== 'wrapped') return;
    const controller = new AbortController();
    fail('');
    void viewer.wrapped(year, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) show(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          onAuthError(e);
          fail(errorMessage(e));
        }
      });
    return () => controller.abort();
  }, [viewer, year, kind, retry, onAuthError]);
  if (kind === 'history')
    return (
      <HistoryView
        profile={who.profile}
        source={history}
        close={close}
        open={(row) => {
          if (row.key) dismiss(() => open(row.key!));
        }}
      />
    );
  const current = summary?.year === year ? summary : undefined;
  return (
    <WrappedView
      profile={who.profile}
      close={close}
      years={summary?.years ?? [year]}
      year={year}
      setYear={setYear}
      stats={current?.stats}
      musicStats={current?.musicStats}
      gameStats={current?.gameStats}
      loaded={!!current}
      error={error}
      retry={() => refresh((n) => n + 1)}
    />
  );
}
