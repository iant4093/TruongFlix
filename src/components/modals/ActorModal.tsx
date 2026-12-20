import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence } from 'framer-motion';
import type { MediaItem } from '../../types/media';
import { useLibraryStore, type ActorRef } from '../../store/useLibraryStore';
import { getPerson, getPersonTitles, type SearchResult, type PersonInfo } from '../../services/tmdb';
import { ActorDialog, Credits } from '../common/ActorDialog';

/** Everything in your library featuring one cast or crew member. */
export default function ActorModal() {
  const actor = useLibraryStore((s) => s.actor);
  return <AnimatePresence>{actor && <ActorPage key={actor.id ?? actor.name} actor={actor} />}</AnimatePresence>;
}

function ActorPage({ actor }: { actor: ActorRef }) {
  const items = useLibraryStore((s) => s.items);
  const browse = useLibraryStore(s => s.activeProfile?.maturity === 'all' && !s.profileGate && !!s.settings.tmdb_api_key);
  const openActor = useLibraryStore((s) => s.openActor);
  const openDetail = useLibraryStore((s) => s.openDetail);
  const [person, setPerson] = useState<PersonInfo | null>(null);
  useEffect(() => {
    let alive = true;
    getPerson({ id: actor.id, name: actor.name })
      .then((p) => alive && setPerson(p))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [actor.id, actor.name]);

  const credits = useMemo(() => {
    const name = actor.name.toLowerCase();
    const out: { item: MediaItem; role: string }[] = [];
    for (const item of items) {
      const hit = item.cast.find((c) => (actor.id && c.id ? c.id === actor.id : c.name.toLowerCase() === name));
      if (hit) out.push({ item, role: hit.job ?? (hit.character ? `as ${hit.character}` : '') });
    }
    return out.sort((a, b) => (b.item.year ?? 0) - (a.item.year ?? 0));
  }, [items, actor]);

  return <ActorDialog actor={actor} person={person} browse={browse} credits={credits} close={() => openActor(null)}
    openLocal={key => { actor.dismissTitle?.(); openActor(null); openDetail(key); }}>
    <Filmography actor={actor} owned={items} />
  </ActorDialog>;
}

function Filmography({ actor, owned }: { actor: ActorRef; owned: MediaItem[] }) {
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let alive = true;
    setFailed(false);
    void Promise.allSettled([getPersonTitles('movie', actor), getPersonTitles('tv', actor)]).then(parts => {
      if (!alive) return;
      setFailed(parts.some(p => p.status === 'rejected'));
      setResults(parts.flatMap(p => p.status === 'fulfilled' ? p.value : []));
    });
    return () => { alive = false; };
  }, [actor, attempt]);
  const titles = useMemo(() => {
    const local = new Set(owned.map(i => i.kind + ':' + i.tmdbId));
    return results?.filter(i => !local.has(i.kind + ':' + i.id) && i.title !== 'Untitled');
  }, [results, owned]);
  return <div className="space-y-8 px-10 pb-10">
    {!titles && <p role="status">Loading credits…</p>}
    {failed && <button className="nf-btn-ghost" onClick={() => retry(n => n + 1)}>Retry missing credits</button>}
    {titles && !titles.length && !failed && <p className="text-nf-secondary">No additional credits available.</p>}
    {(['movie', 'tv'] as const).map(kind =>
      <Credits key={kind} label={kind === 'movie' ? 'Movies' : 'TV shows'} items={titles?.filter(t => t.kind === kind) ?? []} onSelect={item => {
        actor.dismissTitle?.();
        const state = useLibraryStore.getState();
        state.openActor(null);
        state.openBrowseEntry({ item });
      }} />)}
  </div>;
}
