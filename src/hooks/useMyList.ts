import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLibraryStore } from '../store/useLibraryStore';
import { listSavedBrowseTitles, setSavedBrowseTitle } from '../services/db';
import type { BrowseEpisodeSelection, SavedBrowseTitle } from '../types/browse';
import type { SearchResult } from '../services/tmdb';

export const titleKey = (item: SearchResult) => item.kind + ':' + item.id;
// A save can outlive the Browse view. Reopening must read after it settles.
const pendingSaves = new Map<number, Promise<void>>();

export default function useMyList(profileId: number, savedRetry = 0) {
  const [savedTitles, setSavedTitles] = useState<SavedBrowseTitle[] | null>(null);
  const [savedError, setSavedError] = useState('');
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const changed = () => refresh(value => value + 1);
    window.addEventListener('truongflix:list', changed);
    return () => window.removeEventListener('truongflix:list', changed);
  }, []);
  const [saving, setSaving] = useState(false);
  const savedById = useMemo(() => new Map(savedTitles?.map(i => [titleKey(i), i])), [savedTitles]);
  const isSaved = useCallback((item: SearchResult, selection?: BrowseEpisodeSelection) => {
    const saved = savedById.get(titleKey(item));
    return !!saved && (!selection || (saved.selection?.season === selection.season && saved.selection?.episode === selection.episode));
  }, [savedById]);

  useEffect(() => {
    let active = true;
    setSavedError('');
    const pending = pendingSaves.get(profileId);
    const load = pending
      ? pending.catch(() => {}).then(() => listSavedBrowseTitles(profileId))
      : listSavedBrowseTitles(profileId);
    void Promise.resolve(load).then((titles) => {
      if (active) setSavedTitles(titles ?? []);
    }).catch(() => {
      if (active) setSavedError('Could not load My List.');
    });
    return () => { active = false; };
  }, [profileId, savedRetry, revision]);

  const toggleSave = useCallback(async (item: SearchResult, selection?: BrowseEpisodeSelection) => {
    if (pendingSaves.has(profileId) || !savedTitles) return;
    const add = !isSaved(item, selection);
    const savedTitle = selection ? { ...item, selection } : item;
    setSaving(true);
    try {
      const write = setSavedBrowseTitle(profileId, savedTitle, add);
      pendingSaves.set(profileId, write);
      await write;
      const state = useLibraryStore.getState();
      if (state.activeProfile?.id === profileId && state.items.some(i => i.kind === item.kind && i.tmdbId === item.id)) {
        void state.reload().catch(() => state.toast('Could not refresh your library.', 'error'));
      }
      setSavedTitles((titles) => {
        const remaining = (titles ?? []).filter((entry) => titleKey(entry) !== titleKey(item));
        return add ? [savedTitle, ...remaining] : remaining;
      });
    } catch {
      useLibraryStore.getState().toast('Could not update My List. Try again.', 'error');
    } finally {
      pendingSaves.delete(profileId);
      setSaving(false);
    }
  }, [isSaved, profileId, savedTitles]);

  return { savedTitles, isSaved, saving, savedError, toggleSave };
}
