import React, { useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, Text, View } from 'react-native';
import { WebView } from '@amazon-devices/webview';
import { useHideSplashScreenCallback, usePreventHideSplashScreen } from '@amazon-devices/react-native-kepler';

import { version } from '../package.json';

const feed = 'https://github.com/iant4093/TruongFlix/releases/latest/download/tv-latest.json';

function newer(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string' || !/^\d+\.\d+\.\d+$/.test(candidate)) return false;
  const installed = version.split('.').map(Number);
  const next = candidate.split('.').map(Number);
  const changed = next.findIndex((part, i) => part !== installed[i]);
  return changed >= 0 && next[changed] > installed[changed];
}

const chooser = 'file:///pkg/assets/index.html';
const origin = /^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?$/i;

export function App() {
  const web = useRef<React.ElementRef<typeof WebView>>(null);
  usePreventHideSplashScreen();
  const splash = useRef(true);
  const hideSplash = useHideSplashScreenCallback();
  const [server, open] = useState('');
  const [message, notify] = useState('');
  const [ready, loaded] = useState(false);
  const [available, setAvailable] = useState('');
  const [announced, setAnnounced] = useState(false);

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
    notify(reason);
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

  // A remote page can only signal readiness or return to the bundled chooser.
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
        source={{ uri: server ? server + '/' : chooser + (message ? '#' + message : '') }}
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
            if (data === 'ready') loaded(true);
            if (data === 'chooser') home('back');
            return;
          }
          if (url && url.split('#')[0] !== chooser) return;
          if (data === 'exit') BackHandler.exitApp();
          else if (data.length < 300 && origin.test(data)) open(data);
        }}
        onError={({ nativeEvent }) => {
          // Cancelling a pre-seek range request also raises this event.
          // Report the connection failure only for the server document.
          if (!ready && server && (!nativeEvent.url || nativeEvent.url === server || nativeEvent.url === server + '/'))
            home('network-' + nativeEvent.code);
        }}
        onHttpError={({ nativeEvent }) => {
          if (server && nativeEvent.isMainFrame) home('http-' + nativeEvent.statusCode);
        }}
      />
      {!!available && (!server || (ready && !announced)) && (
        <View pointerEvents="none" style={{position: 'absolute', bottom: 30, alignSelf: 'center', padding: 18, borderRadius: 10, backgroundColor: '#252525'}}>
          <Text style={{fontSize: 24, color: 'white'}}>TruongFlix TV {available} is available. See Settings › Devices on your computer.</Text>
        </View>
      )}
    </View>
  );
}
