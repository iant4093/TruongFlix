import React, { useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, Text, View } from 'react-native';
import { WebView } from '@amazon-devices/webview';
import AsyncStorage from '@amazon-devices/react-native-async-storage__async-storage';
import { useHideSplashScreenCallback, usePreventHideSplashScreen } from '@amazon-devices/react-native-kepler';

import { version } from '../package.json';
import { discover } from './discovery';
import { origin, savedServers, serverInfo, type Server } from './servers';

const feed = 'https://github.com/iant4093/TruongFlix/releases/latest/download/tv-latest.json';

function newer(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string' || !/^\d+\.\d+\.\d+$/.test(candidate)) return false;
  const installed = version.split('.').map(Number);
  const next = candidate.split('.').map(Number);
  const changed = next.findIndex((part, i) => part !== installed[i]);
  return changed >= 0 && next[changed] > installed[changed];
}

const chooser = 'file:///pkg/assets/index.html';
const savedKey = 'tv-servers';
const signIn = '#tf-tv-sign-in';
// Run before an older app reads its local session. Modern hosts handle the
// same fragment themselves. Leave every other origin and preference alone.
const clearSession = (url: string) =>
  "if(window===window.top && location.origin===" + JSON.stringify(url) + " && location.hash==='#tf-tv-sign-in'){" +
  "localStorage.removeItem('tf-remote-token');sessionStorage.removeItem('tf-remote-who');" +
  "history.replaceState(history.state,'','/');}true;";
// The hosted app can signal authentication without sharing credentials with the shell.
// Older versions use the profile picker or library instead of the explicit marker.
const watchLogin = `(() => {
  const check = () => {
    if (document.documentElement.dataset.tfSignedIn === 'true' ||
        document.querySelector('[data-tv-entry=profiles],[data-tv-card]')) {
      observer.disconnect();
      window.ReactNativeWebView.postMessage('signed-in');
      const request = new AbortController();
      const timer = setTimeout(() => request.abort(), 3000);
      fetch('/api/server/info', {credentials:'omit',redirect:'error',signal:request.signal})
        .then(response => response.ok && Number(response.headers.get('Content-Length')) <= 1024 ? response.text() : '')
        .then(text => {
          if (text && text.length <= 1024) window.ReactNativeWebView.postMessage('info:' + text);
        }).catch(() => {}).finally(() => clearTimeout(timer));
    }
  };
  const observer = new MutationObserver(check);
  observer.observe(document.documentElement, {childList:true, subtree:true, attributeFilter:['data-tf-signed-in']});
  check();
})(); true;`;

export function App() {
  const web = useRef<React.ElementRef<typeof WebView>>(null);
  usePreventHideSplashScreen();
  const splash = useRef(true);
  const hideSplash = useHideSplashScreenCallback();
  const [server, open] = useState('');
  const [fresh, setFresh] = useState(false);
  const [started, start] = useState(false);
  const [setup, showSetup] = useState(chooser);
  const [ready, loaded] = useState(false);
  const [available, setAvailable] = useState('');
  const [announced, setAnnounced] = useState(false);
  const saved = useRef<Server[]>([]);
  const stopDiscovery = useRef<(() => void) | null>(null);
  const remembered = useRef(false);
  useEffect(() => {
    AsyncStorage.getItem(savedKey).then(value => {
      saved.current = savedServers(value);
      if (saved.current.length) open(saved.current[0].url);
    }).catch(() => {}).finally(() => start(true));
  }, []);

  useEffect(() => () => {
    stopDiscovery.current?.();
    stopDiscovery.current = null;
  }, [server]);

  function nearby() {
    stopDiscovery.current?.();
    stopDiscovery.current = discover(hosts => {
      const found = hosts.filter(host => !saved.current.some(item => item.url === host.url));
      web.current?.injectJavaScript(
        "if(location.href.split('#')[0]==='" + chooser + "')window.showNearby(" + JSON.stringify(found) + ");true;"
      );
    });
  }

  function save(list: Server[]) {
    saved.current = list;
    AsyncStorage.setItem(savedKey, JSON.stringify(list)).catch(() => {});
  }

  function remember(url: string) {
    if (remembered.current) return;
    remembered.current = true;
    const entry = { url, name: saved.current.find(item => item.url === url)?.name || '' };
    save([entry, ...saved.current.filter(item => item.url !== url)].slice(0, 8));
  }

  useEffect(() => {
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 8000);
    fetch(feed, {signal: request.signal})
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        if (!request.signal.aborted && newer(data?.version)) setAvailable(data.version);
      })
      .catch(() => {})
      .finally(() => clearTimeout(timeout));
    return () => { clearTimeout(timeout); request.abort(); };
  }, []);

  useEffect(() => {
    if (!ready || !available || announced) return;
    const timer = setTimeout(() => setAnnounced(true), 9000);
    return () => clearTimeout(timer);
  }, [ready, available, announced]);

  function home(reason: string) {
    remembered.current = false;
    showSetup(chooser + '#' + encodeURIComponent(JSON.stringify({message: reason, attempt: server, saved: saved.current})));
    loaded(false);
    open('');
  }
  useEffect(() => {
    if (!server || ready) return;
    const timer = setTimeout(() => home('timeout'), 25000);
    return () => clearTimeout(timer);
  }, [server, ready]);
  useEffect(() => {
    const listener = AppState.addEventListener('change', state => {
      if (state !== 'active') web.current?.injectJavaScript("window.dispatchEvent(new Event('tf-tv-background'))");
    });
    return () => listener.remove();
  }, []);

  if (!started) return null;
  // Navigate in one WebView. Replacing it here can tear down Vega's shared
  // renderer while the new server document is loading.
  // Only the bundled chooser can initiate a connection to a different origin.
  // File access, certificates, downloads and other device APIs stay private.
  return (
    <View style={{ flex: 1, backgroundColor: '#141414' }}>
      <WebView
        ref={web}
        style={{ flex: 1, backgroundColor: '#141414' }}
        hasTVPreferredFocus
        allowSystemKeyEvents
        allowsDefaultMediaControl
        domStorageEnabled
        javaScriptEnabled
        allowFileAccess={false}
        thirdPartyCookiesEnabled={false}
        mediaPlaybackRequiresUserAction={false}
        mixedContentMode="never"
        userAgent="Mozilla/5.0 (VegaTV/2; Fire TV) AppleWebKit/537.36 TruongFlixTV/1"
        injectedJavaScriptBeforeContentLoaded={fresh && server ? clearSession(server) : undefined}
        source={{ uri: server ? server + '/' + (fresh ? signIn : '') : setup }}
        onPermissionRequest={request => request.deny()}
        onLoad={() => {
          if (splash.current) {
            splash.current = false;
            hideSplash();
          }
        }}
        onLoadStart={({ nativeEvent: { url } }) => {
          if (server && url && url !== 'about:blank' && url !== server &&
              !url.startsWith(server + '/') && !url.startsWith('blob:' + server + '/')) home('redirect');
        }}
        onMessage={({ nativeEvent: { data, url } }) => {
          if (server) {
            if (url && url !== server && !url.startsWith(server + '/')) return;
            if (data === 'ready') {
              loaded(true);
              web.current?.injectJavaScript(watchLogin);
            }
            if (data === 'signed-in') remember(server);
            if (remembered.current && data.startsWith('info:')) {
              const info = serverInfo(data.slice(5));
              if (info && saved.current[0]?.name !== info.name) {
                save(saved.current.map(item => item.url === server ? {...item, name: info.name} : item));
              }
            }
            if (data === 'chooser') home('back');
            return;
          }
          if (url && url.split('#')[0] !== chooser) return;
          if (data === 'exit') BackHandler.exitApp();
          else if (data === 'discover') nearby();
          else if (data.startsWith('forget:')) {
            save(saved.current.filter(item => item.url !== data.slice(7)));
          } else if (setup === chooser && !saved.current.length && data.startsWith('legacy:') && origin(data.slice(7))) {
            setFresh(false);
            open(data.slice(7));
          } else if (origin(data)) {
            setFresh(!saved.current.some(item => item.url === data));
            open(data);
          }
        }}
        onError={({ nativeEvent }) => {
          // Cancelling a pre-seek range request also raises this event.
          // Report the connection failure only for the server document.
          if (!ready && server && (!nativeEvent.url || nativeEvent.url === server || nativeEvent.url.split('#')[0] === server + '/'))
            home('network-' + nativeEvent.code);
        }}
        onHttpError={({ nativeEvent }) => {
          if (server && nativeEvent.isMainFrame) home('http-' + nativeEvent.statusCode);
        }}
      />
      {!!available && (!server || (ready && !announced)) && (
        <View pointerEvents="none" style={{position: 'absolute', bottom: 30, alignSelf: 'center', padding: 18, borderRadius: 10, backgroundColor: '#252525'}}>
          <Text style={{fontSize: 24, color: 'white'}}>TruongFlix TV {available} is available. Install the new VPKG from GitHub.</Text>
        </View>
      )}
    </View>
  );
}
