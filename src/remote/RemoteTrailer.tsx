import { useCallback, useState } from 'react';
import { Clapperboard } from 'lucide-react';
import TrailerView from '../components/player/TrailerView';
import type { SearchResult } from '../services/tmdb';
import type { resolveTrailer } from '../services/trailers';
import type { RemoteWho } from './RemoteBits';
import { api } from './api';
import { useBackToClose } from './backStack';

export default function RemoteTrailer({ item, who, onWatch }: { item: SearchResult; who: RemoteWho; onWatch?: (open: boolean) => void }) {
  const [open, show] = useState(false);
  const close = () => { show(false); onWatch?.(false); };
  return <>
    <button type="button" className="nf-circle-btn size-11" title="Watch trailer" aria-label="Watch trailer"
      onClick={e => { e.currentTarget.focus({ preventScroll: true }); show(true); onWatch?.(true); }}>
      <Clapperboard size={20} />
    </button>
    {open && <RemoteTrailerView item={item} who={who} close={close} />}
  </>;
}

export function RemoteTrailerView({ item, who, close }: { item: SearchResult; who: RemoteWho; close: () => void }) {
  useBackToClose(true, close);
  const resolve = useCallback<typeof resolveTrailer>(({ kind, tmdbId }, refresh, progressive) =>
    api('/catalog/trailer', { body: { kind, id: tmdbId, refresh, progressive, profile: who.id, key: who.key }, timeout: 30000 }),
    [who.id, who.key]);
  return <TrailerView item={item} resolveTrailer={resolve} onClose={close} />;
}
