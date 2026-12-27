import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopHost, type TestDesktop } from './desktopHost';
import { invoke } from '@tauri-apps/api/core';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { BuiltinPlayerState, PlayTarget } from '../src/types/media';
import { movie } from './fixtures';
import { getSelectedSubtitlePath, logWatchTime, queuedPosition, recordProgress } from '../src/services/db';

const handlers = new Map<string, (e: { payload: unknown }) => void>();
const fullscreenCalls: boolean[] = [];
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
    handlers.set(name, fn);
    return () => handlers.delete(name);
  }),
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ isFullscreen: async () => false, setFullscreen: async (on: boolean) => void fullscreenCalls.push(on) }),
}));
vi.mock('../src/services/db');
vi.mock('../src/services/limits', () => ({
  limitStatus: vi.fn(async () => ({ blocked: null, remaining: null })),
  blockedMessage: () => '',
  startLimitWatch: vi.fn(),
}));

const { closeBuiltin, disposePlayerEvents, initPlayerEvents, openCurrentInVlc, playBuiltin, playInVlc, syncSubtitleStyle, toggleFullscreen, videoShowing } = await import('../src/services/player');
let desktop: TestDesktop;
beforeAll(async () => { desktop = await desktopHost(); });
afterAll(async () => { await desktop?.close(); });
const { createResizeSettle, resizeSettle, SETTLE_FIRST_RESIZE_MS, SETTLE_MAX_MS, SETTLE_QUIET_MS } = await import('../src/services/resizeSettle');

const target: PlayTarget = { type: 'movie', id: movie.id, filePath: movie.file_path, startTime: 0, label: 'Sintel' };
const surface = () => document.documentElement.classList.contains('player-surface');
const state = (patch: Partial<BuiltinPlayerState>): BuiltinPlayerState => ({
  time: 0, duration: 0, paused: false, eof: false, buffering: false, seeking: false, idle: false, volume: 100, muted: false,
  speed: 1, sub_delay: 0, audio_delay: 0, gamma: null, loaded: false, ...patch,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('the page over the video at playback start', () => {
  beforeEach(async () => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockResolvedValue(undefined);
    document.documentElement.classList.remove('player-mode', 'player-surface');
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useLibraryStore.setState({ movies: [movie] });
    await initPlayerEvents();
  });
  afterEach(() => {
    disposePlayerEvents();
    vi.useRealTimers();
  });

  it('looks up the queued file at launch after a reset on another device for built-in playback and VLC', async () => {
    useLibraryStore.setState({ activeProfile: { id: 9, maturity: 'all' } as never });
    vi.mocked(queuedPosition).mockResolvedValueOnce(0).mockResolvedValueOnce(12);
    const queued = { ...target, startTime: -1, queue: [] };
    await playBuiltin(queued);
    expect(queuedPosition).toHaveBeenCalledWith(9, target.type, target.id);
    expect(invoke).toHaveBeenCalledWith('player_open', expect.objectContaining({ startTime: 0 }));
    await closeBuiltin();
    await playInVlc(queued);
    expect(invoke).toHaveBeenCalledWith('launch_vlc', expect.objectContaining({ startTime: 12 }));
  });

  it('remembers Off for the next episode even when it has a saved sidecar', async () => {
    const { chooseTrack } = await import('../src/services/player');
    const episode: PlayTarget = { ...target, type: 'episode', id: 32 };
    const next = { ...episode, id: 33, filePath: '/TV/Next.mp4' };
    useLibraryStore.setState({ settings: { ...useLibraryStore.getState().settings, opensubtitles_api_key: 'test' } });
    vi.mocked(getSelectedSubtitlePath).mockResolvedValue('/TV/Next.en.srt');
    const saved = localStorage.getItem('tf-track-langs');
    try {
      await playBuiltin(episode);
      chooseTrack('sid', 'no');
      await playBuiltin(next);
      expect(invoke).toHaveBeenCalledWith('player_open', expect.objectContaining({
        filePath: next.filePath, subtitlePath: '/TV/Next.en.srt',
        options: expect.arrayContaining([['sid', 'no']]),
      }));
      await closeBuiltin();
      await playInVlc(next);
      expect(invoke).toHaveBeenCalledWith('launch_vlc', expect.objectContaining({
        filePath: next.filePath, subtitlesOff: true, subtitlePath: null,
      }));
      await playInVlc(target);
      expect(invoke).toHaveBeenCalledWith('launch_vlc', expect.objectContaining({
        filePath: target.filePath, subtitlesOff: false, subtitlePath: '/TV/Next.en.srt',
      }));
    } finally {
      if (saved == null) localStorage.removeItem('tf-track-langs');
      else localStorage.setItem('tf-track-langs', saved);
      vi.mocked(getSelectedSubtitlePath).mockReset();
    }
  });

  it('keeps the library covered until the macOS fullscreen exit settles', async () => {
    const platform = await import('../src/lib/platform');
    const mac = vi.spyOn(platform, 'IS_MAC', 'get').mockReturnValue(true);
    try {
      await playBuiltin(target);
      await toggleFullscreen();
      resizeSettle.end();
      await closeBuiltin();
      expect(document.documentElement.classList.contains('player-restoring')).toBe(true);
      expect(fullscreenCalls.slice(-2)).toEqual([true, false]);
      resizeSettle.end();
      expect(document.documentElement.classList.contains('player-restoring')).toBe(false);
    } finally {
      resizeSettle.end();
      mac.mockRestore();
    }
  });

  it('plays a connected server grant with the desktop engine and returns progress only to that server',async()=>{
    vi.mocked(invoke).mockImplementation(async command => command==='player_status' ? {available:true} : undefined);
    vi.mocked(recordProgress).mockClear();
    vi.mocked(logWatchTime).mockClear();
    const request='b'.repeat(32);
    const payload={
      request, path:'http://127.0.0.1:50000/_play/secret/file',title:'Library on the NAS',
      start:45,speed:1.25,aid:2,sid:9,sidecars:['sub-9.srt'],segments:[],skip:true,next:'The next episode',
      subStyle:{size:'xlarge',background:'solid'},
    };
    const settings = useLibraryStore.getState().settings;
    useLibraryStore.setState({ settings:{ ...settings, subtitle_style:{
      ...settings.subtitle_style, size:'small', background:'none', customFont:'Local Sans' } } });
    useLibraryStore.setState({activeProfile:{id:9,role:'user'} as never});
    await handlers.get('server-video')!({payload});
    expect(invoke).toHaveBeenCalledWith('server_video_event',expect.objectContaining({request,event:'failed'}));
    expect(invoke).not.toHaveBeenCalledWith('player_open',expect.anything());
    useLibraryStore.setState({activeProfile:{id:9,role:'admin',maturity:'all'} as never});
    await handlers.get('server-video')!({payload});
    const current=useLibraryStore.getState().playerSession!;
    expect(current.target.id).toBe(-2);
    expect(current.title).toBe(payload.title);
    expect(invoke).toHaveBeenCalledWith('player_open',expect.objectContaining({
      filePath:payload.path,startTime:45,subtitlePath:'http://127.0.0.1:50000/_play/secret/sub-9.srt',
      options:expect.arrayContaining([['aid','2'],['speed','1.25'],['sub-font-size','72'],['sub-font','Local Sans'],['sub-outline-color','#FF000000']]),
    }));
    syncSubtitleStyle();
    expect(invoke).toHaveBeenCalledWith('player_set',{name:'sub-font-size',value:'72'});
    expect(invoke).toHaveBeenCalledWith('player_set',{name:'sub-outline-color',value:'#FF000000'});
    const {chooseTrack} = await import('../src/services/player');
    useLibraryStore.setState({playerTracks:[{
      type:'sub',id:3,external:true,'external-filename':'http://127.0.0.1:50000/_play/secret/sub-9.srt',
    }]});
    chooseTrack('sid',3);
    expect(invoke).toHaveBeenCalledWith('server_video_event',{
      request,event:'tracks',value:{kind:'sid',lang:undefined,sidecar:9},
    });
    handlers.get('player-state')!({payload:state({load_id:current.loadId,loaded:true,rendered:true,time:47,duration:300})});
    expect(invoke).toHaveBeenCalledWith('server_video_event',expect.objectContaining({
      request,event:'state',value:expect.objectContaining({time:47,duration:300}),
    }));
    const queue = (revision:number, next:string, session=request) =>
      handlers.get('server-video-queue')!({payload:{request:session,revision,next,tracks:[],details:{},total:0,offset:0}});
    queue(2,'Nightfall');
    expect(useLibraryStore.getState().playerSession?.nextLabel).toBe('Nightfall');
    queue(1,'Outdated');
    queue(3,'Other screen','old');
    expect(useLibraryStore.getState().playerSession?.nextLabel).toBe('Nightfall');
    expect(useLibraryStore.getState().playerSession?.next?.filePath).toBe(payload.path);
    handlers.get('server-video-control')!({payload:{request:'old',action:'seek',position:60}});
    expect(invoke).not.toHaveBeenCalledWith('player_command',expect.objectContaining({args:['seek','60','absolute+exact']}));
    handlers.get('server-video-control')!({payload:{request,action:'seek',position:60}});
    expect(invoke).toHaveBeenCalledWith('player_command',{args:['seek','60','absolute+exact']});
    handlers.get('server-video-stop')!({payload:'old'});
    expect(useLibraryStore.getState().playerSession).not.toBeNull();
    await closeBuiltin();
    expect(invoke).toHaveBeenCalledWith('server_video_event', expect.objectContaining({request,event:'closed'}));
    expect(recordProgress).not.toHaveBeenCalled();
    expect(logWatchTime).not.toHaveBeenCalled();
  });

  it.each(['minutes','episode','expired'])('restores native mini playback with its original %s timer and subtitle delay', async mode => {
    vi.mocked(invoke).mockImplementation(async command => command === 'player_status' ? { available:true } : undefined);
    useLibraryStore.setState({ activeProfile: { id: 9, role: 'admin', maturity: 'all' } as never });
    const sleep = mode === 'episode' ? { mode } : {
      mode: 'minutes', minutes: 15, endsAt: Date.now() + (mode === 'expired' ? -1000 : 70000),
    };
    const payload = {
      request: 'd'.repeat(32), path:'http://127.0.0.1:50000/_play/secret/file', title:'Server title',
      start: 67, speed: 1.5, aid: 2, sid: 1, sidecars: [], segments: [], skip: false,
      paused: mode !== 'expired', delay: 0.7, sleep,
    };
    await handlers.get('server-video')!({ payload });
    expect(invoke).toHaveBeenCalledWith('player_open', expect.objectContaining({
      startTime: 67,
      options: expect.arrayContaining([['pause', 'yes'], ['sub-delay', '0.7'], ['speed', '1.5']]),
    }));
    expect(useLibraryStore.getState().sleepTimer).toEqual(mode === 'expired' ? null : sleep);
    expect(useLibraryStore.getState().playerPrompt).toBe(mode === 'expired' ? 'sleep-ended' : null);
    await closeBuiltin();
  });

  it.each(['ready','failed','foreign','invalid style'])('stages a connected stream until the first frame and recovers from %s playback', async (outcome) => {
    const { changeServerStream } = await import('../src/services/serverStreams');
    const { desktopTarget, serverVideo } = await import('../src/services/serverVideo');
    const movie = {
      request:'a'.repeat(32), path:'http://127.0.0.1:49152/_play/'+'1'.repeat(40)+'/file',
      title:'On the server', start:43.5, sid:2, aid:2, speed:1.25, skip:false, segments:[],
      tools:true, sidecars:['sub-2.vtt'], mediaId:42, renderedDelay: -1,
      subStyle: { size:'medium', background:'shadow' } as const,
    };
    const path = 'http://127.0.0.1:49152/_play/'+'2'.repeat(40)+'/index.m3u8';
    const quality = {res:'720',level:'medium'} as const;
    const subStyle = { size:'large', background:'solid' } as const;
    const details = {mode:'hls', quality, subStyle:outcome === 'invalid style' ? { size:'large', background:'bogus' } : subStyle,
      qualities:[{res:'original',label:'Original'},{res:'720',label:'720p'}],
      chapters:[{title:'Intro',time:0}], preferredLevel:'high', audioTracks:[], subTracks:[], aid:2, sid:2, sidecars:[]};
    const events: string[] = [];
    const frames = () => state({time:43.5,duration:7200,sub_delay:0.75,speed:1.25,loaded:true,paused:true,rendered:true,
      load_id:useLibraryStore.getState().playerSession?.loadId});
    let staged: string | undefined;
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      const {event,value,filePath} = args as {event?:string; value?:{id:string;operation:string;input?:{id:string}};filePath?:string} ?? {};
      if (cmd === 'server_video_event' && event === 'tool' && value) {
        const { operation, id, input } = value;
        events.push(operation);
        if (operation === 'stream') {
          expect(input).toMatchObject({ subDelay: 0.75, subStyle });
          staged=id;
        }
        if (operation === 'commit' || operation === 'discard') expect(input?.id).toBe(staged);
        const reply = handlers.get('server-tool')!;
        reply({payload:{request:'old', id,result:details,path}});
        reply({payload:{request:movie.request, id, result:details, path:outcome==='foreign'?'file:///private/movie':path}});
      } else if (cmd === 'player_open' && filePath === path) {
        expect(events).toEqual(['stream']);
        const frame=frames();
        handlers.get('player-state')!({payload:{...frame,rendered:false}});
        expect(events).toEqual(['stream']);
        if (outcome === 'failed') handlers.get('player-error')!({payload:{load_id:frame.load_id,message:'No frames'}});
        else handlers.get('player-state')!({payload:frame});
      }
    });
    await playBuiltin(desktopTarget(movie));
    handlers.get('player-state')!({payload:frames()});
    await changeServerStream(movie, { quality, subStyle });
    await flush();
    const active = serverVideo(useLibraryStore.getState().playerSession);
    expect(active?.path).toBe(outcome==='ready'?path:movie.path);
    expect(active?.subStyle).toEqual(outcome === 'ready' ? subStyle : movie.subStyle);
    expect(active?.changing).toBe(false);
    expect(events).toEqual(['stream',outcome==='ready'?'commit':'discard']);
    if (outcome === 'ready') expect(active?.renderedDelay).toBe(0.75);
    if (outcome !== 'foreign' && outcome !== 'invalid style') {
      const opened = vi.mocked(invoke).mock.calls.filter(([c])=>c==='player_open').at(1)?.[1] as { options:string[][] };
      expect(opened).toMatchObject({filePath:path,startTime:43.5,subtitlePath:null,
        options:expect.arrayContaining([['pause','yes'],['speed','1.25']])});
      expect(opened.options.find(([k])=>k==='sid'||k==='aid')).toBeUndefined();
    } else {
      expect(vi.mocked(invoke).mock.calls.filter(([c])=>c==='player_open')).toHaveLength(1);
    }
    await closeBuiltin();
  });

  it('stays opaque until the video’s first frame is on screen', async () => {
    await playBuiltin(target);
    expect(invoke).toHaveBeenCalledWith('player_open', expect.anything());
    // The video window exists, but nothing has been drawn in it yet (it would show the library).
    expect(surface()).toBe(false);
    const loadId = useLibraryStore.getState().playerSession!.loadId;
    handlers.get('player-state')!({ payload: state({ load_id: loadId, loaded: true }) });
    expect(surface()).toBe(false);
    handlers.get('player-state')!({ payload: state({ load_id: loadId, loaded: true, rendered: false, time: 1270 }) });
    expect(surface()).toBe(false);
    handlers.get('player-state')!({ payload: state({ load_id: 'an older file', loaded: true, rendered: true }) });
    expect(surface()).toBe(false);
    handlers.get('player-state')!({ payload: state({ load_id: loadId, loaded: true, rendered: true }) });
    expect(surface()).toBe(true);
  });

  it('paints the opaque page before detaching the native video on exit', async () => {
    await playBuiltin(target);
    const load_id = useLibraryStore.getState().playerSession!.loadId;
    handlers.get('player-state')!({ payload: state({ load_id, loaded: true, rendered: true }) });
    expect(surface()).toBe(true);
    document.documentElement.classList.add('player-mode');
    vi.useFakeTimers();
    const closing = closeBuiltin();
    await vi.advanceTimersByTimeAsync(0);
    expect(surface()).toBe(false);
    expect(useLibraryStore.getState().playerSession).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith('player_close');
    await vi.advanceTimersByTimeAsync(160);
    await closing;
    expect(invoke).toHaveBeenCalledWith('player_close');
  });

  it('turns transparent anyway if no frame is ever reported', async () => {
    vi.useFakeTimers();
    await playBuiltin(target);
    expect(surface()).toBe(false);
    await vi.advanceTimersByTimeAsync(8000);
    expect(surface()).toBe(true);
  });

  it('counts a file that is playing as showing', () => {
    expect(videoShowing({ loaded: false, rendered: true, time: 5 })).toBe(false);
    expect(videoShowing({ loaded: true, rendered: false, time: 0 })).toBe(false);
    expect(videoShowing({ loaded: true, rendered: true, time: 0 })).toBe(true);
    expect(videoShowing({ loaded: true, time: 3 })).toBe(true);
  });

  it.each([0.5, 2])('counts real viewing seconds at %s× speed without changing the resume point', async (speed) => {
    vi.useFakeTimers();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    vi.mocked(logWatchTime).mockResolvedValue(undefined);
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playBuiltin(target);
    const playAt = (time: number) => handlers.get('player-state')!({ payload: state({ loaded: true, time, speed, duration: 300 }) });
    playAt(60);
    vi.setSystemTime(Date.now() + 6000);
    playAt(60 + 6 * speed);
    await closeBuiltin();
    expect(logWatchTime).toHaveBeenCalledWith('movie', movie.id, 6, expect.anything(), undefined);
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 60 + 6 * speed, 300, undefined, expect.any(Number));
  });

  it('dates a paused position by its last seek even if another device finishes before close', async () => {
    vi.useFakeTimers();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playBuiltin(target);
    const paused = (time: number) => handlers.get('player-state')!({ payload: state({ loaded: true, paused: true, time, duration: 300 }) });
    paused(60);
    vi.setSystemTime(Date.now() + 500);
    const seekTime = Date.now();
    paused(90);
    vi.setSystemTime(seekTime + 60000);
    paused(90);
    await closeBuiltin();
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 90, 300, undefined, seekTime);
  });

  it('keeps the original position timestamp across repeated VLC polls and exit', async () => {
    vi.useFakeTimers();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playInVlc(target);
    const launch = vi.mocked(invoke).mock.calls.find(([command]) => command === 'launch_vlc')?.[1] as { launchId: number };
    const payload = { launch_id: launch.launchId, media_type: 'movie', media_id: movie.id, time: 60, length: 300, paused: true };
    const at = Date.now();
    await handlers.get('vlc-progress')!({ payload });
    vi.setSystemTime(at + 60000);
    await handlers.get('vlc-progress')!({ payload });
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 60, 300, undefined, at);
    await handlers.get('vlc-exited')!({ payload: { ...payload, final_time: 60 } });
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 60, 300, undefined, at);
  });

  it.each([0, 170])('tracks playback using receiver duration when a scan has none (offset %i)', async offset => {
    const { castSeek, castTo, initCastEvents, stopCasting } = await import('../src/services/cast');
    await initCastEvents();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    useLibraryStore.setState({ movies: [{ ...movie, duration_seconds: 0, runtime: null, media_info: null }], reload: vi.fn(async () => {}) });
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'stream_video_plan') return desktop.invoke(command, args);
      if (command === 'stream_register') return 'cast-token';
      if (command === 'stream_url') return { offset, url: '/video.mp4' };
    });
    await castTo({ id: 'tv', name: 'TV', kind: 'dlna', host: 'tv.local', port: 80, model: null, av_transport: null, rendering: null }, target, offset);
    const launch = vi.mocked(invoke).mock.calls.find(([command]) => command === 'cast_start')?.[1] as { castId: number; media: {duration:number} };
    expect(launch.media.duration).toBe(0);
    const emit = (state: string, duration: number) => handlers.get('cast-status')!({ payload: { cast_id: launch.castId, state, time: 50, duration } });
    emit('playing', 0);
    emit('paused', 300 - offset);
    emit('paused', 0);
    expect(useLibraryStore.getState().cast?.duration).toBe(300);
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 50 + offset, 300, undefined, expect.any(Number));
    if (!offset) {
      await castSeek(200);
      expect(invoke).toHaveBeenCalledWith('cast_control', expect.objectContaining({ action: 'seek', value: 200 }));
    }
    emit('ended', 0);
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 300, 300, undefined);
    await stopCasting();
  });

  it.each(['ended', 'idle', 'error'])('retires %s casts from desktop and remote control together', async state => {
    const { castControl, castSeek, castTo, initCastEvents } = await import('../src/services/cast');
    const { command, nowPlaying } = await import('../src/services/remotecontrol');
    const { isMediaSourceInUse } = await import('../src/services/mediaUse');
    await initCastEvents();
    const profile = {id: 1, maturity: 'all'} as never;
    const caller = {session: 'cast', pc:'Desktop'} as never;
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    useLibraryStore.setState({ activeProfile: profile, movies: [{ ...movie, duration_seconds: 300 }],
      reload: vi.fn(async () => {}), toast: vi.fn() });
    vi.mocked(invoke).mockImplementation(async (name, args) => {
      if (name === 'stream_video_plan') return desktop.invoke(name, args);
      if (name === 'stream_register') return 'cast-token';
      if (name === 'stream_url') return { offset: 0, url: '/video.mp4' };
    });
    await castTo({ id: 'tv', name: 'TV', kind: 'chromecast', host: 'tv.local', port: 8009, model: null, av_transport: null, rendering: null }, target);
    const launch = vi.mocked(invoke).mock.calls.find(([name]) => name === 'cast_start')?.[1] as { castId: number };
    const emit = (status: string) => handlers.get('cast-status')!({ payload: { cast_id: launch.castId, state:status, time:90 } });
    emit('playing');
    expect(isMediaSourceInUse([target.filePath])).toBe(true);
    emit(state);
    emit('playing');
    expect(isMediaSourceInUse([target.filePath])).toBe(false);
    expect(useLibraryStore.getState().cast).toBeNull();
    expect(await nowPlaying(caller, profile)).toMatchObject({active:false});
    await expect(command(caller, profile, 'play', null)).rejects.toMatchObject({ status: 404 });
    castControl('play');
    await castSeek(18);
    expect(invoke).not.toHaveBeenCalledWith('cast_control', expect.anything());
  });

  it.each(['cancel preparation', 'fail preparation', 'fail launch', 'cancel launch'])(
    'stops the receiver that owns the TV while replacing a cast (%s)', async scenario => {
      const { castTo, initCastEvents, stopCasting } = await import('../src/services/cast');
      const { isMediaSourceInUse } = await import('../src/services/mediaUse');
      await initCastEvents();
      const next = { ...target, id: 2, filePath: '/Next.mp4', label: 'Next' };
      const tv = { id: 'tv', name: 'TV', kind: 'chromecast' as const, host: 'tv.local', port: 8009, model: null, av_transport: null, rendering: null };
      useLibraryStore.setState({ movies: [movie, { ...movie, id: next.id, file_path: next.filePath }], reload: vi.fn(async () => {}), toast: vi.fn() });
      let proceed!: () => void;
      const pending = new Promise<void>(resolve => { proceed = resolve; });
      let connecting = false;
      let receiver: number | undefined;
      let replacement: number | undefined;
      vi.mocked(invoke).mockImplementation(async (name, args) => {
        if (name === 'stream_video_plan') return desktop.invoke(name, args);
        if (name === 'stream_register') {
          if (receiver != null) {
            if (scenario === 'fail preparation') throw Error('Preparation failed');
            if (scenario === 'cancel preparation') { connecting = true; await pending; }
            return 'replacement-token';
          }
          return 'original-token';
        }
        if (name === 'stream_url') return { offset: 0, url: '/video.mp4' };
        if (name === 'cast_start') {
          const { castId } = args as { castId: number };
          if (receiver != null) {
            replacement = castId;
            if (scenario === 'fail launch') throw Error('Launch failed');
            if (scenario === 'cancel launch') { connecting = true; await pending; }
          }
          receiver = castId;
        }
        if (name === 'cast_control' && (args as { castId: number }).castId === receiver) receiver = undefined;
      });
      await castTo(tv, target);
      const original = receiver;
      const opening = castTo(tv, next);
      if (scenario.startsWith('cancel')) {
        await vi.waitFor(() => expect(connecting).toBe(true));
        const stopped = stopCasting();
        proceed();
        await stopped;
      }
      await opening;
      const expected = scenario === 'cancel launch' ? replacement : original;
      expect(expected).toBeDefined();
      expect(invoke).toHaveBeenCalledWith('cast_control', { action: 'stop', value: null, castId: expected });
      expect(receiver).toBeUndefined();
      expect(useLibraryStore.getState().cast).toBeNull();
      expect(isMediaSourceInUse([target.filePath, next.filePath])).toBe(false);
      if (scenario === 'cancel preparation') expect(invoke).toHaveBeenCalledWith('stream_release', { token: 'replacement-token' });
    },
  );

  it('advances the cast once and ignores late completion from the previous receiver session', async () => {
    const { castTo, initCastEvents, stopCasting } = await import('../src/services/cast');
    await initCastEvents();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    const next = { ...target, id: 2, filePath: '/Next.mp4', label: 'Next' };
    useLibraryStore.setState({ movies: [movie, { ...movie, id: next.id, file_path: next.filePath }], reload: vi.fn(async () => {}) });
    vi.mocked(invoke).mockImplementation(async (name, args) => {
      if (name === 'stream_video_plan') return desktop.invoke(name, args);
      if (name === 'stream_register') return 'cast-token';
      if (name === 'stream_url') return { offset: 0, url: '/video.mp4' };
    });
    await castTo({ id: 'tv', name: 'TV', kind: 'chromecast', host: 'tv.local', port: 8009, model: null, av_transport: null, rendering: null }, target);
    useLibraryStore.getState().patchCast({ next });
    const launches = () => vi.mocked(invoke).mock.calls.filter(([name]) => name === 'cast_start');
    const {castId} = launches()[0][1] as {castId: number};
    const finish = () => handlers.get('cast-status')!({payload: {cast_id: castId, state:'ended', time:300, duration:300}});
    finish();
    await vi.waitFor(() => expect(launches()).toHaveLength(2));
    finish();
    expect(useLibraryStore.getState().cast?.target.id).toBe(2);
    expect(launches()).toHaveLength(2);
    await stopCasting();
  });

  it('does not date a paused TV position by the time the cast was stopped', async () => {
    const { castTo, initCastEvents, stopCasting } = await import('../src/services/cast');
    await initCastEvents();
    vi.useFakeTimers();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    useLibraryStore.setState({ movies: [{ ...movie, duration_seconds: 300 }], reload: vi.fn(async () => {}) });
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'stream_video_plan') return desktop.invoke(command, args);
      if (command === 'stream_register') return 'cast-token';
      if (command === 'stream_url') return { offset: 0, url: '/video.mp4' };
    });
    await castTo({ id: 'tv', name: 'TV', kind: 'dlna', host: 'tv.local', port: 80, model: null, av_transport: null, rendering: null }, target);
    const launch = vi.mocked(invoke).mock.calls.find(([command]) => command === 'cast_start')?.[1] as { castId: number };
    const paused = (time: number) => handlers.get('cast-status')!({ payload: { cast_id: launch.castId, state: 'paused', time } });
    paused(60);
    vi.setSystemTime(Date.now() + 500);
    const at = Date.now();
    paused(90);
    vi.setSystemTime(at + 60000);
    paused(90);
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 90, 300, undefined, at);
    await stopCasting();
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 90, 300, undefined, at);
  });

  it('keeps desktop playback open and preserves the resume point when a TV retries with conversion', async () => {
    const { castSeek, castTo, initCastEvents, stopCasting } = await import('../src/services/cast');
    const { isMediaSourceInUse } = await import('../src/services/mediaUse');
    await initCastEvents();
    useLibraryStore.setState({ movies: [{ ...movie, duration_seconds: 300 }], reload: vi.fn(async () => {}) });
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'stream_video_plan') return desktop.invoke(command, args);
      if (command === 'stream_register') return 'retry-token';
      if (command === 'stream_url') return { offset: (args as { start: number }).start, url: '/video' };
    });
    await castTo({ id: 'tv', name: 'TV', kind: 'dlna', host: 'tv.local', port: 80, model: null, av_transport: null, rendering: null }, target, 170);
    expect(isMediaSourceInUse([target.filePath])).toBe(true);
    const launch = vi.mocked(invoke).mock.calls.find(([command]) => command === 'cast_start')?.[1] as { castId: number };
    await playBuiltin({ ...target, id: 2, filePath: '/another.mkv' });
    const local = useLibraryStore.getState().playerSession;
    expect(local?.target.id).toBe(2);
    vi.mocked(recordProgress).mockClear();
    handlers.get('cast-status')!({ payload: { cast_id: launch.castId, state: 'error', time: 0 } });
    await vi.waitFor(() => expect(useLibraryStore.getState().cast?.offset).toBe(170));
    expect(useLibraryStore.getState().cast?.time).toBe(0);
    await castSeek(200);
    expect(useLibraryStore.getState().cast?.offset).toBe(200);
    const launches = vi.mocked(invoke).mock.calls.filter(([command]) => command === 'cast_start');
    expect(launches).toHaveLength(3);
    const seek = launches[2][1] as { castId: number };
    expect(invoke).not.toHaveBeenCalledWith('cast_control', expect.anything());
    expect(useLibraryStore.getState().playerSession).toBe(local);
    await stopCasting();
    expect(invoke).toHaveBeenCalledWith('cast_control', { action: 'stop', value: null, castId: seek.castId });
    expect(isMediaSourceInUse([target.filePath])).toBe(false);
    expect(recordProgress).not.toHaveBeenCalled();
    await closeBuiltin();
  });

  it('does not interrupt a newer desktop movie while the cast checks availability', async () => {
    const { castTo } = await import('../src/services/cast');
    const { limitStatus } = await import('../src/services/limits');
    await playBuiltin(target);
    let resume!: () => void;
    vi.mocked(limitStatus).mockImplementationOnce(() => new Promise((resolve) => {
      resume = () => resolve({ blocked: null, remaining: null });
    }));
    const casting = castTo({ id: 'tv', name: 'TV', kind: 'dlna', host: 'tv.local', port: 80, model: null, av_transport: null, rendering: null }, target);
    await playBuiltin({ ...target, id: 2, filePath: '/another.mkv' });
    resume();
    await casting;
    expect(useLibraryStore.getState().playerSession?.target.id).toBe(2);
    expect(invoke).not.toHaveBeenCalledWith('cast_start', expect.anything());
    await closeBuiltin();
  });

  it('cancels a VLC handoff when the profile changes while the built-in player closes', async () => {
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playBuiltin(target);
    let finishClosing!: () => void;
    const closing = new Promise<void>((resolve) => { finishClosing = resolve; });
    vi.mocked(invoke).mockImplementation(async (command) => command === 'player_close' ? closing : undefined);
    const opening = openCurrentInVlc();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('player_close'));
    useLibraryStore.setState({ activeProfile: { id: 9, maturity: 'kids' } as never });
    finishClosing();
    await opening;
    expect(invoke).not.toHaveBeenCalledWith('launch_vlc', expect.anything());
  });

  it('cancels an in-flight VLC launch and ignores its late progress after a profile switch', async () => {
    let finishLaunch!: () => void;
    const launch = new Promise<void>((resolve) => { finishLaunch = resolve; });
    vi.mocked(invoke).mockImplementation(async (command) => command === 'launch_vlc' ? launch : undefined);
    const opening = playInVlc(target);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('launch_vlc', expect.anything()));
    const launchId = (vi.mocked(invoke).mock.calls.find(([name]) => name === 'launch_vlc')?.[1] as { launchId: number }).launchId;
    useLibraryStore.setState({ activeProfile: { id: 9, maturity: 'kids' } as never });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('stop_vlc', { through: expect.any(Number) }));
    handlers.get('vlc-progress')?.({ payload: { launch_id: launchId, media_type: 'movie', media_id: movie.id, time: 30, length: 300 } });
    finishLaunch();
    await opening;
    expect(useLibraryStore.getState().playback.active).toBe(false);
  });

  it('cancels only the built-in launch waiting for a remote acknowledgement', async () => {
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    const first = new AbortController();
    const second = new AbortController();
    await playBuiltin(target, undefined, () => first.signal);
    await playBuiltin(target, undefined, () => second.signal);
    const current = useLibraryStore.getState().playerSession;
    expect(current?.loadId).toBeTruthy();
    first.abort();
    await flush();
    expect(useLibraryStore.getState().playerSession).toBe(current);
    expect(invoke).not.toHaveBeenCalledWith('player_close');
    second.abort();
    await flush();
    expect(useLibraryStore.getState().playerSession).toBeNull();
    expect(invoke).toHaveBeenCalledWith('player_close');
  });

  it('leaves a newer VLC launch of the same movie alone when a previous transfer expires', async () => {
    const first = new AbortController();
    const second = new AbortController();
    await playInVlc(target, undefined, () => first.signal);
    await playInVlc(target, undefined, () => second.signal);
    const launches = vi.mocked(invoke).mock.calls.filter(([name]) => name === 'launch_vlc');
    const last = launches[1][1] as { launchId: number };
    first.abort();
    await flush();
    expect(invoke).not.toHaveBeenCalledWith('stop_vlc', expect.anything());
    expect(useLibraryStore.getState().playback.active).toBe(true);
    second.abort();
    await flush();
    expect(invoke).toHaveBeenCalledWith('stop_vlc', { through: last.launchId });
    expect(useLibraryStore.getState().playback.active).toBe(false);
  });

  it('keeps the previous VLC session active and tracks its exit when a replacement fails', async () => {
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playInVlc(target);
    const launch = vi.mocked(invoke).mock.calls.find(([command]) => command === 'launch_vlc')?.[1] as { launchId: number };
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'launch_vlc') throw new Error('The new file was removed');
    });
    await playInVlc({ ...target, id: target.id + 1 });
    handlers.get('vlc-progress')!({ payload: { launch_id: launch.launchId, media_type: 'movie', media_id: movie.id, time: 35, length: 300 } });
    expect(useLibraryStore.getState().playback).toMatchObject({ active: true, id: movie.id, time: 35 });
    handlers.get('vlc-exited')!({ payload: { launch_id: launch.launchId, media_type: 'movie', media_id: movie.id, final_time: 35, length: 300 } });
    expect(useLibraryStore.getState().playback.active).toBe(false);
  });
});

describe('controls while going full screen', () => {
  function fakeClock() {
    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let id = 0;
    return {
      clock: {
        now: () => now,
        set: (fn: () => void, ms: number) => (timers.set(++id, { at: now + ms, fn }), id),
        clear: (t: unknown) => void timers.delete(t as number),
      },
      advance(ms: number) {
        now += ms;
        for (const [k, t] of [...timers]) if (t.at <= now) (timers.delete(k), t.fn());
      },
    };
  }

  it('hides them from the request until the window has stopped resizing', () => {
    const { clock, advance } = fakeClock();
    const settle = createResizeSettle(clock);
    const seen: boolean[] = [];
    settle.subscribe(() => seen.push(settle.settling()));
    settle.begin();
    expect(settle.settling()).toBe(true);
    // Windows: the title bar goes, then the window grows to the screen.
    advance(80);
    settle.resized();
    advance(40);
    settle.resized();
    advance(SETTLE_QUIET_MS - 1);
    expect(settle.settling()).toBe(true);
    advance(1);
    expect(settle.settling()).toBe(false);
    // Shown once, at the final size: no flicker in between.
    expect(seen).toEqual([true, false]);
  });

  it('shows them again if the window never resizes, and never hides them for long', () => {
    const { clock, advance } = fakeClock();
    const settle = createResizeSettle(clock);
    settle.begin();
    advance(SETTLE_FIRST_RESIZE_MS);
    expect(settle.settling()).toBe(false);

    settle.begin();
    for (let t = 0; t < SETTLE_MAX_MS; t += 100) {
      settle.resized();
      advance(100);
    }
    expect(settle.settling()).toBe(false);
  });

  it('hides them for a resize the OS started too (leaving full screen from the title bar)', () => {
    const { clock, advance } = fakeClock();
    const settle = createResizeSettle(clock);
    settle.resized();
    expect(settle.settling()).toBe(true);
    advance(SETTLE_QUIET_MS);
    expect(settle.settling()).toBe(false);
  });

  it('hides them before the window is asked to go full screen', async () => {
    fullscreenCalls.length = 0;
    let settlingWhenAsked: boolean | null = null;
    const unsubscribe = resizeSettle.subscribe(() => {
      if (fullscreenCalls.length === 0 && settlingWhenAsked === null) settlingWhenAsked = resizeSettle.settling();
    });
    await toggleFullscreen();
    unsubscribe();
    expect(settlingWhenAsked).toBe(true);
    expect(fullscreenCalls).toEqual([true]);
    resizeSettle.end();
    await flush();
  });
});
