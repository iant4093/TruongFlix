import { UserRound } from 'lucide-react';
import type { CastMember } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import Artwork from './Artwork';

export default function CastCards({ people, onOpen }: {
  people: CastMember[];
  onOpen?: (person: CastMember) => void;
}) {
  if (!people.length) return null;
  return <section aria-label="Cast" className="mt-8">
    <h2 className="mb-3 text-lg font-semibold">Cast</h2>
    <div data-nav-row="" className="flex gap-3 overflow-x-auto pb-3">
      {people.map((person, index) => <button type="button" key={person.id ?? person.name + index}
        data-cast="" className="group w-36 shrink-0 overflow-hidden rounded-xl bg-white/[.055] text-left transition-colors hover:bg-white/10 sm:w-40"
        onClick={() => onOpen ? onOpen(person) : useLibraryStore.getState().openActor({
          name: person.name, id: person.id, profile: person.profile_path,
        })}>
        <Artwork src={person.profile_path ?? null} alt="" className="aspect-[3/4] w-full"
          fallback={<UserRound className="h-12 w-12 text-white/30" />} />
        <span className="block p-3">
          <span title={person.name} className="block truncate text-sm font-semibold">{person.name}</span>
          <span title={person.character} className="mt-1 block h-4 truncate text-xs text-white/65">{person.character}</span>
        </span>
      </button>)}
    </div>
  </section>;
}
