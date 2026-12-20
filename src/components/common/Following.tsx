import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Bell, BellRing, Check, X } from 'lucide-react';
import {
  label,
  titleKey,
  type Action,
  type FollowClient,
  type Following,
  type Quality,
  type Rule,
  type Title,
} from '../../lib/following';

const changed = 'tf-following-change';
const chip = (active: boolean) =>
  'min-h-10 rounded-full px-4 text-sm font-semibold ' + (active ? 'bg-white text-black' : 'nf-glass');
type Access = { client: FollowClient };
type Subject = Pick<Title, 'kind' | 'title' | 'id'>;

function useFollowing(client: FollowClient) {
  const [data, set] = useState<Following>();
  const [error, fail] = useState('');
  useEffect(() => {
    let live = true;
    const load = () =>
      void client().then(
        (next) => {
          if (live) {
            set(next);
            fail('');
          }
        },
        () => {
          if (live) fail('Couldn’t load followed titles.');
        }
      );
    load();
    const timer = window.setInterval(load, 30000);
    window.addEventListener(changed, load);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener(changed, load);
    };
  }, [client]);
  return { data, error };
}

function Editor({ item, client, data, close }: Access & { item: Subject; data: Following; close: () => void }) {
  const rule = data.rules.find((r) => titleKey(r) === titleKey(item));
  const tv = item.kind === 'tv';
  const can = data.can.includes(item.kind);
  const [quality, setQuality] = useState<Quality>(rule?.quality ?? 'Auto');
  const [download, setDownload] = useState(rule != null && rule.mode !== 'notify');
  const [future, setFuture] = useState(rule?.future ?? true);
  const [backfill, setBackfill] = useState(rule?.backfill ?? false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  async function save(action: Action['action']) {
    setBusy(true);
    try {
      await client({ action, kind: item.kind, id: item.id, quality, download, future, backfill });
      window.dispatchEvent(new Event(changed));
      close();
    } catch (e) {
      fail((e as Error).message);
      setBusy(false);
    }
  }
  const toggle = (text: string, on: boolean, click: () => void) => (
    <button
      type="button"
      aria-pressed={on}
      onClick={click}
      className="flex min-h-12 w-full items-center justify-between gap-3 rounded-lg px-3 text-left text-sm hover:bg-white/10"
    >
      {text}
      <span className={'grid size-5 shrink-0 place-items-center rounded ' + (on ? 'bg-nf-red' : 'border border-white/40')}>
        {on && <Check size={15} />}
      </span>
    </button>
  );
  return (
    <dialog
      ref={dialog}
      aria-label={'Follow ' + item.title}
      onCancel={close}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation();
      }}
      className="m-auto max-h-[88dvh] w-[min(28rem,94vw)] overflow-auto rounded-2xl bg-[#191919] p-6 text-white shadow-2xl backdrop:bg-black/70"
    >
      <div className="mb-1 flex items-center justify-between gap-4">
        <h2 className="text-xl font-bold">{item.title}</h2>
        <button className="nf-glass size-10 shrink-0" aria-label="Close" onClick={close}>
          <X size={19} />
        </button>
      </div>
      <p className="mb-5 text-sm text-white/65">
        {rule?.status || (tv ? 'Follow releases from today onward.' : 'Follow the digital or home release.')}
      </p>
      <div className="mb-4 flex flex-wrap gap-2">
        <button onClick={() => setDownload(false)} className={chip(!download)}>
          Notify me
        </button>
        {(can || data.approvals) && (
          <button className={chip(download)} onClick={() => setDownload(true)}>
            {!can ? 'Request approval' : tv ? 'Auto-download' : 'Download when available'}
          </button>
        )}
      </div>
      {download && (
        <div className="mb-3 rounded-xl bg-white/5 p-3">
          <p className="mb-2 text-sm text-white/75">Save to the server library</p>
          <div className="flex flex-wrap gap-2">
            {(['Auto', '1080p', '4K'] as const).map((q) => (
              <button key={q} aria-pressed={quality === q} onClick={() => setQuality(q)} className={chip(quality === q)}>
                {q}
              </button>
            ))}
          </div>
          {tv && toggle('Include missing episodes this season', backfill, () => setBackfill(!backfill))}
        </div>
      )}
      {tv && toggle('Include future seasons', future, () => setFuture(!future))}
      {rule && (
        <div className="my-3 flex flex-wrap gap-2 border-t border-white/10 pt-4">
          <button disabled={busy} onClick={() => save('refresh')} className={chip(false)}>
            Check now
          </button>
          {rule.mode === 'download' && (
            <>
              <button disabled={busy} className={chip(rule.pin)} onClick={() => save('pin')}>
                {rule.pin ? 'Unpin' : 'Pin to Library'}
              </button>
              <button disabled={busy} className={chip(false)} onClick={() => save('retry')}>
                Retry skipped downloads
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-red-300">
          {error}
        </p>
      )}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        {rule && (
          <button disabled={busy} className="nf-btn-ghost" onClick={() => save('unfollow')}>
            Unfollow
          </button>
        )}
        <button disabled={busy} className="nf-btn-red" onClick={() => save('follow')}>
          {busy ? 'Saving…' : rule ? 'Save' : 'Follow'}
        </button>
      </div>
    </dialog>
  );
}

export function FollowButton({ item, client }: Access & { item: Subject }) {
  const { data, error } = useFollowing(client);
  const [open, show] = useState(false);
  const rule = data?.rules.find((r) => titleKey(r) === titleKey(item));
  const name = rule ? 'Manage follow' : 'Follow ' + (item.kind === 'tv' ? 'series' : 'movie');
  return (
    <>
      <button
        type="button"
        title={name}
        aria-label={name}
        aria-pressed={!!rule}
        className="nf-circle-btn size-11"
        onClick={() => show(true)}
      >
        {rule ? <BellRing size={19} /> : <Bell size={19} />}
      </button>
      {open &&
        (data ? (
          <Editor item={item} client={client} data={data} close={() => show(false)} />
        ) : (
          <span role="status">{error || 'Loading…'}</span>
        ))}
    </>
  );
}

type Sections = Access & { children: ReactNode; open: (rule: Rule) => void };
export function ListSections({ enabled = true, ...props }: Sections & { enabled?: boolean }) {
  return enabled ? <SectionsBody {...props} /> : props.children;
}
function SectionsBody({ client, children, open }: Sections) {
  const { data, error } = useFollowing(client);
  const [tab, select] = useState('Saved');
  const [editing, edit] = useState<Rule>();
  const [message, setMessage] = useState('');
  async function decide(r: Rule, action: 'approve' | 'deny') {
    try {
      await client({ action, owner: r.owner, revision: r.revision, kind: r.kind, id: r.id });
      window.dispatchEvent(new Event(changed));
    } catch {
      setMessage('Couldn’t update this request.');
    }
  }
  const upcoming = tab === 'Upcoming';
  const entries = !upcoming
    ? data?.rules.map((rule) => ({ rule, slot: undefined }))
    : data?.rules
        .flatMap((rule) => rule.upcoming.filter((s) => s.at > Date.now()).map((slot) => ({ rule, slot })))
        .sort((a, b) => a.slot.at - b.slot.at);
  return (
    <>
      <div className="mb-5 flex flex-wrap items-center gap-2">
        {['Saved', 'Following', 'Upcoming'].map((t) => (
          <button key={t} className={chip(tab === t)} aria-pressed={tab === t} onClick={() => select(t)}>
            {t}
            {t === 'Following' && !!data?.requests.length && ' · ' + data.requests.length}
          </button>
        ))}
      </div>
      {tab === 'Saved' ? (
        children
      ) : (
        <>
          {data?.paused && <p className="mb-3 text-sm text-white/65">Automatic downloads paused</p>}
          {!upcoming &&
            data?.requests.map((r) => (
              <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl bg-white/5 p-4" key={r.revision}>
                <p className="mr-auto">
                  {r.requester || 'Profile ' + r.owner} · {r.title} · {r.quality} ·{' '}
                  {r.backfill ? 'Include missing episodes' : 'New releases'}
                  {r.future && r.kind === 'tv' && ' · Future seasons'}
                </p>
                <button className="nf-btn-red" onClick={() => decide(r, 'approve')}>
                  Approve
                </button>
                <button className="nf-btn-ghost" onClick={() => decide(r, 'deny')}>
                  Decline
                </button>
              </div>
            ))}
          {(message || error) && <p role="alert">{message || error}</p>}
          {!entries?.length && !error && (
            <p className="my-12 text-center text-white/65">
              {!data ? 'Loading…' : upcoming ? 'No release dates scheduled.' : 'Use the bell on a title to follow new releases.'}
            </p>
          )}
          <div className="grid gap-x-6 gap-y-4 md:grid-cols-2 2xl:grid-cols-3">
            {entries?.map(({ rule: r, slot: s }) => (
              <div
                key={titleKey(r) + s?.episode + ':' + s?.season}
                className="flex items-center gap-3 rounded-xl bg-white/5 p-2 pr-4"
              >
                <button onClick={() => open(r)} className="flex min-w-0 flex-1 items-center gap-4 rounded-lg p-1 text-left">
                  {r.poster && <img alt="" loading="lazy" className="w-16 rounded-md" src={r.poster} />}
                  <span className="min-w-0">
                    {s && (
                      <span className="text-xs font-semibold uppercase tracking-wide text-red-300">
                        {new Date(s.at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}
                      </span>
                    )}
                    <span className="block truncate font-bold">{r.title}</span>
                    <span className="block text-sm text-white/65">
                      {s ? label(s) + (s.season ? ' · ' + s.name : '') : r.status}
                    </span>
                    {!s && (
                      <span className="text-xs text-white/50">
                        {r.mode === 'notify' ? 'Notify me' : r.quality}
                        {r.pin && ' · Pinned'}
                      </span>
                    )}
                  </span>
                </button>
                <button aria-label={'Manage ' + r.title} className="nf-glass size-10 shrink-0" onClick={() => edit(r)}>
                  <BellRing size={18} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      {editing && data && <Editor item={editing} data={data} client={client} close={() => edit(undefined)} />}
    </>
  );
}
