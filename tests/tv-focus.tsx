import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import SettingsDialog from '../src/components/settings/SettingsDialog';
import { useLibraryStore } from '../src/store/useLibraryStore';
import LibraryBrowser from '../src/components/library/Browser';
import { sendKey } from '../src/components/common/TvNavigation';
import { runTvAction } from '../src/remote/tvActions';
import FullPlayer from '../src/music/components/FullPlayer';
import MusicLibrary from '../src/music/components/MusicLibrary';
import Navigation from '../src/components/layout/Navigation';
import { musicTabs } from '../src/components/browse/music/CatalogPage';
import CatalogDialog from '../src/components/browse/CatalogDialog';
import MiniBar from '../src/music/components/MiniBar';
import { useMusicPlayer } from '../src/music/player';
import type { MusicTrack } from '../src/music/types';
import { LiveGrid, ChannelTile } from '../src/components/live/LiveCards';
import EventCard from '../src/components/live/LiveEventCard';
import CastCards from '../src/components/common/CastCards';
import Dropdown from '../src/components/common/Dropdown';
import { AlbumTile } from '../src/components/browse/music/MusicArt';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import DiscoverHero from '../src/components/browse/DiscoverHero';
import RemoteFeatured from '../src/remote/RemoteFeatured';
import { installArrowNavigation } from '../src/remote/arrowNavigation';
import TvNavigation from '../src/components/common/TvNavigation';
import MediaCard from '../src/components/home/MediaCard';
import { BrowseTabs } from '../src/components/browse/BrowseNav';
import { buildMovieItem } from '../src/store/selectors';
import { movie } from './fixtures';
import GameBillboard from '../src/games/components/GameBillboard';
import { GamePoster } from '../src/games/components/GamePoster';
import FeaturedControls from '../src/components/home/FeaturedControls';
import { TogetherButton } from '../src/remote/TogetherPanel';
import '../src/index.css';

// Exercise actual layout and composited artwork. DOM-only tests cannot detect
// a clipped outline, missing CSS selector or focus below the viewport.
const output = document.querySelector('output')!;
const root = createRoot(document.querySelector('main')!);
const item = buildMovieItem([movie]);
const keys = [0, 1, 2];
const remote = (keyCode: number) => document.activeElement!.dispatchEvent(
  new KeyboardEvent('keydown', { key: 'Unidentified', keyCode, bubbles: true, cancelable: true }),
);
const arrow = (key: string) => document.activeElement!.dispatchEvent(
  new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
);

try {
  // Reuse the real styles in a phone viewport. The fixed main navigation and
  // both Music tab strips share a controller hook, but only the first is fixed.
  const phone = document.createElement('iframe');
  phone.width = '402';
  phone.height = '860';
  document.body.append(phone);
  const mobile = phone.contentDocument!;
  for (const style of document.querySelectorAll('style')) mobile.head.append(style.cloneNode(true));
  const host = mobile.body.appendChild(mobile.createElement('div'));
  const mobileRoot = createRoot(host);
  for (const library of [false, true]) {
    flushSync(() => mobileRoot.render(<div data-browser-app="">
      <Navigation view={library ? 'music' : 'browse'} kind="music" unrestricted setView={() => {}} setKind={() => {}}
        search="" setSearch={() => {}} returnHome={() => {}}>{null}</Navigation>
      <main className="tf-browser-main">
        {library ? <MusicLibrary browser variant="phone" /> : <>
          <BrowseTabs value="discover" ariaLabel="Browse music" options={musicTabs} onChange={() => {}} />
          <section>Featured</section>
        </>}
      </main>
    </div>));
    const box = (selector: string) => mobile.querySelector(selector)!.getBoundingClientRect();
    const main = box('.app-nav > [data-nav-tabs]');
    const media = box('[data-media-tabs]');
    const tabs = box('main [data-nav-tabs]');
    if (!tabs.height || main.top < box('.app-nav').bottom || media.top < main.bottom || tabs.top < media.bottom ||
        tabs.bottom > box(library ? '[data-music-page]' : 'section').top)
      throw Error('Mobile Music tabs overlap ' + (library ? 'the library' : 'the catalog'));
  }
  mobileRoot.unmount();
  phone.remove();

  const title = { title: 'Featured', kind: 'movie' as const, id: 0, year: null, poster: null, backdrop: null, overview: 'Featured on TV', voteAverage: 0 };
  for (const web of [true, false]) {
    const dispose = web ? installArrowNavigation() : null;
    flushSync(() => root.render(<>
      {!web && <TvNavigation />}
      <header data-nav-fixed="" className="fixed top-0"><button>Home</button></header>
      {web ? <RemoteFeatured slides={[{ title, reason: 'Trending' }]} who={{ id: 1 }} play={() => {}} open={() => {}} />
        : <DiscoverHero titles={[title]} blocked onSelect={() => {}} />}
      <div className="h-[150vh] px-[4%]">
        <BrowseTabs ariaLabel="Browse" value="discover" onChange={() => {}}
          options={[{ value: 'discover', label: 'Discover' }, { value: 'ratings', label: 'Ratings' }]} />
        <button>First title</button>
      </div>
    </>));
    if (web) {
      const description = document.querySelector('.nf-billboard-overview')!;
      const filter = getComputedStyle(description).filter;
      document.documentElement.classList.add('tf-vega-tv');
      if (getComputedStyle(description).filter !== 'none') throw Error('Vega billboard still uses a filter');
      document.documentElement.classList.remove('tf-vega-tv');
      if (filter === 'none' || getComputedStyle(description).filter !== filter) throw Error('Lost web billboard shadow');
    }
    const preview = document.querySelector<HTMLButtonElement>('.nf-btn-info')!;
    const discover = document.querySelector<HTMLButtonElement>('[data-browse-tab]')!;
    // More Info is still on screen. The usual nearest-edge scroll would
    // leave the top of the artwork cropped even after another Up.
    window.scrollTo(0, 220);
    discover.focus({ preventScroll: true });
    web ? remote(38) : arrow('ArrowUp');
    if (document.activeElement !== preview || window.scrollY || !document.documentElement.matches('.tv-mode.tv-focus'))
      throw Error('Incomplete preview return on ' + (web ? 'web' : 'desktop'));
    web ? remote(38) : arrow('ArrowUp');
    if (!document.activeElement?.closest('header') || window.scrollY) throw Error('Header above preview');
    arrow('ArrowDown');
    if (document.activeElement !== preview) throw Error('Lost preview action');
    arrow('ArrowDown');
    if (document.activeElement !== discover) throw Error('Lost current browse tab');
    if (web) {
      // Some TV browsers provide only numeric codes, including OK. Route
      // through the real DOM focus geometry and ensure OK clicks exactly once.
      remote(39);
      const ratings = document.querySelectorAll<HTMLButtonElement>('[data-browse-tab]')[1];
      if (document.activeElement !== ratings) throw Error('Remote could not switch tabs');
      let clicks = 0;
      ratings.addEventListener('click', () => { clicks++; });
      remote(13);
      if (clicks !== 1) throw Error('Remote OK must select once');
      remote(37);
      if (document.activeElement !== discover) throw Error('Remote lost current tab');
    }
    dispose?.();
  }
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
    // At the last row scrollHeight is integral, even when a fractional card edge rounds down.
    if (Math.round(rect.bottom) > window.innerHeight || Math.round(rect.top) < 0) throw Error('Focused artwork outside viewport');
    arrow('ArrowDown');
  }
  flushSync(() => root.render(<><TvNavigation />
    <div className="games-page">
      <GameBillboard id="demo" title="Demo" detail={null} cover={null}
        actions={<button className="nf-btn-info">More Info</button>}
        controls={<FeaturedControls item="game" rotating onRotate={() => {}} move={() => {}} count={3} position={0} />} />
      <div className="grid grid-cols-6 gap-3">
        {Array.from({ length: 6 }, (_, i) => <GamePoster key={i} caption
          game={{ slug: String(i), title: 'Game ' + i, subtitle: 'Deluxe', cover: null, date: null, postId: null }}
          openers={{ onOpen() {}, onDownload() {}, onInstall() {} }} />)}
      </div>
    </div>
  </>));
  window.scrollTo(0, 0);
  const info = document.querySelector<HTMLButtonElement>('.nf-btn-info')!;
  info.focus();
  arrow('ArrowRight');
  const pause = document.activeElement!;
  const center = (el: Element) => (el.getBoundingClientRect().top + el.getBoundingClientRect().bottom) / 2;
  if (pause.getAttribute('aria-label') !== 'Pause game rotation' || Math.abs(center(info) - center(pause)) > 1)
    throw Error('Featured game controls should stay on one line');
  arrow('ArrowDown');
  const poster = document.activeElement?.querySelector('[data-tv-card]');
  if (!poster || getComputedStyle(poster, '::before').boxShadow === 'none') throw Error('Missing game poster focus');

  // Each game takes one stop. A fixed bottom remote must not interrupt the grid.
  const events = Array.from({ length: 15 }, (_, i) => ({
    name: 'Event ' + i, id: String(i), league: 'basketball', sport: 'basketball', date: '2026-10-10',
    status: 'live' as const, teams: [], broadcasts: [], detail: 'First quarter',
  }));
  flushSync(() => root.render(<><TvNavigation />
    <section data-live-browser=""><div data-nav-grid="" className="grid grid-cols-3 gap-4">
      {events.map(event => <EventCard key={event.id} event={event} matches={[]} onOpen={() => {}} />)}
    </div></section>
    <div data-browser-bar="" className="fixed inset-x-0 bottom-0 h-20"><button>Open remote</button></div>
    <div className="h-24" />
  </>));
  window.scrollTo(0, 0);
  const games = document.querySelectorAll<HTMLButtonElement>('[data-nav-primary]');
  games[0].focus();
  arrow('ArrowRight');
  if (document.activeElement !== games[1]) throw Error('One step should reach the next game');
  for (const i of [4, 7, 10, 13]) {
    arrow('ArrowDown');
    const rect = games[i].getBoundingClientRect();
    if (document.activeElement !== games[i] || rect.bottom > innerHeight + 1 || rect.top < 0)
      throw Error('Lost live game ' + i + ' at ' + rect.top);
  }
  arrow('ArrowUp');
  if (document.activeElement !== games[10]) throw Error('Live TV return column');

  flushSync(() => root.render(<><TvNavigation />
    <section data-live-browser=""><LiveGrid title="Channels" channels>
      {Array.from({ length: 42 }, (_, i) => <ChannelTile name={'Station ' + i} subtitle="Sports" key={i}
        favorite={false} onPlay={() => {}} onFavorite={() => {}} />)}
    </LiveGrid></section>
  </>));
  window.scrollTo(0, 0);
  const stations = document.querySelectorAll<HTMLButtonElement>('[data-nav-primary]');
  stations[0].focus();
  arrow('ArrowRight');
  if (document.activeElement?.getAttribute('aria-label') !== 'Favorite Station 0') throw Error('Channel star missing');
  arrow('ArrowRight');
  if (document.activeElement !== stations[1]) throw Error('Next channel missing');
  const x = stations[1].getBoundingClientRect().left;
  for (let i = 0; i < 9; i++) {
    arrow('ArrowDown');
    const tile = document.activeElement?.closest('[data-nav-tile]');
    const rect = tile?.getBoundingClientRect();
    if (!tile || !rect || rect.left !== x || rect.top < 0 || rect.bottom > innerHeight + 1 ||
        getComputedStyle(tile.querySelector('.live-index')!).display === 'none') throw Error('Channel focus lost');
  }

  flushSync(() => root.render(<><TvNavigation />
    <button data-nav-skip="">Inline cast link</button>
    <CastCards people={events.map(e => ({ id: +e.id, name: e.name, character: 'Role' }))} />
    <AlbumTile album={{ id: '1', title: 'Album', artist: 'Artist', cover: null }} onOpen={() => {}} />
    <Dropdown ariaLabel="Quality" value="a" options={[{ value: 'a', label: 'Lossless' }, { value: 'b', label: 'Best available' }]} onChange={() => {}} />
  </>));
  const cast = document.querySelectorAll<HTMLButtonElement>('[data-cast]');
  cast[0].focus();
  for (let n = 1; n < 5; n++) arrow('ArrowRight');
  arrow('ArrowDown');
  arrow('ArrowDown');
  if (cast[0].parentElement!.scrollWidth > cast[0].parentElement!.clientWidth) throw Error('Cast overflow');
  if (document.activeElement !== cast[14] || cast[14].getBoundingClientRect().right > innerWidth + 1)
    throw Error('Cast navigation clipped');
  arrow('ArrowDown');
  if (!document.activeElement?.querySelector('.nf-poster')) throw Error('Album not reached');
  arrow('ArrowDown');
  const quality = document.querySelector<HTMLButtonElement>('[aria-label="Quality"]')!;
  if (document.activeElement !== quality) throw Error('Quality control not reached');
  flushSync(() => quality.click());
  arrow('ArrowDown');
  arrow('Escape');
  if (document.activeElement !== quality) throw Error('Dropdown lost focus');

  const tracks = keys.map(id => ({ id: id + 1, title: 'Track ' + id, artist: 'Artist', duration: 200, art: null } as MusicTrack));
  useMusicPlayer.setState({ track: tracks[0], barHidden: false, duration: 200 });
  flushSync(() => root.render(<><TvNavigation />
    <header data-nav-fixed=""><button>Home</button></header>
    <div className="h-[200vh]"><button>Album</button></div>
    <MiniBar />
  </>));
  window.scrollTo(0, 0);
  const header = document.querySelector<HTMLButtonElement>('header button')!;
  header.focus();
  arrow('ArrowUp');
  if (!document.activeElement?.hasAttribute('data-music-open') || window.scrollY) throw Error('Mini player shortcut');
  arrow('ArrowRight');
  arrow('ArrowRight');
  const miniPlay = document.activeElement!;
  if (miniPlay.getAttribute('aria-label') !== 'Play') throw Error('Mini player playback controls');
  arrow('ArrowDown');
  if (document.activeElement?.getAttribute('aria-label') !== 'Seek') throw Error('Mini player seek');
  arrow('ArrowUp');
  if (document.activeElement !== miniPlay) throw Error('Lost mini player button');
  arrow('ArrowUp');
  if (document.activeElement !== header) throw Error('Mini player return');
  useMusicPlayer.setState({ full: true, track: tracks[0], duration: 200, byId: new Map(tracks.map(t => [t.id, t])),
    queue: { ...useMusicPlayer.getState().queue, items: tracks.map(t => ({ id: t.id, key: String(t.id) })), index: 0 } });
  flushSync(() => root.render(<><TvNavigation /><button>Background</button><FullPlayer /></>));
  const check = (label: string) => {
    if (document.activeElement?.getAttribute('aria-label') !== label) throw Error('Expected ' + label + ', found ' + document.activeElement?.outerHTML.slice(0, 90));
  };
  check('Play');
  arrow('ArrowRight'); check('Next');
  arrow('ArrowLeft'); check('Play');
  arrow('ArrowUp'); check('Seek');
  arrow('ArrowUp'); check('Track 0 by Artist — Album and artist');
  arrow('ArrowRight'); check('Favourite');
  arrow('ArrowRight'); check('More options');
  if (getComputedStyle(document.activeElement!).borderRadius !== '50%') throw Error('Square music focus');
  arrow('ArrowLeft'); arrow('ArrowLeft');
  arrow('ArrowDown'); check('Seek');
  arrow('ArrowDown'); check('Play');
  arrow('ArrowDown'); check('Volume');
  arrow('ArrowDown');
  if (!document.activeElement?.closest('[data-music-row="panels"]')) throw Error('Missing music panels');
  arrow('ArrowRight'); check('Playing Next');
  flushSync(() => (document.activeElement as HTMLButtonElement).click());
  arrow('ArrowDown');
  if (!document.activeElement?.closest('[data-music-side]')) throw Error('Queue is unreachable');
  arrow('Escape');
  check('Playing Next');
  for (const desktop of [true, false]) {
    let diameter = 0;
    for (const count of [undefined, 2, 10]) {
      flushSync(() => root.render(<TogetherButton desktop={desktop} active={false} count={count} onClick={() => {}} />));
      const party = document.querySelector<HTMLButtonElement>('button[title="Watch together"]')!;
      const { width, height } = party.getBoundingClientRect();
      const icon = party.querySelector('svg')!.getBoundingClientRect();
      diameter ||= width;
      const style = getComputedStyle(party);
      if (width !== height || width !== diameter || parseFloat(style.borderRadius) < width / 2 || style.boxShadow === 'none')
        throw Error('Watch together lost its fixed circular surface');
      if (!icon.width || icon.width > width * 0.65) throw Error('Watch together icon padding');
    }
  }
  flushSync(() => root.render(<div className="space-y-8">
    <section>Search results</section>
    <CatalogDialog active title="Search match" onClose={() => {}}>
      <div style={{ height: '200vh' }}>Playback options</div>
    </CatalogDialog>
  </div>));
  const overlay = document.querySelector<HTMLElement>('[data-catalog-scroll]')!;
  for (const offset of [0, 400]) {
    overlay.scrollTop = offset;
    const bounds = overlay.getBoundingClientRect();
    if (bounds.top !== 0 || bounds.bottom !== window.innerHeight || overlay.scrollTop !== offset)
      throw Error('Search result spacing clipped the title dialog');
  }
  // The Library uses the same direction keys as physical remotes and
  // controller actions, including text entry without a hardware keyboard.
  for (const web of [true, false]) {
    const dispose = web ? installArrowNavigation() : null;
    flushSync(() => root.render(<>
      {!web && <TvNavigation />}
      <LibraryBrowser key={String(web)} section="home" items={[item]} continuing={[]} hero={null}
        top={() => null} wide={() => <button>Sintel</button>} open={() => {}} person={() => {}} />
    </>));
    const control = (name: string) => document.querySelector<HTMLElement>(`[aria-label="${name}"]`)!;
    const press = (action: 'accept'|'back'|'down'|'right') =>
      flushSync(() => { if (web) runTvAction(action); else sendKey({accept:'Enter',back:'Escape',down:'ArrowDown',right:'ArrowRight'}[action]); });
    const client = web ? 'web' : 'desktop';
    control('Shelves').focus();
    web ? remote(39) : press('right');
    if (document.activeElement !== control('All titles')) throw Error(client + ' cannot reach the Library grid');
    press('accept');
    if (!control('Sintel')) throw Error(client + ' cannot open the Library grid');
    const filters = [...document.querySelectorAll<HTMLButtonElement>('.tf-library button')].find(b => b.textContent?.trim()==='Filters')!;
    filters.focus();
    press('accept');
    control('Title contains').focus();
    press('accept');
    const dialogs = () => document.querySelectorAll('[data-library-panel] [role="dialog"]');
    if (dialogs().length !== 2) throw Error(client + ' cannot open the controller keyboard');
    const letter = [...dialogs()[1].querySelectorAll('button')].find(b => b.textContent === 'Q')!;
    letter.focus();
    press('right');
    if (document.activeElement?.textContent !== 'W') throw Error(client + ' keypad direction');
    press('accept');
    if (!dialogs()[1].textContent?.includes('W▏')) throw Error(client + ' keypad selection');
    press('back');
    if (dialogs().length !== 1 || document.activeElement !== control('Title contains')) throw Error(client + ' keypad Back');
    press('back');
    if (dialogs().length || document.activeElement !== filters) throw Error(client + ' filters Back');
    dispose?.();
  }
  useLibraryStore.setState({
    profileGate: null, settingsTab: 'home', settingsOpen: true,
    activeProfile: { id: 1, name: 'Owner', color: '#fff', role: 'admin', maturity: 'all', created_at: '', daily_limit: 0, bedtime: '', wake_time: '', pin: '' },
  });
  flushSync(() => root.render(<><TvNavigation /><SettingsDialog /></>));
  const search = document.querySelector<HTMLInputElement>('[aria-label="Search settings"]')!;
  // Wrapping to About mounts its native version and engine queries.
  mockIPC(command => command === 'plugin:app|version' ? '4.0.0' : null);
  const categories = search.closest('nav')!.querySelectorAll('button');
  flushSync(() => categories[0].click());
  search.focus();
  flushSync(() => runTvAction('prevTab'));
  if (document.activeElement !== categories[categories.length-1]) throw Error('Previous category reached Settings search');
  flushSync(() => runTvAction('nextTab'));
  if (document.activeElement !== categories[0]) throw Error('Next category did not wrap to the first settings page');
  clearMocks();
  search.focus();
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'install tv');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  flushSync(() => { sendKey('Enter'); });
  const platform = document.querySelector<HTMLButtonElement>('[data-setting="Install TV apps"] button');
  if (!platform || document.activeElement !== platform) throw Error('Settings search did not focus the TV platform');
  flushSync(() => { sendKey('Enter'); });
  if (platform.getAttribute('aria-expanded') !== 'true') throw Error('Remote cannot open the TV choices after search');
  for (let i = 0; i < 4; i++) flushSync(() => { sendKey('ArrowDown'); });
  flushSync(() => { sendKey('Enter'); });
  if (platform.textContent?.trim() !== 'Roku') throw Error('Remote cannot select Roku');
  const focusText = () => document.activeElement?.textContent?.trim();
  flushSync(() => { sendKey('ArrowDown'); });
  if (focusText() === 'Copy link') flushSync(() => { sendKey('ArrowLeft'); });
  if (focusText() !== 'Download ZIP') throw Error('Skipped the Roku download: ' + focusText());
  flushSync(() => { sendKey('ArrowDown'); });
  if (focusText() !== 'Setup guide') throw Error('Skipped the Roku setup guide: ' + focusText());
  flushSync(() => { sendKey('ArrowUp'); });
  flushSync(() => { sendKey('ArrowUp'); });
  if (document.activeElement !== platform) throw Error('Cannot get back to the selected TV platform');
  output.textContent = 'Passed';
} catch (error) {
  output.textContent = String(error);
}
