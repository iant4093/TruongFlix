import { ApiError } from '../lib/apiError';
import { remoteMedia } from './libraryClient';
import type { TogetherTitle } from './together';
import type { RemotePlayable } from './types';

function check(valid: unknown): asserts valid {
  if (!valid) throw new ApiError(400, 'Invalid watch party request.');
}

function fields(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function position(value: unknown): number {
  check(typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER);
  return value;
}

/** Only the new server title can cross the player boundary. The viewer obtains
 * its own stream grant for this profile, including after a room changes title. */
export function partyTarget(input: unknown): RemotePlayable {
  const { type, id, label, resume } = fields(input);
  check(type === 'movie' || type === 'episode');
  check(typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
  check(typeof label === 'string' && label.length <= 2048);
  return { type, id, label, resume: position(resume) };
}

/** The signed-in viewer owns the credentials. Rebuild each operation from its
 * allowed fields and pin create/title actions to the actual playing file. */
export async function desktopParty(
  auth: { profile: number; key?: string },
  target: TogetherTitle,
  input: unknown,
): Promise<unknown> {
  const { path, body } = fields(input);
  const party = remoteMedia(() => auth);
  const title = { type: target.type, id: target.id };
  if (path === '/together/rooms') return party.rooms();
  const data = fields(body);
  if (path === '/together/create') {
    check(typeof data.playing === 'boolean');
    return party.createRoom(title, position(data.position), data.playing, position(data.rate));
  }
  const { code, membership, action, since } = data;
  check(typeof code === 'string' && /^[A-Z0-9]{6}$/.test(code));
  if (path === '/together/join') return party.joinRoom(code);
  check(membership === undefined || (typeof membership === 'number' && Number.isSafeInteger(membership) && membership > 0));
  if (path === '/together/leave') return party.together.leave(code, membership);
  check(typeof since === 'number' && Number.isSafeInteger(since) && since >= 0);
  if (path === '/together/poll') {
    check(typeof data.buffering === 'boolean');
    return party.together.poll(code, { since, membership, buffering: data.buffering });
  }
  check(path === '/together/report');
  switch (action) {
    case 'title':
      return party.together.act(code, action, { title, position: position(data.position) }, since, membership);
    case 'play':
    case 'pause':
    case 'seek':
      return party.together.act(code, action, { position: position(data.position) }, since, membership);
    case 'wait':
      check(typeof data.on === 'boolean');
      return party.together.act(code, action, { on: data.on }, since, membership);
    case 'rate':
      return party.together.act(code, action, { rate: position(data.rate) }, since, membership);
    default:
      throw new ApiError(400, 'Invalid watch party action.');
  }
}
