import type { ReadPath, WritePath, TogetherState, TogetherRoomSummary, TogetherTitle } from './serverTypes';
import type { TogetherTransport } from '../remote/togetherClient';
import type { SyncRequest, SyncReply } from './profileSync';
import type { LibraryClient } from './library';
import type { HistoryClient, YearSummary } from './activity';

export type ClientOptions = { keepalive?: boolean; timeout?: number; signal?: AbortSignal };
type Query = Record<string, string | number | null | undefined>;
type Input = Record<string, unknown>;
export interface MediaTransport {
  get<T>(path: ReadPath, query: Query, options?: ClientOptions): Promise<T>;
  post<T>(path: WritePath, input: Input, options?: ClientOptions): Promise<T>;
}
type Viewer = () => { profile: number; key?: string };
export type ControlPath = Extract<WritePath, '/players/list' | '/players/send' | '/players/result'>;
export type ControlClient = <T>(path: ControlPath, body: Input) => Promise<T>;

/** Both the native transport and HTTP use the same profile-scoped commands.
 * Resolve the viewer on each action so a profile switch cannot reuse old credentials. */
export function mediaClient(transport: MediaTransport, viewer: Viewer) {
  const get = <T>(path: ReadPath, query: Query = {}, options?: ClientOptions) =>
    transport.get<T>(path, { ...query, ...viewer() }, options);
  const post = <T>(path: WritePath, data: Input, options?: ClientOptions) =>
    transport.post<T>(path, { ...data, ...viewer() }, options);
  const shelves: LibraryClient = {
    files: (item, height) => post('/shelves/files', { item, height }),
    read: (since) => get('/shelves', { since }),
    index: () => get('/shelves/index'),
    artwork: (item) => get('/shelves/artwork', { item }),
    save: (change) => post('/shelves/change', { change }),
    queue: (query) => post('/shelves/queue', { query }),
  };
  const history: HistoryClient = {
    read: (q, offset, _limit, signal) => get('/activity', { q, offset }, { signal }),
    remove: row => post('/activity/hide', { day: row.day, type: row.media_type, id: row.media_id }),
  };
  const together: TogetherTransport = {
    poll: (code, report) => transport.post('/together/poll', { code, ...report }),
    act: (code, action, value, since, membership) => post('/together/report', {
      code, action, since, membership, position: value.position, rate: value.rate, on: value.on,
      type: value.title?.type, id: value.title?.id,
    }),
    // Leaving also has to work after a profile switch or sign out.
    leave: (code, membership) => transport.post('/together/leave', { code, membership }, { keepalive: true }),
  };
  const control: ControlClient = (path, input) => post(path, input);
  return {
    get, post, shelves, history, together, control,
    wrapped: (year: number, signal?: AbortSignal) => get<YearSummary>('/wrapped', { year }, { signal }),
    rooms: () => get<TogetherRoomSummary[]>('/together/rooms'),
    createRoom: (title: TogetherTitle, position: number, playing: boolean, rate: number) =>
      post<TogetherState>('/together/create', { ...title, position, playing, rate }),
    joinRoom: (code: string, resume?: boolean) => post<TogetherState>('/together/join', { code, resume }),
    sync: ({ since, queueRevision, expectedQueueRevision, changes }: SyncRequest) =>
      changes
        ? post<SyncReply | null>('/sync', { queueRevision, expectedQueueRevision, changes }, { timeout: 12000 })
        : get<SyncReply | null>('/sync', { since, queueRevision }, { timeout: 12000 }),
  };
}
