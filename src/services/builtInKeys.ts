import type { Settings } from '../types/media';

/**
 * Keys TruongFlix ships with, so nobody has to sign up for one: TMDB (posters, details) and
 * OpenSubtitles. They're put in when the app is built (`VITE_TMDB_API_KEY` and
 * `VITE_OPENSUBTITLES_API_KEY`: GitHub secrets for releases, `.env.local` for a local build) and
 * are never saved to the settings, the keychain or a backup. A key of the user's own, entered in
 * Settings, is used instead.
 */
export const BUILT_IN = {
  tmdb_api_key: (import.meta.env.VITE_TMDB_API_KEY ?? '').trim(),
  opensubtitles_api_key: (import.meta.env.VITE_OPENSUBTITLES_API_KEY ?? '').trim(),
} as const;

type KeyName = keyof typeof BUILT_IN;

const isKey = (name: string): name is KeyName => name in BUILT_IN;

/** The settings the app runs with: the user's own keys, or the built-in ones where they have none. */
export function withBuiltInKeys<S extends Pick<Settings, KeyName>>(settings: S): S {
  return {
    ...settings,
    tmdb_api_key: settings.tmdb_api_key.trim() || BUILT_IN.tmdb_api_key,
    opensubtitles_api_key: settings.opensubtitles_api_key.trim() || BUILT_IN.opensubtitles_api_key,
  };
}

/** The user's own key for a setting ('' while the built-in one is in use), for showing and saving. */
export function ownKey(name: string, value: unknown): unknown {
  if (!isKey(name) || typeof value !== 'string') return value;
  return BUILT_IN[name] && value.trim() === BUILT_IN[name] ? '' : value;
}

/** Whether the app is running on its built-in key for this service. */
export const usingBuiltIn = (name: KeyName, value: string) => !!BUILT_IN[name] && value.trim() === BUILT_IN[name];
