import { editChoices, useProfileChoices } from '../../lib/profileStore';
import { useEffect, useState } from 'react';
import { CheckCircle2, RefreshCw } from 'lucide-react';
import type { EngineStatus } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import { engineStatus } from '../../services/player';
import { startBackgroundAnalysis } from '../../services/enrich';
import Dropdown from '../common/Dropdown';
import { VlcSetup } from '../common/SetupControls';
import { preferences } from '../../services/automation';
import { readAutomation, type Preferences } from '../../lib/following';
import { NumberField, INPUT, Advanced, Block, BTN, Group, Page, Row, StatusText, ToggleRow } from './ui';
import Spinner from '../common/Spinner';

export default function PlaybackPage() {
  const skipIntro = useProfileChoices(s=>s.choices.skipIntro);
  const settings = useLibraryStore((s) => s.settings);
  const updateSettings = useLibraryStore((s) => s.updateSettings);
  const [status, setStatus] = useState<EngineStatus | null>(null);
  useEffect(() => {
    void engineStatus().then(setStatus);
  }, []);
  const mpv = status?.mpv_version?.replace(/^mpv\s*v?/i, '');
  const ffmpeg = status?.ffmpeg_version?.replace(/^n?(\d+(\.\d+)*).*/, '$1');

  return (
    <Page title="Playback">
      <Group title="Player">
        <Row
          label="Play with"
          description={
            !status ? (
              'Checking the built-in player…'
            ) : status.available ? (
              <span className="flex items-center gap-1.5">
                <CheckCircle2 className="h-3.5 w-3.5 text-nf-green" /> Built-in player ready
              </span>
            ) : (
              <StatusText tone="warn">Built-in player unavailable: {status.reason} VLC is used instead.</StatusText>
            )
          }
        >
          <Dropdown
            value={settings.player_engine}
            onChange={(v) => void updateSettings({ player_engine: v })}
            align="right"
            options={[
              { value: 'builtin', label: 'Built-in player', hint: status && !status.available ? 'unavailable' : undefined },
              { value: 'vlc', label: 'VLC (external)' },
            ]}
            className="min-w-[200px]"
          />
        </Row>
      </Group>

      <Group title="Episodes">
        <EpisodePreferences />
        <ToggleRow
          label="Skip intros automatically"
          description="Recaps still show a button."
          checked={skipIntro ?? settings.skip_intro_auto}
          onChange={(v) => { editChoices({skipIntro:v}); void updateSettings({ skip_intro_auto: v }); }}
        />

        <Row label="Ask “Are you still watching?”" description="Pauses after several episodes play in a row without a key press, click or media button.">
          <Dropdown
            value={settings.still_watching_after}
            onChange={(v) => void updateSettings({ still_watching_after: v })}
            align="right"
            options={[
              { value: 0, label: 'Never' },
              { value: 2, label: 'After 2 episodes' },
              { value: 3, label: 'After 3 episodes' },
              { value: 4, label: 'After 4 episodes' },
              { value: 5, label: 'After 5 episodes' },
            ]}
            className="min-w-[170px]"
          />
        </Row>
        <ToggleRow
          label="Pause when the screen locks"
          description="Also when the display or the computer goes to sleep, such as closing a laptop lid."
          checked={settings.pause_on_lock}
          onChange={(v) => void updateSettings({ pause_on_lock: v })}
        />
      </Group>
      <Advanced label="Following and automatic downloads">
        <FollowingPreferences />
      </Advanced>
      <Advanced label="Intro detection and player setup">
        <Group title="Detection">
          <ToggleRow
            label="Find intros automatically"
            description="Uses chapters or compares episodes to find shared intros."
            checked={settings.intro_detection}
            onChange={async (v) => {
              await updateSettings({ intro_detection: v });
              if (v) void startBackgroundAnalysis();
            }}
          />
          <AnalysisStatus />
        </Group>
        <Group title="Player setup">
          {status?.available && <Row label="Built-in player"><span className="text-sm text-nf-secondary">mpv {mpv} · FFmpeg {ffmpeg}</span></Row>}
          <Row label="VLC" description="Also used if the built-in player can’t start." stacked>
            <VlcSetup value={settings.vlc_executable_path} onChange={(p) => void updateSettings({ vlc_executable_path: p })} />
          </Row>
        </Group>
      </Advanced>
    </Page>
  );
}

function AnalysisStatus() {
  const analysis = useLibraryStore((s) => s.analysis);
  const episodes = useLibraryStore((s) => s.episodes);
  const withIntro = episodes.filter((e) => e.segments?.includes('"intro"')).length;
  return (
    <Block className="flex items-center justify-between gap-3">
      <span className="min-w-0 truncate text-xs text-nf-muted">
        {analysis.running ? (
          <span className="flex items-center gap-1.5 text-nf-secondary">
            <Spinner className="h-3.5 w-3.5" tone="inherit" /> {analysis.message}
          </span>
        ) : (
          `Intros found for ${withIntro} of ${episodes.length} episode${episodes.length === 1 ? '' : 's'}`
        )}
      </span>
      {!analysis.running && (
        <button onClick={() => void startBackgroundAnalysis()} className={BTN}>
          <RefreshCw className="h-4 w-4" /> Analyze now
        </button>
      )}
    </Block>
  );
}

function save(patch: Partial<Preferences>) {
  void preferences(patch).catch(() => useLibraryStore.getState().toast('Couldn’t save preferences', 'error'));
}

function EpisodePreferences() {
  const prefs = readAutomation(useLibraryStore(s => s.settings.automation)).prefs;
  return <>
    <ToggleRow label="Prepare the next episode" checked={prefs.prepare} onChange={prepare => save({prepare})}
      description="While streaming, find and buffer the next aired episode in temporary storage." />
    {prefs.prepare && <ToggleRow label="Also stream missing episodes from Library" checked={prefs.library}
      onChange={library => save({library})} description="Continue past your saved episodes when a stream is available." />}
  </>;
}

function FollowingPreferences() {
  const prefs = readAutomation(useLibraryStore(s => s.settings.automation)).prefs;
  const field = (key: 'reserve'|'delay'|'maxSize'|'limit'|'start'|'end'|'buffer', label: string, min: number, max: number) =>
    <NumberField className={INPUT + ' w-20'} label={label} min={min} max={max} value={prefs[key]} onCommit={value => save({[key]:value})} />;
  return <>
    <Group title="Following">
      <ToggleRow label="Pause new automatic downloads" checked={prefs.paused} onChange={paused => save({paused})}
        description="Manage individual titles in My List → Following. Existing transfers continue." />
      <ToggleRow label="Allow download requests" checked={prefs.approvals} onChange={approvals => save({approvals})}
        description="Profiles without download access can ask an admin to approve a followed title." />
      <Row label="Wait after release (minutes)">{field('delay','Release delay',0,1440)}</Row>
      <Row label="Simultaneous downloads">{field('limit','Concurrent downloads',1,10)}</Row>
      <Row label="Download hours" description="Local time, 0–23. Set both hours equal for all day.">
        <div className="flex items-center gap-2">{field('start','Start hour',0,23)} to {field('end','End hour',0,23)}</div>
      </Row>
      <ToggleRow label="Start downloads on battery" description="When battery status is available." checked={prefs.battery} onChange={battery => save({battery})} />
      <ToggleRow label="Start downloads on metered connections" description="Applies when cellular or data saver mode is detected." checked={prefs.metered} onChange={metered => save({metered})} />
    </Group>
    <Group title="Storage and buffering">
      <Row label="Next episode buffer (seconds)" description="Up to 64 MB.">{field('buffer','Buffer seconds',5,120)}</Row>
      <Row label="Keep free (GB)" description="For automated downloads and new streams.">{field('reserve','Free space',1,10000)}</Row>
      <Row label="Maximum copy size (GB)" description="Set to zero for unlimited.">{field('maxSize','Maximum size',0,1000)}</Row>
      <ToggleRow label="Upgrade automatic downloads to 4K" checked={prefs.upgrades} onChange={upgrades => save({upgrades})}
        description="After a verified upgrade, move the old automatic copy to Recently Deleted after 24 hours. Pin a title to keep it." />
      <Row label="Remove watched episodes" description="Move unpinned automatic downloads to Recently Deleted after all profiles have watched.">
        <Dropdown align="right" value={prefs.retention} onChange={retention => save({retention})}
          options={[0,7,30,90].map(value => ({value,label:value ? 'After ' + value + ' days' : 'Never'}))} />
      </Row>
    </Group>
  </>;
}
