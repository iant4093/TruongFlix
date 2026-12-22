import { libraryMenu } from './library.ts';
import { pcMenu } from './pc.ts';
import { activityMenu } from './activity.ts';
import { queueMenu } from './queue.ts';
import { musicMenu } from './music.ts';
import { catalogMenu } from './catalog.ts';
import type { Page, Reply, TvApi } from './menu.ts';

/** Native clients send an intent. Its implementation always chooses the API route. */
export async function tvMenu(api: TvApi, input: unknown): Promise<Reply> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) api.fail('Choose an action');
  const target = input as Page;
  if (typeof target.view !== 'string') api.fail('Choose an action');
  if (target.view.startsWith('pc.')) return pcMenu(api, target);
  if (target.view.startsWith('library.')) return libraryMenu(api, target);
  if (target.view.startsWith('activity.')) return activityMenu(api, target);
  if (target.view.startsWith('queue.')) return queueMenu(api, target);
  if (target.view.startsWith('music.')) return musicMenu(api, target);
  if (target.view.startsWith('catalog.')) return catalogMenu(api, target);
  return api.fail('Unknown TV action', 404);
}

export function stringParams(values: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(values)
      .filter(([, v]) => v != null && v !== '')
      .map(([k, v]) => [k, String(v)])
  );
}
