import type { ReactNode } from 'react';
import Dialog from '../common/Dialog';

export default function Modal({
  title,
  onClose,
  children,
  active = true,
  wide = false,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  active?: boolean;
  wide?: boolean;
  footer?: ReactNode;
}) {
  return (
    <Dialog footer={footer} title={title} onClose={onClose} open={active} priority={100} size={wide ? 'lg' : 'md'}>
      {children}
    </Dialog>
  );
}
