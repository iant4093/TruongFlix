import { rank, type RankInput } from './rank';

self.onmessage = (event: MessageEvent<RankInput>) => {
  self.postMessage(rank(event.data));
};
