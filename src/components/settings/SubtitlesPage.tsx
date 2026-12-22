import { invoke } from '@tauri-apps/api/core';
import { SUPPORTS_CLASSIC_SUBTITLES } from '../../lib/platform';
import { useProfileChoices, editChoices } from '../../lib/profileStore';
import Dropdown from '../common/Dropdown';
import { BUILT_IN, ownKey } from '../../services/builtInKeys';
import { useEffect, useState } from 'react';
import type { SubtitleStyle } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import { OpenSubtitlesFields, type SubtitleSettingsValue } from '../common/SetupControls';
import { RefreshCw } from 'lucide-react';
import { runAutoSubtitles } from '../../services/autosubs';
import { languageName } from '../../services/subtitles';
import { Advanced, Block, BTN, BTN_PRIMARY, Group, Page, Row, Segmented, StatusText, ToggleRow } from './ui';
import Spinner from '../common/Spinner';

const PREVIEW_SIZE: Record<SubtitleStyle['size'], string> = { small: '13px', medium: '16px', large: '20px', xlarge: '25px' };
const PREVIEW_COLOR: Record<SubtitleStyle['color'], string> = { white: '#fff', yellow: '#FFE600', cyan: '#3DE1FF', green: '#4CFF6B', magenta: '#FF5CF2' };
const PREVIEW_FONT: Record<SubtitleStyle['font'], string> = { sans: '"Helvetica Neue", "Segoe UI", sans-serif', serif: 'Georgia, serif', mono: 'Menlo, Consolas, monospace' };

export default function SubtitlesPage() {
  const settings = useLibraryStore((s) => s.settings);
  const updateSettings = useLibraryStore((s) => s.updateSettings);
  const toast = useLibraryStore((s) => s.toast);
  const sharedStyle = useProfileChoices(s => s.choices.subStyle);
  const style = { ...settings.subtitle_style, ...sharedStyle };
  const set = (patch: Partial<SubtitleStyle>) => {
    const {size, background} = {...style,...patch};
    if (patch.size || patch.background) editChoices({subStyle:{size,background}});
    void updateSettings({ subtitle_style: { ...useLibraryStore.getState().settings.subtitle_style, ...patch } });
  };

  const [fonts, setFonts] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<string>();
  useEffect(() => {
    let active = true;
    void invoke<string[]>('subtitle_fonts').then(names => { if (active && Array.isArray(names)) setFonts(names); }).catch(() => {});
    return () => { active = false; };
  }, [revision]);
  useEffect(() => {
    let active = true;
    let face: FontFace | undefined;
    setPreview(undefined);
    if (style.customFont) {
      void invoke<ArrayBuffer>('preview_subtitle_font', { name: style.customFont }).then(async bytes => {
        if (!active) return;
        const loaded = await new FontFace('TruongFlixPreview', bytes).load();
        if (active) {
          face = loaded;
          document.fonts.add(loaded);
          setPreview(loaded.family);
        }
      }).catch(() => {});
    }
    return () => { active = false; if (face) document.fonts.delete(face); };
  }, [style.customFont, revision]);
  const changeFont = async (remove: boolean) => {
    setBusy(true);
    try {
      if (remove) {
        await invoke('remove_subtitle_font', { name: style.customFont });
        set({ customFont: undefined });
      } else {
        const name = await invoke<string | null>('import_subtitle_font');
        if (!name) return;
        set({ customFont: name });
      }
      setRevision(value => value + 1);
    } catch (e) {
      toast(String(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const ownApiKey = ownKey('opensubtitles_api_key', settings.opensubtitles_api_key) as string;
  const [subs, setSubs] = useState<SubtitleSettingsValue>({
    apiKey: ownApiKey,
    language: settings.subtitle_language,
    username: settings.opensubtitles_username,
    password: settings.opensubtitles_password,
  });
  // The language is a dropdown like every other setting on this page, so it saves when picked
  // (it waited for the Save button meant for the key and account, and was lost on leaving).
  useEffect(() => {
    if (subs.language && subs.language !== settings.subtitle_language) void updateSettings({ subtitle_language: subs.language });
  }, [subs.language]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty =
    subs.apiKey.trim() !== ownApiKey ||
    subs.language !== settings.subtitle_language ||
    subs.username.trim() !== settings.opensubtitles_username ||
    subs.password !== settings.opensubtitles_password;
  const save = async () => {
    await updateSettings({
      opensubtitles_api_key: subs.apiKey.trim(),
      subtitle_language: subs.language,
      opensubtitles_username: subs.username.trim(),
      opensubtitles_password: subs.password,
    });
    toast(subs.apiKey.trim() || BUILT_IN.opensubtitles_api_key ? 'Subtitle settings saved' : 'Subtitle downloads turned off', 'success');
  };

  const bg = style.background;
  const textShadow = bg === 'none' ? '0 0 2px #000, 0 0 2px #000' : bg === 'shadow' ? '0 0 3px #000, 0 0 3px #000, 2px 2px 3px rgba(0,0,0,0.8)' : 'none';
  const boxBg = bg === 'translucent' ? 'rgba(0,0,0,0.62)' : bg === 'solid' ? '#000' : 'transparent';

  return (
    <Page title="Subtitles">
      <Group title="Appearance" footer="For plain-text subtitles. Styled and image subtitles keep their own look.">
        <Block>
          <div className="relative flex h-36 items-end justify-center overflow-hidden rounded-md bg-[linear-gradient(135deg,#355c7d,#6c5b7b_45%,#c06c84)] pb-5">
            <span
              className="px-1.5 leading-snug"
              style={{ fontSize: PREVIEW_SIZE[style.size], color: PREVIEW_COLOR[style.color], fontFamily: preview ?? PREVIEW_FONT[style.font],
                fontWeight: style.bold ? 700 : 400, fontStyle: style.italic ? 'italic' : 'normal',
                marginBottom: style.position === 'high' ? 16 : style.position === 'low' ? -8 : 0, textShadow, background: boxBg }}
            >
              This is how your subtitles will look.
            </span>
          </div>
        </Block>
        <Row label="Size">
          <Segmented value={style.size} onChange={(size) => set({ size })} options={[['small', 'S'], ['medium', 'M'], ['large', 'L'], ['xlarge', 'XL']]} />
        </Row>
        <Row label="Color">
          <Segmented
            value={style.color}
            onChange={(color) => set({ color })}
            options={[['white', 'White'], ['yellow', 'Yellow'], ['cyan', 'Cyan'], ['green', 'Green'], ['magenta', 'Pink']]}
          />
        </Row>
        <Row label="Background">
          <Segmented
            value={style.background}
            onChange={(background) => set({ background })}
            options={[['none', 'None'], ['shadow', 'Shadow'], ['translucent', 'Box'], ['solid', 'Solid']]}
          />
        </Row>
      </Group>

      <AutoDownloads />

      <Group
        title="Downloads · OpenSubtitles"
        footer={settings.opensubtitles_api_key ? 'Search from any title page, or from the player.' : 'Subtitle search is off until an API key is added.'}
      >
        <Row
          label="Account"
          description={
            BUILT_IN.opensubtitles_api_key
              ? 'Subtitle search works as it is. Signing in to a free account raises the daily download limit; a key of your own is optional.'
              : 'An API key turns on subtitle search. Signing in to a free account raises the daily download limit.'
          }
          stacked
        >
          <OpenSubtitlesFields value={subs} onChange={(patch) => setSubs((s) => ({ ...s, ...patch }))} showAccount />
          {dirty && (
            <button onClick={() => void save()} className={`${BTN_PRIMARY} mt-3`}>
              Save
            </button>
          )}
        </Row>
      </Group>
      <Advanced label="Fonts, styling and position">
        <Group title="Text subtitles">
          <Row label="Font" stacked description="Import a TTF or OTF for this device. Reopen the player to use it.">
            <div className="flex flex-wrap items-center gap-2">
              <Dropdown ariaLabel="Subtitle font" className="max-w-48" value={style.customFont ? 'custom:' + style.customFont : style.font}
                options={[{ value: 'sans', label: 'Sans' }, { value: 'serif', label: 'Serif' }, { value: 'mono', label: 'Mono' },
                  ...fonts.map(label => ({ value: 'custom:' + label, label }))]}
                onChange={value => set(value.startsWith('custom:') ? { customFont: value.slice(7) } :
                  { customFont: undefined, font: value as SubtitleStyle['font'] })} />
              <button type="button" disabled={busy} className={BTN} onClick={() => void changeFont(false)}>Import font</button>
              {style.customFont && <button type="button" disabled={busy} className={BTN} onClick={() => void changeFont(true)}>Remove</button>}
            </div>
          </Row>
          <Row label="Text style">
            <button type="button" aria-pressed={!!style.bold} className={BTN + ' font-bold aria-pressed:bg-white/20'} onClick={() => set({ bold: !style.bold })}>Bold</button>
            <button type="button" aria-pressed={!!style.italic} className={BTN + ' italic aria-pressed:bg-white/20'} onClick={() => set({ italic: !style.italic })}>Italic</button>
          </Row>
          <Row label="Position">
            <Segmented value={style.position ?? 'normal'} onChange={position => set({ position })} options={[['low', 'Low'], ['normal', 'Default'], ['high', 'High']]} />
          </Row>
          {SUPPORTS_CLASSIC_SUBTITLES && <ToggleRow label="Classic subtitle overlay"
            description="Draw subtitles separately from the picture. Turn off if letters look clipped."
            checked={!!style.classicOverlay} onChange={classicOverlay => set({ classicOverlay })} />}
        </Group>
      </Advanced>
    </Page>
  );
}

function AutoDownloads() {
  const settings = useLibraryStore((s) => s.settings);
  const updateSettings = useLibraryStore((s) => s.updateSettings);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const enabled = !!settings.opensubtitles_api_key;
  const run = async () => {
    setBusy(true);
    setResult(null);
    const r = await runAutoSubtitles(true);
    setBusy(false);
    setResult(r.message);
  };
  return (
    <Group
      title="Automatic downloads"
      footer={`Works through the titles missing ${languageName(settings.subtitle_language || 'en')} subtitles (see Library health), in-progress ones first, within OpenSubtitles’ daily allowance.`}
    >
      <ToggleRow
        label="Download missing subtitles automatically"
        description={enabled ? 'Runs quietly after scans and at launch, never while you’re watching.' : 'Needs an OpenSubtitles API key (below).'}
        checked={settings.subtitles_auto}
        onChange={(v) => {
          void updateSettings({ subtitles_auto: v });
          if (v && enabled) void run();
        }}
      />
      <ToggleRow
        label="Fix the timing of inexact matches"
        description="When the subtitle isn’t made for your exact file, it’s lined up with the dialogue after downloading."
        checked={settings.subtitles_auto_sync}
        onChange={(v) => void updateSettings({ subtitles_auto_sync: v })}
      />
      <Row
        label="Run now"
        description={
          result ? (
            <StatusText tone="muted">{result}</StatusText>
          ) : settings.subtitles_auto_paused ? (
            `Daily allowance ran out on ${settings.subtitles_auto_paused}.`
          ) : (
            'Checks your library for missing subtitles right away.'
          )
        }
      >
        <button onClick={() => void run()} disabled={busy || !enabled} className={BTN}>
          {busy ? <Spinner className="h-4 w-4" tone="inherit" /> : <RefreshCw className="h-4 w-4" />} Run now
        </button>
      </Row>
    </Group>
  );
}
