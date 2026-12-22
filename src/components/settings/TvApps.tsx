import { useState } from 'react';
import { open as openExternal } from '@tauri-apps/plugin-shell';
import { Copy, Download, ExternalLink } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import Dropdown from '../common/Dropdown';
import DeviceQr from './DeviceQr';
import { Block, BTN, BTN_PRIMARY, Row } from './ui';

const platforms = [
  {
    value: 'android',
    label: 'Android TV / Google TV',
    file: 'TruongFlix-TV.apk',
    guide: 'https://developer.android.com/distribute/marketing-tools/alternative-distribution',
    install: 'Transfer the APK to the TV. Open it in a file manager, allow installs from that app and confirm.',
  },
  {
    value: 'fire',
    label: 'Fire TV · Fire OS',
    file: 'TruongFlix-TV.apk',
    guide: 'https://developer.amazon.com/docs/fire-tv/installing-and-running-your-app.html',
    install: 'Enable ADB debugging on the Fire TV. Connect from a computer with Android platform tools and approve the connection. Run',
    command: 'adb install -r TruongFlix-TV.apk',
  },
  {
    value: 'vega',
    label: 'Fire TV · Vega OS',
    file: 'TruongFlix-Vega.vpkg',
    guide: 'https://developer.amazon.com/docs/vega/2.0/developer-mode',
    install: 'Enable Developer Mode with an Amazon developer account. Connect the TV using the Vega SDK. On your computer, run',
    command: 'vega device install-app -p TruongFlix-Vega.vpkg',
  },
  {
    value: 'roku',
    label: 'Roku',
    file: 'TruongFlix-Roku.zip',
    guide: 'https://developer.roku.com/dev/docs/developer-setup',
    install: 'Enroll as a Roku developer and enable developer mode. Open the TV’s IP address in a browser, sign in as rokudev and upload the ZIP. This replaces any other sideloaded channel.',
  },
];

const options = [{ value: '', label: 'Choose a TV' }, ...platforms];

export default function TvApps() {
  const [platform, setPlatform] = useState('');
  const toast = useLibraryStore(s => s.toast);
  const tv = platforms.find(entry => entry.value === platform);
  const url = tv ? 'https://github.com/iant4093/TruongFlix/releases/latest/download/' + tv.file : '';
  const open = (address: string) => void openExternal(address).catch(() => toast('Couldn’t open the link', 'error'));
  return (
    <>
      <Row label="Install TV apps" description="Android TV, Google TV, Fire TV and Roku.">
        <Dropdown ariaLabel="TV platform" align="right" value={platform} options={options} onChange={setPlatform} />
      </Row>
      {tv && (
        <Block className="flex flex-wrap items-start gap-5">
          <figure>
            <DeviceQr text={url} download />
            <figcaption className="mt-2 text-center text-xs text-nf-muted">Scan to download</figcaption>
          </figure>
          <div className="min-w-0 flex-1 basis-64 space-y-3">
            <div className="flex flex-wrap gap-2">
              <button type="button" className={BTN_PRIMARY} onClick={() => open(url)}>
                <Download className="h-4 w-4" /> Download {tv.file.split('.').pop()?.toUpperCase()}
              </button>
              <button type="button" className={BTN} onClick={() => void navigator.clipboard.writeText(url)
                .then(() => toast('Link copied', 'success')).catch(() => toast('Couldn’t copy the link', 'error'))}>
                <Copy className="h-4 w-4" /> Copy link
              </button>
            </div>
            <div className="selectable text-sm leading-relaxed text-nf-secondary">
              {tv.install}
              {tv.command && <code className="mt-1 block break-words text-xs text-white">{tv.command}</code>}
            </div>
            <p className="text-xs leading-relaxed text-nf-muted">
              Turn on Browser access above. Open TruongFlix on the TV and enter the server address and access code.
              {' '}{tv.file.endsWith('.apk') ? 'Confirm updates on the TV’s server screen.' : 'Repeat these steps when the TV reports an update.'}
            </p>
            <button type="button" className={BTN} onClick={() => open(tv.guide)}>
              <ExternalLink className="h-4 w-4" /> Setup guide
            </button>
          </div>
        </Block>
      )}
    </>
  );
}
