import { rank, rankCategory, rankMore, type Pool, type RankInput } from './rank';

type CategoryJob = { key: string | string[]; pools: Pool[]; profile?: Omit<RankInput, 'pools'> };
let profile: CategoryJob['profile'];

self.onmessage = (event: MessageEvent<RankInput | CategoryJob>) => {
  const job = event.data;
  if ('key' in job) {
    if (job.profile) profile = job.profile;
    if (!profile) throw new Error('Missing discovery profile');
    const input = { ...profile, pools: job.pools };
    self.postMessage(Array.isArray(job.key) ? rankMore(input, job.key) : rankCategory(input, job.key));
  } else {
    self.postMessage(rank(job));
  }
};
