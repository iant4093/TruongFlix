import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useSectionState } from '../lib/sectionMemory';
import { useLibraryStore, type View } from '../store/useLibraryStore';
import { topDialogRoot } from './useModalDialog';

/** A grid within a section. Remember the row and its scroll offset, not a copy of the catalog. */
export function useCategoryLocation(memoryKey = 'category') {
  return useSectionState<{ key: string; returnY: number } | null>(memoryKey, null);
}

export default function useRowCategory<T extends { title: string }>(
  view: View, rows: T[] | null, location: ReturnType<typeof useCategoryLocation>, suspended = false,
  keyOf: (row: T) => string = row => row.title,
) {
  const [category, setCategory] = location;
  const selected = category && rows?.find(r => keyOf(r) === category.key);
  const back = useRef<HTMLButtonElement>(null);
  const opened = useRef(false);
  const returning = useRef<{ title?: string; returnY: number } | null>(null);
  const showAll = useCallback((title: string) => {
    useLibraryStore.getState().setHover(null);
    opened.current = true;
    setCategory({ key: title, returnY: window.scrollY });
  }, [setCategory]);
  const goBack = useCallback(() => {
    useLibraryStore.getState().setHover(null);
    returning.current = category && { returnY: category.returnY, title: selected?.title };
    setCategory(null);
  }, [category, selected, setCategory]);

  // A full section revisit is handled by SectionMemory. Within this page,
  // restore the old vertical position once the carousel rows have remounted.
  useLayoutEffect(() => {
    if (opened.current && selected) {
      opened.current = false;
      window.scrollTo({ top: 0, behavior: 'instant' });
      back.current?.focus({ preventScroll: true });
    } else if (returning.current && !category) {
      const { title, returnY } = returning.current;
      returning.current = null;
      window.scrollTo({ top: returnY, behavior: 'instant' });
      const triggers = document.querySelectorAll<HTMLButtonElement>('[data-nav-row] button[data-see-all]');
      [...triggers].find(button => button.dataset.seeAll === title)?.focus({ preventScroll: true });
    }
  }, [category, selected]);
  useEffect(() => {
    if (!category || !rows || suspended) return;
    if (!selected) { goBack(); return; }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || topDialogRoot() || document.querySelector('[aria-haspopup][aria-expanded="true"]')) return;
      const state = useLibraryStore.getState();
      if (state.view !== view || state.hover || state.detailKey || state.playerSession) return;
      event.preventDefault();
      goBack();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [category, selected, goBack, view, suspended, rows === null]);

  return { selected, showAll, back, goBack };
}
