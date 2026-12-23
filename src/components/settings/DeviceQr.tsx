import { useMemo } from 'react';
import qrcode from 'qrcode-generator';

export default function DeviceQr({
  text,
  download = false,
  label,
}: {
  text: string;
  download?: boolean;
  label?: string;
}) {
  const svg = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    // Leave a four-module quiet zone so a camera can distinguish the code from a dark screen.
    return qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
  }, [text]);
  return (
    <div
      role="img"
      aria-label={label ?? (download ? 'TV download QR code' : 'Server address QR code')}
      className="h-36 w-36 shrink-0 overflow-hidden rounded-md bg-white p-1"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
