export type AddressChoice = 'auto' | 'local' | 'ip';
export type BrowserHost = { port: number; addresses: string[]; local_name?: string | null };

/** Prefer a stable origin for bookmarks, sign-ins and downloads. Some routers
 * block multicast, so the numeric address must still be available as a QR. */
export function browserAddress(host: BrowserHost | null, https: string | null, choice: AddressChoice) {
  const ip = host?.addresses[0];
  const name = host?.local_name;
  const local = choice !== 'auto' || !https;
  const numeric = !name || (choice === 'ip' && !!ip);
  const address = numeric ? ip : name;
  const url = local ? (host && address ? `http://${address}:${host.port}` : null) : https;
  return { url, local, numeric, canSwitch: !!(local && ip && name) };
}
