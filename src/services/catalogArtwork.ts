// Public artwork only. Keep URLs, never credentials, profile data or search history.
const storageKey = 'tf:catalog-logos:v1';
const DAY = 86_400_000;
const records = new Map<string, { logo: string | null; until: number }>();
let writeTimer: ReturnType<typeof setTimeout> | undefined;
const valid = (url: unknown) => typeof url === 'string' && /^https:\/\/image\.tmdb\.org\/t\/p\/w500\/[\w.-]+\.png$/i.test(url);

try {
  const now = Date.now();
  for (const [key, record] of JSON.parse(localStorage.getItem(storageKey) ?? '[]').slice(-1000)) {
    if (/^(movie|tv):\d+$/.test(key) && record.until > now - 7 * DAY && record.until <= now + 7 * DAY &&
        (record.logo === null || valid(record.logo))) records.set(key, record);
  }
} catch { /* Empty, corrupt or unavailable storage leaves an in-memory cache. */ }

export function cachedLogo(key: string) {
  const entry = records.get(key);
  if (entry && entry.until > Date.now() - 7 * DAY) return entry;
}

export function rememberLogo(key: string, logo: string | null, failed = false) {
  const previous = cachedLogo(key);
  const value = failed ? previous?.logo ?? null : logo;
  records.delete(key);
  records.set(key, { logo: value, until: Date.now() + (failed ? 60_000 : value ? 7 * DAY : 6 * 3600_000) });
  if (records.size > 1000) records.delete(records.keys().next().value!);
  if (!failed && !writeTimer) {
    writeTimer = setTimeout(() => {
      writeTimer = undefined;
      try { localStorage.setItem(storageKey, JSON.stringify([...records])); } catch { /* Cache is optional. */ }
    }, 750);
  }
  return value;
}
