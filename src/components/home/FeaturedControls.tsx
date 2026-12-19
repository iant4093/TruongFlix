import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';

export default function FeaturedControls({ item, rotating, onRotate, move, position, count }: {
  item: 'game' | 'title';
  rotating: boolean;
  onRotate: (value: boolean) => void;
  move: (step: number) => void;
  position: number;
  count: number;
}) {
  if (count < 2) return null;
  return (
    <div className="relative z-10 flex items-center gap-1" role="group" aria-label={`Featured ${item} controls`}>
      <button className="nf-trailer-button" aria-label={`${rotating ? 'Pause' : 'Resume'} ${item} rotation`} onClick={() => onRotate(!rotating)}>
        {rotating ? <Pause size={16} /> : <Play size={16} />}
      </button>
      <button className="nf-trailer-button" aria-label={`Previous featured ${item}`} onClick={() => move(-1)}><ChevronLeft size={16} /></button>
      <span className="w-10 text-center text-xs font-medium tabular-nums text-white/85">{position + 1} / {count}</span>
      <button className="nf-trailer-button" aria-label={`Next featured ${item}`} onClick={() => move(1)}><ChevronRight size={16} /></button>
    </div>
  );
}
