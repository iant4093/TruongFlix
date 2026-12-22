import { collectionRows, identity, personKey, tvBrowse } from '../src/lib/library.ts';
import { tvHome } from '../src/lib/shelfPlan.ts';
import {
  applyEdits,
  cleanArt,
  positive,
  shelfSettings,
  strings,
  validImage,
  validateList,
} from '../src/lib/libraryChanges.ts';
import { checked, random, requireValue } from './state.mjs';

const stale = 'This collection changed on another device. Reopen it to see the latest version.';
const empty = () => ({ settings: { order: [], hidden: [], pins: [], portrait: true }, lists: [], people: [], art: {} });
const admin = (p) => p.role === 'admin' && p.maturity === 'all';
const episodeFor = (lib, key) =>
  typeof key === 'string' && key.startsWith('episode-') ? lib.files.get(Number(key.slice(8))) : null;
function allowedKey(lib, key) {
  const item = lib.titles.get(key);
  if (item) return identity(item.item);
  return episodeFor(lib, key)?.type === 'episode' ? key : null;
}

export function createShelves(store, index, metadata, state) {
  const { db } = store;
  const rows = db.prepare('SELECT profile,value FROM preferences');
  const read = db.prepare('SELECT value FROM preferences WHERE profile=?');
  const save = db.prepare('INSERT OR REPLACE INTO preferences VALUES(?,?)');
  let version = random(),
    artVersion = version;
  const revision = (p) => p.epoch + '.' + version;
  const raw = (p) => JSON.parse(read.get(p.id)?.value ?? 'null') ?? empty();
  function resolveMember(lib, key) {
    const previous = index.legacyKeys?.get(key);
    const candidates = previous ? [key, ...previous] : [key];
    return candidates.map((k) => allowedKey(lib, k)).filter(Boolean);
  }
  function preferences(p, lib) {
    const prefs = raw(p);
    const lists = [],
      episodes = new Set();
    for (const { profile: owner, value } of rows.all()) {
      for (const list of JSON.parse(value).lists ?? []) {
        if (owner !== p.id && !list.shared) continue;
        const members = [...new Set(list.members.flatMap((key) => resolveMember(lib, key)))];
        if (owner !== p.id && !members.length && !list.rule) continue;
        const [cover] = resolveMember(lib, list.cover);
        lists.push({
          ...list,
          members,
          owner,
          cover,
          description: list.description ?? '',
          version: list.version ?? 1,
          shared: !!list.shared,
        });
        for (const k of members) if (k.startsWith('episode-')) episodes.add(k);
      }
    }
    const clips = [...episodes].map((key) => {
      const f = episodeFor(lib, key),
        t = lib.title(f.key);
      return {
        ...t.item,
        key,
        tmdbId: null,
        episodeRef: f.id,
        title: f.label,
        watched: f.watched,
        myList: false,
        runtime: Math.round(f.duration / 60) || null,
        progress: f.duration ? Math.min(1, f.resume / f.duration) : 0,
      };
    });
    const visible = new Set(lib.values.flatMap((t) => [...t.people, ...t.crew].map(personKey)));
    const people = (prefs.people ?? []).filter(
      (person) => (p.maturity === 'all' && !p.folders) || visible.has(personKey(person))
    );
    return {
      revision: revision(p),
      artVersion,
      settings: prefs.settings,
      lists,
      clips,
      people,
      edits: admin(p) ? Object.fromEntries(lib.edits) : undefined,
      art: admin(p) ? Object.fromEntries(lib.overrides) : {},
    };
  }
  function localChange(p, lib, c) {
    const prefs = raw(p);
    if (c.action === 'settings') prefs.settings = checked(() => shelfSettings(c.settings));
    else if (c.action === 'favorite') {
      const person = c.person;
      requireValue(
        typeof person?.name === 'string' &&
          person.name.trim() &&
          person.name.length < 200 &&
          (!person.id || positive(person.id))
      );
      const key = personKey(person);
      prefs.people = prefs.people.filter((v) => personKey(v) !== key);
      if (c.add) {
        requireValue(
          (p.maturity === 'all' && !p.folders) ||
            lib.values.some((t) => [...t.people, ...t.crew].some((v) => personKey(v) === key)),
          403
        );
        prefs.people.unshift({
          id: person.id || undefined,
          name: person.name,
          profile: validImage(person.profile) ? person.profile : null,
        });
        prefs.people = prefs.people.slice(0, 2000);
      }
    } else if (c.action === 'save') {
      const list = { description: '', ...c.list };
      checked(() => validateList(list, p.maturity === 'all', admin(p)));
      const old = list.id && prefs.lists.find((l) => l.id === list.id);
      requireValue(!list.id || (old && (old.version ?? 1) === list.version), 409, stale);
      const reserved = old ? (old.members ?? []).filter((key) => !resolveMember(lib, key).length) : [];
      const members = list.rule
        ? []
        : [...new Set([...list.members.map((key) => allowedKey(lib, key)).filter(Boolean), ...reserved])];
      requireValue(members.length <= 3000);
      const id = old?.id ?? Math.max(Date.now(), (store.read('lastList') ?? 0) + 1);
      if (!old) store.put('lastList', 0, '', id);
      const clean = {
        id,
        owner: p.id,
        name: list.name.trim(),
        description: list.description.trim(),
        members,
        cover: allowedKey(lib, list.cover) ?? undefined,
        rule: list.rule ?? undefined,
        version: old ? (old.version ?? 1) + 1 : 1,
        shared: !!list.shared,
      };
      prefs.lists = [clean, ...prefs.lists.filter((l) => l.id !== id)];
    } else if (c.action === 'delete') {
      const old = prefs.lists.find((l) => l.id === c.id);
      requireValue(old && (old.version ?? 1) === c.version, 409, stale);
      prefs.lists = prefs.lists.filter((l) => l.id !== c.id);
    } else requireValue(false);
    save.run(p.id, JSON.stringify(prefs));
  }
  async function change(ctx) {
    const { p, body, authorize, library } = ctx;
    const c = body.change;
    requireValue(c && typeof c.action === 'string');
    if (c.action === 'local') {
      requireValue(admin(p), 403);
      await index.scan();
      authorize();
    }
    const lib = library();
    if (c.action === 'reset') {
      const t = lib.title(c.key);
      const drop = db.prepare('DELETE FROM progress WHERE profile=? AND id=?');
      for (const f of t.files) if (!f.watched) drop.run(p.id, f.id);
      artVersion = random();
    } else if (['local', 'edit', 'refresh', 'art'].includes(c.action)) {
      requireValue(admin(p), 403);
      const keys = c.action === 'edit' || c.action === 'refresh' ? c.keys : [c.key];
      requireValue(strings(keys, 3000) && keys.length);
      const targets = [...new Set(keys)].map(lib.title);
      if (c.action === 'refresh') {
        for (const t of targets) {
          authorize();
          await metadata.refresh(t.current);
        }
      } else if (c.action === 'local') {
        const f = targets[0].current;
        requireValue(Object.values(f.local).some(Boolean), 404, 'No local NFO or artwork found for this title.');
      } else if (c.action === 'art') {
        const art = checked(() => cleanArt(c.art));
        store.put('art', 0, identity(targets[0].item), Object.keys(art).length ? art : null);
      } else {
        const edits = targets.map((t) => [
          identity(t.item),
          checked(() => applyEdits(t.item.metadata ?? {}, c.patch, c.appendTags === true)),
        ]);
        store.transaction(() => {
          for (const [key, v] of edits) store.put('edits', 0, key, v);
        });
      }
      authorize();
      artVersion = random();
    } else localChange(p, lib, c);
    version = random();
    return preferences(p, library(true));
  }
  async function route(path, ctx) {
    const { p, query, body, library, playback } = ctx;
    if (path === '/shelves' && query.since === revision(p)) return null;
    if (path === '/shelves/change') return change(ctx);
    const lib = library();
    switch (path) {
      case '/library':
        return query.tv === '1'
          ? tvHome(lib.all, lib.continuing, lib.technical(), preferences(p, lib), lib.featured, state.read(p).choices)
          : { all: lib.all, featured: lib.featured, rows: lib.rows };
      case '/title':
        return lib.detail(query.item);
      case '/shelves':
        return preferences(p, lib);
      case '/shelves/index':
        return lib.technical();
      case '/shelves/collections':
        return collectionRows(lib.all, preferences(p, lib), lib.technical());
      case '/shelves/queue':
        return lib.queue(body.query);
      case '/shelves/browse':
        return tvBrowse(lib.all, lib.technical(), body, lib.queue);
      case '/shelves/artwork': {
        requireValue(admin(p), 403);
        const t = lib.title(query.item);
        return metadata.artwork(t.current, t.item);
      }
      case '/shelves/files':
        return playback.companions(ctx, lib.title(body.item).current, body.height);
      case '/watched': {
        store.assertGeneration(body.generation);
        requireValue(typeof body.watched === 'boolean');
        const f = lib.file(body.id, body.type);
        const duration = f.duration || 1;
        db.prepare('INSERT OR REPLACE INTO progress VALUES(?,?,?,?,?)').run(
          p.id,
          f.id,
          body.watched ? duration : 0,
          duration,
          body.watched ? Date.now() : 0
        );
        return { ok: true };
      }
      case '/mylist': {
        requireValue(typeof body.value === 'boolean');
        const t = lib.title(body.kind + '-' + body.id);
        store.put('listed', p.id, t.item.key, body.value ? true : null);
        if (t.item.tmdbId) metadata.save(p, t.item, body.value);
        return { ok: true };
      }
    }
    requireValue(false, 404, 'Unknown library action');
  }
  return {
    route,
    changed() {
      version = artVersion = random();
    },
  };
}
