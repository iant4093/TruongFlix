import { useRemoteSync } from './profileSync';
import { useEffect, useMemo, useState } from 'react';
import LibraryBrowser from '../components/library/Browser';
import { TitleActions } from '../components/library/Actions';
import { LibraryProvider, Panel } from '../components/library/Provider';
import { Wordmark } from '../components/layout/Navigation';
import { api, getToken, qs, setToken, SIGNED_OUT } from './api';
import { useTvHomeBack } from './nativeTv';
import { Login } from './RemoteApp';
import { browserLibrary } from './libraryClient';
import { consumeBack, useBackToClose } from './backStack';
import { WideCard, Row } from './RemoteBits';
import Profiles from './Profiles';
import TvControls from './TvControls';
import RemotePlayer from './RemotePlayer';
import type { RemoteLibrary, RemoteTitle, RemoteProfile, RemotePlayable } from './types';
import { requestQueue } from '../lib/videoQueue';
import { errorMessage } from '../lib/errors';

type Viewer = { id: number; key?: string; profile: RemoteProfile };
export default function Standalone() {
  const [signed, login] = useState(!!getToken());
  const [who, pick] = useState<Viewer>();
  useRemoteSync(signed ? who : null);
  const [library, show] = useState<RemoteLibrary>();
  const [title, details] = useState<RemoteTitle>();
  const [target, play] = useState<RemotePlayable>();
  const [error, fail] = useState('');
  const [revision, refresh] = useState(0);
  const client = useMemo(() => (who ? { ...browserLibrary(who), files: undefined } : undefined), [who]);
  const auth = { profile: who?.id, key: who?.key };
  const leave = () => {
    show(undefined);
    details(undefined);
    pick(undefined);
    play(undefined);
    fail('');
  };
  useTvHomeBack(!!who && !target && !title, leave);
  // The detail panel hands its history entry directly to the player.
  // Popping and pushing in one commit can leave the WebView on its chooser.
  useBackToClose(!!target || !!title, () => { play(undefined); details(undefined); });
  useEffect(() => {
    const back = () => consumeBack();
    const logout = () => {
      leave();
      login(false);
    };
    window.addEventListener('popstate', back);
    window.addEventListener(SIGNED_OUT, logout);
    return () => {
      window.removeEventListener('popstate', back);
      window.removeEventListener(SIGNED_OUT, logout);
    };
  }, []);
  useEffect(() => {
    if (!who || target) return;
    let live = true;
    void api<RemoteLibrary>('/library' + qs(auth))
      .then((data) => {
        if (live) { fail(''); show(data); }
      })
      .catch((e) => {
        if (live) fail(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [who, revision, !!target]);
  if (!signed) return <Login standalone onDone={() => { fail(''); login(true); }} />;
  if (!who || !client) return <Profiles onPick={pick} onAuthError={(e) => fail(errorMessage(e))} />;
  if (target) return <RemotePlayer who={who} target={target} onPlay={play} onExit={() => play(undefined)} />;
  const open = (item: string) =>
    void api<RemoteTitle>('/title' + qs({ ...auth, item }))
      .then(details)
      .catch((e) => fail(errorMessage(e)));
  return (
    <LibraryProvider
      key={who.id}
      client={client}
      profile={who.id}
      web
      unrestricted={false}
      admin={false}
      onArt={() => refresh((n) => n + 1)}
      play={([first, ...queue]) => {
        details(undefined);
        if (first) play({ ...first, queue });
      }}
    >
      <main data-browser-app="">
        <header className="flex flex-wrap items-center gap-4 px-[4%] py-6">
          <Wordmark className="mr-auto text-2xl" />
          <TvControls compact />
          <button className="nf-btn-ghost" onClick={leave}>
            {who.profile.name}
          </button>
          <button
            onClick={() => {
              setToken('');
              leave();
              login(false);
            }}
          >
            Sign out
          </button>
        </header>
        {error && (
          <button
            className="mx-[4%] text-red-300"
            onClick={() => {
              fail('');
              refresh((n) => n + 1);
            }}
          >
            {error} · Retry
          </button>
        )}
        {library ? (
          <LibraryBrowser
            section="home"
            hero={null}
            items={library.all}
            continuing={library.rows[0]?.items ?? []}
            wide={(i) => <WideCard item={i} onClick={() => open(i.key)} />}
            person={() => {}}
            top={(items) => <Row scope="popular" row={{ title: 'In your library', items }} open={open} />}
            open={open}
          />
        ) : (
          <p role="status" className="px-[4%]">
            Loading library…
          </p>
        )}
        {title && (
          <Panel managed title={title.item.title} close={() => details(undefined)}>
            <div className="mb-4 flex gap-3">
              {title.play && (
                <button
                  className="nf-btn-play"
                  onClick={() => {
                    details(undefined);
                    play(title.play!);
                  }}
                >
                  {title.play.resume > 0 ? 'Resume' : 'Play'}
                </button>
              )}
              <TitleActions item={title.item} />
            </div>
            {title.episodes.map((e) => (
              <div className="flex items-center gap-3 border-t border-white/10 py-3" key={e.id}>
                <button
                  className="flex-1 text-left"
                  onClick={() => {
                    details(undefined);
                    play({ id: e.id, type: 'episode', label: e.title, resume: -1 });
                  }}
                >
                  {e.watched ? '✓ ' : ''}
                  {e.title}
                </button>
                <button className="nf-btn-ghost" onClick={() => requestQueue('episode-' + e.id)}>
                  Add to queue
                </button>
              </div>
            ))}
          </Panel>
        )}
      </main>
    </LibraryProvider>
  );
}
