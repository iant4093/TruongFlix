import { useEffect, useRef, useState } from 'react';
import { BarChart3, History } from 'lucide-react';
import ProfileGrid from '../components/profiles/ProfileGrid';
import { PIN_DIGITS, PinInput } from '../components/profiles/PinInput';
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
import ServerSettings from './ServerSettings';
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
  const [settings, showSettings] = useState(false);
  const [confirmDevice, setConfirmDevice] = useState<Device>();
  const [members, list] = useState<Profile[]>([]);
  const [editing, edit] = useState<Profile | 'new'>();
  const [pin, enter] = useState('');
  const pinInput = useRef<HTMLInputElement>(null);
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
  const blocked = () => busy;
  const dismiss = useBackToClose(!!close, leave, blocked);
  useBackToClose(!!prompt || !!admin, leave, blocked);
  useBackToClose(!!editing || devices, leave, blocked);
  useBackToClose(!!confirmDevice, leave, blocked);
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    api<RemoteProfile[]>('/profiles', { signal: controller.signal, timeout: 12000 })
      .then(rows => { if (!controller.signal.aborted) setProfiles(rows); }).catch(e => {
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
    } catch (e) { if (!signal?.aborted) { fail(errorMessage(e)); enter(''); } }
    finally { wait(false); }
  };
  const changePin = (value: string) => {
    if (busy) return;
    enter(value);
    fail('');
    if (value.length === PIN_DIGITS) void unlock(value);
  };
  const owner = profiles?.find(p => p.admin);
  const panel = <div data-tv-entry={nativeTv && !close && !prompt && !admin && !editing ? 'profiles' : undefined} className={`mx-auto flex max-w-3xl flex-col items-center ${keypad && prompt ? 'gap-3' : 'gap-7'}`}>
    {!editing && !devices && <h1 className="text-center text-2xl font-semibold sm:text-4xl">{admin ? 'Manage Profiles' : prompt ?
      prompt.manage ? 'Enter the admin PIN' : 'Enter ' + prompt.viewer.name + '’s PIN' : 'Who’s watching?'}</h1>}
    {admin && devices ? <ProfileDevices profile={admin.id} adminKey={admin.key} standalone={admin.profile.standalone}
      confirm={confirmDevice} setConfirm={setConfirmDevice} close={leave} /> : prompt ? <>
      <ProfileAvatar color={prompt.viewer.color} maturity={prompt.viewer.maturity} size={keypad ? 52 : 82} />
      {keypad ? <TvDigits value={pin} label="Profile PIN" length={PIN_DIGITS} disabled={busy} onChange={changePin} /> :
        <PinInput ref={pinInput} aria-label="Profile PIN" value={pin} readOnly={busy} onChange={changePin}
          className="w-44 rounded-lg border border-white/30 bg-black/50 py-3 pl-3 text-center text-3xl tracking-[0.5em]" />}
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
      <ProfileGrid profiles={members} editing editable={p => p.role !== 'admin'}
        choose={p => edit(p)} add={() => edit('new')} />
      <div className="flex flex-wrap justify-center gap-3">
        {admin.profile.manageDevices && <button className="nf-btn-ghost" onClick={() => { fail(''); showDevices(true); }}>Signed-in devices</button>}
        <button className="nf-btn-ghost" onClick={() => { fail(''); showSettings(true); }}>Server settings</button>
        {settings && <ServerSettings profile={admin.id} adminKey={admin.key} standalone={admin.profile.standalone} close={() => showSettings(false)} />}
        <button className="nf-btn-play" onClick={leave}>Done</button>
      </div>
    </> : <>
      <ProfileGrid profiles={profiles ?? []} current={current} choose={p => {
        fail('');
        if (p.id === current && close) close();
        else if (p.locked) ask({ viewer: p, manage: false });
        else onPick({ id: p.id, profile: p });
      }} />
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
        owner && <p className="text-center text-sm text-white/65">{owner.standalone
          ? 'To manage profiles and server settings, set TF_ADMIN_PIN or the owner PIN in TF_PROFILES on the server.'
          : 'Set an admin PIN in Manage Profiles on the server computer to add viewers and change server settings.'}</p>}
      {!profiles && (error ? <button className="nf-btn-ghost" onClick={() => { fail(''); refresh(n => n + 1); }}>Try again</button> : <p>Loading profiles…</p>)}
      {/* Give remote focus to a viewer, never Sign out during a slow profile fetch. */}
      {(profiles || error) && <><ServerActions signedIn root={!close}/><TvControls /></>}
    </>}
    {error && !editing && <p role="alert" className="text-red-300">{error}</p>}
  </div>;
  return close || editing || admin || prompt ? <Dialog label="Profiles" priority={140} size="xl" chrome="floating" onClose={leave} initialFocus={pinInput}
    focusKey={confirmDevice ? 'confirm-device' : devices ? 'devices' : editing ? 'editing' : admin ? 'manage' : prompt ? 'pin' : 'pick'}><div className={keypad && prompt ? 'px-5 py-8' : 'px-5 py-14 sm:px-10'}>{panel}</div></Dialog> :
    <main className="grid min-h-[100dvh] place-items-center p-5">{panel}</main>;
}
