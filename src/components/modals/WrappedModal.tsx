import { useEffect, useState } from 'react';
import type { YearSummary } from '../../lib/activity';
import { errorMessage } from '../../lib/errors';
import { localMedia } from '../../services/libraryHost';
import { useLibraryStore } from '../../store/useLibraryStore';
import type { Profile } from '../../types/media';
import { WrappedView } from '../common/WrappedView';
export { MusicWrapped, GamesWrapped } from '../common/WrappedView';

function ProfileWrapped({ profile }: { profile: Profile }) {
  const setOverlay = useLibraryStore((s) => s.setOverlay);
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const [summary, setSummary] = useState<YearSummary>();
  const [error, setError] = useState('');
  const [retry, refresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void localMedia(() => profile.id).wrapped(year, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setSummary(data);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(errorMessage(err));
      });
    return () => controller.abort();
  }, [profile, year, retry]);

  const current = summary?.year === year ? summary : undefined;
  return (
    <WrappedView
      profile={profile}
      close={() => setOverlay(null)}
      years={[...new Set([thisYear, ...(summary?.years ?? [year])])].sort((a, b) => b - a)}
      year={year}
      setYear={setYear}
      stats={current?.stats}
      musicStats={current?.musicStats}
      gameStats={__GAMES__ && profile.maturity === 'all' ? current?.gameStats : null}
      loaded={!!current}
      error={error}
      retry={() => refresh((n) => n + 1)}
    />
  );
}

export default function WrappedModal() {
  const profile = useLibraryStore((s) => s.activeProfile);
  if (!profile) return null;
  return <ProfileWrapped key={profile.id} profile={profile} />;
}
