import { checkChanges, mergeChoices, type ProfilePatch, type SyncClient } from '../lib/profileSync';
import { ApiError } from '../lib/apiError';
import type { LibraryClient } from '../lib/library';
import type { Profile } from '../types/media';
import { getDb } from './db';

type Row = { revision: string; queue_revision: string; data: string };
const writers = new Map<number, Promise<Row>>();
const access = new Map<number, { scope: string; key: string }>();
const stamp = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
const scope = (p: Profile) => JSON.stringify([p.maturity, p.video_access, p.role]);

// Tag a client's revision with an opaque permissions epoch. Revoking a folder or
// changing maturity invalidates even an unchanged queue, without disclosing paths.
function accessKey(p: Profile) {
  const last = access.get(p.id);
  if (last?.scope === scope(p)) return last.key;
  const key = stamp();
  access.set(p.id, { key, scope: scope(p) });
  return key;
}

async function read(id: number, since = ''): Promise<Row> {
  const db = await getDb();
  // Don't send a long queue through the SQL bridge on every idle poll.
  const [row] = await db.select<Row[]>(
    'SELECT revision,queue_revision,CASE WHEN revision=$2 THEN NULL ELSE data END AS data FROM profile_sync WHERE profile_id=$1',
    [id, since]
  );
  return row ?? { revision: '0', queue_revision: '0', data: '{}' };
}

export async function libraryChoices(profile: Profile) {
  const { data } = await read(profile.id);
  const { layout, density, homeMode, moviesMode, tvMode, homeRule, moviesRule, tvRule } = JSON.parse(
    data
  ) as ProfilePatch;
  if (profile.role !== 'admin' || profile.maturity !== 'all')
    for (const rule of [homeRule, moviesRule, tvRule]) if (rule) delete rule.filter.location;
  return { layout, density, homeMode, moviesMode, tvMode, homeRule, moviesRule, tvRule };
}

export async function playbackChoices(profile: Profile) {
  const { data } = await read(profile.id);
  const { languages, subStyle, speed, playQuality, skipIntro } = JSON.parse(data) as ProfilePatch;
  return { languages, subStyle, speed, playQuality, skipIntro };
}

export function profileSync(authorize: () => Profile, client: Pick<LibraryClient, 'queue'>): SyncClient {
  return async ({ since, changes, queueRevision, expectedQueueRevision }) => {
    const p = authorize();
    const epoch = accessKey(p);
    const verify = () => {
      const current = authorize();
      if (current.id !== p.id || scope(current) !== scope(p)) throw Error('Profile changed');
    };
    const admin = p.role === 'admin' && p.maturity === 'all';
    let row: Row;
    if (changes) {
      const patch = checkChanges(changes, admin);
      if (p.maturity !== 'all' && patch.albums) throw Error('Music unavailable');
      // Serialize only the read-modify-write. Resolving files may touch a network
      // drive and must never hold up another client's quick preference change.
      const write = (writers.get(p.id) ?? Promise.resolve())
        .catch(() => {})
        .then(async () => {
          const db = await getDb();
          const prev = await read(p.id);
          verify();
          if (
            patch.queue &&
            expectedQueueRevision != null &&
            expectedQueueRevision !== epoch + '.' + prev.queue_revision
          )
            throw new ApiError(409, 'The queue changed on another device. Refresh and try again.');
          const next = mergeChoices(JSON.parse(prev.data) as ProfilePatch, patch);
          const revision = stamp();
          const qRev = patch.queue ? revision : prev.queue_revision;
          const data = JSON.stringify(next);
          await db.execute(
            'INSERT OR REPLACE INTO profile_sync(profile_id,revision,queue_revision,data) VALUES($1,$2,$3,$4)',
            [p.id, revision, qRev, data]
          );
          return { revision, queue_revision: qRev, data };
        });
      writers.set(p.id, write);
      try {
        row = await write;
      } finally {
        if (writers.get(p.id) === write) writers.delete(p.id);
      }
    } else {
      row = await read(p.id, since?.startsWith(epoch + '.') ? since.slice(epoch.length + 1) : '');
    }
    verify();
    const revision = epoch + '.' + row.revision;
    if (since === revision) return null;
    const { queue = [], ...choices } = JSON.parse(row.data) as ProfilePatch;
    if (p.maturity !== 'all') delete choices.albums;
    if (!admin)
      for (const rule of [choices.homeRule, choices.tvRule, choices.moviesRule]) {
        if (rule) delete rule.filter.location;
      }
    const nextRevision = epoch + '.' + row.queue_revision;
    const tracks = queueRevision === nextRevision ? undefined : queue.length ? await client.queue({ keys: queue }) : [];
    verify();
    return { revision, choices, queueRevision: nextRevision, queue: tracks };
  };
}
