import type { RemotePlayable } from '../../remote/types';

export type Params = Record<string, unknown>;
export type Page = Params & { view: string };
export type Header = {
  poster?: string | null;
  backdrop?: string | null;
  caption?: string;
  eyebrow?: string;
  overview?: string;
};

export type Row = {
  label: string;
  note?: string;
  /** The poster grid uses the same cells as the local library. */
  poster?: string | null;
  badge?: string;
  progress?: number;
  open?: Page;
  run?: Page;
  group?: Menu;
  ask?: string;
  confirm?: string;
  local?: string;
  play?: RemotePlayable;
  command?: string;
  data?: Params;
  info?: string;
};

export type Menu = {
  title: string;
  rows: Row[];
  grid?: boolean;
  header?: Header;
  hint?: string;
  monitor?: string;
  next?: Page;
  previous?: Page;
};

export type Reply =
  | Menu
  | {
      changed?: boolean;
      message?: string;
      back?: boolean;
      redirect?: Page;
      play?: RemotePlayable;
      trailer?: string;
      image?: string;
      state?: string;
      songs?: number[];
      title?: string;
      lines?: { seconds: number; text: string }[];
      synced?: boolean;
      reload?: boolean;
      revision?: string;
      queueRevision?: string;
      queue?: RemotePlayable[];
      count?: number;
      unchanged?: boolean;
    };

/** Resolve every operation against the authenticated viewer through the same handlers
 * used by the web client. The channel cannot supply endpoint paths or credentials here. */
export interface TvApi {
  profile: number;
  adult: boolean;
  admin?: boolean;
  standalone?: boolean;
  get<T>(path: string, query?: Params): Promise<T>;
  post<T>(path: string, data: Params): Promise<T>;
  fail(message: string, status?: number): never;
}

export const page = (view: string, args: Params = {}): Page => ({ ...args, view });
export const link = (label: string, view: string, args?: Params): Row => ({ label, open: page(view, args) });
export const action = (label: string, view: string, args?: Params): Row => ({ label, run: page(view, args) });
export const prompt = (label: string, view: string, args?: Params): Row => ({ ...link(label, view, args), ask: label });
export const folder = (label: string, rows: Row[], header?: Header): Row => ({
  label,
  group: { title: label, rows, header },
});
export const current = (label: string, selected: boolean) => label + (selected ? '     ·     Current' : '');
export const text = (v: unknown, n = 160) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
export function id(api: TvApi, value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2147483647)
    api.fail('Invalid selection');
  return value;
}
export function entry(api: TvApi, input: Params): { id: number; kind: 'movie' | 'tv' } {
  const kind = input.kind;
  if (kind !== 'movie' && kind !== 'tv') api.fail('Choose a movie or show');
  return { id: id(api, input.id), kind };
}
export const line = (...values: unknown[]) => values.filter(Boolean).join('   ·   ');
export function grid(title: string, rows: Row[], hint?: string): Menu {
  return { title, rows, grid: true, hint };
}
export const refresh = (message: string, changed = false): Reply => ({ reload: true, message, changed });
