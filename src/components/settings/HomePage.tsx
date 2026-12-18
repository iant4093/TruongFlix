import { useLibraryStore } from '../../store/useLibraryStore';
import type { TvModeSetting } from '../../lib/tvMode';
import { Group, Page, Row, Segmented, ToggleRow } from './ui';

export default function HomePage() {
  const settings = useLibraryStore((s) => s.settings);
  const updateSettings = useLibraryStore((s) => s.updateSettings);
  return (
    <Page title="Home">
      <Group title="Home screen">
        <ToggleRow
          label="Play trailers on the banner"
          description="Muted previews from YouTube."
          checked={settings.trailers_autoplay}
          onChange={(v) => void updateSettings({ trailers_autoplay: v })}
        />
        <ToggleRow
          label="Preview stills on hover"
          description="Hover cards cycle through frames from your actual file."
          checked={settings.hover_stills}
          onChange={(v) => void updateSettings({ hover_stills: v })}
        />
      </Group>
      <Group
        title="TV mode"
        footer="Arrows or D-pad move · Enter/A select · Esc/Backspace/B back · X My List · Y search · LB/RB switch sections. In the player: ←/→ seek 10 s, ↑/↓ volume, A or Start play/pause, triggers seek."
      >
        <Row
          label="TV mode"
          description="Larger text and focus rings. Auto follows arrow keys and controllers."
        >
          <Segmented<TvModeSetting>
            value={settings.tv_mode}
            options={[['auto', 'Auto'], ['on', 'On'], ['off', 'Off']]}
            onChange={(v) => void updateSettings({ tv_mode: v })}
          />
        </Row>
      </Group>
      <Group title="Startup">
        <ToggleRow
          label="Launch animation"
          description="Press any key to skip."
          checked={settings.launch_intro}
          onChange={(v) => void updateSettings({ launch_intro: v })}
        />
        {settings.launch_intro && (
          <ToggleRow
            label="Launch sound"
            checked={settings.launch_intro_sound}
            onChange={(v) => void updateSettings({ launch_intro_sound: v })}
          />
        )}
      </Group>
    </Page>
  );
}
