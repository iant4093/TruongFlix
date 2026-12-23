import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Lock } from 'lucide-react';
import Dialog from '../components/common/Dialog';
import Dropdown from '../components/common/Dropdown';
import { BTN, BTN_PRIMARY, Group, INPUT, Row, ToggleRow } from '../components/settings/ui';
import type { ServerConfiguration, ServerPreferences } from '../lib/serverTypes';
import { ensureVisible } from '../lib/spatialNav';
import { useTvMode } from '../lib/tvMode';
import { errorMessage } from '../lib/errors';
import { api, ApiStatusError } from './api';
import { useBackToClose } from './backStack';

const episodes = [0, 2, 3, 4, 5].map(value => ({ value, label: value ? `After ${value} episodes` : 'Never' }));
const ask = 'Ask “Are you still watching?”';
const switches = ['discovery', 'autoScan', 'detectIntros', 'skipIntro', 'downloads', 'approvals', 'paused', 'prepareNext'] as const;
type Toggle = typeof switches[number];

// The full previous snapshot travels back on Save. Keep this limited to the public preferences.
function preferences(data: ServerConfiguration): ServerConfiguration {
  const source = data?.settings;
  if (typeof source?.name !== 'string' || [...source.name].length > 64 || !episodes.some(option => option.value === source.askAfter)
      || switches.some(key => typeof source[key] !== 'boolean') || !Array.isArray(data.locked)
      || !data.locked.every(key => typeof key === 'string')) throw new Error('The server returned invalid settings.');
  const settings = { name: source.name, askAfter: source.askAfter } as ServerPreferences;
  for (const key of switches) settings[key] = source[key];
  return { settings, locked: data.locked };
}

function Locked({ value }: { value: string }) {
  return <span className="flex items-center gap-2 text-sm text-nf-secondary [overflow-wrap:anywhere]">
    <Lock size={14} className="shrink-0" role="img" aria-label="Configured on the host" />{value}
  </span>;
}

export default function ServerSettings({ profile, adminKey, standalone, close }: {
  profile: number; adminKey?: string; standalone?: boolean; close: () => void;
}) {
  const [config, setConfig] = useState<ServerConfiguration>();
  const [draft, setDraft] = useState<ServerPreferences>();
  const [pending, wait] = useState<'load' | 'save'>();
  const [error, fail] = useState<{ message: string; status?: number }>();
  const [saved, setSaved] = useState(false);
  const request = useRef<AbortController>();
  const fields = useRef<HTMLFieldSetElement>(null);
  const nextAction = useRef<HTMLButtonElement>(null);
  const saving = pending === 'save';
  useBackToClose(true, close, () => saving);

  const update = useCallback(async (change?: { expected: ServerPreferences; settings: ServerPreferences }) => {
    if (request.current && !request.current.signal.aborted) return;
    const { signal } = request.current = new AbortController();
    wait(change ? 'save' : 'load');
    fail(undefined);
    setSaved(false);
    try {
      const result = preferences(await api<ServerConfiguration>('/admin/settings', {
        signal, timeout: 15000, body: { profile, key: adminKey, ...change },
      }));
      if (signal.aborted) return;
      setConfig(result);
      setDraft(result.settings);
      setSaved(!!change);
    } catch (e) {
      if (signal.aborted) return;
      const status = e instanceof ApiStatusError ? e.status : undefined;
      const message = status === 409 ? 'Settings changed on the server. Reload to discard your edits and see the latest settings.'
        : status === 403 ? 'Open Manage Profiles again and enter the admin PIN.'
        : status === 404 || status === 405 ? 'Update the server to change its settings here.'
        : errorMessage(e);
      fail({ message, status });
    } finally {
      if (!signal.aborted) {
        request.current = undefined;
        wait(undefined);
      }
    }
  }, [profile, adminKey]);
  useEffect(() => {
    setConfig(undefined);
    setDraft(undefined);
    void update();
    return () => request.current?.abort();
  }, [update]);
  // On a slow connection TV navigation may have focused Back while the settings loaded.
  const ready = !!config && pending !== 'load';
  useLayoutEffect(() => {
    if (!ready || !useTvMode.getState().keyboard) return;
    // Focusing a text field opens the system keyboard on a TV. Start on
    // the first unlocked switch and leave the name one Up press away.
    const first = fields.current?.querySelector<HTMLElement>('button:not(:disabled)') ?? fields.current?.querySelector('input');
    if (first) {
      first.focus({ preventScroll: true });
      ensureVisible(first);
    }
  }, [ready]);
  // Saving disables the focused button. Keep the remote on the footer for Back or a retry.
  useEffect(() => {
    if (!pending && (saved || error)) nextAction.current?.focus({ preventScroll: true });
  }, [pending, saved, error]);

  const locked = (field: keyof ServerPreferences) => config?.locked.includes(field);
  const edit = (change: Partial<ServerPreferences>) => {
    if (!draft || pending) return;
    setDraft({ ...draft, ...change });
    setSaved(false);
  };
  const name = (locked('name') ? draft?.name : draft?.name.trim()) ?? '';
  const dirty = config && draft && (name !== config.settings.name || draft.askAfter !== config.settings.askAfter
    || switches.some(key => draft[key] !== config.settings[key]));
  const toggle = (key: Toggle, label: string, description: string) => draft && (locked(key)
    ? <Row label={label} description={description}><Locked value={draft[key] ? 'On' : 'Off'} /></Row>
    : <ToggleRow label={label} description={description} checked={draft[key]} onChange={value => edit({ [key]: value })} />);

  const denied = error?.status === 403 || error?.status === 404 || error?.status === 405;
  const reload = error && !denied && (!config || error.status === 409);
  const actions = <div data-nav-row className="flex w-full flex-wrap items-center justify-end gap-2">
    {error && <p role="alert" className="mr-auto text-sm text-red-300">{error.message}</p>}
    {saved && <p role="status" className="mr-auto text-sm text-nf-secondary">Server settings saved.</p>}
    <button ref={saved || denied ? nextAction : undefined} disabled={saving} className={BTN} onClick={close}>{dirty ? 'Cancel' : 'Back'}</button>
    {reload ? <button ref={nextAction} className={BTN_PRIMARY} onClick={() => void update()}>{config ? 'Reload settings' : 'Try again'}</button>
      : config && draft && !denied && <button ref={saved ? undefined : nextAction} disabled={!!pending || !dirty} className={BTN_PRIMARY}
        onClick={() => void update({ expected: config.settings, settings: { ...draft, name } })}>
        {saving ? 'Saving…' : 'Save changes'}
      </button>}
  </div>;

  return createPortal(
    <Dialog title="Server settings" priority={151} divided focusKey={ready} closeDisabled={saving}
      onClose={() => { if (!saving) close(); }} footer={actions}>
      {pending === 'load' ? <p role="status">Loading server settings…</p> : config && draft &&
        <fieldset ref={fields} data-nav-column disabled={saving || denied} className="min-w-0 space-y-5">
          {!!config.locked.length && <p className="text-sm text-nf-secondary">Locked settings are configured on the host.</p>}
          <Group>
            <Row stacked label="Server name" description={locked('name') ? undefined : 'Leave blank to use the default name.'}>
              {locked('name') ? <Locked value={draft.name || 'Default'} /> :
                <input aria-label="Server name" className={INPUT + ' w-full'} maxLength={64}
                  value={draft.name} onChange={e => edit({ name: e.target.value })} />}
            </Row>
            {toggle('discovery', 'Show on nearby devices', 'Let TruongFlix find this server on your home network. Sign-in is still required.')}
            {toggle('autoScan', standalone ? 'Scan for changes automatically' : 'Watch folders for changes',
              standalone ? 'Rescan the library periodically for new or removed files.' : 'Update the library when files are added or removed.')}
          </Group>
          <Group title="Playback">
            {toggle('detectIntros', 'Find intros automatically', 'Use chapters or compare episodes to find shared intros.')}
            {toggle('skipIntro', 'Skip intros automatically', 'Recaps still show a button.')}
            <Row label={ask} stacked description="Pause after several episodes play in a row without any interaction.">
              {locked('askAfter') ? <Locked value={episodes.find(option => option.value === draft.askAfter)!.label} /> :
                <Dropdown ariaLabel={ask} value={draft.askAfter} options={episodes} onChange={askAfter => edit({ askAfter })} />}
            </Row>
          </Group>
          <Group title="Downloads">
            {toggle('downloads', 'Allow server downloads', 'Let eligible profiles download from the configured source and search for subtitles.')}
            {toggle('approvals', 'Allow download requests', 'Profiles without download access can ask an admin to approve a followed title.')}
            {toggle('paused', 'Pause new automatic downloads', 'Existing transfers continue.')}
            {toggle('prepareNext', 'Prepare the next episode', 'Download the next episode if it’s missing from the library.')}
          </Group>
        </fieldset>}
    </Dialog>,
    document.body,
  );
}
