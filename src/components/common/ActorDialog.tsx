import {FavoritePerson} from '../library/Actions';
import { useState, type ReactNode } from 'react';
import { Info, User } from 'lucide-react';
import type { PersonInfo, SearchResult } from '../../services/tmdb';
import { contextActions, copyText } from '../../lib/contextActions';
import { formatRuntime } from '../../store/selectors';
import Artwork from './Artwork';
import MaturityRating from './MaturityRating';
import Dialog from './Dialog';

type Credit = {
  item: { key: string; backdrop: string | null; title: string; year: number | null; certification: string | null;
    kind: 'movie' | 'tv'; runtime: number | null; seasonCount: number };
  role: string;
};
export function ActorDialog({ actor, person, browse, credits, close, openLocal, onLocalMenu, children }: {
  onLocalMenu?: (e: React.MouseEvent, key: string) => void;
  actor: { id?:number; name: string; profile?: string | null }; person: PersonInfo | null; browse: boolean; credits: Credit[];
  close: () => void; openLocal: (key: string) => void; children: ReactNode;
}) {
  const [bioOpen, setBioOpen] = useState(false);
  const photo = person?.profile ?? actor.profile ?? null;
  const born = person?.birthday
    ? new Date(`${person.birthday}T12:00:00`).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
    : null;

  return (
    <Dialog onClose={close} priority={110} size="xl" align="top" chrome="floating" label={actor.name} className="overflow-hidden">

        <div className="flex gap-4 sm:gap-8 bg-gradient-to-b from-nf-raised to-nf-surface p-5 pr-12 sm:p-10 sm:pb-6">
          <div className="h-28 w-20 sm:h-56 sm:w-40 shrink-0 overflow-hidden rounded-md bg-nf-cardHover shadow-xl">
            {photo ? (
              <img src={photo} alt={actor.name} className="h-full w-full object-cover" />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-nf-muted">
                <User className="h-16 w-16" />
              </div>
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-3 pt-2">
            <h2 className="text-2xl sm:text-4xl font-black leading-tight">{person?.name ?? actor.name}</h2>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-nf-secondary">
              {person?.known_for && <span>{person.known_for === 'Acting' ? 'Actor' : person.known_for}</span>}
              {born && <span>Born {born}</span>}
              {person?.place_of_birth && <span>{person.place_of_birth}</span>}
            </div>
            <FavoritePerson person={{id:actor.id??person?.id, name:person?.name??actor.name,profile:photo}}/>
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

        {(!browse || !!credits.length) && <section className="px-5 sm:px-10 pb-10">
          <h3 className="mb-5 text-2xl font-bold">
            In Your Library <span className="text-base font-normal text-nf-muted">· {credits.length} title{credits.length === 1 ? '' : 's'}</span>
          </h3>
          {credits.length ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
              {credits.map(({ item, role }) => (
                <button
                  key={item.key}
                  data-context-title={item.key}
                  onContextMenu={event => onLocalMenu?.(event, item.key)}
                  onClick={() => openLocal(item.key)}
                  className="overflow-hidden rounded-md bg-nf-card text-left transition-colors hover:bg-nf-cardHover"
                >
                  <div className="relative aspect-video">
                    <Artwork src={item.backdrop} alt={item.title} fallbackTitle={item.title} className="h-full w-full" />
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
        {browse && children}
    </Dialog>
  );
}

export function Credits({ label, items, onSelect, onMenu }: {
  onMenu?: (e: React.MouseEvent, item: SearchResult) => void;
  label: string; items: SearchResult[]; onSelect: (item: SearchResult) => void }) {
  const [limit, setLimit] = useState(10);
  if (!items.length) return null;
  return <section aria-label={label}>
    <h3 className="mb-4 text-xl font-semibold">{label}</h3>
    <div className="grid grid-cols-3 gap-4 md:grid-cols-5">
      {items.slice(0, limit).map(item => <button key={item.id} data-context-card="" onContextMenu={e => onMenu ? onMenu(e, item) :
        contextActions(e, item.title, [{ label: 'More info', icon: Info, onSelect: () => onSelect(item) }, copyText(item.title)])} className="group min-w-0 rounded-md text-left" onClick={() => onSelect(item)}>
        <Artwork src={item.poster ?? item.backdrop} alt="" fallbackTitle={item.title}
          className="aspect-[2/3] w-full rounded-md transition-shadow group-hover:ring-2 group-hover:ring-white" />
        <span className="mt-2 block truncate text-sm font-semibold">{item.title}</span>
        <span className="text-xs text-nf-muted">{item.year}</span>
      </button>)}
    </div>
    {limit < items.length && <button className="nf-btn-ghost mt-4" onClick={() => setLimit(n => n + 20)}>More {label.toLowerCase()}</button>}
  </section>;
}
