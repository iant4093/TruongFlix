import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { Pencil, Plus } from 'lucide-react';
import type { Maturity, Profile, ProfileInput } from '../../types/media';
import { guardAdult, switchProfileGuarded } from '../../services/profilelock';
import { useLibraryStore } from '../../store/useLibraryStore';
import { useModalDialog } from '../../hooks/useModalDialog';
import * as db from '../../services/db';
import { MATURITY_LABEL } from '../../store/selectors';
import ProfileAvatar from '../common/ProfileAvatar';
import Dropdown from '../common/Dropdown';
import { Wordmark } from '../layout/Navbar';
import { errorMessage } from '../../lib/errors';
import { removeProfileImports } from '../../services/playlistImport';

const MATURITY_HINT: Record<Maturity, string> = {
  all: 'Every title in your library.',
  teen: 'Up to PG-13 and TV-14. Unrated titles are hidden.',
  kids: 'Only G, PG, TV-Y, TV-Y7, TV-G and TV-PG. Unrated titles are hidden.',
};

const LIMITS: [number, string][] = [
  [0, 'No limit'],
  [30, '30 min'],
  [60, '1 hour'],
  [90, '1½ hours'],
  [120, '2 hours'],
  [180, '3 hours'],
];
const TIMES = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);
const chip = (on: boolean) => `rounded border px-3 py-1.5 text-sm ${on ? 'border-white bg-white text-black' : 'border-white/30 text-nf-secondary hover:text-white'}`;

/** Netflix's "Who's watching?" screen, plus profile management. */
export default function ProfileGate() {
  const mode = useLibraryStore((s) => s.profileGate);
  return <AnimatePresence>{mode && <Gate key="gate" mode={mode} />}</AnimatePresence>;
}

function Gate({ mode }: { mode: 'select' | 'manage' }) {
  const profiles = useLibraryStore((s) => s.profiles);
  const active = useLibraryStore((s) => s.activeProfile);
  const setGate = useLibraryStore((s) => s.setProfileGate);
  const [editing, setEditing] = useState<Profile | 'new' | null>(null);
  // Opened from the profile menu → "Done" closes; opened as "Who's watching?" → back to picking.
  const openedAs = useRef(mode);
  const managing = mode === 'manage';
  const dialog = useRef<HTMLDivElement>(null);
  const present = useIsPresent();
  const finishManaging = () => setGate(openedAs.current === 'manage' && active ? null : 'select');
  // Unsaved changes in the editor: Escape (or a TV remote's Back) asks before throwing them away.
  const editorDirty = useRef(false);
  useModalDialog(dialog, {
    onClose: () => {
      if (editing) {
        if (!editorDirty.current) return setEditing(null);
        void useLibraryStore
          .getState()
          .confirm({ title: 'Discard changes?', message: 'Your changes to this profile haven’t been saved.', confirmLabel: 'Discard', danger: true })
          .then((ok) => ok && setEditing(null));
      } else if (managing) finishManaging();
    },
    active: present,
    priority: 150,
  });

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, scale: 1.04 }}
      transition={{ duration: 0.3 }}
      ref={dialog}
      role="dialog"
      tabIndex={-1}
      aria-modal="true"
      aria-hidden={!present || undefined}
      aria-label={editing ? editing === 'new' ? 'Add Profile' : 'Edit Profile' : managing ? 'Manage Profiles' : 'Who’s watching?'}
      className={`fixed inset-0 z-[150] overflow-y-auto bg-nf-bg px-[5%] pb-10 pt-24 outline-none ${present ? '' : 'pointer-events-none'}`}
    >
      <div className="absolute left-[4%] top-6">
        <Wordmark className="text-[2.2rem]" />
      </div>

      <div className="flex min-h-full items-center justify-center">
        <AnimatePresence mode="wait">
          {editing ? (
            <ProfileEditor key="editor" profile={editing === 'new' ? null : editing} onDone={() => setEditing(null)} canDelete={profiles.length > 1} onDirty={(d) => (editorDirty.current = d)} />
          ) : (
            <motion.div key="grid" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex flex-col items-center">
              <h1 className="mb-10 text-[clamp(2rem,3.5vw,3.5rem)] font-medium">{managing ? 'Manage Profiles:' : 'Who’s watching?'}</h1>
              <div className="flex flex-wrap justify-center gap-[2vw]">
                {profiles.map((p) => (
                  <button
                    key={p.id}
                    aria-current={!managing && p.id === active?.id ? true : undefined}
                    onClick={() => (managing ? setEditing(p) : switchProfileGuarded(p.id))}
                    className="group flex w-[clamp(84px,10vw,160px)] flex-col items-center gap-3"
                  >
                    <span className="relative inline-flex">
                      <ProfileAvatar
                        color={p.color}
                        maturity={p.maturity}
                        size={150}
                        className="!h-[clamp(84px,10vw,150px)] !w-[clamp(84px,10vw,150px)] ring-white transition group-hover:ring-[3px]"
                      />
                      {managing && (
                        <span className="absolute inset-0 flex items-center justify-center rounded-xl bg-black/55">
                          <Pencil className="h-8 w-8" />
                        </span>
                      )}
                    </span>
                    <span className="text-[clamp(0.9rem,1.2vw,1.25rem)] text-nf-muted transition group-hover:text-white">{p.name}</span>
                    {p.maturity !== 'all' && <span className="-mt-2 text-xs text-nf-muted">{MATURITY_LABEL[p.maturity]}</span>}
                  </button>
                ))}
                {profiles.length < 6 && (
                  <button onClick={() => guardAdult(() => setEditing('new'), { atGate: true })} className="group flex w-[clamp(84px,10vw,160px)] flex-col items-center gap-3">
                    <span className="flex h-[clamp(84px,10vw,150px)] w-[clamp(84px,10vw,150px)] items-center justify-center rounded text-nf-muted transition group-hover:bg-white/10 group-hover:text-white">
                      <Plus className="h-16 w-16" strokeWidth={1.5} />
                    </span>
                    <span className="text-[clamp(0.9rem,1.2vw,1.25rem)] text-nf-muted group-hover:text-white">Add Profile</span>
                  </button>
                )}
              </div>
              <div className="mt-14 flex gap-3">
                {managing ? (
                  <button onClick={finishManaging} className="bg-white px-8 py-2 text-lg font-semibold text-black hover:bg-nf-red hover:text-white">
                    Done
                  </button>
                ) : (
                  <button
                    onClick={() => guardAdult(() => setGate('manage'), { atGate: true })}
                    className="border border-nf-muted px-8 py-2 text-lg tracking-widest text-nf-muted hover:border-white hover:text-white"
                  >
                    MANAGE PROFILES
                  </button>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.div>
  );
}

function ProfileEditor({ profile, onDone, canDelete, onDirty }: { profile: Profile | null; onDone: () => void; canDelete: boolean; onDirty: (dirty: boolean) => void }) {
  const profiles = useLibraryStore((s) => s.profiles);
  const loadProfiles = useLibraryStore((s) => s.loadProfiles);
  const active = useLibraryStore((s) => s.activeProfile);
  const switchProfile = useLibraryStore((s) => s.switchProfile);
  const reload = useLibraryStore((s) => s.reload);
  const confirm = useLibraryStore((s) => s.confirm);
  const [name, setName] = useState(profile?.name ?? '');
  const [color, setColor] = useState(profile?.color ?? db.nextProfileColor(profiles.map((p) => p.color)));
  const [maturity, setMaturity] = useState<Maturity>(profile?.maturity ?? 'all');
  const [dailyLimit, setDailyLimit] = useState(profile?.daily_limit ?? 0);
  const [bedtime, setBedtime] = useState(profile?.bedtime ?? '');
  const [wakeTime, setWakeTime] = useState(profile?.wake_time || '07:00');
  // The saved PIN is only stored hashed: it stays unless a new one is typed or it is removed.
  const [pin, setPin] = useState('');
  const [keepPin, setKeepPin] = useState(!!profile?.pin);

  const [saving, setSaving] = useState(false);
  const dirty =
    name !== (profile?.name ?? '') ||
    (!!profile && color !== profile.color) ||
    maturity !== (profile?.maturity ?? 'all') ||
    dailyLimit !== (profile?.daily_limit ?? 0) ||
    bedtime !== (profile?.bedtime ?? '') ||
    wakeTime !== (profile?.wake_time || '07:00') ||
    pin !== '' ||
    keepPin !== !!profile?.pin;
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);
  // A PIN of 1–3 digits used to be dropped without a word, leaving the profile unlocked.
  const pinIncomplete = pin.length > 0 && pin.length < 4;
  const save = async () => {
    if (saving || pinIncomplete) return;
    const clean = name.trim() || 'Profile';
    const input: ProfileInput = {
      name: clean,
      color,
      maturity,
      daily_limit: dailyLimit,
      bedtime,
      wake_time: wakeTime,
      pin: /^\d{4}$/.test(pin) ? pin : keepPin && profile ? profile.pin : '',
    };
    setSaving(true);
    try {
      if (profile) await db.updateProfile(profile.id, input);
      else await db.createProfile(input);
      await loadProfiles();
      if (profile && profile.id === active?.id) await reload(); // maturity may have changed
      onDone();
    } catch (e) {
      useLibraryStore.getState().toast(`Couldn’t save the profile: ${errorMessage(e)}`, 'error');
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!profile) return;
    const ok = await confirm({
      title: `Delete “${profile.name}”?`,
      message: 'This profile’s Continue Watching, My List and viewing history will be deleted. Your files are not touched.',
      confirmLabel: 'Delete Profile',
      danger: true,
    });
    if (!ok) return;
    await db.deleteProfile(profile.id);
    removeProfileImports(profile.id);
    await loadProfiles();
    if (profile.id === active?.id) {
      const next = useLibraryStore.getState().profiles[0];
      if (next) await switchProfile(next.id);
      useLibraryStore.getState().setProfileGate('manage');
    }
    onDone();
  };

  return (
    <motion.div key="editor" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="w-full max-w-[640px]">
      <h1 className="text-5xl font-medium">{profile ? 'Edit Profile' : 'Add Profile'}</h1>
      <div className="mt-6 flex gap-6 border-y border-white/15 py-6">
        <ProfileAvatar color={color} maturity={maturity} size={120} />
        <div className="min-w-0 flex-1 space-y-5 px-1">
          <input
            autoFocus
            aria-label="Profile name"
            value={name}
            maxLength={24}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && save()}
            placeholder="Name"
            className="w-full bg-white/35 px-3 py-2 text-lg text-white outline-none placeholder:text-white/60"
          />
          <div>
            <div className="mb-2 text-sm text-nf-secondary">Colour</div>
            <div role="group" aria-label="Profile colour" className="flex flex-wrap gap-2 p-1">
              {db.PROFILE_PALETTE.map((c) => (
                <button
                  key={c}
                  onClick={() => setColor(c)}
                  aria-label={`Colour ${c}`}
                  aria-pressed={c === color}
                  className={`h-8 w-8 shrink-0 rounded transition ${c === color ? 'ring-2 ring-white ring-offset-2 ring-offset-nf-bg' : 'opacity-80 hover:opacity-100'}`}
                  style={{ background: c }}
                />
              ))}
            </div>
          </div>
          <div>
            <div className="mb-2 text-sm text-nf-secondary">Maturity rating</div>
            <div role="group" aria-label="Maturity rating" className="flex flex-wrap gap-2">
              {(['all', 'teen', 'kids'] as Maturity[]).map((m) => (
                <button
                  key={m}
                  aria-pressed={m === maturity}
                  onClick={() => setMaturity(m)}
                  className={`rounded border px-3 py-1.5 text-sm ${m === maturity ? 'border-white bg-white text-black' : 'border-white/30 text-nf-secondary hover:text-white'}`}
                >
                  {MATURITY_LABEL[m]}
                </button>
              ))}
            </div>
            <p className="mt-2 text-xs text-nf-muted">{MATURITY_HINT[maturity]}</p>
            {/* Restrictions only hold while the grown-up profiles are locked: otherwise a child just switches profile. */}
            {maturity !== 'all' && !profiles.some((p) => p.maturity === 'all' && p.pin) && (
              <p role="note" className="mt-2 rounded border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
                Add a PIN to an All Maturity Ratings profile too. Without one, this profile’s limits can be skipped by switching to that profile.
              </p>
            )}
          </div>
          <div>
            <div className="mb-2 text-sm text-nf-secondary">Daily viewing limit</div>
            <div role="group" aria-label="Daily viewing limit" className="flex flex-wrap gap-2">
              {LIMITS.map(([m, label]) => (
                <button key={m} aria-pressed={dailyLimit === m} onClick={() => setDailyLimit(m)} className={chip(dailyLimit === m)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="text-nf-secondary">Bedtime</span>
            <Dropdown
              value={bedtime}
              onChange={setBedtime}
              ariaLabel="Bedtime"
              options={[{ value: '', label: 'No bedtime' }, ...TIMES.filter((t) => t >= '18:00').map((t) => ({ value: t, label: t }))]}
            />
            {bedtime && (
              <>
                <span className="text-nf-secondary">until</span>
                <Dropdown
                  value={wakeTime}
                  onChange={setWakeTime}
                  ariaLabel="Wake time"
                  options={TIMES.filter((t) => t >= '05:00' && t <= '10:00').map((t) => ({ value: t, label: t }))}
                />
              </>
            )}
          </div>
          <div>
            <div className="mb-2 text-sm text-nf-secondary">Profile lock</div>
            <div className="flex items-center gap-3">
              <input
                type="password"
                autoComplete="off"
                aria-label="Profile PIN"
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                inputMode="numeric"
                placeholder={keepPin ? 'New PIN' : '4-digit PIN'}
                className="w-36 bg-nf-cardHover px-3 py-1.5 tracking-[0.4em] text-white outline-none placeholder:tracking-normal placeholder:text-white/50"
              />
              {(pin || keepPin) && (
                <button onClick={() => { setPin(''); setKeepPin(false); }} className="text-xs text-nf-muted hover:text-white">
                  Remove PIN
                </button>
              )}
            </div>
            {pinIncomplete && <p className="mt-2 text-xs text-nf-red">A PIN needs 4 digits.</p>}
            <p className="mt-2 text-xs text-nf-muted">
              {keepPin && !pin && 'A PIN is set. Type a new one to change it. '}
              {maturity === 'all'
                ? 'Asked when switching to this profile. While a kids profile is active, a parent’s PIN also protects Settings and profile changes.'
                : 'Asked when switching to this profile.'}
            </p>
          </div>
        </div>
      </div>
      <div className="mt-8 flex gap-3">
        <button onClick={save} disabled={saving || pinIncomplete} className="bg-white px-8 py-2 text-lg font-semibold text-black hover:bg-nf-red hover:text-white disabled:opacity-50 disabled:hover:bg-white disabled:hover:text-black">
          Save
        </button>
        <button onClick={onDone} className="border border-nf-muted px-8 py-2 text-lg text-nf-muted hover:border-white hover:text-white">
          Cancel
        </button>
        {profile && canDelete && (
          <button onClick={remove} className="ml-auto border border-nf-muted px-6 py-2 text-lg text-nf-muted hover:border-nf-red hover:text-nf-red">
            Delete Profile
          </button>
        )}
      </div>
    </motion.div>
  );
}
