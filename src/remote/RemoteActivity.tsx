import { useEffect, useMemo, useState } from 'react';
import { useBackToClose } from './backStack';
import { api, qs } from './api';
import { errorMessage } from '../lib/errors';
import type { RemoteProfile } from './types';
import type { HistoryClient, YearSummary } from '../lib/activity';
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
  const auth = useMemo(() => ({ profile: who.id, key: who.key }), [who.id, who.key]);
  const history = useMemo<HistoryClient>(
    () => ({
      read: (q, offset, _limit, signal) => api('/activity' + qs({ ...auth, q, offset }), { signal }),
      remove: (row) =>
        api('/activity/hide', { body: { ...auth, day: row.day, type: row.media_type, id: row.media_id } }),
    }),
    [auth]
  );
  useEffect(() => {
    if (kind !== 'wrapped') return;
    const controller = new AbortController();
    fail('');
    void api<YearSummary>('/wrapped' + qs({ ...auth, year }), { signal: controller.signal })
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
  }, [auth, year, kind, retry, onAuthError]);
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
