import { memo, useCallback, type ComponentProps } from 'react';
import type { ContinueEntry, MediaItem } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import MediaCard from './MediaCard';
import { Slider as SharedSlider, useItemsPerRow } from '../common/Slider';

export { useItemsPerRow };
export function clearPreview() {
  const state = useLibraryStore.getState();
  if (state.hover) state.setHover(null);
}
export const Slider = memo(function Slider(props: ComponentProps<typeof SharedSlider>) {
  return <SharedSlider {...props} onMove={clearPreview} />;
});

export interface RowEntry {
  item: MediaItem;
  entry?: ContinueEntry;
}

interface Props {
  title: string;
  entries: RowEntry[];
  onSeeAll?: (title: string) => void;
}

export default memo(function MediaRow({ title, entries, onSeeAll }: Props) {
  const perPage = useItemsPerRow();
  const itemKey = useCallback((i: number) => entries[i].item.key, [entries]);
  const renderItem = useCallback((i: number) => <MediaCard item={entries[i].item} entry={entries[i].entry} />, [entries]);
  if (!entries.length) return null;
  return <Slider title={title} count={entries.length} perPage={perPage} itemKey={itemKey} renderItem={renderItem}
    shape="wide" onSeeAll={onSeeAll && entries.length > perPage ? () => onSeeAll(title) : undefined} />;
});
