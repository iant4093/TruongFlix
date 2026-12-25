import { parseLocalDate } from '../../services/airdates';
import type { CatalogDetail, CatalogSeason } from '../../types/browse';

export const seasonName = (season: number) => season === 0 ? 'Specials' : 'Season ' + season;

export function catalogSeasons(seasons: CatalogDetail['seasons'] = [], selected?: number) {
  const options = seasons.map(s => ({
    value: s.number,
    label: s.name || 'Season ' + s.number,
    hint: selected == null ? undefined : s.count + ' episodes',
  }));
  // A saved episode can refer to specials or a season absent from TMDB.
  if (selected != null && !options.some(s => s.value === selected)) {
    options.unshift({ value: selected, label: seasonName(selected), hint: '' });
  }
  return options;
}

/** Compact clients share the same release hint and leave room for the action buttons. */
export function CatalogEpisodeText({ episode, facts }: {
  episode: CatalogSeason['episodes'][number]; facts?: string;
}) {
  const compact = facts == null;
  const date = compact && episode.air_date ? parseLocalDate(episode.air_date) : null;
  const hint = compact ? [
    date && Number.isFinite(date.getTime()) && date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
    episode.runtime && episode.runtime + ' min',
  ].filter(Boolean).join(' · ') : '';
  return <span className="min-w-0 flex-1">
    <span className={compact ? 'font-semibold' : 'block font-semibold'}>{episode.episode_number}. {episode.title}</span>
    {compact ? hint && <span className="ml-2 text-xs text-white/60">{hint}</span> :
      <span className="mt-1 block text-xs text-nf-secondary">{facts}</span>}
    {episode.overview && <span className={compact ? 'mt-1 line-clamp-2 text-xs text-white/60' :
      'mt-2 line-clamp-2 text-sm leading-relaxed text-white/65'}>{episode.overview}</span>}
  </span>;
}
