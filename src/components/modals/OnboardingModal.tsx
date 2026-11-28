import { useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { useModalDialog } from '../../hooks/useModalDialog';
import { runScan } from '../../services/scanner';
import { FolderList } from '../common/SetupControls';
import { Wordmark } from '../layout/Navbar';
import BackupSettings from '../settings/BackupSettings';

const STEPS = ['welcome', 'folders'] as const;
type Step = (typeof STEPS)[number];

/** First-run setup: media folders → first scan. The app's own TMDB and OpenSubtitles keys are
 *  built in (see services/builtInKeys), and the built-in player needs nothing set up (an installed
 *  VLC is found by itself when asked for); keys of one's own and VLC are in Settings. */
export default function OnboardingModal() {
  const settings = useLibraryStore((s) => s.settings);
  const updateSettings = useLibraryStore((s) => s.updateSettings);
  const setOpen = useLibraryStore((s) => s.setOnboardingOpen);

  const [step, setStep] = useState<Step>('welcome');
  const [dirs, setDirs] = useState<string[]>(settings.media_directories);
  const [musicDirs, setMusicDirs] = useState<string[]>(settings.music_directories ?? []);
  const [saving, setSaving] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const present = useIsPresent();
  useModalDialog(dialog, { onClose: () => setRestoreOpen(false), active: present, priority: 80 });

  const idx = STEPS.indexOf(step);
  const next = () => setStep(STEPS[Math.min(idx + 1, STEPS.length - 1)]);
  const back = () => setStep(STEPS[Math.max(idx - 1, 0)]);

  const finish = async () => {
    setSaving(true);
    await updateSettings({ media_directories: dirs, music_directories: musicDirs });
    setSaving(false);
    setOpen(false);
    void runScan();
  };

  // Video, music or both: either is enough to start.
  const canContinue = step === 'folders' ? dirs.length > 0 || musicDirs.length > 0 : true;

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
        aria-label={restoreOpen ? 'Restore a backup' : 'Set up TruongFlix'}
        className={`relative w-full max-w-[560px] rounded-lg border border-white/5 bg-black/75 px-12 py-11 shadow-2xl outline-none backdrop-blur ${restoreOpen ? 'max-h-[calc(100vh-3rem)] overflow-y-auto' : ''}`}
      >
        <AnimatePresence mode="wait">
          <motion.div
            key={step}
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -24 }}
            transition={{ duration: 0.22 }}
          >
            {step === 'welcome' && (restoreOpen ? (
              <div className="space-y-5">
                <button type="button" onClick={() => setRestoreOpen(false)} className="flex items-center gap-1 text-sm text-nf-secondary hover:text-white">
                  <ChevronLeft className="h-4 w-4" /> Back to setup
                </button>
                <BackupSettings restoreOnly />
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
                <button type="button" onClick={() => setRestoreOpen(true)} className="text-sm text-nf-secondary underline hover:text-white">
                  Restore a backup
                </button>
              </div>
            ))}

            {step === 'folders' && (
              <div className="space-y-5">
                <StepHeader n={1} title="Choose your folders" />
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
          </motion.div>
        </AnimatePresence>

        {step !== 'welcome' && (
          <div className="mt-9 flex items-center justify-between">
            <button onClick={back} className="flex items-center gap-1 text-sm text-nf-secondary hover:text-white">
              <ChevronLeft className="h-4 w-4" /> Back
            </button>
            <div className="flex items-center gap-1.5">
              {STEPS.length > 2 && STEPS.slice(1).map((s) => (
                <span key={s} className={`h-1.5 rounded-full transition-all ${s === step ? 'w-6 bg-nf-red' : 'w-1.5 bg-white/25'}`} />
              ))}
            </div>
            {step === 'folders' ? (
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

function StepHeader({ n, title, optional }: { n: number; title: string; optional?: boolean }) {
  return (
    <div>
      {STEPS.length > 2 && (
        <div className="text-xs font-semibold uppercase tracking-widest text-nf-muted">
          Step {n} of {STEPS.length - 1}{optional ? ' · Optional' : ''}
        </div>
      )}
      <h2 className="mt-1 text-3xl font-bold">{title}</h2>
    </div>
  );
}
