import { invoke } from '@tauri-apps/api/core';

const SERVER = 'tf-desktop-server';
const LAUNCH = 'tf-desktop-server-at-launch';

export function savedServer() {
  return { address: localStorage.getItem(SERVER) ?? '', launch: localStorage.getItem(LAUNCH) === '1' };
}

export function setServerLaunch(launch: boolean) {
  if (launch) localStorage.setItem(LAUNCH, '1');
  else localStorage.removeItem(LAUNCH);
}

export function forgetServer() {
  localStorage.removeItem(SERVER);
  setServerLaunch(false);
}

/** Only remember the checked origin. The viewing session lives in the server window. */
export async function connectServer(address: string, launch: boolean) {
  const origin = await invoke<string>('connect_server', { address: address.trim() });
  localStorage.setItem(SERVER, origin);
  setServerLaunch(launch);
  return origin;
}

let attempted = false;
export async function openSavedServer(allowed: boolean) {
  if (attempted) return;
  attempted = true;
  if (!allowed) return;
  const { address, launch } = savedServer();
  if (!address || !launch) return;
  await invoke<string>('connect_server', { address, startup: true });
}
