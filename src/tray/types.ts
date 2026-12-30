/** The popover never receives movie paths, transfer IDs, credentials or the library itself. */
export type TrayAction = 'refresh' | 'open' | 'hide' | 'quit' | 'downloads' | 'devices'
  | 'movies' | 'tv' | 'music' | 'continueWatching' | 'toggle' | 'previous' | 'next'
  | 'back' | 'forward' | 'pauseTorrents' | 'resumeTorrents';

export interface TrayActivity {
  downloading: number;
  seeding: number;
  paused: number;
  musicDownloads: number;
  soulseek: string;
  mediaServer: boolean;
}

export interface TrayRequest {
  action: TrayAction;
  key: string | null;
  remote: boolean;
  activity: TrayActivity;
}

export type TrayFeature =
  | { kind: 'locked' }
  | { kind: 'library' }
  | { kind: 'remote' }
  | { kind: 'busy' }
  | { kind: 'resume'; key: string; title: string; subtitle: string; image: string | null; progress: number }
  | { kind: 'video' | 'live' | 'music'; title: string; subtitle: string; image: string | null;
      playing: boolean; next: boolean; position: number; duration: number };

export interface TrayState {
  feature: TrayFeature;
  activity: TrayActivity | null;
  rates: { down: number; up: number };
  canNavigate: boolean;
  canDownload: boolean;
  error?: string;
}
