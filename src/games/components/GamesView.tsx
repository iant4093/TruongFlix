import { useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { fade } from '../../lib/motion';
import { isAdmin } from '../../services/profilelock';
import { SkeletonStatus } from '../../components/common/Skeleton';
import { FolderOpen, Gamepad2, Loader2, Settings2, ShieldCheck } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { validateSourceUrl } from '../../services/browse';
import { errorMessage } from '../../lib/errors';
import { ErrorBanner, RestrictedProfileNotice } from '../../components/common/States';
import { Switch } from '../../components/settings/ui';
import { initGames, updateGameSettings, useGamesStore } from '../jobs';
import { resetSourceCache } from '../source';
import type { GameCard, GameDetail, GameSettings, LibraryGame } from '../types';
import { CARD, CARD_ROWS, DialogIcon, GameDialog, pickFolder, Section } from './dialogParts';
import DownloadDialog from './DownloadDialog';
import GameBrowse from './GameBrowse';
import { GameBillboardSkeleton } from './GameBillboard';
import GameDetailDialog from './GameDetailDialog';
import GameLibrary from './GameLibrary';
import { GameLibrarySkeleton, LibraryLayoutToggle } from './LibraryViews';
import { GameRowSkeleton } from './GamePoster';
import InstallDialog from './InstallDialog';

type Tab = 'browse' | 'library';

function ToggleRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center gap-4 px-4 py-3.5">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold">{label}</div>
        {hint && <div className="mt-0.5 text-xs leading-relaxed text-nf-muted">{hint}</div>}
      </div>
      <Switch checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

export function GameSettingsDialog({ onClose }: { onClose: () => void }) {
  const current = useGamesStore((s) => s.settings);
  const [draft, setDraft] = useState<GameSettings>(current);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof GameSettings>(key: K, value: GameSettings[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const pick = async (key: 'downloadDir' | 'installDir', title: string) => {
    const picked = await pickFolder(title, draft[key]);
    if (picked) set(key, picked);
  };
  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const sourceUrl = draft.sourceUrl.trim() ? validateSourceUrl(draft.sourceUrl) : '';
      await updateGameSettings({ ...draft, sourceUrl, downloadDir: draft.downloadDir.trim(), installDir: draft.installDir.trim() });
      if (sourceUrl !== current.sourceUrl) resetSourceCache();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <GameDialog
      title="Games settings"
      subtitle="Where games come from and where they're saved"
      art={<DialogIcon><Gamepad2 className="h-5 w-5" /></DialogIcon>}
      onClose={onClose}
      footer={<>
        <button className="nf-btn-ghost h-10 px-4 text-sm" onClick={onClose}>Cancel</button>
        <button className="nf-btn-red h-10 px-5 text-sm" disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</button>
      </>}
    >
      <div className="space-y-6">
        <div className="space-y-2">
          <label className="block text-xs font-semibold uppercase tracking-wider text-nf-muted" htmlFor="game-source">Game source</label>
          <input id="game-source" type="url" value={draft.sourceUrl} onChange={(e) => set('sourceUrl', e.target.value)} placeholder="https://your-game-source.example" className="nf-input text-sm" />
          <p className="flex items-center gap-1.5 text-xs text-nf-muted"><ShieldCheck className="h-3.5 w-3.5" />The website you get games from. Only its game list is read.</p>
        </div>
        <Section title="Folders" id="game-folders">
          <div className={`${CARD} divide-y divide-white/[0.08]`}>
            {([['downloadDir', 'game-downloads', 'Download installers to'], ['installDir', 'game-installs', 'Install games to']] as const).map(([key, id, label]) => (
              <div key={key} className="space-y-1.5 px-4 py-3">
                <label htmlFor={id} className="block text-sm font-semibold">{label}</label>
                <div className="flex gap-2">
                  <input id={id} value={draft[key]} onChange={(e) => set(key, e.target.value)} placeholder="Choose a folder" spellCheck={false}
                    className="nf-input h-9 min-w-0 flex-1 px-3 py-0 font-mono text-xs" />
                  <button type="button" className="nf-btn-ghost h-9 shrink-0 px-3 py-0 text-xs" onClick={() => void pick(key, label)}><FolderOpen className="h-3.5 w-3.5" />Browse</button>
                </div>
              </div>
            ))}
          </div>
          <p className="px-1 text-xs text-nf-muted">Each game gets its own folder inside these.</p>
        </Section>
        <Section title="Defaults" id="game-defaults">
          <div className={CARD_ROWS}>
            <ToggleRow label="Install automatically after downloading" checked={draft.autoInstall} onChange={(v) => set('autoInstall', v)} />
            <ToggleRow label="Delete installers after installing" hint="Seeding stops when installation starts, even if you keep the installer." checked={draft.deleteInstaller} onChange={(v) => set('deleteInstaller', v)} />
            <ToggleRow label="Install DirectX, Visual C++ and other system components" hint="Off by default — most PCs already have them." checked={draft.installRedists} onChange={(v) => set('installRedists', v)} />
            <ToggleRow label="Create desktop shortcuts" checked={draft.desktopShortcut} onChange={(v) => set('desktopShortcut', v)} />
          </div>
        </Section>
        {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
      </div>
    </GameDialog>
  );
}

/** Games on Home, installed titles in Library and both in search. */
export default function GamesView({ library = false, searchQuery }: { library?: boolean; searchQuery?: string }) {
  const profile = useLibraryStore(s => s.activeProfile);
  const profileGate = useLibraryStore(s => s.profileGate);
  const admin = isAdmin(profile);
  const ready = useGamesStore((s) => s.ready);
  const source = useGamesStore((s) => s.settings.sourceUrl);
  const tab: Tab = library ? 'library' : 'browse';
  const query = searchQuery ?? '';
  const [searching, setSearching] = useState(false);
  const [browseTools, setBrowseTools] = useState<HTMLDivElement | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selected, setSelected] = useState<GameCard | null>(null);
  const [downloading, setDownloading] = useState<GameDetail | null>(null);
  const [installing, setInstalling] = useState<LibraryGame | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    initGames().catch((e) => setError(errorMessage(e)));
  }, []);

  const switchTab = useCallback((next: Tab) => {
    useLibraryStore.getState().setView(next === 'browse' ? 'games' : 'gameLibrary');
  }, []);
  const openLibrary = useCallback(() => switchTab('library'), [switchTab]);
  const openers = { onOpen: setSelected, onDownload: setDownloading, onInstall: setInstalling };

  if (profile?.maturity !== 'all' || profileGate) {
    return <RestrictedProfileNotice title="Games" action="browse and install games" />;
  }

  return (
    <div className="games-page relative min-h-screen">
      {!query && <div className="games-toolbar absolute inset-x-0 top-[68px] z-20 flex items-center justify-end gap-3 px-[4%] py-4">
        <h1 className="text-shadow mr-auto text-3xl font-bold tracking-tight md:text-4xl">{library ? 'Your games' : 'Games'}</h1>
        {!library && <div ref={setBrowseTools} className="contents" />}
        {library && <LibraryLayoutToggle />}
        {admin && <button onClick={() => setSettingsOpen(true)} aria-label="Games settings" className="nf-circle-btn h-10 w-10" title="Games settings"><Settings2 className="h-5 w-5" /></button>}
      </div>}
      {searching && <Loader2 className="absolute right-[4%] top-8 h-5 w-5 animate-spin" />}
      {error && <ErrorBanner className="relative z-20 mx-[4%] mb-6 mt-[136px]">{error}</ErrorBanner>}
      {!ready && !error
        ? <SkeletonStatus label="Loading games">
          {tab === 'library' ? <GameLibrarySkeleton /> : <><GameBillboardSkeleton /><div className="relative z-10 -mt-32"><GameRowSkeleton /><GameRowSkeleton /></div></>}
        </SkeletonStatus>
        : ready && (
          // The outgoing tab fades out over the incoming one instead of blanking the page.
          <div className="relative">
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.div key={tab} variants={fade} initial="initial" animate="animate" exit="exit" className="w-full">
                {tab === 'browse'
                  ? <GameBrowse key={source} origin={source} query={query} toolbar={browseTools} blocked={!!selected || !!downloading || !!installing || settingsOpen}
                    onOpenSettings={() => setSettingsOpen(true)} onSearching={setSearching} {...openers} />
                  : <GameLibrary query={query} onBrowse={() => switchTab('browse')} {...openers} />}
              </motion.div>
            </AnimatePresence>
          </div>
        )}
      <AnimatePresence>
        {selected && <GameDetailDialog key={selected.slug} origin={source} game={selected} onClose={() => setSelected(null)} onOpenLibrary={openLibrary} />}
      </AnimatePresence>
      {admin && downloading && <DownloadDialog detail={downloading} onClose={() => setDownloading(null)} onStarted={openLibrary} />}
      {admin && installing && <InstallDialog game={installing} onClose={() => setInstalling(null)} />}
      {admin && settingsOpen && <GameSettingsDialog onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}
