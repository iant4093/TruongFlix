import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import TvNavigation from '../src/components/common/TvNavigation';
import MediaCard from '../src/components/home/MediaCard';
import { BrowseTabs } from '../src/components/browse/BrowseNav';
import { buildMovieItem } from '../src/store/selectors';
import { movie } from './fixtures';
import '../src/index.css';

// Exercise actual layout and composited artwork. DOM-only tests cannot detect
// a clipped outline, missing CSS selector or focus below the viewport.
const output = document.querySelector('output')!;
const root = createRoot(document.querySelector('main')!);
const item = buildMovieItem([movie]);
const keys = [0, 1, 2];
const arrow = (key: string) => document.activeElement!.dispatchEvent(
  new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
);

try {
  flushSync(() => root.render(<>
    <TvNavigation />
    <BrowseTabs ariaLabel="Browse" value="discover" onChange={() => {}}
      options={[{ value: 'discover', label: 'Discover' }, { value: 'ratings', label: 'Ratings' }]} />
    {keys.map(row => <section key={row} data-nav-row="" className="grid grid-cols-3 gap-2 overflow-hidden" style={{ marginTop: 70 }}>
      {keys.map(i => <MediaCard key={i} item={item} />)}
    </section>)}
  </>));
  const tabs = document.querySelectorAll<HTMLButtonElement>('[data-browse-tab]');
  tabs[0].focus();
  arrow('ArrowRight');
  if (document.activeElement !== tabs[1] || parseFloat(getComputedStyle(tabs[1]).paddingLeft) < 6)
    throw Error('Ratings has no room for focus');
  arrow('ArrowDown');
  arrow('ArrowRight');
  for (const row of document.querySelectorAll('section')) {
    const card = row.querySelectorAll<HTMLElement>('[data-tv-card]')[1];
    if (!card.contains(document.activeElement)) throw Error('Focus changed columns');
    const stroke = getComputedStyle(card, '::before');
    if (stroke.boxShadow === 'none' || Number(stroke.zIndex) <= 10) throw Error('Stroke missing over artwork');
    const rect = card.getBoundingClientRect();
    if (rect.bottom > window.innerHeight || rect.top < 0) throw Error('Focused artwork outside viewport');
    arrow('ArrowDown');
  }
  output.textContent = 'Passed';
} catch (error) {
  output.textContent = String(error);
}
