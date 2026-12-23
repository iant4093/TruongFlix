import { useEffect, useRef, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import Dropdown from '../components/common/Dropdown';
import { errorMessage } from '../lib/errors';
import type { SubtitleResult } from '../services/subtitles';
import { api } from './api';
import type { RemoteStream } from './types';

interface Props {
  viewer?: { profile: number; key?: string };
  stream: Pick<RemoteStream, 'subtitleLanguages' | 'subtitleLanguage'> & { token?: string };
  requestSearch?: (language: string, signal: AbortSignal) => Promise<SubtitleResult[]>;
  requestDownload?: (language: string, fileId: number, signal: AbortSignal) => Promise<number>;
  select: (subtitleId: number, language: string) => void;
}

/** The server resolves the media and credentials from this playback. */
export default function SubtitleSearch({ viewer, stream, select, requestSearch, requestDownload }: Props) {
  const options = stream.subtitleLanguages?.map((l) => ({ value: l.code, label: l.name })) ?? [];
  const [language, setLanguage] = useState(
    () => options.find((l) => l.value === stream.subtitleLanguage)?.value ?? options[0]?.value ?? 'en'
  );
  const [results, setResults] = useState<SubtitleResult[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  if (!options.length) return null;

  async function request(result?: SubtitleResult) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const options = {
      signal: controller.signal,
      timeout: 30000,
      body: { ...viewer, token: stream.token, language, fileId: result?.fileId },
    };
    setBusy(true);
    setError('');
    try {
      if (result) {
        const subtitleId = requestDownload ? await requestDownload(language, result.fileId, controller.signal)
          : (await api<{ subtitleId: number }>('/play/subtitles/select', options)).subtitleId;
        if (!Number.isSafeInteger(subtitleId) || subtitleId <= 0) throw Error('Could not add this subtitle.');
        if (!controller.signal.aborted) select(subtitleId, result.language);
      } else {
        setResults(undefined);
        const matches = requestSearch ? await requestSearch(language, controller.signal)
          : (await api<{ results: SubtitleResult[] }>('/play/subtitles', options)).results;
        if (!Array.isArray(matches) || matches.some(r => !r || typeof r.language !== 'string' ||
          typeof r.release !== 'string' || !Number.isSafeInteger(r.fileId) || !Number.isFinite(r.downloads))) {
          throw Error('Could not read subtitle matches.');
        }
        if (!controller.signal.aborted) setResults(matches);
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        setResults(undefined);
        setError(errorMessage(e));
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <div className="space-y-2 border-t border-white/10 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Dropdown
          value={language}
          ariaLabel="Subtitle language"
          options={options}
          onChange={(lang) => {
            if (busy) return;
            setLanguage(lang);
            setResults(undefined);
            setError('');
          }}
        />
        <button
          aria-disabled={busy}
          className="flex items-center gap-2 rounded-lg bg-white/10 px-3 py-2 text-sm font-semibold hover:bg-white/20"
          onClick={() => void request()}
        >
          {busy ? <Loader2 className="size-4 animate-spin" /> : <Search className="size-4" />}Find subtitles
        </button>
      </div>
      <div role="status" className="text-xs text-nf-secondary">
        {error || (results?.length === 0 && 'No subtitles found in this language.')}
      </div>
      {!!results?.length && (
        <div className="max-h-52 space-y-1 overflow-y-auto">
          {results.map((r) => (
            <button
              key={r.fileId}
              aria-disabled={busy}
              className="block w-full rounded-lg p-2 text-left text-sm hover:bg-white/10"
              onClick={() => void request(r)}
            >
              <div className="truncate">{r.release}</div>
              <div className="text-xs text-nf-secondary">
                {[
                  r.hashMatch && 'Exact match',
                  r.trusted && 'Trusted',
                  r.hearingImpaired && 'SDH',
                  r.aiTranslated && 'AI translated',
                  r.downloads.toLocaleString() + ' downloads',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
