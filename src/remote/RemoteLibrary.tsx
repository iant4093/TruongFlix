import { useCardMenu } from './RemoteMenus';
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { PersonPage } from './RemoteCast';
import { useBackToClose } from './backStack';
import { Poster, WideCard, Shelf, type RemoteWho } from './RemoteBits';
import RankNumber from '../components/common/RankNumber';
import RemoteFeatured, { asTitle } from './RemoteFeatured';
import type { RemoteLibrary, RemoteItem } from './types';
import type { Person, Section } from '../lib/library';
import type { SearchResult } from '../services/tmdb';
import LibraryBrowser from '../components/library/Browser';

export default function Library({
  trailers,
  blocked,
  lib,
  tab,
  who,
  open,
  play,
  onListChange,
  select,
}: {
  trailers?: boolean;
  blocked?: boolean;
  lib: RemoteLibrary;
  tab: Section;
  who: RemoteWho;
  open: (key: string) => void;
  play: (key: string) => void;
  onListChange: (item: RemoteItem, added: boolean) => void;
  select?: (item: SearchResult) => void;
}) {
  const menu = useCardMenu();
  const [person, choose] = useState<Person>();
  const dismiss = useBackToClose(!!person, () => choose(undefined));
  const { slides, continuing } = useMemo(() => {
    const kind = tab === 'home' ? null : tab === 'tv' ? 'tv' : 'movie';
    const all = kind ? lib.all.filter((i) => i.kind === kind) : lib.all;
    const continuing =
      lib.rows.find((r) => r.title === 'Continue Watching')?.items.filter((i) => !kind || i.kind === kind) ?? [];
    const art = all.filter((i) => i.backdrop);
    const hero = lib.featured && (!kind || lib.featured.kind === kind) ? lib.featured : art[0] || all[0];
    const slides = hero
      ? [hero, ...art.filter((i) => i.key !== hero.key).slice(0, 4)].map((local) => ({
          title: asTitle(local),
          local,
          reason: local.genres.slice(0, 3).join(' · ') || 'In your library',
          resume: continuing.some((i) => i.key === local.key && !!i.progress),
        }))
      : [];
    return { slides, continuing };
  }, [lib, tab]);
  return (
    <>
      <LibraryBrowser
        key={tab}
        menu={menu}
        section={tab}
        items={lib.all}
        continuing={continuing}
        blocked={blocked}
        open={open}
        person={choose}
        missing={select ? (p) => select({ ...p, kind: 'movie', id: p.tmdb_id, voteAverage: 0 }) : undefined}
        hero={
          !!slides.length && (
            <RemoteFeatured
              trailers={trailers}
              blocked={blocked}
              who={who}
              slides={slides}
              play={play}
              open={({ local }) => local && open(local.key)}
              onListChange={onListChange}
            />
          )
        }
        wide={(i, cw) =>
          cw ? (
            <WideCard item={i} onClick={() => open(i.key)} />
          ) : (
            <Poster landscape item={i} className="w-full" onClick={() => open(i.key)} />
          )
        }
        top={(top) => (
          <Shelf title={'Top ' + top.length + ' in Your Library'} scope={tab}>
            {top.map((item, i) => (
              <button
                key={item.key}
                data-item-key={item.key}
                data-context-card=""
                onContextMenu={(e) => menu(e, item, () => open(item.key))}
                aria-label={item.title}
                onClick={() => open(item.key)}
                className="relative flex aspect-[1.42] w-full items-stretch rounded-md"
              >
                <div className="relative w-1/2">
                  <RankNumber rank={i + 1} />
                </div>
                <div data-tv-card="" className="relative -ml-[4%] w-1/2 overflow-hidden rounded-md bg-neutral-800">
                  {item.poster || item.backdrop ? (
                    <img src={item.poster || item.backdrop!} loading="lazy" alt="" className="size-full object-cover" />
                  ) : (
                    item.title
                  )}
                </div>
              </button>
            ))}
          </Shelf>
        )}
      />
      {person &&
        createPortal(
          <PersonPage
            actor={{ id: person.id, name: person.name, profile_path: person.profile }}
            who={who}
            open={(k) => dismiss(() => open(k))}
            select={select ? (item) => dismiss(() => select(item)) : undefined}
            close={() => choose(undefined)}
          />,
          document.body
        )}
    </>
  );
}
