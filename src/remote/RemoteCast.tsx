import { useCardMenu } from './RemoteMenus';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ActorDialog, Credits } from '../components/common/ActorDialog';
import CastGrid from '../components/common/CastGrid';
import type { PersonInfo, SearchResult } from '../services/tmdb';
import type { CastMember } from '../types/media';
import type { RemoteWho } from './RemoteBits';
import type { RemoteItem } from './types';
import { api, qs } from './api';
import { useBackToClose } from './backStack';

type Bio = { person: PersonInfo | null; credits: { item: RemoteItem; role: string }[] };
type Actions = { who: RemoteWho; open: (key: string) => void; select?: (item: SearchResult) => void };
export default function RemoteCast({ people, title, inline, ...actions }: Actions & { people: CastMember[]; title?:string; inline?: boolean }) {
  const [actor, choose] = useState<CastMember>();
  useBackToClose(!!actor, () => choose(undefined));
  return <>
    {inline ? people.map((person,n) => <span key={person.id??person.name}>
      {n>0 && ', '}<button className="rounded hover:underline" onClick={() => choose(person)}>{person.name}</button>
    </span>) : <CastGrid title={title} people={people} onOpen={choose} />}
    {actor && createPortal(<PersonPage actor={actor} {...actions} close={() => choose(undefined)} />, document.body)}
  </>;
}

export function PersonPage({ actor, who, open, select, close }: Actions & { actor: CastMember; close: () => void }) {
  const menu = useCardMenu();
  const [bio, setBio] = useState<Bio>();
  const [titles, setTitles] = useState<SearchResult[]>();
  const [failed, fail] = useState(false);
  const [attempt, retry] = useState(0);
  const browse = !!select;
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    const access = { profile: who.id, key: who.key };
    async function load() {
      fail(false);
      const data = await api<Bio>('/catalog/person' + qs({ ...access, id: actor.id, name: actor.name }), { signal });
      if (signal.aborted) return;
      setBio(data);
      const id = actor.id ?? data.person?.id;
      if (!browse || !id) { setTitles([]); return; }
      const rows = await api<SearchResult[]>('/catalog/credits' + qs({ ...access, id }), { signal });
      const owned = new Set(data.credits.map(({ item }) => item.kind + ':' + item.tmdbId));
      if (!signal.aborted) setTitles(rows.filter(t => !owned.has(t.kind + ':' + t.id)));
    }
    void load().catch(() => { if (!signal.aborted) fail(true); });
    return () => controller.abort();
  }, [who.id, who.key, browse, actor, attempt]);

  return <ActorDialog actor={{ id:actor.id, name: actor.name, profile: actor.profile_path }} person={bio?.person ?? null}
    onLocalMenu={(event, key) => {
      const credit = bio?.credits.find(c => c.item.key === key);
      if (credit) menu(event, credit.item, () => { close(); open(key); });
    }}
    browse={browse || !bio} close={close} credits={bio?.credits ?? []} openLocal={key => { close(); open(key); }}>
    <div className="space-y-8 px-5 pb-10 sm:px-10">
      {failed ? <button className="nf-btn-ghost" onClick={() => retry(n => n + 1)}>Retry missing credits</button> :
        !titles ? <p role="status">Loading credits…</p> : !titles.length && <p className="text-nf-secondary">No additional credits available.</p>}
      {select && (['movie', 'tv'] as const).map(kind => <Credits key={kind} label={kind === 'movie' ? 'Movies' : 'TV shows'}
        onMenu={(event, item) => menu(event, item, () => { close(); select(item); })}
        items={titles?.filter(t => t.kind === kind) ?? []} onSelect={item => { close(); select(item); }} />)}
    </div>
  </ActorDialog>;
}
