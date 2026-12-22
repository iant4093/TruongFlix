import { createHmac, scryptSync, timingSafeEqual } from 'node:crypto';
import { profileInput } from '../src/lib/profileInput.ts';
import { PROFILE_COLORS } from '../src/lib/profileColors.ts';
import { PROFILE_LOCKED } from '../src/remote/types.ts';
import { random, requireValue } from './state.mjs';

const day = 86400000;
const offlineAllowed = (p) => !p.pin && !p.folders && !p.daily_limit && !p.bedtime;
const protect = (pin, salt = random()) => (pin ? salt + ':' + scryptSync(String(pin), salt, 32).toString('hex') : '');
function matches(pin, encoded) {
  return (
    typeof pin === 'string' &&
    pin.length <= 128 &&
    timingSafeEqual(Buffer.from(encoded), Buffer.from(protect(pin || ' ', encoded.split(':')[0])))
  );
}
function deviceName(ua = '') {
  if (/roku/i.test(ua)) return 'Roku';
  if (/fire tv|aft[a-z]/i.test(ua)) return 'Fire TV';
  if (/android/i.test(ua)) return 'Android';
  if (/iphone|ipad/i.test(ua)) return 'iOS';
  if (/windows/i.test(ua)) return 'Windows';
  if (/macintosh/i.test(ua)) return 'Mac';
  if (/linux/i.test(ua)) return 'Linux';
  return 'Browser';
}

export function createProfiles(store, config, code, onRevoke) {
  requireValue(
    Array.isArray(config) && config.length && config.length < 1000,
    400,
    'Define at least one profile in TF_PROFILES.'
  );
  const secret = store.read('key') ?? store.put('key', 0, '', random());
  const sign = (s) => createHmac('sha256', secret).update(s).digest('hex');
  const tokenKey = (token) => sign('device/' + code + '/' + token);
  const profiles = new Map();
  const eligible = (p) => !p.folders && (!p.maturity || p.maturity === 'all') && p.role !== 'user';
  const owner =
    config.find((p) => p.role === 'admin' && eligible(p)) ??
    config.find((p) => p.pin && eligible(p)) ??
    config.find(eligible);
  for (const [i, definition] of config.entries()) {
    const id = i + 1;
    requireValue(
      typeof definition.name === 'string' &&
        definition.name.trim() &&
        (!definition.maturity || ['all', 'kids', 'teen'].includes(definition.maturity)) &&
        (definition.folders == null ||
          (Array.isArray(definition.folders) &&
            definition.folders.every((f) => typeof f === 'string' && f && !/[\\/]/.test(f)))) &&
        (!definition.pin || /^\d{4}$/.test(String(definition.pin))),
      400,
      'Check the profile names, maturity, folder names and four-digit PINs in TF_PROFILES.'
    );
    // An explicit environment change takes precedence over a previous viewer edit.
    const configKey = sign('profile/' + JSON.stringify(definition));
    const local = store.read('profile', id);
    const changed = local?.configKey === configKey ? local : {};
    const p = {
      id,
      name: definition.name.trim(),
      color: definition.color || PROFILE_COLORS[i % PROFILE_COLORS.length],
      maturity: definition.maturity || 'all',
      pin: changed.pin ?? protect(definition.pin),
      daily_limit: definition.daily_limit || 0,
      bedtime: definition.bedtime || '',
      wake_time: definition.wake_time || '07:00',
      download_mask: definition.download_mask ?? 7,
      created_at: new Date().toISOString(),
      configKey,
      ...changed,
      role: definition === owner ? 'admin' : 'user',
      folders: definition.folders,
      epoch: random(),
    };
    profiles.set(id, p);
  }
  for (const [, p] of store.rows('viewer')) profiles.set(p.id, { ...p, epoch: random() });

  const clients = new Map();
  const attempts = new Map();
  const pairing = sign('pairing/' + code);
  for (const [k, device] of store.rows('devices')) {
    if (device.pairing !== pairing || device.expires < Date.now()) store.put('devices', 0, k, null);
    else clients.set(k, { ...device, keys: new Map(), limits: new Map() });
  }
  function revoke(key) {
    const user = clients.get(key);
    if (!user) return;
    clients.delete(key);
    store.put('devices', 0, key, null);
    onRevoke({ user });
  }
  function sweep() {
    const now = Date.now();
    for (const [k, v] of clients) {
      if (v.expires <= now) revoke(k);
      else for (const [id, grant] of v.keys) if (grant.expires <= now) v.keys.delete(id);
    }
    for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
  }
  function rateLimit(caller, kind, max, ms) {
    const now = Date.now();
    const limit = caller.limits.get(kind);
    if (!limit || limit.until <= now) caller.limits.set(kind, { count: 1, until: now + ms });
    else requireValue(++limit.count <= max, 429, 'Please wait a moment and try again.');
  }
  function login(ip, body, agent) {
    const last = attempts.get(ip);
    const now = Date.now();
    const gate = last && last.until > now ? last : { count: 0, until: now + 60000 };
    requireValue(gate.count < 8, 429, 'Try again in a minute.');
    if (body.code !== code) {
      gate.count++;
      attempts.set(ip, gate);
      requireValue(false, 401, 'Incorrect access code.');
    }
    attempts.delete(ip);
    sweep();
    while (clients.size >= 32) revoke([...clients.entries()].sort((a, b) => a[1].expires - b[1].expires)[0][0]);
    const token = random();
    const key = tokenKey(token);
    const device = { session: random(), device: deviceName(agent), lastSeenMs: now, expires: now + 30 * day, pairing };
    store.put('devices', 0, key, device, 32);
    clients.set(key, { ...device, keys: new Map(), limits: new Map() });
    return { token };
  }
  function session(token) {
    const k = tokenKey(token);
    const user = clients.get(k);
    assertActive(user);
    const now = Date.now();
    if (!user.lastSeenMs || now - user.lastSeenMs >= 300000) {
      user.expires = now + 30 * day;
      user.lastSeenMs = now;
      const { session, device, expires, lastSeenMs } = user;
      store.put('devices', 0, k, { session, device, expires, lastSeenMs, pairing });
    }
    return user;
  }
  function assertActive(user) {
    requireValue(user && user.expires > Date.now() && [...clients.values()].includes(user), 401, 'Sign in again.');
  }
  function list(catalogConfigured) {
    return [...profiles.values()].map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      maturity: p.maturity,
      locked: !!p.pin,
      admin: p.role === 'admin',
      generation: store.generation,
      offlineAllowed: offlineAllowed(p),
      catalogConfigured,
      musicAvailable: true,
      standalone: true,
      manageDevices: true,
    }));
  }
  function find(id) {
    const p = profiles.get(Number(id));
    requireValue(p, 403, 'Unknown profile');
    return p;
  }
  function unlock(user, body) {
    rateLimit(user, 'unlock', 12, 60000);
    const p = find(body.profile);
    const manage = body.manage === true;
    if (manage) requireValue(p.pin && p.role === 'admin', 403);
    const now = Date.now();
    if (p.pin) {
      const gate = store.read('pinAttempts', p.id) ?? { attempts: 0, strikes: 0, until: 0 };
      requireValue(gate.until <= now, 429, 'Too many incorrect PINs. Try again later.');
      if (!matches(body.pin, p.pin)) {
        if (++gate.attempts >= 5) {
          gate.attempts = 0;
          gate.until = now + Math.min(day, 900000 * 4 ** gate.strikes++);
        }
        store.put('pinAttempts', p.id, '', gate);
        requireValue(false, 403, 'Incorrect PIN');
      }
      store.put('pinAttempts', p.id, '', null);
    }
    const key = random();
    if (user.keys.size >= 32) user.keys.delete(user.keys.keys().next().value);
    user.keys.set(key, { p, manage, expires: now + (manage ? 300000 : 12 * 3600000) });
    return { key };
  }
  function authorize(user, q, manage = false) {
    assertActive(user);
    const p = find(q.profile);
    if (p.pin || manage) {
      const grant = user.keys.get(q.key);
      requireValue(
        grant && grant.p === p && grant.manage === manage && grant.expires > Date.now(),
        403,
        PROFILE_LOCKED
      );
    }
    return p;
  }
  function manage(user, path, method, q, scan) {
    const p = authorize(user, q, true);
    requireValue(p.role === 'admin' && p.pin, 403);
    if (method === 'GET' && path === '/profiles/devices') {
      sweep();
      return [...clients.values()]
        .map((s) => ({
          id: s.session,
          device: s.device,
          current: s === user,
          lastSeenMs: s.lastSeenMs ?? s.expires - 30 * day,
        }))
        .sort((a, b) => b.lastSeenMs - a.lastSeenMs);
    }
    if (method === 'POST' && path === '/profiles/revoke') {
      const other = [...clients.entries()].find(([, s]) => s.session === q.device && s !== user);
      requireValue(other, 404, 'Choose another signed-in device.');
      revoke(other[0]);
      return { ok: true };
    }
    if (method === 'POST' && path === '/profiles/scan') {
      rateLimit(user, 'scan', 3, 60000);
      return scan().then(() => ({ ok: true }));
    }
    if (method === 'GET' && path === '/profiles/manage')
      return [...profiles.values()].map(({ folders, epoch, configKey, pin, ...viewer }) => ({
        ...viewer,
        pin: pin ? 'keep' : '',
      }));
    requireValue(method === 'POST' && (path === '/profiles/update' || path === '/profiles/create'), 405);
    rateLimit(user, 'manage-profiles', 12, 60000);
    const { data, existing } = profileInput([...profiles.values()], path, q);
    const id = existing?.id ?? Math.max(1000, ...profiles.keys()) + 1;
    const next = {
      created_at: new Date().toISOString(),
      ...existing,
      ...data,
      id,
      epoch: random(),
      pin: q.input.pin === 'keep' ? existing.pin : protect(data.pin),
    };
    store.put(id > 1000 ? 'viewer' : 'profile', id > 1000 ? 0 : id, id > 1000 ? id : '', next);
    store.put('pinAttempts', id, '', null);
    profiles.set(id, next);
    if (existing) {
      for (const current of clients.values())
        for (const [key, g] of current.keys) if (g.p === existing) current.keys.delete(key);
      onRevoke({ profile: id });
    }
    return { ok: true };
  }
  return {
    authorize,
    assertActive,
    offlineAllowed,
    login,
    session,
    rateLimit,
    logout: (token) => revoke(tokenKey(token)),
    unlock,
    list,
    find,
    manage,
    profiles,
    sweep,
  };
}
