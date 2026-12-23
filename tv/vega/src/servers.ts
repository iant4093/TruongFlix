export type Server = { url: string; name: string };

export function origin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length >= 300) return false;
  const match = /^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::([0-9]{1,5}))?$/i.exec(value);
  return !!match && (!match[1] || (+match[1] > 0 && +match[1] <= 65535));
}

function clean(text: unknown) {
  return typeof text === 'string' && text.length <= 64 && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)
    ? text.trim() : '';
}

export function savedServers(value: string | null): Server[] {
  const saved: Server[] = [];
  try {
    const list = JSON.parse(value || '[]');
    if (Array.isArray(list)) {
      for (const item of list.slice(0, 8)) {
        if (origin(item?.url) && !saved.some(entry => entry.url === item.url))
          saved.push({ url: item.url, name: clean(item.name) });
      }
    }
  } catch {}
  return saved;
}

export function serverInfo(value: string) {
  if (value.length > 1024) return;
  try {
    const info = JSON.parse(value);
    const name = clean(info.name);
    if (name && info.type === 'truongflix' && info.version === 1 &&
        typeof info.id === 'string' && /^[0-9a-f]{32}$/.test(info.id) &&
        Number.isInteger(info.port) && info.port > 0 && info.port <= 65535)
      return { name, port: info.port as number, id: info.id as string };
  } catch {}
}
