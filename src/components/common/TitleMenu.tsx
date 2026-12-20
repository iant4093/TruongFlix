import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export const titleMenuItem = 'flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm font-medium hover:bg-white/10 focus-visible:bg-white/10 disabled:opacity-50';

/** Keep the menu inside its dialog so spatial navigation and the modal focus trap agree. */
export default function TitleMenu({ label, trigger, children, className, disabled }: {
  label: string; trigger: ReactNode; children: ReactNode; className: string; disabled?: boolean;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const dismiss = () => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (!open) return;
    const panel = menu.current!;
    const anchor = button.current!.getBoundingClientRect();
    const dialog = panel.closest('dialog, [role="dialog"], article')?.getBoundingClientRect()
      ?? { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };
    const above = anchor.top - Math.max(0, dialog.top) - 12;
    const below = Math.min(window.innerHeight, dialog.bottom) - anchor.bottom - 12;
    const up = below < panel.scrollHeight && above > below;
    const left = Math.min(anchor.left, dialog.right - panel.offsetWidth - 8);
    panel.style.left = (Math.max(dialog.left + 8, left) - anchor.left) + 'px';
    panel.style.top = up ? 'auto' : 'calc(100% + 6px)';
    panel.style.bottom = up ? 'calc(100% + 6px)' : 'auto';
    panel.style.maxHeight = Math.max(56, up ? above : below) + 'px';
    const selected = panel.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? panel.querySelector<HTMLButtonElement>('button:enabled');
    selected?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!button.current?.parentElement?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      // Tab continues through the dialog from the trigger.
      if (event.key === 'Tab') return dismiss();
      if (!['Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Escape') return dismiss();
      const items = [...menu.current!.querySelectorAll<HTMLButtonElement>('button:enabled')];
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + step + items.length) % items.length;
      items[index]?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    window.addEventListener('keydown', key, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [open]);

  return <div className="relative shrink-0">
    <button type="button" ref={button} aria-label={label} title={label} aria-haspopup="menu" aria-controls={id} aria-expanded={open}
      aria-disabled={disabled || undefined} className={className}
      onMouseDown={event => { if (open && event.button === 0) event.preventDefault(); }}
      onClick={() => { if (open) dismiss(); else if (!disabled) setOpen(true); }}>{trigger}</button>
    {/* Leave children mounted so a version selector can stay open after its menu closes. */}
    <div hidden={!open} id={id} ref={menu} role="menu" aria-label={label}
      // WebKit focuses the dialog on mouse down, which would hide the item before click.
      onMouseDown={event => { if (event.button === 0 && menu.current?.contains(event.target as Node)) event.preventDefault(); }}
      onClickCapture={event => { if (open && menu.current?.contains(event.target as Node) && (event.target as Element).closest('button')) dismiss(); }}
      className="nf-menu-enter absolute z-20 w-52 overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-nf-menu p-1.5 text-white shadow-modal">
      {children}
    </div>
  </div>;
}
