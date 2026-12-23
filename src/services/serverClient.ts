import { invoke } from '@tauri-apps/api/core';

const SERVER = 'tf-desktop-server';
const LAUNCH = 'tf-desktop-server-at-launch';
const SAVED = 'tf-desktop-servers-v1';

export interface ServerEntry {
  address: string;
  name?: string;
  id?: string;
}

export function savedServer() {
  return { address: localStorage.getItem(SERVER) ?? '', launch: localStorage.getItem(LAUNCH) === '1' };
}

function originOnly(value: string) {
  try {
    return /^https?:\/\//.test(value) && new URL(value).origin === value;
  } catch {
    return false;
  }
}

export function savedServers(): ServerEntry[] {
  const result: ServerEntry[] = [];
  try {
    const list = JSON.parse(localStorage.getItem(SAVED) || '[]');
    if (Array.isArray(list)) {
      for (const item of list.slice(0, 12)) {
        if (item && originOnly(item.address) && !result.some((s) => s.address === item.address)) {
          result.push({
            address: item.address,
            name: typeof item.name === 'string' ? item.name.slice(0, 64) : undefined,
            id: /^[a-f0-9]{32}$/.test(item.id) ? item.id : undefined,
          });
        }
      }
    }
  } catch {
    /* Keep the last verified address if the list is corrupt. */
  }
  const { address } = savedServer();
  if (originOnly(address) && !result.some((s) => s.address === address)) result.unshift({ address });
  return result;
}

export function setServerLaunch(launch: boolean) {
  if (launch) localStorage.setItem(LAUNCH, '1');
  else localStorage.removeItem(LAUNCH);
}

export function forgetServer(address = savedServer().address) {
  const others = savedServers().filter((s) => s.address !== address);
  localStorage.setItem(SAVED, JSON.stringify(others));
  if (address === savedServer().address) {
    localStorage.removeItem(SERVER);
    setServerLaunch(false);
  }
}

/** Match the native URL parser when looking up a verified host, including a typed shortcut. */
function serverOrigin(address: string) {
  const input = address.trim().replace(/\/+$/, '');
  try {
    if (input.includes('://')) return new URL(input).origin;
    const port = /:\d+$/.test(input) ? '' : ':8732';
    return new URL('http://' + input + port).origin;
  } catch {
    return '';
  }
}

/** Keep credentials in the server's own origin. A new IP always requires explicit selection. */
export async function connectServer(address: string, launch: boolean, selectedId?: string) {
  const saved = savedServers();
  const known = saved.find((s) => s.address === serverOrigin(address));
  const expectedId = known?.id || selectedId;
  const entry = await invoke<ServerEntry>('connect_server', {
    address: address.trim(),
    ...(expectedId && { expectedId }),
    ...(!known && { freshSignIn: true }),
  });
  if (!entry || !originOnly(entry.address)) throw new Error('Couldn’t verify the server.');
  localStorage.setItem(
    SAVED,
    JSON.stringify([entry, ...saved.filter((s) => s.address !== entry.address)].slice(0, 12)),
  );
  localStorage.setItem(SERVER, entry.address);
  setServerLaunch(launch);
  return entry.address;
}

let attempted = false;
export async function openSavedServer(allowed: boolean) {
  if (attempted || !allowed) return;
  attempted = true;
  const { address, launch } = savedServer();
  if (!address || !launch) return;
  const expectedId = savedServers().find((s) => s.address === address)?.id;
  await invoke('connect_server', { address, startup: true, ...(expectedId && { expectedId }) });
}
