/** True in Windows builds, which include the Games section (set in vite.config.ts). */
declare const __GAMES__: boolean;

interface ImportMetaEnv {
  /** TruongFlix's own keys, put in at build time (see services/builtInKeys). */
  readonly VITE_TMDB_API_KEY?: string;
  readonly VITE_OPENSUBTITLES_API_KEY?: string;
}
