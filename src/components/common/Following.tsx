import { contextActions, copyText } from '../../lib/contextActions';
import { CheckNotice } from './AutoChecks';
import { createPortal } from 'react-dom';
import { useEffect, useState, type ReactNode } from 'react';
import { Bell, BellRing, Film, Pin, RefreshCw, RotateCcw, SlidersHorizontal, Tv, X } from 'lucide-react';
import {
  label,
  titleKey,
  type Action,
  type FollowClient,
  type Following,
  type FollowedTitle,
  type Slot,
  type Quality,
  type Rule,
  type Title,
} from '../../lib/following';

import ProgressBar from './ProgressBar';
import { BrowseTabs } from '../browse/BrowseNav';
import Dialog from './Dialog';
import { useBackToClose } from '../../remote/backStack';

const changed = 'tf-following-change';
const chip = (active: boolean) =>
  'min-h-10 rounded-full px-4 text-sm font-semibold ' + (active ? 'bg-white text-black' : 'nf-glass');
type Access = { client: FollowClient };
type Subject = Pick<Title, 'kind' | 'title' | 'id'> & {
  homeRelease?: string | null;
  lastSeason?: number | null;
  status?: string | null;
};

function useFollowing(client: FollowClient, watching: boolean) {
  const [data, set] = useState<Following>();
  const [error, fail] = useState('');
  useEffect(() => {
    let live = true;
    let pending = false;
    let again = false;
    const load = async () => {
      if (!live || document.hidden) return;
      if (pending) {
        again = true;
        return;
      }
      pending = true;
      try {
        const next = await client();
        if (live) {
          set(next);
          fail('');
        }
      } catch {
        if (live) fail('Couldn’t load followed titles.');
      } finally {
        pending = false;
        if (again && live) {
          again = false;
          void load();
        }
      }
    };
    void load();
    const timer = window.setInterval(load, watching ? 2500 : 30000);
    window.addEventListener(changed, load);
    document.addEventListener('visibilitychange', load);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener(changed, load);
      document.removeEventListener('visibilitychange', load);
    };
  }, [client, watching]);
  return { data, error };
}

function shortDate(at: number) {
  return new Date(at).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: new Date(at).getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
  });
}

function nextDate(rule: Rule, slot: Slot) {
  return (rule.kind === 'movie' ? 'Home release' : label(slot)) + ' · ' + shortDate(slot.at);
}

function Status({ rule }: { rule: FollowedTitle }) {
  const transfers = rule.transfers;
  if (transfers?.length)
    return (
      <>
        {transfers.map((t, i) => (
          <span key={i} className="block space-y-1.5 text-sm">
            <span className="flex items-center justify-between gap-2">
              <span className="truncate">
                {t.state}
                {rule.kind === 'tv' && ' · ' + t.name}
              </span>
              <span className="font-semibold tabular-nums">{t.percent}%</span>
            </span>
            <ProgressBar
              rounded
              animated
              tone={t.state === 'Needs attention' ? 'warn' : 'download'}
              height={4}
              value={t.percent / 100}
              label={rule.title + ' ' + t.name}
            />
          </span>
        ))}
      </>
    );
  const next = rule.upcoming.find((s) => s.at > Date.now());
  const status =
    rule.mode === 'request'
      ? 'Awaiting approval'
      : next && (rule.mode === 'notify' || rule.status.includes(next.date) || rule.status.endsWith('ready to watch'))
        ? nextDate(rule, next)
        : rule.status;
  return <span className="block text-sm text-white/75">{status}</span>;
}

function Editor({ item, client, data, close }: Access & { item: Subject; data: Following; close: () => void }) {
  const rule = data.rules.find((r) => titleKey(r) === titleKey(item));
  const tv = item.kind === 'tv';
  const season = rule?.season ?? item.lastSeason;
  const ended = tv && (rule?.ended || ['Ended', 'Canceled'].includes(item.status ?? ''));
  const date = rule?.homeRelease ?? item.homeRelease;
  const released = !tv && date && Date.parse(date + 'T00:00:00') <= Date.now();
  const can = data.can.includes(item.kind);
  const offer = can || data.approvals;
  const catchUp = !!(released || ended) && !rule;
  const [quality, setQuality] = useState<Quality>(rule?.quality ?? 'Auto');
  const [mode, chooseMode] = useState<boolean>();
  const download = mode ?? (rule ? rule.mode !== 'notify' : catchUp && offer);
  const [future, setFuture] = useState(rule?.future ?? !ended);
  const [includePast, setBackfill] = useState<boolean>();
  const backfill = includePast ?? rule?.backfill ?? !!ended;
  const [busy, setBusy] = useState<Action['action']>();
  const [error, fail] = useState('');
  useBackToClose(!!document.querySelector('[data-browser-app]'), close);
  async function save(action: Action['action']) {
    setBusy(action);
    fail('');
    try {
      await client({ action, kind: item.kind, id: item.id, quality, download, future, backfill: download && backfill });
      window.dispatchEvent(new Event(changed));
      close();
    } catch (e) {
      fail((e as Error).message);
      setBusy(undefined);
    }
  }
  const seasonLabel = season ? 'season ' + season : 'the current season';
  const summary = ended
    ? 'This series has ended. Find missing episodes from ' + seasonLabel + '.'
    : tv
      ? download
        ? 'Save new episodes to your library as they become available.'
        : 'Get notified when a new episode airs.'
      : released
        ? 'Already released. Look for a copy now and keep checking until one is saved.'
        : date
          ? 'Home release expected ' + shortDate(Date.parse(date + 'T00:00:00')) + '.'
          : 'Waiting for a confirmed digital or disc release date.';
  const submit = rule
    ? 'Save changes'
    : !download
      ? 'Follow'
      : !can
        ? 'Request approval'
        : released
          ? 'Find a copy'
          : ended
            ? 'Find missing episodes'
            : 'Auto-download';
  return createPortal(
    <Dialog
      onClose={close}
      label={'Follow ' + item.title}
      priority={130}
      size="sm"
      align="top"
      chrome="none"
      className="mt-[max(0px,calc(25dvh-9rem))]"
    >
      <div className="space-y-5 p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="text-xs font-semibold uppercase tracking-widest text-white/60">
              {rule ? 'Following' : tv ? 'Follow series' : 'Follow movie'}
            </div>
            <h2 className="text-xl font-bold">{item.title}</h2>
          </div>
          <button className="nf-glass size-9 shrink-0" aria-label="Close" onClick={close}>
            <X size={18} />
          </button>
        </div>
        {rule && (
          <div className="space-y-2 rounded-xl bg-white/[.06] p-3">
            <Status rule={rule} />
          </div>
        )}
        {!catchUp && offer && (
          <div className="flex rounded-full bg-black/40 p-1" role="group" aria-label="Follow mode">
            {[false, true].map((on) => (
              <button
                key={String(on)}
                aria-pressed={download === on}
                onClick={() => chooseMode(on)}
                className="min-h-10 flex-1 rounded-full px-2 text-sm font-semibold text-white/70 aria-pressed:bg-white aria-pressed:text-black"
              >
                {!on ? 'Notify me' : can ? 'Auto-download' : 'Request approval'}
              </button>
            ))}
          </div>
        )}
        {!rule && (
          <p className="text-sm text-white/75">
            {catchUp && !offer ? 'Already released. Downloads are unavailable for this profile.' : summary}
          </p>
        )}
        {download && data.paused && <p className="text-sm text-amber-200">Automatic downloads are paused.</p>}
        {(download || (tv && !ended)) && (
          <details className="text-sm">
            <summary className="cursor-pointer rounded-lg py-2 font-medium">
              {download ? 'Download options' : 'Season options'}
              <span className="ml-2 font-normal text-white/60">
                {download ? quality : future ? 'All future seasons' : 'This season'}
              </span>
            </summary>
            {download && (
              <div className="my-3">
                <div className="mb-2 text-sm font-semibold">Quality</div>
                <div role="group" aria-label="Quality" className="grid grid-cols-3 gap-2">
                  {(['Auto', '1080p', '4K'] as const).map((q) => (
                    <button
                      key={q}
                      aria-pressed={quality === q}
                      onClick={() => setQuality(q)}
                      className={chip(quality === q)}
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {tv && (!ended || rule) && (
              <div className="space-y-3 text-sm">
                {download && (
                  <label className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={backfill}
                      onChange={(e) => setBackfill(e.target.checked)}
                      className="size-5 shrink-0 accent-nf-red"
                    />
                    Include missing episodes in {seasonLabel}
                  </label>
                )}
                {!ended && (
                  <label className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={future}
                      onChange={(e) => setFuture(e.target.checked)}
                      className="size-5 shrink-0 accent-nf-red"
                    />
                    Include future seasons
                  </label>
                )}
              </div>
            )}
          </details>
        )}
        {rule && rule.mode !== 'request' && (
          <details className="border-t border-white/10 pt-3 text-sm">
            <summary className="cursor-pointer rounded-lg py-2 font-semibold text-white/80">
              {rule.mode === 'download' ? 'Manage downloads' : 'Manage alerts'}
            </summary>
            <div className="mt-2 grid divide-y divide-white/10 rounded-xl bg-white/5">
              <button
                disabled={!!busy}
                className="flex min-h-12 items-center gap-3 rounded-lg px-3 text-left hover:bg-white/10"
                onClick={() => save('refresh')}
              >
                <RefreshCw size={17} />
                Check now
              </button>
              {rule.mode === 'download' && (
                <>
                  <button
                    disabled={!!busy}
                    aria-pressed={rule.pin}
                    className="flex min-h-12 items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-white/10"
                    onClick={() => save('pin')}
                  >
                    <Pin size={17} className="shrink-0" />
                    <span>
                      {rule.pin ? 'Unpin from Library' : 'Pin to Library'}
                      <span className="block text-xs text-white/60">
                        {rule.pin
                          ? 'Allow automatic cleanup and upgrades'
                          : 'Protect copies from automatic cleanup and upgrades'}
                      </span>
                    </span>
                  </button>
                  {!!rule.skipped && (
                    <button
                      disabled={!!busy}
                      className="flex min-h-12 items-center gap-3 rounded-lg px-3 text-left hover:bg-white/10"
                      onClick={() => save('retry')}
                    >
                      <RotateCcw size={17} />
                      Retry skipped downloads ({rule.skipped})
                    </button>
                  )}
                </>
              )}
            </div>
          </details>
        )}
        {error && (
          <p role="alert" className="text-sm text-red-300">
            {error}
          </p>
        )}
        <div className="flex items-center justify-between gap-2">
          {rule && (
            <button disabled={!!busy} className="nf-btn-ghost" onClick={() => save('unfollow')}>
              Unfollow
            </button>
          )}
          {(!catchUp || offer) && (
            <button disabled={!!busy} className="nf-btn-red ml-auto text-sm" onClick={() => save('follow')}>
              {busy ? 'Updating…' : submit}
            </button>
          )}
        </div>
      </div>
    </Dialog>,
    document.body
  );
}

export function FollowButton({ item, client, owned }: Access & { item: Subject; owned?: boolean }) {
  const [open, show] = useState(false);
  const { data, error } = useFollowing(client, open);
  const rule = data?.rules.find((r) => titleKey(r) === titleKey(item));
  // A movie already saved in Library has no new release to follow.
  if (!rule && item.kind === 'movie' && owned && !open) return null;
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

type Sections = Access & { children: ReactNode; filter: ReactNode; open: (rule: Rule) => void };
export function ListSections({ enabled = true, ...props }: Sections & { enabled?: boolean }) {
  return enabled ? (
    <SectionsBody {...props} />
  ) : (
    <>
      <div className="mb-6 flex items-center justify-between gap-3">
        <h1 className="text-3xl font-bold">My List</h1>
        {props.filter}
      </div>
      {props.children}
    </>
  );
}

function SectionsBody({ client, children, open, filter }: Sections) {
  const [tab, select] = useState<'saved' | 'following'>('saved');
  const saved = tab === 'saved';
  const { data, error } = useFollowing(client, !saved);
  const [editing, edit] = useState<Rule>();
  const [message, setMessage] = useState('');
  async function decide(r: Rule, action: 'approve' | 'deny') {
    try {
      await client({ action, owner: r.owner, revision: r.revision, kind: r.kind, id: r.id });
      setMessage('');
      window.dispatchEvent(new Event(changed));
    } catch {
      setMessage('Couldn’t update this request.');
    }
  }
  const menu = (event: React.MouseEvent, rule: Rule) => contextActions(event, rule.title, [
    { label: 'More info', icon: rule.kind === 'movie' ? Film : Tv, onSelect: () => open(rule) },
    { label: 'Manage follow', icon: SlidersHorizontal, onSelect: () => edit(rule) },
    copyText(rule.title),
  ]);
  const [limit, setLimit] = useState(8);
  const dates =
    data?.rules
      .flatMap((rule) => rule.upcoming.filter((s) => s.at > Date.now()).map((slot) => ({ rule, slot })))
      .sort((a, b) => a.slot.at - b.slot.at) ?? [];
  return (
    <>
      <div className="mb-5 flex flex-wrap items-center gap-x-2 gap-y-3 sm:gap-x-9 border-b border-white/10 pb-4">
        <h1 className="text-3xl font-bold tracking-tight max-sm:w-full">My List</h1>
        <BrowseTabs<'saved' | 'following'>
          ariaLabel="My List"
          value={tab}
          onChange={select}
          options={[
            { value: 'saved', label: 'Saved' },
            { value: 'following', label: 'Following' },
          ]}
        />
        <div className="ml-auto flex min-h-11 items-center">{saved ? filter : null}</div>
      </div>
      <div hidden={!saved}>{children}</div>
      {!saved && (
        <>
          <CheckNotice />
          {data?.paused && <p className="mb-4 text-sm text-amber-200">Automatic downloads are paused.</p>}
          {!!data?.requests.length && (
            <section className="mb-6 space-y-2">
              <h2 className="text-lg font-bold">Download requests</h2>
              {data.requests.map((r) => (
                <div className="flex flex-wrap items-center gap-3 rounded-xl bg-white/5 p-4" key={r.revision}>
                  <div className="mr-auto">
                    <p className="font-semibold">{r.title}</p>
                    <p className="text-sm text-white/70">
                      {r.requester || 'Profile ' + r.owner} · {r.quality}
                      {r.kind === 'tv' && (r.backfill ? ' · Include missing episodes' : ' · New episodes')}
                      {r.future && r.kind === 'tv' && ' · Future seasons'}
                    </p>
                  </div>
                  <button className="nf-btn-red" onClick={() => decide(r, 'approve')}>
                    Approve
                  </button>
                  <button className="nf-btn-ghost" onClick={() => decide(r, 'deny')}>
                    Decline
                  </button>
                </div>
              ))}
            </section>
          )}
          {(message || error) && <p role="alert">{message || error}</p>}
          {!data?.rules.length && !error && (
            <p className="my-12 text-center text-white/65">
              {!data ? 'Loading…' : 'Use the bell on a movie or series to follow releases or set up automatic downloads.'}
            </p>
          )}
          <div data-nav-grid="" className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
            {data?.rules.map((r) => (
              <div key={titleKey(r)} data-context-card="" onContextMenu={event => menu(event, r)} className="flex min-w-0 items-center gap-2 rounded-xl bg-white/[.055] p-2 pr-3">
                <button
                  onClick={() => open(r)}
                  className="flex min-w-0 flex-1 items-center gap-4 rounded-lg p-1 text-left hover:bg-white/5"
                >
                  {r.poster ? (
                    <img
                      alt=""
                      loading="lazy"
                      className="aspect-[2/3] w-16 shrink-0 rounded-md object-cover"
                      src={r.poster}
                    />
                  ) : (
                    <span className="grid aspect-[2/3] w-16 shrink-0 place-items-center rounded-md bg-white/5 text-white/50">
                      {r.kind === 'movie' ? <Film /> : <Tv />}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 space-y-1.5 pr-1">
                    <span className="line-clamp-2 font-bold">{r.title}</span>
                    <span className="block text-xs text-white/60">
                      {r.mode === 'notify' ? 'Notifications' : r.mode === 'request' ? 'Requested' : 'Auto-download'}
                      {r.mode !== 'notify' && r.quality !== 'Auto' && ' · ' + r.quality}
                      {r.pin && r.mode === 'download' && ' · Pinned'}
                    </span>
                    <Status rule={r} />
                  </span>
                </button>
                <button
                  aria-label={'Manage ' + r.title}
                  title="Manage follow"
                  className="nf-glass size-10 shrink-0"
                  onClick={() => edit(r)}
                >
                  <SlidersHorizontal size={18} />
                </button>
              </div>
            ))}
          </div>
          {!!dates.length && (
            <section className="mt-8">
              <h2 className="mb-3 text-xl font-bold">Upcoming</h2>
              <div className="divide-y divide-white/10">
                {dates.slice(0, limit).map(({ rule, slot }) => (
                  <button
                    key={titleKey(rule) + '/' + slot.season + '/' + slot.episode}
                    className="flex min-h-16 w-full items-center gap-4 rounded-lg px-2 py-3 text-left hover:bg-white/5"
                    data-context-card="" onContextMenu={event => menu(event, rule)}
                    onClick={() => open(rule)}
                  >
                    <span className="w-24 shrink-0 text-sm font-semibold text-white/75">{shortDate(slot.at)}</span>
                    <span className="min-w-0">
                      <span className="block truncate font-semibold">{rule.title}</span>
                      <span className="block truncate text-sm text-white/65">
                        {slot.season ? label(slot) + (slot.name ? ' · ' + slot.name : '') : 'Home release'}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
              {dates.length > limit && (
                <button className="nf-btn-ghost mt-3" onClick={() => setLimit((n) => n + 16)}>
                  Show more dates
                </button>
              )}
            </section>
          )}
        </>
      )}
      {editing && data && <Editor item={editing} data={data} client={client} close={() => edit(undefined)} />}
    </>
  );
}
