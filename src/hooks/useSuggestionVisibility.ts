import { createContext, useContext, useEffect, useMemo, type RefObject } from 'react';
import { rememberShown } from '../services/discovery/rotation';

type Observe = (node: Element, id: number) => () => void;
export const SuggestionVisibility = createContext<Observe | null>(null);

export function useSuggestionVisibility(ref: RefObject<Element>, id: number) {
  const observe = useContext(SuggestionVisibility);
  useEffect(() => {
    const node = ref.current;
    if (node && observe && id > 0) return observe(node, id);
  }, [observe, ref, id]);
}

// One observer and one timer per Home. Neighboring carousel pages are
// mounted offscreen. Count only uninterrupted, mostly visible impressions.
export function useHomeObserver(scope: string | null) {
  return useMemo<Observe | null>(() => {
    if (!scope || typeof IntersectionObserver === 'undefined') return null;
    const targets = new Map<Element, number>();
    const due = new Map<Element, number>();
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      clearTimeout(timer);
      if (due.size) timer = setTimeout(record, Math.max(0, Math.min(...due.values()) - Date.now()));
    }
    function record() {
      const ids: number[] = [];
      for (const [node, time] of due) {
        if (time > Date.now()) continue;
        due.delete(node);
        if (node.isConnected && targets.has(node)) ids.push(targets.get(node)!);
      }
      if (ids.length && !document.hidden && !document.querySelector('dialog[open]')) rememberShown(scope!, ids);
      schedule();
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!targets.has(entry.target)) continue;
        if (!document.hidden && entry.isIntersecting && entry.intersectionRatio >= 0.6) {
          if (!due.has(entry.target)) due.set(entry.target, Date.now() + 2500);
        } else due.delete(entry.target);
      }
      schedule();
    }, { threshold: 0.6 });
    function reset() {
      clearTimeout(timer);
      due.clear();
      observer.disconnect();
      if (!document.hidden) for (const node of targets.keys()) observer.observe(node);
    }
    return (node, id) => {
      if (!targets.size) document.addEventListener('visibilitychange', reset);
      targets.set(node, id);
      observer.observe(node);
      return () => {
        targets.delete(node);
        due.delete(node);
        observer.unobserve(node);
        if (!targets.size) {
          document.removeEventListener('visibilitychange', reset);
          reset();
        }
      };
    };
  }, [scope]);
}
