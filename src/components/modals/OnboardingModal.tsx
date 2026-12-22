import { useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { useModalDialog } from '../../hooks/useModalDialog';
import { runScan } from '../../services/scanner';
import { FolderList, TmdbKeyField } from '../common/SetupControls';
import { Wordmark } from '../layout/Navbar';
import ServerConnection from '../settings/ServerConnection';
import BackupSettings from '../settings/BackupSettings';
import { BUILT_IN } from '../../services/builtInKeys';

type Step = 'welcome' | 'folders' | 'tmdb';

/**
 * The setup steps. Video folders need a TMDB key (setup opens again at launch without one), and
 * the app's own is built in, so setup asks for one only in a build without it (`BUILT_IN` empty,
 * as when VITE_TMDB_API_KEY isn't set) and when there's no key of the user's own either.
 */
export function setupSteps(hasVideoFolders: boolean, appKey: string): Step[] {
  return hasVideoFolders && !appKey.trim() ? ['welcome', 'folders', 'tmdb'] : ['welcome', 'folders'];
}

/** First-run setup: media folders → first scan. The app's own TMDB and OpenSubtitles keys are
 *  built in (see services/builtInKeys), and the built-in player needs nothing set up (an installed
 *  VLC is found by itself when asked for); keys of one's own and VLC are in Settings. A build
 *  without the built-in TMDB key asks for one after the folders. */
export default function OnboardingModal() {
  const settings = useLibraryStore((s) => s.settings);
  const updateSettings = useLibraryStore((s) => s.updateSettings);
  const setOpen = useLibraryStore((s) => s.setOnboardingOpen);

  const [step, setStep] = useState<Step>('welcome');
  const [dirs, setDirs] = useState<string[]>(settings.media_directories);
  const [musicDirs, setMusicDirs] = useState<string[]>(settings.music_directories ?? []);
  // The key the app runs with as setup opens: the user's own, else the built-in one (see
  // withBuiltInKeys). Kept as it was, so saving a key here doesn't change the steps under it.
  const [appKey] = useState(() => settings.tmdb_api_key || BUILT_IN.tmdb_api_key);
  const [apiKey, setApiKey] = useState('');
  const [keyOk, setKeyOk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [serverOpen, setServerOpen] = useState(false);
  const welcome = () => { setServerOpen(false); setRestoreOpen(false); };
  const dialog = useRef<HTMLDivElement>(null);
  const present = useIsPresent();
  useModalDialog(dialog, { onClose: welcome, active: present, priority: 80, focusKey: serverOpen });

  const steps = setupSteps(dirs.length > 0, appKey);
  const idx = Math.max(0, steps.indexOf(step));
  const last = idx === steps.length - 1;
  const next = () => setStep(steps[Math.min(idx + 1, steps.length - 1)]);
  const back = () => setStep(steps[Math.max(idx - 1, 0)]);

  const finish = async () => {
    setSaving(true);
    const key = steps.includes('tmdb') ? { tmdb_api_key: apiKey.trim() } : {};
    await updateSettings({ media_directories: dirs, music_directories: musicDirs, ...key });
    setSaving(false);
    setOpen(false);
    void runScan();
  };

  // Video, music or both: either is enough to start.
  const canContinue =
    step === 'folders' ? dirs.length > 0 || musicDirs.length > 0 : step === 'tmdb' ? keyOk && !!apiKey.trim() : true;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className={`fixed inset-0 z-[80] flex items-center justify-center overflow-y-auto bg-nf-bg p-6 ${present ? '' : 'pointer-events-none'}`}
    >
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(229,9,20,0.22),transparent_60%),radial-gradient(ellipse_at_bottom_left,rgba(229,9,20,0.10),transparent_55%)]" />
      <div className="absolute left-[4%] top-6">
        <Wordmark className="text-[2.4rem]" />
      </div>

      <motion.div
        layout
        ref={dialog}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-hidden={!present || undefined}
        aria-label={serverOpen ? 'Connect to a server' : restoreOpen ? 'Restore a backup' : 'Set up TruongFlix'}
        className={`relative w-full max-w-[560px] rounded-lg border border-white/5 bg-black/75 px-12 py-11 shadow-2xl outline-none backdrop-blur ${restoreOpen || serverOpen ? 'max-h-[calc(100vh-3rem)] overflow-y-auto' : ''}`}
      >
        <AnimatePresence mode="wait">
          <motion.div
            key={step}
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -24 }}
            transition={{ duration: 0.22 }}
          >
            {step === 'welcome' && (restoreOpen || serverOpen ? (
              <div className="space-y-5">
                <button type="button" onClick={welcome} className="flex items-center gap-1 text-sm text-nf-secondary hover:text-white">
                  <ChevronLeft className="h-4 w-4" /> Back to setup
                </button>
                {serverOpen ? <>
                  <h2 className="text-2xl font-bold">Connect to a server</h2>
                  <ServerConnection />
                </> : <BackupSettings restoreOnly />}
              </div>
            ) : (
              <div className="space-y-5 text-center">
                <h1 className="text-[2.6rem] font-black leading-tight">Unlimited entertainment. All yours.</h1>
                <p className="text-lg text-nf-secondary">
                  {/* Games are on Windows only. */}
                  {__GAMES__
                    ? 'Stream your own movies and shows, tune in to live TV, play your music and launch your games, all from one app.'
                    : 'Stream your own movies and shows, tune in to live TV and play your music, all from one app.'}
                </p>
                <button onClick={next} className="nf-btn-red mt-2 w-full py-3.5 text-xl">
                  Get Started <ChevronRight className="h-6 w-6" />
                </button>
                <button type="button" className="nf-btn-info w-full py-3" onClick={() => setServerOpen(true)}>Connect to a server</button>
                <button type="button" onClick={() => setRestoreOpen(true)} className="text-sm text-nf-secondary underline hover:text-white">
                  Restore a backup
                </button>
              </div>
            ))}

            {step === 'folders' && (
              <div className="space-y-5">
                <StepHeader n={1} of={steps.length - 1} title="Choose your folders" />
                <p className="text-nf-secondary">
                  Pick the folders that hold your movies, shows and music. Messy file names are fine: TruongFlix will
                  figure them out. You can add more later in Settings.
                </p>
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold text-white/80">Movies &amp; TV</h3>
                  <FolderList value={dirs} onChange={setDirs} />
                </div>
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold text-white/80">Music</h3>
                  <FolderList
                    value={musicDirs}
                    onChange={setMusicDirs}
                    pickerTitle="Choose music folders"
                    emptyText="No music folders yet. Downloaded music goes to the first one."
                  />
                </div>
              </div>
            )}

            {step === 'tmdb' && (
              <div className="space-y-5">
                <StepHeader n={2} of={steps.length - 1} title="Connect to TMDB" />
                <p className="text-nf-secondary">
                  TruongFlix uses The Movie Database to fetch posters, backdrops, title logos, cast and episode details.
                  Paste your free API key below.
                </p>
                <TmdbKeyField
                  value={apiKey}
                  onChange={(v) => {
                    setApiKey(v);
                    setKeyOk(false);
                  }}
                  onValidated={setKeyOk}
                />
              </div>
            )}
          </motion.div>
        </AnimatePresence>

        {step !== 'welcome' && (
          <div className="mt-9 flex items-center justify-between">
            <button onClick={back} className="flex items-center gap-1 text-sm text-nf-secondary hover:text-white">
              <ChevronLeft className="h-4 w-4" /> Back
            </button>
            <div className="flex items-center gap-1.5">
              {steps.length > 2 && steps.slice(1).map((s) => (
                <span key={s} className={`h-1.5 rounded-full transition-all ${s === step ? 'w-6 bg-nf-red' : 'w-1.5 bg-white/25'}`} />
              ))}
            </div>
            {last ? (
              <button onClick={finish} disabled={!canContinue || saving} className="nf-btn-red">
                Build My Library
              </button>
            ) : (
              <button onClick={next} disabled={!canContinue} className="nf-btn-red">
                Next
              </button>
            )}
          </div>
        )}
      </motion.div>
    </motion.div>
  );
}

function StepHeader({ n, of, title, optional }: { n: number; of: number; title: string; optional?: boolean }) {
  return (
    <div>
      {of > 1 && (
        <div className="text-xs font-semibold uppercase tracking-widest text-nf-muted">
          Step {n} of {of}{optional ? ' · Optional' : ''}
        </div>
      )}
      <h2 className="mt-1 text-3xl font-bold">{title}</h2>
    </div>
  );
}
