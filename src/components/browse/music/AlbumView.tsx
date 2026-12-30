import { useContext, type ReactNode } from 'react';
import { AlertCircle, Bookmark, RefreshCw } from 'lucide-react';
import { MusicCatalogClient } from './CatalogClient';
import type { CatalogAlbum, CatalogRelease, CatalogArtist } from '../../../services/musicCatalog';
import type { MusicQuality } from '../../../types/media';
import useCatalogQuery from '../../../hooks/useCatalogQuery';
import Dialog from '../../common/Dialog';
import { Bone } from '../../common/Skeleton';
import { CoverArt } from './MusicArt';

export const QUALITIES: { value: MusicQuality; label: string }[] = [
  { value: 'lossless', label: 'Lossless (FLAC)' },
  { value: 'mp3', label: 'MP3 (256–320 kbps)' },
  { value: 'any', label: 'Best available' },
];

const minutes = (ms: number) => {
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} hr ${m % 60} min` : `${m} min`;
};
export const clock = (ms: number | null) => {
  if (ms == null) return '';
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export interface AlbumProps {
  album: CatalogAlbum; onClose: () => void; onArtist: (artist: CatalogArtist) => void; active?: boolean;
  saved?: boolean; onSave?: (album: CatalogAlbum) => void; hidden?: boolean; onToggleArtist?: () => void;
}
export function AlbumView({ album, onClose, onArtist, active = true, hidden, onToggleArtist, saved, onSave, actions, tracks }:
  AlbumProps & { actions: (release: CatalogRelease) => ReactNode; tracks: (release: CatalogRelease) => ReactNode }) {
  const { albumDetail } = useContext(MusicCatalogClient);
  const detail = useCatalogQuery(`album:${album.id}`, () => albumDetail(album.id));
  const release = detail.data;
  const cover = release?.cover ?? album.cover;
  const artistId = release?.artistId ?? album.artistId;
  return (
      <Dialog label={album.title} onClose={onClose} active={active} open={true} priority={100} size="xl" align="top" chrome="floating" className="overflow-hidden">
        <div className="relative">
          {/* The cover, blurred, behind the header. */}
          <div className="pointer-events-none absolute inset-x-0 top-0 h-80 overflow-hidden opacity-60 nf-fade-mask tfm-dither">
            <CoverArt url={cover} px={300} className="h-full w-full scale-125 blur-3xl" rounded="" eager />
          </div>
          {/* The cover keeps its place whatever the title's length: it's pinned to the top, and
              the title and details lines are kept to two lines and one. */}
          <div className="relative flex flex-col gap-7 p-6 pt-10 sm:flex-row sm:items-start sm:p-9 sm:pt-12">
            <CoverArt url={cover} px={600} alt="" eager className="w-36 max-sm:mx-auto shrink-0 shadow-[0_18px_50px_rgba(0,0,0,0.6)] sm:w-60" rounded="rounded-lg" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-bold uppercase tracking-[0.18em] text-white/60">
                {[release?.type ?? album.type ?? 'Album', release?.year ?? album.year].filter(Boolean).join(' · ')}
                {(release?.explicit ?? album.explicit) && <span className="ml-2 rounded-sm bg-white/25 px-1 text-[10px] text-white">E</span>}
              </p>
              <h2
                title={release?.title ?? album.title}
                className={`mt-2 line-clamp-2 break-words font-extrabold leading-tight tracking-tight ${(release?.title ?? album.title).length > 36 ? 'text-2xl sm:text-3xl' : 'text-3xl sm:text-4xl'}`}
              >
                {release?.title ?? album.title}
              </h2>
              <button
                type="button"
                className="-ml-2 mt-1 max-w-full break-words rounded-lg px-2 py-1.5 text-left text-lg font-semibold text-[#ff6378] hover:underline disabled:no-underline"
                disabled={!artistId}
                onClick={() => artistId && onArtist({ id: artistId, name: release?.artist ?? album.artist })}
              >
                {release?.artist ?? album.artist}
              </button>
              {onSave && <button type="button" aria-pressed={saved} className="nf-btn-ghost ml-3 px-3 py-1 text-xs align-middle"
                disabled={!release && !!album.selectedTrackId} onClick={() => onSave(release ? {
                  id: album.id, title: release.title, artist: release.artist, artistId: release.artistId, cover,
                  year: release.year, type: release.type, genres: release.genres, explicit: release.explicit,
                } : album)}>
                <Bookmark className={'h-3.5 w-3.5' + (saved ? ' fill-current' : '')} />{saved ? 'Saved' : 'Save album'}
              </button>}
              {onToggleArtist && (
                <button className="nf-btn-ghost ml-3 px-3 py-1 text-xs align-middle" onClick={onToggleArtist}>
                  {hidden ? 'Show artist in Browse' : 'Hide artist from Browse'}
                </button>
              )}
              {release && (
                <p className="mt-2 truncate text-sm text-white/55" title={[release.genres[0], release.label].filter(Boolean).join(' · ')}>
                  {[`${release.tracks.length} ${release.tracks.length === 1 ? 'song' : 'songs'}`, minutes(release.tracks.reduce((n, t) => n + (t.lengthMs ?? 0), 0)), release.genres[0], release.label].filter(Boolean).join(' · ')}
                </p>
              )}
              {release ? actions(release) : !detail.error && <Bone className="mt-6 h-11 w-64 max-w-full rounded" tone="soft" />}
            </div>
          </div>
        </div>
        <div className="px-6 pb-9 sm:px-9">
          {detail.error ? (
            <div role="alert" className="flex items-center gap-3 rounded-lg border border-white/10 bg-white/5 p-4 text-sm text-white/70">
              <AlertCircle className="h-5 w-5 shrink-0 text-nf-red" />
              <span className="flex-1">Couldn’t load this album: {detail.error}</span>
              <button className="nf-btn-ghost" onClick={detail.retry}>
                <RefreshCw className="h-4 w-4" /> Retry
              </button>
            </div>
          ) : !release ? (
            <div role="status" aria-label="Loading tracklist" className="space-y-2">
              {Array.from({ length: 8 }, (_, i) => (
                <Bone key={i} className="h-10 w-full rounded" tone="soft" />
              ))}
            </div>
          ) : (
            tracks(release)
          )}
        </div>
      </Dialog>
  );
}
