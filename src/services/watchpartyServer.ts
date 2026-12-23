import { ApiError } from '../lib/apiError';
import type { TogetherMember, TogetherRoomSummary, TogetherState, TogetherTitle } from '../remote/together';
import type { TogetherTransport } from '../remote/togetherClient';
import { serverTool } from './serverTools';
import type { ServerVideo } from './serverVideo';

type Fields = Record<string, unknown>;
const record = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= 2048;
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const code = (v: unknown): v is string => typeof v === 'string' && /^[A-Z0-9]{6}$/.test(v);
const title = (v: unknown): v is TogetherTitle =>
  record(v) && (v.type === 'movie' || v.type === 'episode') && count(v.id) && v.id > 0;

function member(v: unknown): v is TogetherMember {
  return record(v) && text(v.id) && !!v.id && text(v.name) && text(v.device) &&
    (v.kind === 'browser' || v.kind === 'desktop') &&
    typeof v.you === 'boolean' && typeof v.host === 'boolean' && typeof v.buffering === 'boolean';
}

const events = new Set(['join', 'leave', 'play', 'pause', 'seek', 'rate', 'title', 'wait', 'buffering']);
function snapshot(v: unknown): v is TogetherState {
  if (!record(v) || !code(v.code) || !text(v.label) || !title(v.title) || !count(v.seq) || !count(v.serverTime) ||
    (v.membership !== undefined && (!count(v.membership) || !v.membership)) ||
    typeof v.playing !== 'boolean' || typeof v.held !== 'boolean' || typeof v.waitForAll !== 'boolean' ||
    typeof v.position !== 'number' || !(v.position >= 0 && v.position <= Number.MAX_SAFE_INTEGER) ||
    typeof v.rate !== 'number' || !(v.rate >= 0.25 && v.rate <= 4)) return false;
  const { members, seq } = v;
  return Array.isArray(members) && members.length <= 10 && members.every(member) &&
    members.filter(m => m.you).length === 1 && members.filter(m => m.host).length === 1 &&
    Array.isArray(v.events) && v.events.length <= 40 && v.events.every(e =>
      record(e) && count(e.seq) && e.seq <= seq && count(e.at) && text(e.member) && text(e.text) &&
      text(e.kind) && events.has(e.kind));
}

function valid(ok: unknown): asserts ok {
  // End an invalid room instead of retrying an unsafe seek or title every poll.
  if (!ok) throw new ApiError(403, 'The server returned an invalid watch party.');
}

/** No local profile IDs, library paths or server credentials enter these calls. */
export function serverParty(movie: ServerVideo) {
  const call = (path: string, body: Fields) => serverTool<unknown>(movie, 'party', { path, body });
  async function state(path: string, body: Fields) {
    const result = await call(path, body);
    valid(snapshot(result) && (body.code === undefined || result.code === body.code) &&
      (body.membership === undefined || result.membership === body.membership) &&
      (path !== '/together/create' || (result.title.id === body.id && result.title.type === body.type)));
    return result;
  }
  const together: TogetherTransport = {
    poll: (code, report) => state('/together/poll', { code, ...report }),
    act: (code, action, { title, ...value }, since, membership) =>
      state('/together/report', { code, action, since, membership, ...value, ...title }),
    leave: (code, membership) => call('/together/leave', { code, membership }),
  };
  return {
    together,
    async rooms(): Promise<TogetherRoomSummary[]> {
      const list = await call('/together/rooms', {});
      valid(Array.isArray(list) && list.length <= 16 && list.every(item => record(item) && code(item.code) &&
        text(item.label) && title(item.title) && Array.isArray(item.members) &&
        item.members.length <= 10 && item.members.every(text)));
      return list;
    },
    createRoom: (title: TogetherTitle, position: number, playing: boolean, rate: number) =>
      state('/together/create', { ...title, position, playing, rate }),
    joinRoom: (code: string) => state('/together/join', { code }),
  };
}
