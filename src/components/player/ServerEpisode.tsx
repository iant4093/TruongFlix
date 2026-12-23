import { useEffect, useMemo, useState } from 'react';
import { previewTime } from '../../lib/clientVideo';
import type { NextInfo, Quality } from '../../lib/following';
import { episodeInfo, picks, previewImage } from '../../remote/episodeData';
import { serverTool } from '../../services/serverTools';
import { serverVideo, type ServerVideo } from '../../services/serverVideo';
import { closeBuiltin, playerCommand, playerSet } from '../../services/player';
import { useLibraryStore } from '../../store/useLibraryStore';
import { EndScreen, type Suggestion } from './UpNext';

export async function prepareServerEpisode(movie: ServerVideo, signal: AbortSignal, quality?: Quality) {
  const info = episodeInfo(await serverTool(movie, 'episodeNext', { quality }, signal));
  if (info.ready && info.ready.id === movie.mediaId) throw Error('The next episode is unavailable.');
  return info;
}

export async function keepServerEpisodes(movie: ServerVideo) {
  const reply = await serverTool<{ ok: boolean }>(movie, 'episodeKeep');
  if (reply?.ok !== true) throw Error('Could not keep these episodes.');
}

/** Connected playback never gives the local frame extractor a server URL.
 * A missing preview still shows the timestamp. Undefined denotes a local file. */
export function useServerPreview(position: number | null, duration: number) {
  const movie = useLibraryStore(s => serverVideo(s.playerSession));
  const frames = useMemo(() => new Map<number, string>(), [movie?.request, movie?.mediaId]);
  const [, refresh] = useState(0);
  const enabled = !!movie?.tools && !!movie.playback?.previews;
  const time = enabled ? previewTime(position, duration) : null;
  const frame = time === null ? null : frames.get(time);
  useEffect(() => {
    if (!movie || time === null || frame) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void serverTool(movie, 'episodePreview', { time }, controller.signal).then(data => {
        const jpeg = previewImage(data);
        if (!jpeg || controller.signal.aborted) return;
        if (frames.size >= 24) frames.delete(frames.keys().next().value!);
        frames.set(time, jpeg);
        refresh(n => n + 1);
      }).catch(() => {});
    }, 160);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [movie, time, frame, frames]);
  return movie ? frame ?? null : undefined;
}

export function ServerEndScreen({ movie, title, info, retry, pending }: {
  movie: ServerVideo;
  title: string;
  info?: NextInfo;
  retry: (quality?: Quality) => void;
  pending: boolean;
}) {
  const [suggestions, set] = useState<Suggestion[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    void serverTool(movie, 'episodePicks', {}, controller.signal).then(data => {
      if (!controller.signal.aborted) set(picks(data));
    }).catch(() => {});
    return () => controller.abort();
  }, [movie.request]);

  const current = () => serverVideo(useLibraryStore.getState().playerSession)?.request === movie.request;
  const error = () => {
    if (current()) useLibraryStore.getState().toast('The server could not open this title.', 'error');
  };
  const replay = async () => {
    if (!current()) return;
    await playerCommand('seek', 0, 'absolute+exact');
    if (current()) await playerSet('pause', 'no');
  };
  return <div data-tv-player="" className="fixed inset-0 z-[205]">
    <EndScreen title={title} info={info} retry={retry} pending={pending} suggestions={suggestions}
      keep={movie.playback?.keepEpisodes ? () => keepServerEpisodes(movie) : undefined}
      replay={() => void replay().catch(error)} back={() => void closeBuiltin()}
      open={key => {
        if (current()) void serverTool<{ ok: boolean }>(movie, 'episodeOpen', { index: key })
          .then(reply => { if (reply?.ok !== true) error(); }, error);
      }} />
  </div>;
}
