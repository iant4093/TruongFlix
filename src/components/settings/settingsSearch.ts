import { SUPPORTS_CLASSIC_SUBTITLES } from '../../lib/platform';
import type { SettingsTab } from '../../store/useLibraryStore';

// Search labels and common descriptions of the task, without mounting background settings pages.
const topics: Record<SettingsTab, string[]> = {
  library: ['Movie & TV folders|library paths directories', 'Scan for changes|rescan refresh library missing movies', 'Refresh all metadata|artwork posters match', 'Watch folders for changes|automatic scan', 'Organize loose files into folders', 'Library health|storage disk space duplicates', 'Rename files Plex-style', 'Clear library'],
  music: ['Your music|songs albums folders', 'Scan for changes|rescan songs', 'Match all songs again', 'Find synced lyrics online', 'Account|soulseek username password', 'Quality|lossless flac download', 'Download into|folder path', 'Share my music folders', 'Listening port'],
  torrents: ['Torrent source|browse provider url', 'Default mode when opening torrents|stream download', 'Automatically clear torrent history', 'Stream cache retention|temporary space', 'Maximum share ratio|seed', 'Maximum seeding time', 'Default movies library folder|download location', 'Default TV shows library folder|download location', 'Global download rate limit|speed bandwidth slow', 'Global upload rate limit|speed bandwidth slow', 'Incoming listening port|network', 'Use UPnP|port forwarding', 'Maximum peers per torrent|connections', 'Enable DHT', 'Enable local peer discovery', 'Enable BitTorrent trackers', 'Default torrent & magnet application'],
  playback: ['Following|automatic downloads approvals upgrade cleanup retention storage', 'Prepare the next episode|prebuffer', 'Play with|player vlc mpv', 'Find intros automatically', 'Skip intros automatically|auto skip intro', 'Episodes|between autoplay next episode', 'VLC|external player path', 'Built-in player|mpv ffmpeg version', 'Are you still watching', 'Pause when the screen locks'],
  audio: ['Speaker|output sound device', 'Receiver passthrough|surround atmos hdmi', 'Dialogue boost|quiet voices', 'Night mode|volume loud', 'Audio timing per speaker|sync offset delay'],
  subtitles: ['Appearance|captions size color background style', 'Font|import custom ttf otf', 'Position|subtitle height', 'Text style|bold italic', ...(SUPPORTS_CLASSIC_SUBTITLES ? ['Classic subtitle overlay|flicker'] : []), 'Account|opensubtitles login password', 'Download missing subtitles automatically', 'Fix the timing of inexact matches|sync delay offset'],
  ratings: ['TMDB|metadata api key posters', 'Show IMDb ratings|scores', 'Critic scores|rotten tomatoes metacritic letterboxd', 'Optional OMDb sync|omdb api key'],
  devices: ['Start at login|startup', 'Browser access|media server remote phone web code', 'Install TV apps|android google fire tv firestick roku vega download apk sideload', 'Server downloads from browsers|remote phone movie episode', 'Port|server network', 'Video conversion|transcode streaming quality', 'Keep running when closed|background', 'Signed-in browsers|sign out', 'Tailscale|https remote access', 'TVs on your network|cast chromecast'],
  home: ['Play trailers on the banner|autoplay previews', 'Preview stills on hover|cards', 'TV mode|remote controller keyboard', 'Launch animation|startup intro', 'Launch sound|startup mute'],
  profiles: ['Add or edit profiles|admin family members kids teens parental controls pin age rating limits bedtime permissions allow downloads', 'Ask who’s watching|startup switch'],
  trash: ['Recently deleted|restore recover trash remove permanently'],
  about: ['Version', 'Player engine|mpv ffmpeg', 'Check for updates|release', 'Check automatically|updates', 'Install updates automatically|updates', 'Backup|export restore import settings', 'Setup wizard|onboarding'],
};

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
function near(a: string, b: string) {
  if (a.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

export function searchSettings(query: string) {
  const terms = words(query).filter(term => !['how', 'to', 'the', 'a', 'my', 'do', 'i', 'change'].includes(term));
  if (!terms.length) return [];
  return (Object.keys(topics) as SettingsTab[]).flatMap(tab => topics[tab].map(topic => {
    const [label] = topic.split('|');
    const tokens = words(topic + ' ' + tab);
    const ranks = terms.map(term => Math.max(...tokens.map(token =>
      token === term ? 4 : token.startsWith(term) ? 3 : near(term, token) ? 1 : 0)));
    return { tab, label, score: ranks.includes(0) ? 0 : ranks.reduce((sum, rank) => sum + rank, 0) };
  })).filter(result => result.score).sort((a, b) => b.score - a.score).slice(0, 12);
}
