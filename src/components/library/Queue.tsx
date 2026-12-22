import { X } from 'lucide-react';
import { useVideoQueue, replaceQueue, id } from '../../lib/videoQueue';
import Order from './Order';

export function QueueContents({ details }: { details?: Record<string, string> }) {
  const { owner, tracks, conflict } = useVideoQueue();
  const byId = new Map(tracks.map((t) => [id(t), t]));
  return (
    <div className="text-left text-sm">
      {details && (
        <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-b border-white/10 pb-4">
          {Object.entries(details)
            .filter(([, v]) => v)
            .map(([name, value]) => (
              <div key={name} className="contents">
                <dt className="text-white/55">{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
        </dl>
      )}
      <div className="flex items-center justify-between">
        <h4 className="font-semibold">Up next · {tracks.length}</h4>
        {!!tracks.length && (
          <button className="rounded p-2 text-white/70 hover:bg-white/10" onClick={() => replaceQueue(owner!, [])}>
            Clear queue
          </button>
        )}
      </div>
      {conflict && (
        <p role="status" className="py-2 text-white/70">
          The queue changed on another device. Check the new order and try your change again.
        </p>
      )}
      {!tracks.length && (
        <p className="py-3 text-white/60">Choose Play next or Add to queue from a title or episode menu.</p>
      )}
      <Order
        ids={[...byId.keys()]}
        change={(keys) =>
          replaceQueue(
            owner!,
            keys.map((k) => byId.get(k)!)
          )
        }
        render={(key) => (
          <div className="flex items-center gap-1">
            <span className="line-clamp-2 flex-1">{byId.get(key)!.label}</span>
            <button
              className="grid size-10 shrink-0 place-items-center rounded-full hover:bg-white/10"
              aria-label={'Remove ' + byId.get(key)!.label}
              onClick={() =>
                replaceQueue(
                  owner!,
                  tracks.filter((t) => id(t) !== key)
                )
              }
            >
              <X size={16} />
            </button>
          </div>
        )}
      />
    </div>
  );
}
