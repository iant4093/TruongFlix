import { UserRound } from 'lucide-react';
import type { CastMember } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import Artwork from './Artwork';

export default function CastCards({ people, onOpen }: {
  people: CastMember[];
  onOpen?: (person: CastMember) => void;
}) {
  if (!people.length) return null;
  return <section aria-label="Cast" className="mb-8 mt-3">
    <h2 className="mb-5 text-2xl font-bold">Cast</h2>
    <div data-nav-grid="" className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-5">
      {people.map((person, index) => <button type="button" key={person.id ?? person.name + index}
        data-cast="" className="group flex min-w-0 flex-col overflow-hidden rounded-xl bg-white/[.055] text-left transition-colors hover:bg-white/10"
        onClick={() => onOpen ? onOpen(person) : useLibraryStore.getState().openActor({
          name: person.name, id: person.id, profile: person.profile_path,
        })}>
        <Artwork src={person.profile_path ?? null} alt="" className="aspect-[3/4] w-full"
          fallback={<UserRound className="h-12 w-12 text-white/30" />} />
        <span className="block w-full px-3 py-3">
          <span title={person.name} className="line-clamp-2 text-sm font-semibold">{person.name}</span>
          <span title={person.character} className="mt-1 line-clamp-2 text-xs text-white/65">{person.character}</span>
        </span>
      </button>)}
    </div>
  </section>;
}
