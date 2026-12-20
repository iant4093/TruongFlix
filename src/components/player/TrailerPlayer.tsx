import type { SearchResult } from '../../services/tmdb';
import { resolveTrailer } from '../../services/trailers';
import TrailerView from './TrailerView';

export default function TrailerPlayer(props: { item: SearchResult; onClose: () => void }) {
  return <TrailerView {...props} resolveTrailer={resolveTrailer} />;
}
