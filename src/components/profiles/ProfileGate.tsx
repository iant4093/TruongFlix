import { clearHomeRotation } from '../../services/discovery/rotation';
import ProfileForm from './ProfileForm';
import Dialog from '../common/Dialog';
import { useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { Pencil, Plus } from 'lucide-react';
import type { Profile, ProfileInput } from '../../types/media';
import { guardAdult, isAdmin, switchProfileGuarded } from '../../services/profilelock';
import { useLibraryStore } from '../../store/useLibraryStore';
import { useModalDialog } from '../../hooks/useModalDialog';
import * as db from '../../services/db';
import { MATURITY_LABEL } from '../../store/selectors';
import ProfileAvatar from '../common/ProfileAvatar';
import { Wordmark } from '../layout/Navbar';
import { errorMessage } from '../../lib/errors';
import { removeProfileImports } from '../../services/playlistImport';

/** Netflix's "Who's watching?" screen, plus profile management. */
export default function ProfileGate() {
  const mode = useLibraryStore((s) => s.profileGate);
  const profile = useLibraryStore(s => s.activeProfile);
  const shared = useLibraryStore(s => s.profiles.length > 1);
  if (!mode && shared && profile && isAdmin(profile) && !profile.pin) return <ProtectAdmin key={profile.id} profile={profile} />;
  return <AnimatePresence>{mode && <Gate key="gate" mode={mode} />}</AnimatePresence>;
}

function ProtectAdmin({ profile, onReady, onCancel }: { profile: Profile; onReady?: () => void; onCancel?: () => void }) {
  const [pin, setPin] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const leave = () => { if (!busy) { if (onCancel) onCancel(); else useLibraryStore.getState().setProfileGate('select'); } };
  return <Dialog priority={155} title={onReady ? "Set your admin PIN" : "Protect your admin profile"} size="sm" onClose={leave}>
    <p className="mb-4 text-nf-secondary">Choose a four-digit PIN for {profile.name} to protect settings and downloads. {onReady && 'Next, you’ll name the new profile.'}</p>
    <form onSubmit={async event => {
      event.preventDefault();
      if (busy || pin.length !== 4 || pin !== repeat) return;
      setBusy(true);
      try {
        await db.protectAdmin(profile.id, pin);
        await useLibraryStore.getState().loadProfiles();
        onReady?.();
      } catch (e) { setError(errorMessage(e)); setBusy(false); }
    }}>
      {['New PIN', 'Confirm PIN'].map((label, i) => <label className="mb-4 block" key={label}>{label}
        <input autoFocus={i === 0} className="mt-1 block w-full rounded bg-white/10 p-3" type="password" inputMode="numeric" autoComplete="new-password" maxLength={4}
          value={i ? repeat : pin} onChange={e => (i ? setRepeat : setPin)(e.target.value.replace(/[^0-9]/g, ''))} />
      </label>)}
      {repeat.length === 4 && pin !== repeat && <p role="alert">PINs don’t match.</p>}
      {error && <p role="alert">{error}</p>}
      <button className="nf-btn-play disabled:opacity-50" disabled={busy || pin.length !== 4 || repeat !== pin}>{onReady ? 'Save PIN and continue' : 'Save PIN'}</button>
      <button type="button" className="nf-btn-ghost" onClick={leave} disabled={busy}>{onReady ? 'Cancel' : 'Switch profile'}</button>
    </form>
  </Dialog>;
}

function Gate({ mode }: { mode: 'select' | 'manage' }) {
  const profiles = useLibraryStore((s) => s.profiles);
  const active = useLibraryStore((s) => s.activeProfile);
  const setGate = useLibraryStore((s) => s.setProfileGate);
  const [editing, setEditing] = useState<Profile | 'new' | null>(null);
  // Opened from the profile menu → "Done" closes; opened as "Who's watching?" → back to picking.
  const openedAs = useRef(mode);
  const managing = mode === 'manage';
  const [protect, setProtect] = useState<Profile | null>(null);
  const needsPin = profiles.find(p => isAdmin(p) && !p.pin);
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
    active: present && !protect,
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
      {protect && <ProtectAdmin profile={protect} onCancel={() => setProtect(null)} onReady={() => {
        setProtect(null);
        setEditing('new');
      }} />}
      <div className="absolute left-[4%] top-6">
        <Wordmark className="text-[2.2rem]" />
      </div>

      <div className="flex min-h-full items-center justify-center">
        <AnimatePresence mode="wait">
          {editing ? (
            <ProfileEditor key="editor" profile={editing === 'new' ? null : editing} onDone={() => setEditing(null)} canDelete={profiles.length > 1 && !isAdmin(editing === 'new' ? null : editing)} onDirty={(d) => (editorDirty.current = d)} />
          ) : (
            <motion.div key="grid" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex flex-col items-center">
              <h1 className="mb-10 text-[clamp(2rem,3.5vw,3.5rem)] font-medium">{managing ? 'Manage Profiles' : 'Who’s watching?'}</h1>
              {managing && <p className="-mt-6 mb-8 text-center text-nf-secondary">Choose a profile to edit or add a new viewer.</p>}
              <div className="flex flex-wrap justify-center gap-[2vw]">
                {profiles.map((p) => (
                  <button
                    key={p.id}
                    aria-label={managing ? 'Edit ' + p.name : 'Watch as ' + p.name}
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
                    {isAdmin(p) && <span className="-mt-2 text-xs text-nf-secondary">Admin</span>}
                    {p.maturity !== 'all' && <span className="-mt-2 text-xs text-nf-muted">{MATURITY_LABEL[p.maturity]}</span>}
                  </button>
                ))}
                {managing && profiles.length < 6 && (
                  <button onClick={() => needsPin ? setProtect(needsPin) : setEditing('new')} className="group flex w-[clamp(84px,10vw,160px)] flex-col items-center gap-3">
                    <span className="flex h-[clamp(84px,10vw,150px)] w-[clamp(84px,10vw,150px)] items-center justify-center rounded text-nf-muted transition group-hover:bg-white/10 group-hover:text-white">
                      <Plus className="h-16 w-16" strokeWidth={1.5} />
                    </span>
                    <span className="text-[clamp(0.9rem,1.2vw,1.25rem)] text-nf-muted group-hover:text-white">Add Profile</span>
                  </button>
                )}
              </div>
              <div className="mt-14 flex gap-3">
                {managing ? (
                  <button onClick={finishManaging} className="nf-btn-play px-8 py-2 text-lg">
                    Done
                  </button>
                ) : (
                  profiles.some(p => isAdmin(p) && p.pin) && <button
                    onClick={() => guardAdult(() => setGate('manage'), { atGate: true })}
                    className="nf-btn-info px-8 py-2 text-lg"
                  >
                    Manage Profiles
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
  const reload = useLibraryStore((s) => s.reload);
  const confirm = useLibraryStore((s) => s.confirm);
  const submit = async (input: ProfileInput) => {
    if (profile) await db.updateProfile(profile.id, input);
    else await db.createProfile(input);
    await loadProfiles();
    if (profile && profile.id === active?.id) await reload();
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
    try {
      clearHomeRotation(localStorage, profile.id);
      localStorage.removeItem('music:saved-albums:' + profile.id);
      localStorage.removeItem('music:hidden-artists:' + profile.id);
    } catch { /* Window storage may be disabled. */ }
    await loadProfiles();
    onDone();
  };

  return <ProfileForm profiles={profiles} profile={profile} onDirty={onDirty} onDone={onDone}
    submit={submit} remove={canDelete ? remove : undefined} />;
}
