/**
 * Files that moved or were renamed between scans: a file that vanished and a new one with the same
 * name and the exact same size are taken to be the same file. They keep their library entry (and
 * its watch history, playlists and favourites) under the new path, instead of being deleted and
 * added again as a stranger. Only unambiguous pairs count: never two candidates for one file.
 */
export interface SizedPath {
  path: string;
  size: number;
  identity?: string | null;
}

const leaf = (p: string) => (p.split(/[\\/]/).pop() ?? p).toLowerCase();
const pathKey = (p: string) => p.replace(/\\/g, '/').toLowerCase();

function addToIndex<T>(index: Map<string, Set<T>>, key: string, value: T) {
  let matches = index.get(key);
  if (!matches) index.set(key, (matches = new Set()));
  matches.add(value);
}

/** Looks up each old row once. A same-name candidate must be unique among the remaining rows. */
export function missingFileMatcher<T extends { file_path: string; file_size: number | null }>(missing: T[]) {
  const paths = new Map<string, Set<T>>();
  const names = new Map<string, Set<T>>();
  const key = (path: string, size: number | null) => `${leaf(path)}|${size}`;
  for (const row of missing) {
    addToIndex(paths, pathKey(row.file_path), row);
    addToIndex(names, key(row.file_path, row.file_size), row);
  }
  return (file: { file_path: string; file_size: number }) => {
    const samePath = paths.get(pathKey(file.file_path));
    const sameName = names.get(key(file.file_path, file.file_size));
    const match = samePath?.values().next().value ?? (sameName?.size === 1 ? sameName.values().next().value : undefined);
    if (match) {
      paths.get(pathKey(match.file_path))?.delete(match);
      names.get(key(match.file_path, match.file_size))?.delete(match);
    }
    return match;
  };
}

export function pairMoved(vanished: SizedPath[], found: SizedPath[]): { from: string; to: string }[] {
  const count = (list: SizedPath[], key: (file: SizedPath) => string | null | undefined) => {
    const m = new Map<string, Set<SizedPath>>();
    for (const file of list) {
      const id = key(file);
      if (id) addToIndex(m, id, file);
    }
    return m;
  };
  const used = new Set<SizedPath>();
  const pairs: { from: string; to: string }[] = [];
  for (const key of [(f: SizedPath) => f.identity, (f: SizedPath) => f.size > 0 ? `${leaf(f.path)}|${f.size}` : null]) {
    const gone = count(vanished.filter((file) => !used.has(file)), key);
    const fresh = count(found.filter((file) => !used.has(file)), key);
    for (const [k, olds] of gone) {
      const news = fresh.get(k);
      if (olds.size === 1 && news?.size === 1) {
        const from = olds.values().next().value!;
        const to = news.values().next().value!;
        used.add(from);
        used.add(to);
        pairs.push({ from: from.path, to: to.path });
      }
    }
  }
  return pairs;
}
