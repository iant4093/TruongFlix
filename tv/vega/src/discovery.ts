import { TurboModuleRegistry, type KeplerTurboModule } from '@amazon-devices/keplerscript-turbomodule-api';
import { serverInfo, type Server } from './servers';

interface Discovery extends KeplerTurboModule {
  start(): boolean;
  receive(): string;
  stop(): void;
}

export function discover(done: (hosts: Server[]) => void) {
  const socket = TurboModuleRegistry.get<Discovery>('TruongFlixDiscovery');
  if (!socket?.start()) {
    done([]);
    return () => {};
  }
  const hosts = new Map<string, Server>();
  const until = Date.now() + 1800;
  let packets = 0;
  const timer = setInterval(() => {
    while (packets < 48 && hosts.size < 12) {
      const packet = socket.receive();
      if (!packet) break;
      packets++;
      const split = packet.indexOf('\n');
      if (split < 1) continue;
      // The native module prefixes packets with the sender's private IPv4.
      // A host or URL in the JSON payload must never be used as the destination.
      const peer = packet.slice(0, split);
      const info = serverInfo(packet.slice(split + 1));
      if (!info) continue;
      const url = 'http://' + peer + (info.port === 80 ? '' : ':' + info.port);
      if (!hosts.has(url)) hosts.set(url, { url, name: info.name });
    }
    if (Date.now() >= until || packets >= 48 || hosts.size >= 12) {
      stop();
      done([...hosts.values()]);
    }
  }, 100);
  function stop() {
    clearInterval(timer);
    socket?.stop();
  }
  return stop;
}
