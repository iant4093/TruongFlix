import { useEffect, useRef, useState } from 'react';
import { BarChart3, History, Lock, Pencil, Plus } from 'lucide-react';
import { api, qs } from './api';
import type { RemoteProfile } from './types';
import type { Profile } from '../types/media';
import { errorMessage } from '../lib/errors';
import ProfileAvatar from '../components/common/ProfileAvatar';
import ProfileForm from '../components/profiles/ProfileForm';
import ProfileDevices, {type Device} from './ProfileDevices';
import { nativeTv } from './nativeTv';
import ServerActions, { useNumberPad } from './ServerActions';
import { PlayOn } from './PlayerPicker';
import ServerActivity from './ServerActivity';
import { LinkDevice } from './PairDevice';
import TvDigits from './TvDigits';
import TvControls from './TvControls';
import Dialog from '../components/common/Dialog';
import { useBackToClose } from './backStack';

type Who = { id: number; key?: string; profile: RemoteProfile };

export default function Profiles({ onPick, onAuthError, current, close, activity, viewer }: {
  viewer?: Who;
  activity?: (kind:'history'|'wrapped')=>void;
  onPick: (w: Who) => void; onAuthError: (e: unknown) => void; current?: number; close?: () => void;
}) {
  const keypad = useNumberPad();
  const [activityOpen, showServer] = useState(false);
  const [link, showLink] = useState(false);
  const [profiles, setProfiles] = useState<RemoteProfile[]>();
  const [retry, refresh] = useState(0);
  const [prompt, ask] = useState<{ viewer: RemoteProfile; manage: boolean }>();
  const [admin, manage] = useState<Who>();
  const [devices, showDevices] = useState(false);
  const [confirmDevice, setConfirmDevice] = useState<Device>();
  const [members, list] = useState<Profile[]>([]);
  const [editing, edit] = useState<Profile | 'new'>();
  const [pin, enter] = useState('');
  const [error, fail] = useState('');
  const [busy, wait] = useState(false);
  const request = useRef<AbortController>();
  const leave = () => {
    if (busy) return;
    fail('');
    if (confirmDevice) setConfirmDevice(undefined);
    else if (devices) showDevices(false);
    else if (editing) edit(undefined);
    else if (admin) { manage(undefined); list([]); refresh(n => n + 1); }
    else if (prompt) { ask(undefined); enter(''); }
    else close?.();
  };
  const dismiss = useBackToClose(!!close, leave);
  useBackToClose(!!prompt || !!admin, leave);
  useBackToClose(!!editing || devices, leave);
  useBackToClose(!!confirmDevice, leave);
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    api<RemoteProfile[]>('/profiles', { signal: controller.signal, timeout: 12000 })
      .then(setProfiles).catch(e => {
        if (!controller.signal.aborted) { onAuthError(e); fail(errorMessage(e)); }
      });
    return () => controller.abort();
  }, [onAuthError, retry]);
  const unlock = async (value: string) => {
    if (!prompt || busy) return;
    const { viewer, manage: editing } = prompt;
    const signal = request.current?.signal;
    wait(true);
    try {
      const { key } = await api<{ key: string }>('/unlock', { signal, body: { profile: viewer.id, pin: value, manage: editing } });
      if (signal?.aborted) return;
      const who = { id: viewer.id, key, profile: viewer };
      if (!editing) return onPick(who);
      const rows = await api<Profile[]>('/profiles/manage' + qs({ profile: viewer.id, key }), { signal });
      if (signal?.aborted) return;
      list(rows);
      manage(who);
      ask(undefined);
      enter('');
      fail('');
    } catch (e) { fail(errorMessage(e)); enter(''); }
    finally { wait(false); }
  };
  const owner = profiles?.find(p => p.admin);
  const panel = <div data-tv-entry={nativeTv && !close && !prompt && !admin && !editing ? 'profiles' : undefined} className={`mx-auto flex max-w-3xl flex-col items-center ${keypad && prompt ? 'gap-3' : 'gap-7'}`}>
    {!editing && !devices && <h1 className="text-center text-2xl font-semibold sm:text-4xl">{admin ? 'Manage Profiles' : prompt ?
      prompt.manage ? 'Enter the admin PIN' : 'Enter ' + prompt.viewer.name + '’s PIN' : 'Who’s watching?'}</h1>}
    {admin && devices ? <ProfileDevices profile={admin.id} adminKey={admin.key} standalone={admin.profile.standalone}
      confirm={confirmDevice} setConfirm={setConfirmDevice} close={leave} /> : prompt ? <>
      <ProfileAvatar color={prompt.viewer.color} maturity={prompt.viewer.maturity} size={keypad ? 52 : 82} />
      {keypad ? <TvDigits value={pin} label="Profile PIN" length={4} disabled={busy}
        onChange={v => { enter(v); fail(''); if (v.length === 4) void unlock(v); }} /> : <input autoFocus aria-label="Profile PIN" type="password" inputMode="numeric" autoComplete="off" value={pin}
        readOnly={busy} onChange={e => {
          const v = e.target.value.replace(/\D/g, '').slice(0, 4);
          enter(v); fail('');
          if (v.length === 4) void unlock(v);
        }} className="w-44 rounded-lg border border-white/30 bg-black/50 py-3 pl-3 text-center text-3xl tracking-[0.5em]" />}
      <button disabled={busy} className="nf-btn-ghost" onClick={leave}>{busy ? 'Checking…' : 'Cancel'}</button>
    </> : admin && editing ? <ProfileForm key={editing === 'new' ? 'new' : editing.id}
      profile={editing === 'new' ? null : editing} profiles={members} onDone={() => edit(undefined)}
      submit={async input => {
        const access = { profile: admin.id, key: admin.key };
        wait(true);
        try {
          await api(editing === 'new' ? '/profiles/create' : '/profiles/update',
            { body: { ...access, target: editing === 'new' ? undefined : editing.id, input } });
          // Leave the editor as soon as the write succeeds, even if refreshing fails.
          edit(undefined);
          list(await api<Profile[]>('/profiles/manage' + qs(access)));
        } catch (e) { fail(errorMessage(e)); throw e; }
        finally { wait(false); }
      }} /> : admin ? <>
      <div className="flex flex-wrap justify-center gap-6">
        {members.filter(p => p.role !== 'admin').map(p => <button key={p.id} className="flex w-24 flex-col items-center gap-2 rounded-xl"
          aria-label={'Edit ' + p.name} onClick={() => edit(p)}>
          <ProfileAvatar color={p.color} maturity={p.maturity} size={84} />
          <span className="flex items-center gap-1"><Pencil size={14} />{p.name}</span>
        </button>)}
        {members.length < 6 && <button className="flex flex-col items-center gap-2 rounded-xl" onClick={() => edit('new')}>
          <span className="grid size-[84px] place-items-center rounded-xl bg-white/10"><Plus size={34} /></span>Add Profile
        </button>}
      </div>
      <div className="flex flex-wrap justify-center gap-3">
        {admin.profile.manageDevices && <button className="nf-btn-ghost" onClick={() => { fail(''); showDevices(true); }}>Signed-in devices</button>}
        <button className="nf-btn-play" onClick={leave}>Done</button>
      </div>
    </> : <>
      <div className="flex flex-wrap justify-center gap-5">
        {profiles?.map(p => <button key={p.id} aria-current={p.id === current} onClick={() => {
          fail('');
          if (p.id === current && close) close();
          else if (p.locked) ask({ viewer: p, manage: false });
          else onPick({ id: p.id, profile: p });
        }} className="group flex w-24 flex-col items-center gap-2 rounded-xl sm:w-32">
          <ProfileAvatar color={p.color} maturity={p.maturity} size={128} className="!size-24 ring-white group-hover:ring-2 sm:!size-32" />
          <span className="flex max-w-full items-center gap-1 text-nf-secondary group-hover:text-white">
            <span className="truncate">{p.name}</span>{p.locked && <Lock className="size-3.5 shrink-0" />}
          </span>
          {p.id === current && <span className="text-xs text-white/65">Watching now</span>}
        </button>)}
      </div>
      {profiles && activity && current != null && <div className="flex flex-wrap justify-center gap-3">
        {viewer?.profile.players && <PlayOn auth={{profile: viewer.id, key: viewer.key}} />}
        {viewer?.profile.admin && viewer.profile.maturity === 'all' && <>
          <button className="nf-btn-ghost" onClick={() => showServer(true)}>Server activity</button>
          {activityOpen && <ServerActivity profile={viewer.id} access={viewer.key} close={() => showServer(false)} />}
          <button className="nf-btn-ghost" onClick={() => showLink(true)}>Link a device</button>
          {link && <LinkDevice auth={{ profile:viewer.id, key:viewer.key }} close={() => showLink(false)} />}
        </>}
        <button className="nf-btn-ghost" onClick={()=>dismiss(()=>activity('history'))}><History size={18}/> Viewing activity</button>
        <button className="nf-btn-ghost" onClick={()=>dismiss(()=>activity('wrapped'))}><BarChart3 size={18}/> TruongFlix Wrapped</button>
      </div>}
      {owner?.locked ? <button className="nf-btn-info" onClick={() => ask({ viewer: owner, manage: true })}>Manage Profiles</button> :
        owner && !owner.standalone && <p className="text-center text-sm text-white/65">To add a viewer, choose Manage Profiles → Add Profile on your server computer and set your admin PIN.</p>}
      {!profiles && (error ? <button className="nf-btn-ghost" onClick={() => { fail(''); refresh(n => n + 1); }}>Try again</button> : <p>Loading profiles…</p>)}
      {/* Give remote focus to a viewer, never Sign out during a slow profile fetch. */}
      {(profiles || error) && <><ServerActions signedIn root={!close}/><TvControls /></>}
    </>}
    {error && !editing && <p role="alert" className="text-red-300">{error}</p>}
  </div>;
  return close || editing || admin || prompt ? <Dialog label="Profiles" priority={140} size="xl" chrome="floating" onClose={leave}
    focusKey={confirmDevice ? 'confirm-device' : devices ? 'devices' : editing ? 'editing' : admin ? 'manage' : prompt ? 'pin' : 'pick'}><div className={keypad && prompt ? 'px-5 py-8' : 'px-5 py-14 sm:px-10'}>{panel}</div></Dialog> :
    <main className="grid min-h-[100dvh] place-items-center p-5">{panel}</main>;
}
