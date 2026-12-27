import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import SubtitlesPanel from '../src/components/common/SubtitlesPanel';
import { useLibraryStore } from '../src/store/useLibraryStore';
import * as subtitles from '../src/services/subtitles';
import * as db from '../src/services/db';

afterEach(() => {
  cleanup();
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  vi.restoreAllMocks();
});

it('keeps a late subtitle search and local scan out of the next edition', async () => {
  useLibraryStore.setState(s => ({ settings: { ...s.settings, opensubtitles_api_key: 'fixture', subtitle_language: 'en' } }));
  const first = { type: 'movie' as const, id: 1, filePath: '/first.mp4', fallbackQuery: 'Film' };
  const second = { ...first, id: 2, filePath: '/second.mp4' };
  const scan = Promise.withResolvers<subtitles.LocalSubtitle[]>();
  const search = Promise.withResolvers<subtitles.SubtitleResult[]>();
  const old = { fileId: 1, language: 'en', release: 'First edition', downloads: 1 } as subtitles.SubtitleResult;
  const latest = { ...old, fileId: 2, release: 'Other edition' };
  vi.spyOn(db, 'listSubtitles').mockResolvedValue([]);
  vi.spyOn(subtitles, 'listLocalSubtitles').mockReturnValueOnce(scan.promise).mockResolvedValue([]);
  vi.spyOn(subtitles, 'searchSubtitles').mockReturnValueOnce(search.promise).mockResolvedValue([latest]);
  const download = vi.spyOn(subtitles, 'downloadSubtitle').mockResolvedValue({ rowId: 2, path: '/second.srt' } as never);
  const view = render(<SubtitlesPanel target={first} />);
  fireEvent.click(screen.getByText('Find Subtitles'));
  view.rerender(<SubtitlesPanel target={second} />);
  await act(async () => { fireEvent.click(screen.getByText('Find Subtitles')); });
  await act(async () => {
    scan.resolve([{ path: '/first.srt', file_name: 'first.srt', language: 'en' }]);
    search.resolve([old]);
  });
  expect(screen.queryByText('First edition')).toBeNull();
  expect(screen.queryByText('first.srt')).toBeNull();
  expect(screen.getByText('Other edition')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByText('Use')); });
  expect(download).toHaveBeenCalledWith(expect.anything(), second, latest);
});
