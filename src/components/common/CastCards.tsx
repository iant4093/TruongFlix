import type { CastMember } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import CastGrid from './CastGrid';

export default function CastCards({ people, onOpen }: {
  people: CastMember[];
  onOpen?: (person: CastMember) => void;
}) {
  return <CastGrid people={people} onOpen={onOpen ?? (person => useLibraryStore.getState().openActor({
    name: person.name, id: person.id, profile: person.profile_path,
  }))} />;
}
