import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HARD_DRIFT_S, MAX_NUDGE, syncDecision, type TogetherState, type TogetherTitle } from '../src/remote/together';
import { TogetherClient, type TogetherPlayer, type TogetherTransport } from '../src/remote/togetherClient';

let now = 1_000_000;
const clock = () => now;

beforeEach(() => {
  now = 1_000_000;
});

describe('drift decisions', () => {
  const room = { position: 100, playing: true, rate: 1 };

  it('seeks when more than 1.5 s off', () => {
    expect(syncDecision({ position: 100 + HARD_DRIFT_S + 0.1, playing: true }, room)).toMatchObject({ seek: 100, rate: 1 });
    expect(syncDecision({ position: 97, playing: true }, room).seek).toBe(100);
  });

  it('nudges the speed silently for small drift and leaves tiny drift alone', () => {
    const ahead = syncDecision({ position: 101, playing: true }, room);
    expect(ahead.seek).toBeUndefined();
    expect(ahead.rate).toBeLessThan(1);
    expect(ahead.rate).toBeGreaterThanOrEqual(1 - MAX_NUDGE);
    const behind = syncDecision({ position: 99.4, playing: true }, { ...room, rate: 2 });
    expect(behind.rate).toBeGreaterThan(2);
    expect(syncDecision({ position: 100.1, playing: true }, room)).toEqual({ rate: 1, drift: expect.closeTo(0.1) });
  });

  it('follows play / pause and lines up exactly while paused', () => {
    expect(syncDecision({ position: 100, playing: true }, { ...room, playing: false })).toMatchObject({ play: false });
    expect(syncDecision({ position: 100.8, playing: false }, { ...room, playing: false }).seek).toBe(100);
    expect(syncDecision({ position: 100, playing: false }, room)).toMatchObject({ play: true });
  });
});

describe('participant sync loop', () => {
  function setup(initial: Partial<{ position: number; playing: boolean; buffering: boolean; title: TogetherTitle }> = {}) {
    const local = { position: 0, playing: false, buffering: false, seeking: false, rate: 1, title: { type: 'movie', id: 2 } as TogetherTitle, ...initial };
    const calls: string[] = [];
    const player: TogetherPlayer = {
      title: () => local.title,
      position: () => local.position,
      playing: () => local.playing,
      buffering: () => local.buffering,
      seeking: () => local.seeking,
      rate: () => local.rate,
      play: () => {
        calls.push('play');
        local.playing = true;
      },
      pause: () => {
        calls.push('pause');
        local.playing = false;
      },
      seek: (t) => {
        calls.push(`seek ${t}`);
        local.position = t;
      },
      setRate: (r) => {
        calls.push(`rate ${r.toFixed(3)}`);
        local.rate = r;
      },
      switchTitle: (t, pos) => calls.push(`switch ${t.type}:${t.id}@${pos}`),
    };
    // Script transport replies. The actual membership, permissions and room clock
    // are exercised against the Rust service in server/src/rooms/tests.rs.
    let snapshot: TogetherState = {
      code: 'PARTY2', membership: 11, title: local.title, label: 'Family film', playing: false,
      held: false, position: 0, rate: 1, serverTime: now, waitForAll: true, events: [], seq: 0,
      members: [{ id: 'desktop', name: 'Mai', device: 'PC app', kind: 'desktop', you: true, host: false, buffering: false }],
    };
    function reply(changes: Partial<TogetherState>) {
      snapshot = { ...snapshot, events: [], serverTime: now, seq: snapshot.seq + 1, ...changes };
      return snapshot;
    }
    const poll = vi.fn<TogetherTransport['poll']>(async () => snapshot);
    const act = vi.fn<TogetherTransport['act']>(async () => snapshot);
    const transport: TogetherTransport = { poll, act, leave: vi.fn(async () => {}) };
    const events: string[] = [];
    const ended: (string | null)[] = [];
    const client = new TogetherClient(transport, player, { onState: () => {}, onEvent: (e) => events.push(e.text), onEnded: (r) => ended.push(r) }, clock, () => null);
    function start(initial: Partial<TogetherState> = {}) {
      client.start(reply(initial));
      return snapshot;
    }
    return { local, calls, transport, client, events, ended, start, reply, poll, act };
  }

  it('follows the room and reports only the user’s own changes', async () => {
    const t = setup();
    const room = t.start({ position: 50, playing: true, held: true });
    // Held for us while we load: pause at the room's position.
    expect(t.calls).toEqual(['seek 50']);
    t.calls.length = 0;
    now += 4000; // past the settle window after joining
    t.reply({ held: false });
    await t.client.tick();
    expect(t.calls).toEqual(['play']);
    // Our own play echoes back from the player: not reported.
    t.client.localPlaying(true);
    expect(t.transport.act).not.toHaveBeenCalled();

    // Ian pauses: we follow and get a toast.
    now += 2500;
    t.local.position = 52.5;
    t.reply({ playing: false, position: 52.5, events: [
      { seq: 3, kind: 'pause', member: 'phone', text: 'Ian paused', at: now },
    ] });
    t.calls.length = 0;
    await t.client.tick();
    expect(t.calls).toEqual(['pause']);
    expect(t.events).toContain('Ian paused');

    // The user here resumes and seeks: both become room events.
    now += 3000;
    t.local.playing = true;
    t.reply({ playing: true });
    t.client.localPlaying(true);
    expect(t.transport.act).toHaveBeenLastCalledWith(room.code, 'play', { position: 52.5 }, expect.any(Number), expect.any(Number));
    await Promise.resolve();
    t.local.position = 300;
    t.reply({ position: 300 });
    t.client.localSeek();
    expect(t.transport.act).toHaveBeenLastCalledWith(room.code, 'seek', { position: 300 }, expect.any(Number), expect.any(Number));
  });

  it('does not rewind a local seek when an older room poll arrives before seeked', async () => {
    const t = setup();
    const room = t.start();
    t.local.position = 95;
    t.local.buffering = t.local.seeking = true;
    await t.client.tick();
    expect(t.calls).toEqual([]);
    expect(t.local.position).toBe(95);
    t.local.buffering = t.local.seeking = false;
    t.reply({ position: 95 });
    t.client.localSeek();
    await t.client.tick();
    expect(t.transport.act).toHaveBeenCalledExactlyOnceWith(room.code, 'seek', { position: 95 }, expect.any(Number), expect.any(Number));
    expect(t.client.roomPosition()).toBe(95);
  });

  it('publishes an explicit seek even on a stream restart and ignores stale positions until acknowledged', async () => {
    const t = setup();
    t.start();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const act = t.transport.act;
    t.transport.act = async (...args) => {
      await gate;
      return act(...args);
    };
    t.client.settle();
    t.client.requestSeek(72);
    t.local.position = 72;
    await t.client.tick();
    expect(t.calls).toEqual([]);
    t.reply({ position: 72 });
    finish();
    await vi.waitFor(() => expect(t.client.roomPosition()).toBe(72));
    t.client.localSeek();
    expect(act).toHaveBeenCalledTimes(1);
    now += 4000;
    t.reply({ position: 21 });
    await t.client.tick();
    expect(t.calls).toEqual(['seek 21']);
  });

  it('keeps the latest remote seek and pause in order even while a previous seek is on the network', async () => {
    const t = setup({ playing: true });
    t.start({ playing: true });
    t.act.mockResolvedValueOnce(t.reply({ position: 10 })).mockResolvedValueOnce(t.reply({ position: 30, playing: false }));
    t.client.requestSeek(10);
    t.client.requestSeek(20);
    t.local.position = 20;
    t.local.playing = false;
    t.client.localPlaying(false);
    t.local.position = 30;
    t.client.requestSeek(30);
    expect(t.transport.act).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(t.client.roomPosition()).toBe(30));
    expect(t.transport.act).toHaveBeenCalledTimes(2);
    expect(t.transport.act).toHaveBeenLastCalledWith('PARTY2', 'pause', { position: 30 }, expect.any(Number), 11);
    expect(t.client.state?.playing).toBe(false);
    expect(t.calls).toEqual([]);
  });

  it('lets viewers restart playback as soon as the converted stream is ready', async () => {
    const t = setup();
    t.start();
    t.client.settle();
    t.local.buffering = true;
    t.client.ready();
    t.client.localPlaying(true);
    expect(t.transport.act).not.toHaveBeenCalled();
    t.local.buffering = false;
    t.client.ready();
    t.client.localPlaying(true);
    expect(t.transport.act).toHaveBeenCalledExactlyOnceWith(t.client.code, 'play', { position: 0 }, expect.any(Number), expect.any(Number));
  });

  it('accepts an immediate pause and seek after the group finished buffering', async () => {
    const t = setup({ playing: true });
    t.client.settle();
    const room = t.start({ position: 50, playing: true, held: true });
    expect(t.calls).toEqual(['pause', 'seek 50']);
    t.client.localPlaying(false);
    t.client.localSeek();
    now += 1000;
    t.reply({ held: false });
    await t.client.tick();
    t.client.localPlaying(true);
    expect(t.transport.act).not.toHaveBeenCalled();

    t.local.playing = false;
    t.reply({ playing: false });
    t.client.localPlaying(false);
    expect(t.transport.act).toHaveBeenCalledWith(room.code, 'pause', { position: 50 }, expect.any(Number), expect.any(Number));
    await Promise.resolve();
    t.local.position = 60;
    t.reply({ position: 60 });
    t.client.localSeek();
    expect(t.transport.act).toHaveBeenLastCalledWith(room.code, 'seek', { position: 60 }, expect.any(Number), expect.any(Number));
  });

  it('sends normal speed when joining a room already playing at 1.5x', () => {
    const t = setup();
    t.local.rate = 1.5;
    t.start({ rate: 1.5 });
    t.local.rate = 1;
    t.client.localRate(1);
    expect(t.act).toHaveBeenCalledWith('PARTY2', 'rate', { rate: 1 }, expect.any(Number), 11);
  });

  it('keeps the last speed change made before the first response arrives', async () => {
    const t = setup();
    t.start();
    const first = Promise.withResolvers<TogetherState>();
    t.act.mockReturnValueOnce(first.promise).mockImplementationOnce(async () => t.reply({ rate: 1 }));
    for (const rate of [1.5, 2, 1]) {
      t.local.rate = rate;
      t.client.localRate(rate);
    }
    expect(t.act).toHaveBeenCalledTimes(1);
    first.resolve(t.reply({ rate: 1.5 }));
    await first.promise;
    await Promise.resolve();
    expect(t.act.mock.calls.map(([, , value]) => value.rate)).toEqual([1.5, 1]);
    expect(t.local.rate).toBe(1);
    expect(t.calls).toEqual([]);
  });

  it('nudges speed for small drift and switches title to join a room on another title', async () => {
    const t = setup({ position: 10, playing: true, title: { type: 'movie', id: 1 } });
    t.start({ title: { type: 'movie', id: 2 }, position: 40, playing: true, held: true });
    expect(t.calls).toEqual(['switch movie:2@40']);
    t.local.title = { type: 'movie', id: 2 };
    t.local.position = 40.8;
    t.client.localTitle(t.local.title);
    expect(t.transport.act).not.toHaveBeenCalled();
    t.calls.length = 0;
    // Loaded: the room runs again; a little later we're 0.8 s ahead.
    now += 3500;
    t.reply({ position: 43.5, held: false });
    t.local.position = 44.3;
    await t.client.tick();
    expect(t.calls).toEqual([expect.stringMatching(/^rate 0\.9\d\d$/)]);
    // The nudge's ratechange is not a user speed change.
    t.client.localRate(t.local.rate);
    expect(t.transport.act).not.toHaveBeenCalled();
  });

  it('ends when the room drops this participant', async () => {
    const t = setup();
    t.start();
    t.poll.mockRejectedValueOnce(Object.assign(new Error('You’re not in this watch party any more'), { status: 404 }));
    await t.client.tick();
    expect(t.ended).toEqual(['You’re not in this watch party any more']);
    expect(t.client.state).toBeNull();
  });
});
