import { ApiError } from './apiError.ts';

export interface PlayerState {
  type: 'movie' | 'episode';
  id: number;
  title: string;
  time: number;
  duration: number;
  paused: boolean;
}
export interface Player {
  id: string;
  name: string;
  state?: PlayerState;
}
export type PlayerAction = 'play' | 'pause' | 'resume' | 'stop' | 'seek';
export interface PlayerCommand {
  id: string;
  action: PlayerAction;
  type?: PlayerState['type'];
  mediaId?: number;
  position?: number;
}
export type PlayerSync = { command?: PlayerCommand };
export type PlayerList = { players: Player[] };
export type PlayerSent = { command: string };
export type PlayerResult = { status: 'pending' | 'ok' | 'failed' | 'expired' };

type Ticket = {
  command: PlayerCommand;
  from: string;
  to: string;
  profile: number;
  before?: string;
  delivered: boolean;
  status: PlayerResult['status'];
  until: number;
};
type Receiver = Player & { profile: number; seen: number; pending?: Ticket };

const lifetime = 20000;
const identity = (s?: PlayerState) => s && s.type + ':' + s.id;
const seconds = (t: unknown): t is number => typeof t === 'number' && Number.isFinite(t) && t >= 0 && t <= 7 * 86400;
const mediaId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const label = (text: string, max: number) =>
  Array.from(text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim())
    .slice(0, max)
    .join('');
function check(value: unknown): asserts value {
  if (!value) throw new ApiError(400, 'Invalid player request.');
}
function stateOf(value: unknown): PlayerState | undefined {
  if (value == null) return;
  check(typeof value === 'object' && !Array.isArray(value));
  const { type, id, title, time, duration, paused } = value as Partial<PlayerState>;
  check((type === 'movie' || type === 'episode') && mediaId(id) && typeof title === 'string');
  check(seconds(time) && seconds(duration) && typeof paused === 'boolean');
  return { type, id, title: label(title, 240), time: duration ? Math.min(time, duration) : time, duration, paused };
}

// All state is local to this server. A player ID is a temporary address, never
// an authorization grant. The receiving device still opens media as itself.
export function createPlayers() {
  const receivers = new Map<string, Receiver>();
  const tickets = new Map<string, Ticket>();
  const limits = new Map<string, { requests: number; sends: number; until: number }>();

  function finish(ticket: Ticket, status: PlayerResult['status']) {
    ticket.status = status;
    ticket.until = Date.now() + 60000;
    const receiver = receivers.get(ticket.to);
    if (receiver?.pending === ticket) delete receiver.pending;
  }
  function disable(session: string) {
    const pending = receivers.get(session)?.pending;
    if (pending) finish(pending, 'expired');
    receivers.delete(session);
  }
  function drop(session: string) {
    disable(session);
    limits.delete(session);
    for (const [id, ticket] of tickets) {
      if (ticket.from !== session) continue;
      finish(ticket, 'expired');
      tickets.delete(id);
    }
  }
  function dropProfile(profile: number) {
    for (const [session, receiver] of receivers) if (receiver.profile === profile) disable(session);
    for (const [id, ticket] of tickets) if (ticket.profile === profile) tickets.delete(id);
  }

  function route(session: string, device: string, profile: number, path: string, body: Record<string, unknown>) {
    check(session && mediaId(profile) && body && typeof body === 'object' && !Array.isArray(body));
    const now = Date.now();
    for (const [key, receiver] of receivers) {
      if (receiver.seen + lifetime <= now || (key === session && receiver.profile !== profile)) disable(key);
    }
    for (const [id, ticket] of tickets) {
      if (ticket.from === session && ticket.profile !== profile) {
        finish(ticket, 'expired');
        tickets.delete(id);
      } else if (ticket.until <= now) {
        if (ticket.status === 'pending') finish(ticket, 'expired');
        else tickets.delete(id);
      }
    }
    for (const [key, limit] of limits) if (limit.until <= now) limits.delete(key);
    const gate = limits.get(session) ?? { requests: 0, sends: 0, until: now + 60000 };
    if (
      (!limits.has(session) && limits.size >= 128) ||
      ++gate.requests > 180 ||
      (path === '/players/send' && ++gate.sends > 30)
    )
      throw new ApiError(429, 'Too many player requests. Try again shortly.');
    limits.set(session, gate);

    if (path === '/players/sync') {
      check(typeof body.receive === 'boolean');
      if (!body.receive) {
        disable(session);
        return {};
      }
      check(body.name == null || typeof body.name === 'string');
      check(body.ack == null || typeof body.ack === 'string');
      check(body.failed == null || typeof body.failed === 'boolean');
      const state = stateOf(body.state);
      if (!receivers.has(session) && receivers.size >= 128) throw new ApiError(429, 'Too many connected players.');
      const name = label(body.name ?? '', 64) || label(device, 64) || 'Player';
      const receiver: Receiver = receivers.get(session) ?? { id: crypto.randomUUID(), name, profile, seen: now };
      Object.assign(receiver, { seen: now, state, name });
      receivers.set(session, receiver);
      const ticket = receiver.pending;
      if (!ticket) return {};
      const cmd = ticket.command;
      const requested = state && state.type === cmd.type && state.id === cmd.mediaId;
      const ack = ticket.delivered && body.ack === cmd.id;
      if (ack && body.failed) finish(ticket, 'failed');
      else if (ack && (cmd.action === 'stop' ? !state : requested && (cmd.action !== 'play' || !state.paused)))
        finish(ticket, 'ok');
      else if (
        identity(state) !== ticket.before &&
        !(ticket.delivered && ((cmd.action === 'play' && (!state || requested)) || (cmd.action === 'stop' && !state)))
      )
        finish(ticket, 'expired');
      if (!receiver.pending) return {};
      ticket.delivered = true;
      return { command: { ...cmd } };
    }
    if (path === '/players/list') {
      const players: Player[] = [];
      for (const [key, row] of receivers) {
        if (key === session || row.profile !== profile) continue;
        players.push({ id: row.id, name: row.name, ...(row.state && { state: { ...row.state } }) });
      }
      return { players };
    }
    if (path === '/players/result') {
      check(typeof body.command === 'string' && body.command);
      const ticket = tickets.get(body.command);
      if (!ticket || ticket.from !== session || ticket.profile !== profile)
        throw new ApiError(404, 'Command not found.');
      return { status: ticket.status };
    }
    if (path !== '/players/send') throw new ApiError(404, 'Unknown player action.');
    const { id, action, type, position } = body;
    check(typeof id === 'string' && id);
    check(action === 'play' || action === 'pause' || action === 'resume' || action === 'seek' || action === 'stop');
    const found = [...receivers].find(([key, row]) => key !== session && row.profile === profile && row.id === id);
    if (!found) throw new ApiError(404, 'Player is no longer available.');
    const [to, receiver] = found;
    if (receiver.pending) throw new ApiError(409, 'The player is finishing another command.');
    const command: PlayerCommand = { id: crypto.randomUUID(), action };
    if (action === 'play') {
      check((type === 'movie' || type === 'episode') && mediaId(body.mediaId));
      command.type = type;
      command.mediaId = body.mediaId;
      if (position != null) {
        check(seconds(position));
        command.position = position;
      }
    } else {
      const state = receiver.state;
      if (!state || (type != null && type !== state.type) || (body.mediaId != null && body.mediaId !== state.id))
        throw new ApiError(409, 'Playback changed. Choose the player again.');
      command.type = state.type;
      command.mediaId = state.id;
      if (action === 'seek') {
        check(seconds(position) && (!state.duration || position <= state.duration));
        command.position = position;
      }
    }
    if (tickets.size >= 512) {
      const oldest = [...tickets].find(([, t]) => t.status !== 'pending');
      if (!oldest) throw new ApiError(429, 'Too many pending commands.');
      tickets.delete(oldest[0]);
    }
    receiver.pending = {
      command,
      from: session,
      to,
      profile,
      before: identity(receiver.state),
      delivered: false,
      status: 'pending',
      until: now + lifetime,
    };
    tickets.set(command.id, receiver.pending);
    return { command: command.id };
  }
  return { route, drop, dropProfile, disable };
}
