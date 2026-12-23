import { ApiError } from '../lib/apiError';
import { readAutomation } from '../lib/following';
import type { ServerConfiguration, ServerPreferences } from '../lib/serverTypes';
import { useLibraryStore } from '../store/useLibraryStore';
import type { Settings } from '../types/media';
import { saveServerSettings } from './db';

function snapshot(settings: Settings): ServerPreferences {
  const { prefs } = readAutomation(settings.automation);
  return {
    name: settings.server_name,
    discovery: settings.server_discovery,
    autoScan: settings.watch_folders,
    detectIntros: settings.intro_detection,
    skipIntro: settings.skip_intro_auto,
    askAfter: settings.still_watching_after,
    downloads: settings.remote_downloads,
    approvals: prefs.approvals,
    paused: prefs.paused,
    prepareNext: prefs.prepare,
  };
}

/** The Rust host has already required an owner PIN grant and decoded both
 * snapshots. Map only the named properties, never caller-supplied DB keys. */
export async function serverSettings(
  input: Record<string, unknown>,
  authorize: () => void,
  advertise: () => Promise<unknown>,
): Promise<ServerConfiguration> {
  const store = useLibraryStore.getState;
  if (input.settings) {
    const { serializeAutomation } = await import('./automation');
    const next = input.settings as ServerPreferences;
    const expected = input.expected as ServerPreferences;
    let announce = false;
    await serializeAutomation(async automation => {
      authorize();
      const current = store().settings;
      const settings = snapshot(current);
      for (const field of Object.keys(settings) as (keyof ServerPreferences)[]) {
        if (expected[field] !== settings[field]) throw new ApiError(409, 'Server settings changed. Reopen settings and try again.');
      }
      const patch: Parameters<typeof saveServerSettings>[0] = {};
      if (settings.name !== next.name) patch.server_name = next.name;
      if (settings.discovery !== next.discovery) patch.server_discovery = next.discovery;
      if (settings.autoScan !== next.autoScan) patch.watch_folders = next.autoScan;
      if (settings.detectIntros !== next.detectIntros) patch.intro_detection = next.detectIntros;
      if (settings.skipIntro !== next.skipIntro) patch.skip_intro_auto = next.skipIntro;
      if (settings.askAfter !== next.askAfter) patch.still_watching_after = next.askAfter;
      if (settings.downloads !== next.downloads) patch.remote_downloads = next.downloads;
      if (settings.approvals !== next.approvals || settings.paused !== next.paused || settings.prepareNext !== next.prepareNext) {
        Object.assign(automation.prefs, { approvals: next.approvals, paused: next.paused, prepare: next.prepareNext });
        for (const rule of automation.rules) rule.check = 0;
        patch.automation = JSON.stringify(automation);
      }
      if (!Object.keys(patch).length) return;
      await saveServerSettings(patch);
      useLibraryStore.setState(state => ({ settings: { ...state.settings, ...patch } }));
      if (patch.intro_detection) {
        void import('./enrich').then(({ startBackgroundAnalysis }) => {
          if (store().settings.intro_detection) return startBackgroundAnalysis();
        }).catch(e => console.warn('[analysis]', e));
      }
      announce = patch.server_name != null || patch.server_discovery != null;
    });
    if (announce && store().settings.remote_access) await advertise();
  }
  authorize();
  return { settings: snapshot(store().settings), locked: [] };
}
