import { useEffect, useRef, useState } from 'react';
import { previewTime } from '../lib/clientVideo';
import { formatClock } from '../lib/format';
import { api } from './api';
import type { RemoteStream } from './types';

type Props = {
  viewer: { profile: number; key?: string };
  stream: RemoteStream;
  position: number | null;
  duration: number;
};

/** Mounted once per stream, keeping a small working set for back-and-forth scrubbing. */
export default function TimelinePreview({ viewer: { profile, key }, stream, position, duration }: Props) {
  const frames = useRef(new Map<number, string>());
  const [, refresh] = useState(0);
  const time = previewTime(position, duration);
  const { token, previews } = stream;
  const jpeg = time == null ? null : frames.current.get(time);
  useEffect(() => {
    if (!previews || time == null || jpeg) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<{ jpeg: string }>('/play/preview', {
        body: { profile, key, token, time },
        signal: controller.signal,
        timeout: 10000,
      })
        .then((data) => {
          if (!data.jpeg || controller.signal.aborted) return;
          const cache = frames.current;
          if (cache.size >= 24) cache.delete(cache.keys().next().value!);
          cache.set(time, data.jpeg);
          refresh((n) => n + 1);
        })
        .catch(() => {
          /* The timestamp is still useful when a frame can't be read. */
        });
    }, 160);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [token, time, previews, profile, key, jpeg]);
  if (position == null || time == null) return null;
  const chapter = stream.chapters.filter((c) => position >= c.time).pop()?.title;
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute bottom-full z-20 mb-2 w-48 max-w-full -translate-x-1/2 overflow-hidden rounded-lg border border-white/20 bg-black/95 text-center text-sm font-semibold shadow-xl"
      style={{ left: 'clamp(min(50%, 6rem), ' + (position * 100) / duration + '%, max(50%, 100% - 6rem))' }}
    >
      {jpeg && <img className="aspect-video w-full object-contain" alt="" src={'data:image/jpeg;base64,' + jpeg} />}
      <div className="truncate px-2 py-1 tabular-nums">
        {formatClock(position)}
        {chapter && <span className="ml-2 text-nf-secondary">{chapter}</span>}
      </div>
    </div>
  );
}
