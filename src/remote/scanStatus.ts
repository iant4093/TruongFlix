import type { ServerStatus } from '../lib/serverTypes';

export function scanWarning(status: Pick<ServerStatus, 'scanWarnings'>) {
  const count = status.scanWarnings ?? 0;
  if (!count) return '';
  return count === 1 ? '1 media path unavailable' : `${count} media paths unavailable`;
}
