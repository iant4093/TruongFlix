import { Check } from 'lucide-react';
import { QUALITY_LEVELS, levelLabel, type Quality } from '../../lib/quality';
import type { RemoteStream } from '../../remote/types';

export default function StreamQuality({ stream, deviceOnly, onDeviceOnly, preferredLevel, onPick }: {
  stream: Pick<RemoteStream, 'qualities' | 'quality' | 'remux'>;
  deviceOnly: boolean;
  onDeviceOnly: (on: boolean) => void;
  preferredLevel: Quality['level'];
  onPick: (choice: Quality) => void;
}) {
  return (
    <div className="space-y-1">
      <button type="button" role="switch" aria-checked={deviceOnly}
        className="flex w-full items-center justify-between gap-3 rounded px-3 py-2 text-sm hover:bg-white/10"
        onClick={() => onDeviceOnly(!deviceOnly)}>
        <span>Quality for this device only</span><span className="text-nf-secondary">{deviceOnly ? 'On' : 'Off'}</span>
      </button>
      {stream.qualities.map((o) => {
        const active = stream.quality.res === o.res;
        const detail =
          o.res === 'original' ? (o.asIs ? 'Plays the file as it is' : stream.remux === 'copy' ? 'Original video and audio' :
            stream.remux === 'audio' ? 'Original video with AAC audio' : 'Converted on the server at full resolution') : null;
        return (
          <div key={o.res} className={`flex items-center gap-2 rounded px-2.5 py-1.5 ${active ? 'bg-white/15' : ''}`}>
            <button type="button" aria-pressed={active} data-nav-autofocus={active ? '' : undefined}
              onClick={() => onPick({ res: o.res, level: active ? stream.quality.level : preferredLevel })}
              className={`flex min-w-0 flex-1 items-center gap-2 py-1 text-left text-sm ${active ? 'font-semibold text-white' : 'text-nf-secondary hover:text-white'}`}
            >
              <Check className={`h-4 w-4 shrink-0 ${active ? 'opacity-100' : 'opacity-0'}`} />
              <div className="min-w-0">
                <div>{o.label}</div>
                {detail && <div className="truncate text-[11px] font-normal text-nf-muted">{detail}</div>}
              </div>
            </button>
            {o.res !== 'original' && (
              <div className="flex shrink-0 gap-1" role="group" aria-label={`${o.label} bitrate`}>
                {QUALITY_LEVELS.map((level) => (
                  <button
                    key={level}
                    onClick={() => onPick({ res: o.res, level })}
                    aria-pressed={active && stream.quality.level === level}
                    className={`rounded px-2 py-1 text-xs font-medium ${
                      active && stream.quality.level === level ? 'bg-white text-black' : 'bg-white/10 text-nf-secondary hover:text-white'
                    }`}
                  >
                    {levelLabel(level)}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
