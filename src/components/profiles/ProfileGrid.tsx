import type { ReactNode } from 'react';
import { Lock, Pencil, Plus } from 'lucide-react';
import type { Profile } from '../../types/media';
import ProfileAvatar from '../common/ProfileAvatar';

type Viewer = Pick<Profile, 'id' | 'name' | 'color' | 'maturity'> & { locked?: boolean };

const fullCard = 'group flex w-[clamp(84px,10vw,160px)] flex-col items-center gap-3';

/** A single focus target per profile. The host decides who can be edited
 * and whether a selection should open the PIN prompt. */
export default function ProfileGrid<T extends Viewer>({ profiles, editing, current, choose, add, editable, details }: {
  profiles: T[];
  editing?: boolean;
  current?: number;
  choose: (profile: T) => void;
  add?: () => void;
  editable?: (profile: T) => boolean;
  /** The full desktop picker includes role and maturity below each name. */
  details?: (profile: T) => ReactNode;
}) {
  const entries = editing && editable ? profiles.filter(editable) : profiles;
  const layout = details ? 'gap-[2vw]' : editing ? 'gap-6' : 'gap-5';
  return <div className={'flex flex-wrap justify-center ' + layout}>
    {entries.map(profile => {
      const active = current === profile.id;
      return <button key={profile.id} type="button"
        aria-label={editing ? 'Edit ' + profile.name : details ? 'Watch as ' + profile.name : undefined}
        aria-current={editing ? undefined : details ? active || undefined : active}
        onClick={() => choose(profile)}
        className={details ? fullCard : editing ? 'flex w-24 flex-col items-center gap-2 rounded-xl' :
          'group flex w-24 flex-col items-center gap-2 rounded-xl sm:w-32'}>
        {details ? <>
          <span className="relative inline-flex">
            <ProfileAvatar color={profile.color} maturity={profile.maturity} size={150}
              className="!h-[clamp(84px,10vw,150px)] !w-[clamp(84px,10vw,150px)] ring-white transition group-hover:ring-[3px]" />
            {editing && <span className="absolute inset-0 flex items-center justify-center rounded-xl bg-black/55">
              <Pencil className="h-8 w-8" />
            </span>}
          </span>
          <span className="text-[clamp(0.9rem,1.2vw,1.25rem)] text-nf-muted transition group-hover:text-white">{profile.name}</span>
          {details(profile)}
        </> : editing ? <>
          <ProfileAvatar color={profile.color} maturity={profile.maturity} size={84} />
          <span className="flex items-center gap-1"><Pencil size={14} />{profile.name}</span>
        </> : <>
          <ProfileAvatar color={profile.color} maturity={profile.maturity} size={128}
            className="!size-24 ring-white group-hover:ring-2 sm:!size-32" />
          <span className="flex max-w-full items-center gap-1 text-nf-secondary group-hover:text-white">
            <span className="truncate">{profile.name}</span>{profile.locked && <Lock className="size-3.5 shrink-0" />}
          </span>
          {active && <span className="text-xs text-white/65">Watching now</span>}
        </>}
      </button>;
    })}
    {editing && add && profiles.length < 6 && <button type="button" onClick={add}
      className={details ? fullCard : 'flex flex-col items-center gap-2 rounded-xl'}>
      {details ? <>
        <span className="flex h-[clamp(84px,10vw,150px)] w-[clamp(84px,10vw,150px)] items-center justify-center rounded text-nf-muted transition group-hover:bg-white/10 group-hover:text-white">
          <Plus className="h-16 w-16" strokeWidth={1.5} />
        </span>
        <span className="text-[clamp(0.9rem,1.2vw,1.25rem)] text-nf-muted group-hover:text-white">Add Profile</span>
      </> : <><span className="grid size-[84px] place-items-center rounded-xl bg-white/10"><Plus size={34} /></span>Add Profile</>}
    </button>}
  </div>;
}
