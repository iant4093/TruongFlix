import { useMemo } from 'react';
import qrcode from 'qrcode-generator';

export default function DeviceQr({ text, download = false }: { text: string; download?: boolean }) {
  const svg = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    // Leave a four-module quiet zone around dense package links.
    return qr.createSvgTag({ cellSize: 4, margin: download ? 16 : 2, scalable: true });
  }, [text, download]);
  return (
    <div role="img" aria-label={download ? 'TV download QR code' : 'Server address QR code'}
      className="h-36 w-36 shrink-0 overflow-hidden rounded-md bg-white p-1" dangerouslySetInnerHTML={{ __html: svg }} />
  );
}
