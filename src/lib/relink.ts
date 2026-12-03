/**
 * Files moved between scans keep their library entry when they have the same filesystem identity
 * or can be matched as copies. Only unambiguous pairs count.
 */
export interface SizedPath {
  path: string;
  size: number;
  identity?: string | null;
  fingerprint?: string | null;
}

const leaf = (p: string) => (p.split(/[\\/]/).pop() ?? p).toLowerCase();
const pathKey = (p: string) => p.replace(/\\/g, '/').toLowerCase();

function addToIndex<T>(index: Map<string, Set<T>>, key: string, value: T) {
  let matches = index.get(key);
  if (!matches) index.set(key, (matches = new Set()));
  matches.add(value);
}

export interface RecoveryFile {
  file_path: string;
  file_size: number | null;
  fingerprint?: string | null;
}

/** A missing file can reclaim its checkpoint only with matching content. */
export function missingFileMatcher<T extends RecoveryFile>(missing: T[]) {
  const paths = new Map<string, Set<T>>();
  const names = new Map<string, Set<T>>();
  const key = (file: RecoveryFile) => `${leaf(file.file_path)}|${file.file_size}`;
  for (const row of missing) {
    if (!row.fingerprint) continue;
    addToIndex(paths, pathKey(row.file_path), row);
    addToIndex(names, key(row), row);
  }
  const find = (file: RecoveryFile) => {
    if (!file.fingerprint) return;
    const samePath = [...(paths.get(pathKey(file.file_path)) ?? [])].filter((row) =>
      row.file_size === file.file_size && row.fingerprint === file.fingerprint);
    const sameName = [...(names.get(key(file)) ?? [])].filter((row) => row.fingerprint === file.fingerprint);
    const match = samePath.length === 1 ? samePath[0] : (sameName.length === 1 ? sameName[0] : undefined);
    if (match) {
      paths.get(pathKey(match.file_path))?.delete(match);
      names.get(key(match))?.delete(match);
    }
    return match;
  };
  return {
    find,
    mightMatch: (file: RecoveryFile) => !!names.get(key(file))?.size
      || [...(paths.get(pathKey(file.file_path)) ?? [])].some((row) => row.file_size === file.file_size),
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
  const keys = [
    (file: SizedPath) => file.identity,
    (file: SizedPath) => file.fingerprint && file.size > 0 ? `${leaf(file.path)}|${file.size}|${file.fingerprint}` : null,
  ];
  for (const key of keys) {
    const gone = count(vanished.filter((file) => !used.has(file)), key);
    const fresh = count(found.filter((file) => !used.has(file)), key);
    for (const [k, olds] of gone) {
      const news = fresh.get(k);
      if (olds.size === 1 && news?.size === 1) {
        const from = olds.values().next().value!;
        const to = news.values().next().value!;
        if (from.fingerprint && to.fingerprint && from.fingerprint !== to.fingerprint) continue;
        used.add(from);
        used.add(to);
        pairs.push({ from: from.path, to: to.path });
      }
    }
  }
  return pairs;
}
