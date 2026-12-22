import React, { useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, View } from 'react-native';
import { WebView } from '@amazon-devices/webview';
import { useHideSplashScreenCallback, usePreventHideSplashScreen } from '@amazon-devices/react-native-kepler';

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
    </View>
  );
}
