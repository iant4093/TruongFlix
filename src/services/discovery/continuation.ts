import { continueHome, pageRanker } from './category';
import type { RankInput, Shelf } from './rank';
export type { HomeBatch } from './discoverySources';

export function homeContinuation(input: RankInput, initial: Shelf[], valid: () => boolean, ranker = pageRanker(input)) {
  return continueHome(input, initial, valid, ranker);
}
