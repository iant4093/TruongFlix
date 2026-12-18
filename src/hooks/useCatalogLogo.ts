import { useEffect, useState, type RefObject } from 'react';
import { getCatalogLogo, type SearchResult } from '../services/tmdb';

type Job = {
  load: () => Promise<string | null>;
  listeners: Set<(logo: string | null) => void>;
  running: boolean;
};
const jobs = new Map<string, Job>();
const cache = new Map<string, { logo: string | null; until: number }>();
let active = 0;

// Keep decorative lookups out of the way of searches, playback and library scans.
function pump() {
  for (const [key, job] of jobs) {
    if (active >= 3) break;
    if (job.running) continue;
    job.running = true;
    active++;
    void job.load().then(logo => {
      cache.set(key, { logo, until: Date.now() + 3600_000 });
      for (const show of job.listeners) show(logo);
    }, () => {
      cache.set(key, { logo: null, until: Date.now() + 30_000 });
    }).finally(() => {
      if (cache.size > 600) cache.delete(cache.keys().next().value!);
      jobs.delete(key);
      active--;
      pump();
    });
  }
}

const visibility = new WeakMap<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

export default function useCatalogLogo({ kind, id }: SearchResult, local: string | null | undefined, ref: RefObject<HTMLElement | null>) {
  const key = kind + ':' + id;
  const [loaded, setLoaded] = useState<{ key: string; logo: string | null }>();
  const cached = cache.get(key);
  const fresh = cached && cached.until > Date.now();
  useEffect(() => {
    const node = ref.current;
    if (local || fresh || !node || typeof IntersectionObserver === 'undefined') return;
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) visibility.get(entry.target)?.(entry.isIntersecting);
    }, { rootMargin: '160px 0px' });
    let timer: number | undefined;
    const show = (logo: string | null) => setLoaded({ key, logo });
    const cancel = () => {
      window.clearTimeout(timer);
      const job = jobs.get(key);
      if (job?.listeners.delete(show) && !job.running && !job.listeners.size) jobs.delete(key);
    };
    visibility.set(node, visible => {
      cancel();
      if (!visible) return;
      // Fast swipes should never enqueue the entire shelf.
      timer = window.setTimeout(() => {
        const saved = cache.get(key);
        if (saved && saved.until > Date.now()) return show(saved.logo);
        let job = jobs.get(key);
        if (!job) {
          job = { load: () => getCatalogLogo(kind, id), listeners: new Set(), running: false };
          jobs.set(key, job);
        }
        job.listeners.add(show);
        pump();
      }, 120);
    });
    observer.observe(node);
    return () => {
      cancel();
      visibility.delete(node);
      observer?.unobserve(node);
    };
  }, [local, fresh, key, kind, id, ref]);
  return local || (fresh ? cached.logo : loaded?.key === key ? loaded.logo : null);
}
