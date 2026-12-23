import { sortNames, type Rule } from './library.ts';
import { isQualityLevel, isQualityRes } from './quality.ts';
import {
  playbackSpeeds, LibraryLayoutValues, LibraryDensityValues, LibraryModeValues, ShelfStatusValues,
  type RemoteSubStyle, type Quality, type CatalogAlbum, type LanguageChoice, type ProfilePatch, type SyncRequest, type SyncReply,
} from './serverTypes';

export { playbackSpeeds };
export type { ProfileChoices } from './serverTypes';
export type { LanguageChoice, ProfilePatch, SyncRequest, SyncReply };

export type SyncClient = (request: SyncRequest) => Promise<SyncReply | null>;

const check = (ok: unknown) => {
  if (!ok) throw new Error('Invalid library selection');
};
const strings = (v: unknown, n: number): v is string[] =>
  Array.isArray(v) && v.length <= n && v.every((x) => typeof x === 'string' && x.length <= 200);
export function checkRule(rule: Rule, allowLocations: boolean) {
  check(
    sortNames.includes(rule.sort) &&
      typeof rule.desc === 'boolean' &&
      !Array.isArray(rule.filter) &&
      !!rule.filter &&
      typeof rule.filter === 'object'
  );
  for (const [key, value] of Object.entries(rule.filter)) {
    if (value === undefined) continue;
    if (key === 'genres') check(strings(value, 100));
    else if (key === 'kind') check(value === 'tv' || value === 'movie');
    else if (key === 'status')
      check(ShelfStatusValues.some(status => status === value));
    else if (['from', 'to', 'min', 'max', 'size', 'rating'].includes(key))
      check(typeof value === 'number' && value >= 0 && value < 1e7);
    else if (['copies', 'missingSubs', 'unmatched'].includes(key)) check(typeof value === 'boolean');
    else
      check(
        ([
          'tag',
          'library',
          'query',
          'quality',
          'sound',
          'video',
          'audio',
          'subtitles',
          'person',
          'director',
          'studio',
        ].includes(key) ||
          (key === 'location' && allowLocations)) &&
          typeof value === 'string' &&
          value.length <= 200
      );
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function only(v: unknown, allowed: string[]) {
  check(isObject(v) && Object.keys(v).every((k) => allowed.includes(k)));
}

export function checkChanges(input: unknown, admin: boolean): ProfilePatch {
  if (!isObject(input)) throw Error('Invalid profile preferences');
  const changes = input as ProfilePatch;
  for (const [key, value] of Object.entries(changes)) {
    switch (key) {
      case 'skipIntro':
        check(typeof value === 'boolean');
        break;
      case 'speed':
        check(playbackSpeeds.includes(value as number));
        break;
      case 'subStyle': {
        const style = value as RemoteSubStyle;
        only(style, ['size', 'background']);
        check(['small', 'medium', 'large', 'xlarge'].includes(style.size));
        check(['none', 'shadow', 'translucent', 'solid'].includes(style.background));
        break;
      }
      case 'languages': {
        check(isObject(value) && Object.keys(value).length <= 2000);
        for (const [key, choice] of Object.entries(value as Record<string, LanguageChoice>)) {
          check(/^(movies|tv(-[0-9]{1,16})?)$/.test(key));
          only(choice, ['audio', 'sub']);
          for (const lang of Object.values(choice)) check(typeof lang === 'string' && /^[a-z0-9-]{1,24}$/i.test(lang));
        }
        break;
      }
      case 'playQuality':
      case 'downloadQuality': {
        const q = value as Quality;
        only(q, ['res', 'level']);
        check(isQualityRes(q.res) && isQualityLevel(q.level));
        break;
      }
      case 'layout':
        check(LibraryLayoutValues.some(option => option === value));
        break;
      case 'density':
        check(LibraryDensityValues.some(option => option === value));
        break;
      case 'homeMode':
      case 'moviesMode':
      case 'tvMode':
        check(LibraryModeValues.some(option => option === value));
        break;
      case 'homeRule':
      case 'moviesRule':
      case 'tvRule':
        only(value, ['filter', 'sort', 'desc']);
        checkRule(value as Rule, admin);
        break;
      case 'queue':
        check(strings(value, 10000) && value.every((key) => /^(movie[-:]|episode-)[0-9]{1,16}$/.test(key)));
        break;
      case 'albums': {
        check(Array.isArray(value) && value.length <= 2000);
        for (const album of value as CatalogAlbum[]) {
          only(album, [
            'id',
            'title',
            'artist',
            'artistId',
            'cover',
            'year',
            'type',
            'released',
            'explicit',
            'genres',
            'chartRank',
            'selectedTrackId',
          ]);
          check(typeof album.id === 'string' && /^[0-9]{1,24}$/.test(album.id));
          check([album.title, album.artist].every((s) => typeof s === 'string' && s.length <= 500));
          check(album.artistId == null || (typeof album.artistId === 'string' && /^[0-9]{1,24}$/.test(album.artistId)));
          check(
            album.cover == null ||
              (typeof album.cover === 'string' &&
                album.cover.length < 1024 &&
                /^https:\/\/[a-z0-9.-]+\.mzstatic\.com\//i.test(album.cover))
          );
          check(!album.genres || strings(album.genres, 30));
          check(album.explicit == null || typeof album.explicit === 'boolean');
          check([album.year, album.chartRank].every((v) => v == null || Number.isSafeInteger(v)));
          check(
            [album.type, album.released, album.selectedTrackId].every(
              (s) => s == null || (typeof s === 'string' && s.length < 80)
            )
          );
        }
        break;
      }
      default:
        throw Error('Unknown profile preference');
    }
  }
  return changes;
}

export function mergeChoices<T extends ProfilePatch>(stored: T, changes: ProfilePatch): T {
  const next = { ...stored, ...changes };
  if (changes.languages) {
    const merged = { ...stored.languages };
    for (const [key, choice] of Object.entries(changes.languages)) {
      delete merged[key];
      merged[key] = choice;
    }
    next.languages = Object.fromEntries(Object.entries(merged).slice(-2000));
  }
  return next;
}

// Off carries across episodes, but never suppresses forced subtitles on a different movie.
export function chooseLanguage(
  scope: string,
  current: LanguageChoice | undefined,
  kind: 'audio' | 'sub',
  language?: string | null
) {
  const choice = { ...current };
  if (language && /^[a-z0-9-]{1,24}$/i.test(language) && !(scope === 'movies' && language === 'off'))
    choice[kind] = language;
  else delete choice[kind];
  return { languages: { [scope]: choice } };
}
