import { rank, rankCategory, type Pool, type RankInput } from './rank';

type CategoryJob = { key: string; pools: Pool[]; profile?: Omit<RankInput, 'pools'> };
let profile: CategoryJob['profile'];

self.onmessage = (event: MessageEvent<RankInput | CategoryJob>) => {
  const job = event.data;
  if ('key' in job) {
    if (job.profile) profile = job.profile;
    if (!profile) throw new Error('Missing discovery profile');
    self.postMessage(rankCategory({ ...profile, pools: job.pools }, job.key));
  } else {
    self.postMessage(rank(job));
  }
};
