import { contextActions, copyText } from '../../lib/contextActions';
import { UserRound } from 'lucide-react';
import type { CastMember } from '../../types/media';
import Artwork from './Artwork';

export default function CastGrid<T extends CastMember>({
  people,
  onOpen,
  title = 'Cast',
  selected,
}: {
  people: T[];
  onOpen?: (person: T) => void;
  title?: string;
  selected?: number | null;
}) {
  if (!people.length) return null;
  return (
    <section aria-label={title} className="mb-8 mt-3">
      <h2 className="mb-5 text-2xl font-bold">{title}</h2>
      <div data-nav-grid="" className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-5">
        {people.map((person, index) => (
          <button
            type="button"
            key={person.id ?? person.name + index}
            data-cast=""
            data-context-card="" onContextMenu={event => contextActions(event, person.name, [
              onOpen && { label: 'View filmography', icon: UserRound, onSelect: () => onOpen(person) },
              copyText(person.name, 'Copy name'),
              !!person.character && copyText(person.character, 'Copy character name'),
            ])}
            className="group flex min-w-0 flex-col overflow-hidden rounded-xl bg-white/[.055] text-left transition-colors enabled:hover:bg-white/10 aria-pressed:bg-white/15"
            disabled={!onOpen}
            aria-pressed={selected === undefined ? undefined : selected === person.id}
            onClick={() => onOpen?.(person)}
          >
            <Artwork
              src={person.profile_path ?? null}
              alt=""
              className="aspect-[3/4] w-full"
              fallback={<UserRound className="h-12 w-12 text-white/30" />}
            />
            <span className="block w-full px-3 py-3">
              <span title={person.name} className="line-clamp-2 text-sm font-semibold">
                {person.name}
              </span>
              {person.character && (
                <span title={person.character} className="mt-1 line-clamp-2 text-xs text-white/65">
                  {person.character}
                </span>
              )}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
