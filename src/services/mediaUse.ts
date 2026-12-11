const readers = new Map<string, number>();
const removing = new Set<string>();
const pathKey = (path: string) => path.replace(/\\/g, '/').toLowerCase();

export function holdMediaSource(path: string): (() => void) | null {
  const key = pathKey(path);
  if (removing.has(key)) return null;
  readers.set(key, (readers.get(key) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const count = readers.get(key) ?? 0;
    if (count > 1) readers.set(key, count - 1);
    else readers.delete(key);
  };
}

export function isMediaSourceInUse(paths: string[]) {
  return paths.some((path) => readers.has(pathKey(path)));
}

export function claimMediaRemoval(paths: string[]): (() => void) | null {
  const keys = paths.map(pathKey);
  if (keys.some((key) => removing.has(key) || readers.has(key))) return null;
  for (const key of keys) removing.add(key);
  return () => {
    for (const key of keys) removing.delete(key);
  };
}
