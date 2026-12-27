import type { EpisodeRow } from '../types/media';

/** Reuse the scanner's explicit season markers for older rows that only store the first episode. */
export function explicitEpisodes(name: string) {
  const match = name.match(/\bS(\d{1,2})[ ._-]?E(\d{1,4})((?:[ ._-]?-?[ ._-]?E\d{1,4}|-\d{1,4}(?![0-9p]))*)/i);
  if (!match) return;
  const first = Number(match[2]);
  const more = [...match[3].matchAll(/\d{1,4}/g)].map(m => Number(m[0]));
  // "E01-E03" / "E01-03" is a range, "E01E03" is a list.
  const range = match[3].includes('-') && more.length === 1 && more[0] > first && more[0] - first < 10;
  const episodes = range ? Array.from({ length: more[0] - first + 1 }, (_, i) => first + i) : [first, ...more];
  return { season: Number(match[1]), episodes };
}

export function coveredEpisodes(row: EpisodeRow) {
  const file = row.file_path?.split(/[\\/]/).pop() || row.raw_filename;
  const parsed = file && explicitEpisodes(file);
  // Keep a manual rematch authoritative.
  if (parsed && parsed.season === row.season_number && parsed.episodes[0] === row.episode_number) {
    return parsed.episodes;
  }
  return [row.episode_number];
}

export function coversEpisode(row: EpisodeRow, season: number, episode: number) {
  return row.season_number === season && (row.episode_number === episode ||
    (row.episode_number < episode && coveredEpisodes(row).includes(episode)));
}

/** Autoplay can only jump past consecutive numbers, even when we own a later one too. */
export function lastContiguousEpisode(row: EpisodeRow) {
  let last = row.episode_number;
  const numbers = coveredEpisodes(row);
  while (numbers.includes(last + 1)) last++;
  return last;
}
