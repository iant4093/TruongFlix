import { randomBytes, createHash } from 'node:crypto';
import { ApiError } from '../src/lib/apiError.ts';
import { inBedtime, blockedMessage } from '../src/lib/viewingLimits.ts';
import { historyPage } from '../src/lib/activity.ts';
import { summary } from '../src/services/wrapped.ts';
import { checkChanges, mergeChoices } from '../src/lib/profileSync.ts';

export const random = () => randomBytes(20).toString('hex');
export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const unique = (values) => [...new Set(values.filter(Boolean))];
export const validId = (n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
export function requireValue(value, status = 400, message = 'Invalid request') {
  if (!value) throw new ApiError(status, message);
}
export function checked(fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, error instanceof TypeError ? 'Invalid request' : error.message);
  }
}
export function dayOf(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

export function createStore(db) {
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY,path TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS progress(profile INTEGER,id INTEGER,seconds REAL,duration REAL,stamp INTEGER,PRIMARY KEY(profile,id));
    CREATE TABLE IF NOT EXISTS preferences(profile INTEGER PRIMARY KEY,value TEXT);
    CREATE TABLE IF NOT EXISTS media_info(id INTEGER PRIMARY KEY, fingerprint TEXT, value TEXT);
    CREATE TABLE IF NOT EXISTS state(area TEXT, owner INTEGER, key TEXT, value TEXT, PRIMARY KEY(area,owner,key));
    CREATE TABLE IF NOT EXISTS history(profile INTEGER,id INTEGER,day TEXT,seconds REAL,metadata TEXT,hidden INTEGER DEFAULT 0,PRIMARY KEY(profile,id,day));
    CREATE INDEX IF NOT EXISTS history_date ON history(profile,day);
  `);
  const get = db.prepare('SELECT value FROM state WHERE area=? AND owner=? AND key=?');
  const all = db.prepare('SELECT key,value FROM state WHERE area=? AND owner=? ORDER BY rowid DESC');
  const set = db.prepare('INSERT OR REPLACE INTO state VALUES(?,?,?,?)');
  const del = db.prepare('DELETE FROM state WHERE area=? AND owner=? AND key=?');
  const trim = db.prepare(
    'DELETE FROM state WHERE rowid IN (SELECT rowid FROM state WHERE area=? AND owner=? ORDER BY rowid DESC LIMIT -1 OFFSET ?)'
  );
  const store = {
    db,
    read: (area, owner = 0, key = '') => JSON.parse(get.get(area, owner, String(key))?.value ?? 'null'),
    rows: (area, owner = 0) => all.all(area, owner).map((r) => [r.key, JSON.parse(r.value)]),
    put(area, owner, key, value, limit = 0) {
      if (value == null) del.run(area, owner, String(key));
      else set.run(area, owner, String(key), JSON.stringify(value));
      if (limit) trim.run(area, owner, limit);
      return value;
    },
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  store.generation = store.read('generation') ?? store.put('generation', 0, '', random());
  store.assertGeneration = (generation) =>
    requireValue(
      generation == null || generation === store.generation,
      409,
      'The library changed. Open the title again.'
    );
  return store;
}

export function createActivity(store) {
  const { db } = store;
  const watch = db.prepare(`INSERT INTO history(profile,id,day,seconds,metadata) VALUES(?,?,?,?,?)
    ON CONFLICT(profile,id,day) DO UPDATE SET seconds=history.seconds+excluded.seconds,metadata=excluded.metadata,hidden=0`);
  const today = db.prepare('SELECT COALESCE(sum(seconds),0) AS seconds FROM history WHERE profile=? AND day=?');
  const save = db.prepare(`INSERT INTO progress VALUES(?,?,?,?,?) ON CONFLICT(profile,id) DO UPDATE SET
    seconds=excluded.seconds,duration=excluded.duration,stamp=excluded.stamp WHERE excluded.stamp>=progress.stamp`);
  function blocked(p) {
    if (inBedtime(p)) return blockedMessage(p, 'bedtime');
    if (p.daily_limit && today.get(p.id, dayOf()).seconds >= p.daily_limit * 60) return blockedMessage(p, 'limit');
    return null;
  }
  function record(p, s, body, now = Date.now()) {
    const { time, duration } = body;
    requireValue(
      Number.isFinite(time) && time >= 0 && Number.isFinite(duration) && duration > 0 && duration <= 7 * 86400
    );
    const at = body.at ?? (body.offline ? body.positionAt : null);
    const stamp = Number.isFinite(at) && at > 0 ? Math.min(at, now) : now;
    const moved = s.lastTime == null ? null : Math.abs(time - s.lastTime);
    if (!s.extra && (moved == null || moved >= 1) && !(body.offline && body.unchanged))
      save.run(p.id, s.f.id, Math.min(time, duration), duration, stamp);
    // Only credit watched seconds once. Disconnected resume points carry no wall clock credit.
    if (s.disconnected) return;
    const total = body.totalWatched;
    const cumulative = Number.isFinite(total) && total >= 0;
    const elapsed = cumulative ? total - (s.watched ?? 0) : (body.watched ?? moved);
    const seconds = Math.min(120, Math.max(0, (now - s.lastProgress) / 1000) + 5, Number(elapsed) || 0);
    if (seconds > 0 && !s.extra) {
      watch.run(p.id, s.f.id, dayOf(), seconds, JSON.stringify(s.meta));
      if (!s.logTrimmed) {
        db.prepare(
          'DELETE FROM history WHERE rowid IN (SELECT rowid FROM history WHERE profile=? ORDER BY day DESC,rowid DESC LIMIT -1 OFFSET 50000)'
        ).run(p.id);
        s.logTrimmed = true;
      }
    }
    if (cumulative) s.watched = Math.max(total, s.watched ?? 0);
    s.lastProgress = now;
    s.lastTime = time;
  }
  function log(p, library) {
    const visible = library().files;
    return db
      .prepare('SELECT * FROM history WHERE profile=? AND hidden=0 ORDER BY day DESC,rowid DESC')
      .all(p.id)
      .flatMap((r) => {
        const f = visible.get(r.id);
        if (!f && (p.folders || p.maturity !== 'all')) return [];
        const data = JSON.parse(r.metadata);
        return [
          { ...data, profile_id: p.id, media_id: r.id, day: r.day, seconds: r.seconds, key: f?.key, available: !!f },
        ];
      });
  }
  function route(path, { p, query, body, library, music }) {
    if (path === '/activity/hide') {
      requireValue(
        validId(body.id) && /^\d{4}-\d{2}-\d{2}$/.test(body.day) && ['movie', 'episode'].includes(body.type)
      );
      db.prepare(
        "UPDATE history SET hidden=1 WHERE profile=? AND id=? AND day=? AND json_extract(metadata,'$.media_type')=?"
      ).run(p.id, body.id, body.day, body.type);
      return { ok: true };
    }
    const rows = log(p, library);
    if (path === '/activity')
      return historyPage(rows, (query.q ?? '').slice(0, 250), Math.max(0, Number(query.offset) | 0));
    const year = /^\d{4}$/.test(query.year) ? Number(query.year) : new Date().getFullYear();
    return summary(year, rows, music.plays(p));
  }
  return { record, blocked, route };
}

export function profileState(store) {
  function read(p) {
    const state = store.read('sync', p.id) ?? { revision: '0', queueRevision: '0', data: {} };
    const { queue = [], ...choices } = state.data;
    if (p.maturity !== 'all') delete choices.albums;
    if (p.role !== 'admin')
      for (const key of ['homeRule', 'tvRule', 'moviesRule']) if (choices[key]) delete choices[key].filter.location;
    return {
      choices,
      queue,
      revision: p.epoch + '.' + state.revision,
      queueRevision: p.epoch + '.' + state.queueRevision,
    };
  }
  function sync({ p, body, query, library, method }) {
    const prev = read(p);
    if (method === 'GET' && query.since === prev.revision) return null;
    if (method === 'POST') {
      const patch = checked(() => checkChanges(body.changes, p.role === 'admin'));
      requireValue(!patch.albums || p.maturity === 'all', 403);
      if (patch.queue && body.expectedQueueRevision != null)
        requireValue(
          body.expectedQueueRevision === prev.queueRevision,
          409,
          'The queue changed on another device. Refresh and try again.'
        );
      const data = mergeChoices({ ...prev.choices, queue: prev.queue }, patch);
      const revision = random();
      store.put('sync', p.id, '', {
        revision,
        queueRevision: patch.queue ? revision : prev.queueRevision.split('.')[1],
        data,
      });
    }
    const result = method === 'GET' ? prev : read(p);
    const known = (method === 'GET' ? query : body).queueRevision;
    result.queue =
      result.queueRevision === known ? undefined : result.queue.length ? library().queue({ keys: result.queue }) : [];
    return result;
  }
  return { read, sync };
}
