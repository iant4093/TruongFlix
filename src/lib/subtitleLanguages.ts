/** OpenSubtitles language codes offered in the UI. */
export const SUBTITLE_LANGUAGES: { code: string; name: string }[] = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Spanish' },
  { code: 'fr', name: 'French' },
  { code: 'de', name: 'German' },
  { code: 'it', name: 'Italian' },
  { code: 'pt-pt', name: 'Portuguese' },
  { code: 'pt-br', name: 'Portuguese (Brazil)' },
  { code: 'nl', name: 'Dutch' },
  { code: 'sv', name: 'Swedish' },
  { code: 'no', name: 'Norwegian' },
  { code: 'da', name: 'Danish' },
  { code: 'fi', name: 'Finnish' },
  { code: 'pl', name: 'Polish' },
  { code: 'cs', name: 'Czech' },
  { code: 'hu', name: 'Hungarian' },
  { code: 'ro', name: 'Romanian' },
  { code: 'el', name: 'Greek' },
  { code: 'tr', name: 'Turkish' },
  { code: 'ru', name: 'Russian' },
  { code: 'uk', name: 'Ukrainian' },
  { code: 'ar', name: 'Arabic' },
  { code: 'he', name: 'Hebrew' },
  { code: 'hi', name: 'Hindi' },
  { code: 'th', name: 'Thai' },
  { code: 'vi', name: 'Vietnamese' },
  { code: 'id', name: 'Indonesian' },
  { code: 'ja', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'zh-cn', name: 'Chinese (Simplified)' },
  { code: 'zh-tw', name: 'Chinese (Traditional)' },
];

const LANGUAGE_ALIASES: Record<string, string> = {
  eng: 'en', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ita: 'it', por: 'pt-pt', pob: 'pt-br',
  dut: 'nl', nld: 'nl', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi', pol: 'pl', cze: 'cs', ces: 'cs', hun: 'hu',
  rum: 'ro', ron: 'ro', gre: 'el', ell: 'el', tur: 'tr', rus: 'ru', ukr: 'uk', ara: 'ar', heb: 'he', hin: 'hi',
  tha: 'th', vie: 'vi', ind: 'id', jpn: 'ja', kor: 'ko', chi: 'zh-cn', zho: 'zh-cn', pt: 'pt-pt', zh: 'zh-cn',
};

/** ISO 639-1/-2 codes and aliases to our subtitle language codes ("eng" → "en"). */
export const normalizeLang = (code: string | null | undefined) => {
  const c = (code ?? '').toLowerCase();
  return LANGUAGE_ALIASES[c] ?? c;
};

export function languageName(code: string | null | undefined): string {
  if (!code) return 'Unknown language';
  const c = code.toLowerCase();
  const norm = LANGUAGE_ALIASES[c] ?? c;
  return SUBTITLE_LANGUAGES.find((l) => l.code === norm)?.name ?? code.toUpperCase();
}

export interface SubtitleResult {
  fileId: number;
  language: string;
  release: string;
  downloads: number;
  hearingImpaired: boolean;
  hashMatch: boolean;
  trusted: boolean;
  aiTranslated: boolean;
  uploader: string | null;
}

interface ApiSubtitle {
  attributes: {
    language?: string;
    release?: string;
    download_count?: number;
    hearing_impaired?: boolean;
    moviehash_match?: boolean;
    from_trusted?: boolean;
    ai_translated?: boolean;
    machine_translated?: boolean;
    uploader?: { name?: string };
    files?: { file_id: number; file_name?: string }[];
  };
}

export function subtitleMatches(res:{ data?: ApiSubtitle[] },language:string): SubtitleResult[] {
  return (res.data ?? [])
    .filter((d) => d.attributes.files?.length && !d.attributes.machine_translated)
    .map((d) => {
      const a = d.attributes;
      return {
        fileId: a.files![0].file_id,
        language: a.language ?? language,
        release: a.release || a.files![0].file_name || 'Unnamed release',
        downloads: a.download_count ?? 0,
        hearingImpaired: !!a.hearing_impaired,
        hashMatch: !!a.moviehash_match,
        trusted: !!a.from_trusted,
        aiTranslated: !!a.ai_translated,
        uploader: a.uploader?.name ?? null,
      };
    })
    .sort((a, b) => Number(b.hashMatch) - Number(a.hashMatch) || b.downloads - a.downloads)
    .slice(0, 15);
}
