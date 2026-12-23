import { afterEach, expect, it, vi } from 'vitest';
import { createPlayers, type PlayerList, type PlayerSent, type PlayerSync } from '../src/lib/players';

const state = { type: 'movie', id: 8, title: 'Moon', time: 12, duration: 90, paused: false };
const play = { action: 'play', type: 'episode', mediaId: 8 };
const receiver = 'private receiver session';
const sender = 'private sender session';
function setup() {
  const host = createPlayers();
  const call = (session: string, path: string, body = {}, profile = 1) =>
    host.route(session, 'Browser', profile, '/players/' + path, body);
  const sync = (body = {}, profile = 1) => call(receiver, 'sync', { receive: true, ...body }, profile) as PlayerSync;
  const list = (profile = 1) => (call(sender, 'list', {}, profile) as PlayerList).players;
  const send = (request: object) => (call(sender, 'send', { id, ...request }) as PlayerSent).command;
  const result = (command: string) => call(sender, 'result', { command });
  sync({ name: '  Den\nTV ', state: { ...state, file: '/private', token: 'token' }, id: 'untrusted' });
  const [{ id }] = list();
  return { host, call, sync, list, id, send, result };
}
afterEach(() => vi.restoreAllMocks());

it('isolates players and results by profile and session and sends only a typed command', () => {
  const { call, sync, list, id, send, result } = setup();
  expect(id).not.toBe('untrusted');
  expect(list()).toEqual([{ id, name: 'Den TV', state }]);
  expect(call(receiver, 'list')).toEqual({ players: [] });
  expect(call('guest', 'list', {}, 2)).toEqual({ players: [] });
  expect(() => call('guest', 'send', { id, ...play }, 2)).toThrow(/available/);
  expect(() => call(receiver, 'send', { id, ...play })).toThrow(/available/);
  const command = send({ ...play, url: 'https://example.org/', token: 'secret' });
  expect(() => call('another', 'result', { command })).toThrow(/not found/);
  expect(() => send(play)).toThrow(/another command/);
  const issued = { command: { ...play, id: command } };
  expect(sync({ state })).toEqual(issued);
  expect(sync({ ack: command, state })).toEqual(issued);
  expect(result(command)).toEqual({ status: 'pending' });
  const episode = { ...state, type: 'episode' };
  expect(sync({ ack: command, state: { ...episode, paused: true } })).toEqual(issued);
  expect(sync({ ack: command, state: episode })).toEqual({});
  expect(result(command)).toEqual({ status: 'ok' });
  sync({ ack: command, failed: true, state: episode });
  expect(result(command)).toEqual({ status: 'ok' });
});

it('targets the current title, rejects invalid positions, and expires controls on title changes', () => {
  const { sync, send, result } = setup();
  for (const request of [
    { action: 'seek' },
    { action: 'seek', position: NaN },
    { action: 'seek', position: 91 },
    { ...play, position: -1 },
    { ...play, mediaId: 2.5 },
    { ...play, type: 'url' },
    { action: 'open' },
  ])
    expect(() => send(request)).toThrow(/Invalid/);
  expect(() => sync({ state: { ...state, duration: Infinity } })).toThrow(/Invalid/);
  expect(() => send({ action: 'stop', type: 'episode', mediaId: 8 })).toThrow(/changed/);
  const seek = send({ action: 'seek', position: 42 });
  expect(sync({ state }).command).toEqual({ id: seek, action: 'seek', type: 'movie', mediaId: 8, position: 42 });
  expect(sync({ state: { ...state, id: 55 }, ack: seek })).toEqual({});
  expect(result(seek)).toEqual({ status: 'expired' });
  const pause = send({ action: 'pause' });
  expect(sync({ state })).toEqual({});
  expect(result(pause)).toEqual({ status: 'expired' });
  const stop = send({ action: 'stop' });
  expect(sync({ state }).command?.action).toBe('stop');
  sync({ ack: stop });
  expect(result(stop)).toEqual({ status: 'ok' });
  expect(() => send({ action: 'resume' })).toThrow(/changed/);
  const failed = send({ ...play, position: 3 });
  expect(sync().command?.position).toBe(3);
  sync({ ack: failed, failed: true });
  expect(result(failed)).toEqual({ status: 'failed' });
});

it('drops opt-outs, old profiles and stale commands even when a receiver keeps polling', () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { host, list, sync, send, id, result } = setup();
  const command = send(play);
  now += 15000;
  sync({ state });
  now += 5001;
  expect(sync({ state })).toEqual({});
  expect(result(command)).toEqual({ status: 'expired' });
  const second = send(play);
  sync({ receive: false });
  expect(list()).toEqual([]);
  expect(result(second)).toEqual({ status: 'expired' });
  sync();
  expect(list()[0].id).not.toBe(id);
  sync({}, 2);
  expect(list()).toEqual([]);
  expect(list(2)).toHaveLength(1);
  host.dropProfile(2);
  expect(list(2)).toEqual([]);
  sync();
  now += 20001;
  expect(list()).toEqual([]);
});

it('forgets revoked senders and rate-limits a single device independently', () => {
  const { host, sync, send, result, call } = setup();
  const command = send(play);
  host.drop(sender);
  expect(sync({ state })).toEqual({});
  expect(() => result(command)).toThrow(/not found/);
  for (let n = 0; n < 180; n++) call('busy', 'list');
  expect(() => call('busy', 'list')).toThrow(/Too many/);
  expect(sync()).toEqual({});
});
