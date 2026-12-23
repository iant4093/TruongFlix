import type { SubtitleResult } from '../../lib/subtitleLanguages';
import { useState } from 'react';
import { editChoices, useProfileChoices } from '../../lib/profileStore';
import { defaultAppearance, subtitleAppearance } from '../../lib/subtitleAppearance';
import type { RemoteSubStyle } from '../../lib/serverTypes';
import { useLibraryStore } from '../../store/useLibraryStore';
import SubtitleSearch from '../../remote/SubtitleSearch';
import { closeServerPlayback, syncSubtitleStyle } from '../../services/player';
import { changeServerStream, getPlaybackDetails, setServerAppearance } from '../../services/serverStreams';
import { serverTool } from '../../services/serverTools';
import type { ServerVideo } from '../../services/serverVideo';
import StreamQuality from './StreamQuality';
import SubtitleAppearance from './SubtitleAppearance';

export function NativeSubtitleAppearance({ movie }: { movie?: ServerVideo }) {
  const [saving, wait] = useState(false);
  const device = useLibraryStore(s => s.settings.subtitle_style);
  const profile = useProfileChoices(s => s.choices.subStyle);
  const value = subtitleAppearance(movie ? movie.subStyle : profile) ?? subtitleAppearance(device) ?? defaultAppearance;
  const change = async (subStyle: RemoteSubStyle) => {
    if (saving) return;
    wait(true);
    try {
      if (movie) return await setServerAppearance(movie, subStyle);
      const store = useLibraryStore.getState();
      const current = store.playerSession?.target;
      const choices = useProfileChoices.getState();
      if (!current || current.type === 'live' || current.serverVideo || store.profileGate) return;
      if (choices.edit) {
        if (choices.owner !== store.activeProfile?.id) return;
        editChoices({ subStyle });
      } else {
        await store.updateSettings({ subtitle_style: { ...store.settings.subtitle_style, ...subStyle } });
      }
      syncSubtitleStyle();
    } finally {
      wait(false);
    }
  };
  return <div className="mt-4">
    <SubtitleAppearance value={value} change={change} busy={saving || movie?.changing} />
  </div>;
}

export function ServerSubtitles({ movie }: { movie: ServerVideo }) {
  if (!movie.playback?.subtitleLanguages?.length) return null;
  return <SubtitleSearch key={movie.path} stream={movie.playback}
    requestSearch={async (language, signal) =>
      (await serverTool<{ results: SubtitleResult[] }>(movie, 'subtitles', { language }, signal)).results}
    requestDownload={async (language, fileId, signal) =>
      (await serverTool<{ subtitleId: number }>(movie, 'subtitleSelect', { language, fileId }, signal)).subtitleId}
    select={(subtitleId, language) => void changeServerStream(movie, { subtitleId, language })} />;
}

export function ServerQuality({ movie, close }: { movie: ServerVideo; close: () => void }) {
  const details = movie.playback;
  return <div className="space-y-3">
    {details ? <StreamQuality stream={details} deviceOnly={details.deviceOnly} preferredLevel={details.preferredLevel}
      onDeviceOnly={on => on ? void getPlaybackDetails(movie, 'device') : void changeServerStream(movie, { deviceOnly: false })}
      onPick={quality => {
        if (quality.res !== details.quality.res || (quality.res !== 'original' && quality.level !== details.quality.level))
          void changeServerStream(movie, { quality });
        close();
      }} /> :
      <button className="nf-btn-ghost" onClick={() => void getPlaybackDetails(movie)}>Load quality choices</button>}
    <button type="button" className="nf-btn-ghost" onClick={() => void closeServerPlayback('web')}>
      Use compatibility player
    </button>
  </div>;
}
