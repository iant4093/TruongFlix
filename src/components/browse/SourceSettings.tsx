import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { cancelSourceBrowser, validateSourceUrl } from '../../services/browse';
import { errorMessage } from '../../lib/errors';
import Modal from '../live/LiveDialog';

export default function SourceSettings({ onClose }: { onClose: () => void }) {
  const source = useLibraryStore((s) => s.settings.browse_source_url);
  const [url, setUrl] = useState(source);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const save = async () => {
    try {
      setSaving(true); setError('');
      const origin = url.trim() ? validateSourceUrl(url) : '';
      await useLibraryStore.getState().updateSettings({ browse_source_url: origin });
      cancelSourceBrowser(); onClose();
    } catch (e) { setError(errorMessage(e)); }
    finally { setSaving(false); }
  };
  return <Modal title={source ? 'Source settings' : 'Connect a source'} onClose={onClose}>
    <p className="mb-5 text-sm leading-relaxed text-white/60">Enter the HTTPS address of your supported torrent site. TruongFlix uses it to find copies when you play or download. Library playback works without a source.</p>
    <label className="mb-2 block text-sm" htmlFor="source-address">Website address</label>
    <input id="source-address" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://your-source.example" className="w-full rounded border border-white/20 bg-black/50 px-4 py-3 text-sm outline-none focus:border-white/60" />
    <p className="mt-4 flex items-center gap-2 text-xs text-white/55"><ShieldCheck className="h-4 w-4 shrink-0" />Only access content you have permission to use. Torrent peers can see your IP address. Play uses temporary storage and Download saves files to your library.</p>
    {error && <p role="alert" className="mt-4 text-sm text-red-300">{error}</p>}
    <div className="mt-7 flex justify-end gap-3"><button className="nf-btn-ghost" onClick={onClose}>Cancel</button><button className="nf-btn-red" disabled={saving || (!source && !url.trim())} onClick={() => void save()}>{saving ? 'Saving…' : source ? 'Save source' : 'Connect source'}</button></div>
  </Modal>;
}
