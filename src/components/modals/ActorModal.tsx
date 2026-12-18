import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence } from 'framer-motion';
import { User } from 'lucide-react';
import type { MediaItem } from '../../types/media';
import { useLibraryStore, type ActorRef } from '../../store/useLibraryStore';
import { getPerson, getPersonTitles, type SearchResult, resize, type PersonInfo } from '../../services/tmdb';
import { formatRuntime } from '../../store/selectors';
import Artwork from '../common/Artwork';
import MaturityRating from '../common/MaturityRating';
import Dialog from '../common/Dialog';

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
  const [bioOpen, setBioOpen] = useState(false);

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

  const photo = person?.profile ?? actor.profile ?? null;
  const born = person?.birthday
    ? new Date(`${person.birthday}T12:00:00`).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
    : null;

  return (
    <Dialog onClose={() => openActor(null)} priority={110} size="xl" align="top" chrome="floating" label={actor.name} className="overflow-hidden">

        <div className="flex gap-8 bg-gradient-to-b from-nf-raised to-nf-surface p-10 pb-6">
          <div className="h-56 w-40 shrink-0 overflow-hidden rounded-md bg-nf-cardHover shadow-xl">
            {photo ? (
              <img src={photo} alt={actor.name} className="h-full w-full object-cover" />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-nf-muted">
                <User className="h-16 w-16" />
              </div>
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-3 pt-2">
            <h2 className="text-4xl font-black leading-tight">{person?.name ?? actor.name}</h2>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-nf-secondary">
              {person?.known_for && <span>{person.known_for === 'Acting' ? 'Actor' : person.known_for}</span>}
              {born && <span>Born {born}</span>}
              {person?.place_of_birth && <span>{person.place_of_birth}</span>}
            </div>
            {person?.biography && (
              <div>
                <p className={`text-[15px] leading-relaxed text-nf-soft ${bioOpen ? '' : 'line-clamp-5'}`}>{person.biography}</p>
                {person.biography.length > 420 && (
                  <button onClick={() => setBioOpen(!bioOpen)} className="mt-1 text-sm font-semibold text-white hover:underline">
                    {bioOpen ? 'Less' : 'More'}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {(!browse || !!credits.length) && <section className="px-10 pb-10">
          <h3 className="mb-5 text-2xl font-bold">
            In Your Library <span className="text-base font-normal text-nf-muted">· {credits.length} title{credits.length === 1 ? '' : 's'}</span>
          </h3>
          {credits.length ? (
            <div className="grid grid-cols-3 gap-4">
              {credits.map(({ item, role }) => (
                <button
                  key={item.key}
                  onClick={() => {
                    actor.dismissTitle?.();
                    openActor(null);
                    openDetail(item.key);
                  }}
                  className="overflow-hidden rounded-md bg-nf-card text-left transition-colors hover:bg-nf-cardHover"
                >
                  <div className="relative aspect-video">
                    <Artwork src={resize(item.backdrop, 'w500')} alt={item.title} fallbackTitle={item.title} className="h-full w-full" />
                    <span className="text-shadow absolute bottom-2 left-2 line-clamp-1 max-w-[90%] text-sm font-bold">{item.title}</span>
                  </div>
                  <div className="space-y-1 p-3 text-sm">
                    <div className="flex items-center gap-2">
                      <MaturityRating rating={item.certification} />
                      <span className="text-nf-secondary">{item.year}</span>
                      <span className="text-nf-secondary">
                        {item.kind === 'movie' ? formatRuntime(item.runtime) : `${item.seasonCount} Season${item.seasonCount === 1 ? '' : 's'}`}
                      </span>
                    </div>
                    {role && <div className="truncate text-xs text-nf-muted">{role}</div>}
                  </div>
                </button>
              ))}
            </div>
          ) : (
            <p className="text-nf-secondary">Nothing else with {actor.name} in your library yet.</p>
          )}
        </section>}
        {browse && <Filmography actor={actor} owned={items} />}
    </Dialog>
  );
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
      <Credits key={kind} label={kind === 'movie' ? 'Movies' : 'TV shows'} items={titles?.filter(t => t.kind === kind) ?? []} actor={actor} />)}
  </div>;
}

function Credits({ label, items, actor }: { label: string; items: SearchResult[]; actor: ActorRef }) {
  const [limit, setLimit] = useState(10);
  if (!items.length) return null;
  return <section aria-label={label}>
    <h3 className="mb-4 text-xl font-semibold">{label}</h3>
    <div className="grid grid-cols-3 gap-4 md:grid-cols-5">
      {items.slice(0, limit).map(item => <button key={item.id} className="group min-w-0 rounded-md text-left" onClick={() => {
        actor.dismissTitle?.();
        const state = useLibraryStore.getState();
        state.openActor(null);
        state.openBrowseEntry({ item });
      }}>
        <Artwork src={item.poster ?? item.backdrop} alt="" fallbackTitle={item.title}
          className="aspect-[2/3] w-full rounded-md transition-shadow group-hover:ring-2 group-hover:ring-white" />
        <span className="mt-2 block truncate text-sm font-semibold">{item.title}</span>
        <span className="text-xs text-nf-muted">{item.year}</span>
      </button>)}
    </div>
    {limit < items.length && <button className="nf-btn-ghost mt-4" onClick={() => setLimit(n => n + 20)}>More {label.toLowerCase()}</button>}
  </section>;
}
