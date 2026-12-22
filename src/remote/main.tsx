import React from 'react';
import ReactDOM from 'react-dom/client';
import { nativeTv, prepareTvWindow } from './nativeTv';
import { installArrowNavigation } from './arrowNavigation';
import RemoteApp from './RemoteApp';
import { startUpdateCheck } from './updateCheck';
import { registerOfflineShell } from './offlineShell';
import '../index.css';

// `npm run dev` → /remote.html?mock previews the browser app without the desktop app.
prepareTvWindow();
const standalone=document.documentElement.hasAttribute('data-standalone');
const Standalone=React.lazy(()=>import('./Standalone'));
const ready = import.meta.env.DEV && new URLSearchParams(location.search).has('mock') ? import('./devMock').then((m) => m.installRemoteMock()) : Promise.resolve();

void ready.then(() =>
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      {standalone?<React.Suspense><Standalone/></React.Suspense>:<RemoteApp/>}
    </React.StrictMode>,
  ),
);

const disposeNav = installArrowNavigation();
if (import.meta.hot) import.meta.hot.dispose(disposeNav);
if (!standalone || nativeTv) startUpdateCheck();

if (!standalone && !nativeTv) void registerOfflineShell()?.catch((error) => console.warn('[offline shell]', error));
