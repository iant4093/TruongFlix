import type { ReactNode } from 'react';
import { open } from '@tauri-apps/plugin-shell';

export default function RatingLink({ href, site, title, className, children }: {
  href?: string; site: string; title: string; className: string; children: ReactNode;
}) {
  if (!href) return <span className={className} title={title}>{children}</span>;
  const action = new URL(href).pathname.startsWith('/search') ? 'Search ' + site : 'View on ' + site;
  return <a href={href} target="_blank" rel="noopener noreferrer" title={title} aria-label={title + ' · ' + action}
    className={className + ' rounded transition-opacity hover:opacity-80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white'}
    onClick={e => {
      e.stopPropagation();
      if ('__TAURI_INTERNALS__' in window) {
        e.preventDefault();
        void open(href);
      }
    }}>{children}</a>;
}
