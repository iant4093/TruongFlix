package app.truongflix.tv;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.text.InputType;
import android.text.TextUtils;
import android.view.*;
import android.view.inputmethod.*;
import android.webkit.*;
import android.widget.*;

import java.net.URI;
import java.util.Locale;
import java.util.Map;

/**
 * Server chooser and remote host for the same React app as the browser. The selected server gets a
 * normal web origin, never a JavaScript interface.
 */
public final class TV extends Activity {
    static final String PLATFORM =
            Build.MODEL != null && Build.MODEL.startsWith("AFT") ? "Fire TV" : "Android TV";
    private static final int RED = 0xffe50914;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Remote remote = new Remote(this::press);
    private final Runnable checkLogin = this::checkLogin;
    private MediaSession media;
    private WebView web;
    private String server = "";
    private boolean ready, foreground, remembered, returning;
    private EditText address;
    private TextView status;
    private int generation;
    private Updates update;
    private Button install;
    private boolean downloading;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
                | WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
        getWindow().getDecorView().setBackgroundColor(0xff141414);
        media = new MediaSession(this, "TruongFlix TV");
        media.setCallback(
                new MediaSession.Callback() {
                    @Override
                    public void onPlay() {
                        press("play", false, false, false);
                    }

                    @Override
                    public void onPause() {
                        press("pause", false, false, false);
                    }

                    @Override
                    public void onSkipToNext() {
                        press("next", false, false, false);
                    }

                    @Override
                    public void onSkipToPrevious() {
                        press("previous", false, false, false);
                    }

                    @Override
                    public void onFastForward() {
                        press("seekForward", false, false, false);
                    }

                    @Override
                    public void onRewind() {
                        press("seekBack", false, false, false);
                    }

                    @Override
                    public void onStop() {
                        press("stop", false, false, false);
                    }

                    @Override
                    public boolean onMediaButtonEvent(Intent intent) {
                        KeyEvent event = intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                        return event != null && remote.key(event);
                    }
                },
                handler);
        media.setPlaybackState(
                new PlaybackState.Builder()
                        .setActions(
                                PlaybackState.ACTION_PLAY_PAUSE
                                        | PlaybackState.ACTION_PLAY
                                        | PlaybackState.ACTION_PAUSE
                                        | PlaybackState.ACTION_STOP
                                        | PlaybackState.ACTION_SKIP_TO_NEXT
                                        | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                                        | PlaybackState.ACTION_FAST_FORWARD
                                        | PlaybackState.ACTION_REWIND)
                        .build());
        server = normalize(getPreferences(0).getString("server", ""));
        if (server != null) open(server);
        else chooser("");
        new Thread(
                        () -> {
                            Updates available = Updates.check(getApplicationContext());
                            if (available != null)
                                runOnUiThread(
                                        () -> {
                                            update = available;
                                            showUpdate();
                                        });
                        },
                        "tv-update-check")
                .start();
    }

    private void showUpdate() {
        if (update == null || isFinishing() || isDestroyed()) return;
        if (web == null && install != null) {
            install.setText("Install update  " + update.version);
            install.setVisibility(View.VISIBLE);
        } else if (web != null
                && ready
                && foreground
                && !update.version.equals(getPreferences(0).getString("notice", ""))) {
            getPreferences(0).edit().putString("notice", update.version).apply();
            Toast.makeText(
                            this,
                            "TruongFlix TV "
                                    + update.version
                                    + " is available. Open the server screen to update.",
                            Toast.LENGTH_LONG)
                    .show();
        }
    }

    private void installUpdate() {
        if (update == null || downloading || web != null) return;
        try {
            if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
                status.setText("Allow installs for TruongFlix, then select the update again.");
                startActivity(
                        new Intent(
                                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + getPackageName())));
                return;
            }
        } catch (RuntimeException e) {
            status.setText("See the TV setup guide on GitHub for installation help.");
            return;
        }
        downloading = true;
        status.setText("Downloading and verifying TruongFlix TV…");
        int request = generation;
        new Thread(
                        () -> {
                            try {
                                PackageInstaller.Session pending =
                                        update.stage(getApplicationContext());
                                runOnUiThread(
                                        () -> {
                                            downloading = false;
                                            try (PackageInstaller.Session session = pending) {
                                                if (!foreground
                                                        || request != generation
                                                        || isFinishing()
                                                        || isDestroyed()) {
                                                    session.abandon();
                                                    return;
                                                }
                                                status.setText("Confirm the update on your TV.");
                                                Updates.confirm(this, session);
                                            } catch (RuntimeException e) {
                                                status.setText(
                                                        "Couldn’t open the installer. Install the"
                                                            + " latest APK from GitHub.");
                                            }
                                        });
                            } catch (Exception e) {
                                runOnUiThread(
                                        () -> {
                                            downloading = false;
                                            if (request == generation && !isDestroyed())
                                                status.setText(
                                                        "Couldn’t verify the update. Check your"
                                                            + " connection and try again.");
                                        });
                            }
                        },
                        "tv-update-download")
                .start();
    }

    // Server paths, credentials and query strings aren't part of the origin.
    static String normalize(String value) {
        if (value == null || value.trim().isEmpty()) return null;
        String raw = value.trim();
        if (raw.length() >= 300) return null;
        boolean bare = !raw.contains("://");
        if (bare) raw = "http://" + raw;
        try {
            URI uri = new URI(raw).parseServerAuthority();
            String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
            if ((!scheme.equals("http") && !scheme.equals("https"))
                    || uri.getHost() == null
                    || uri.getRawAuthority().endsWith(":")
                    || uri.getRawUserInfo() != null
                    || uri.getRawQuery() != null
                    || uri.getRawFragment() != null
                    || !(uri.getRawPath().isEmpty() || uri.getRawPath().equals("/"))
                    || uri.getPort() == 0
                    || uri.getPort() > 65535) return null;
            int port = uri.getPort();
            if (bare && port == -1) port = 8732;
            return scheme
                    + "://"
                    + uri.getHost().toLowerCase(Locale.ROOT)
                    + (port == -1 || (scheme.equals("http") ? port == 80 : port == 443)
                            ? ""
                            : ":" + port);
        } catch (Exception ignored) {
            return null;
        }
    }

    private boolean sameOrigin(Uri uri) {
        return uri != null
                && server.equals(normalize(uri.getScheme() + "://" + uri.getEncodedAuthority()));
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable paint(int color, boolean focused) {
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(color);
        bg.setCornerRadius(dp(6));
        bg.setStroke(dp(focused ? 2 : 1), focused ? Color.WHITE : 0x30ffffff);
        return bg;
    }

    private TextView label(LinearLayout box, String content, int size, int color) {
        TextView v = new TextView(this);
        v.setText(content);
        v.setGravity(Gravity.CENTER);
        v.setTextColor(color);
        v.setTextSize(size);
        v.setPadding(0, dp(3), 0, dp(6));
        box.addView(v);
        return v;
    }

    private Button button(LinearLayout box, String text, int color, Runnable action) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextColor(Color.WHITE);
        b.setTextSize(15);
        b.setAllCaps(false);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setBackground(paint(color, false));
        b.setOnFocusChangeListener(
                (v, on) -> v.setBackground(paint(on && color != RED ? 0xff464646 : color, on)));
        if (action != null) b.setOnClickListener(v -> action.run());
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, dp(43));
        p.topMargin = dp(10);
        box.addView(b, p);
        return b;
    }

    private void chooser(String problem) {
        closeWeb();
        if (server == null) server = "";
        FrameLayout root = new FrameLayout(this);
        root.setBackground(
                new GradientDrawable(
                        GradientDrawable.Orientation.TL_BR,
                        new int[] {0xff300e10, 0xff141414, 0xff101010}));
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        scroll.setPadding(dp(8), dp(18), dp(8), dp(18));
        root.addView(scroll, new FrameLayout.LayoutParams(dp(420), -1, Gravity.CENTER));
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        scroll.addView(box, new ScrollView.LayoutParams(-1, -2));
        label(box, "TRUONGFLIX", 23, RED)
                .setTypeface(Typeface.create("sans-serif-condensed", Typeface.BOLD));
        label(box, "Connect to your server", 26, Color.WHITE).setTypeface(Typeface.DEFAULT_BOLD);
        status =
                label(
                        box,
                        problem.isEmpty()
                                ? "Find your server address in Settings › Devices."
                                : problem,
                        14,
                        problem.isEmpty() ? 0xffc7c7c7 : 0xffff8383);
        address = new EditText(this);
        address.setSingleLine(true);
        address.setTextSize(17);
        address.setTextColor(Color.WHITE);
        address.setHintTextColor(0xffaaaaaa);
        address.setHint("computer.local or 192.168.1.20");
        address.setContentDescription("Server address");
        address.setText(server);
        address.setSelectAllOnFocus(true);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        // Merely moving focus onto the field must not trap the D-pad in the
        // system keyboard. Select it to type or move down to a saved server.
        address.setShowSoftInputOnFocus(false);
        address.setOnClickListener(v -> {
            address.requestFocus();
            ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
                    .showSoftInput(address, InputMethodManager.SHOW_IMPLICIT);
        });
        address.setImeOptions(EditorInfo.IME_ACTION_GO | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        address.setPadding(dp(13), 0, dp(13), 0);
        address.setBackground(paint(0xff202020, false));
        address.setOnFocusChangeListener((v, focus) -> v.setBackground(paint(0xff202020, focus)));
        address.setOnEditorActionListener(
                (v, action, event) -> submit(action, event, () -> connect(false)));
        box.addView(address, new LinearLayout.LayoutParams(-1, dp(47)));
        Button connect = button(box, problem.isEmpty() ? "Connect" : "Retry", RED, () -> connect(false));
        if (!server.isEmpty()) {
            Button change = button(box, "Change address", 0xff242424, null);
            change.setOnClickListener(v -> {
                address.setText("");
                address.performClick();
                change.setVisibility(View.GONE);
                connect.setText("Connect");
                status.setText("Find your server address in Settings › Devices.");
                status.setTextColor(0xffc7c7c7);
            });
        }
        button(box, "Compatibility player", 0xff242424, () -> connect(true));
        Map<String, String> saved = Servers.saved(getPreferences(0));
        if (!saved.isEmpty()) {
            section(box, "Saved servers");
            for (Map.Entry<String, String> entry : saved.entrySet())
                serverRow(box, entry.getKey(), entry.getValue(), true);
        }
        section(box, "Nearby servers");
        LinearLayout nearby = new LinearLayout(this);
        nearby.setOrientation(LinearLayout.VERTICAL);
        box.addView(nearby, new LinearLayout.LayoutParams(-1, -2));
        Button search = button(box, "Search again", 0xff242424, null);
        search.setOnClickListener(v -> discover(nearby, search));
        install = button(box, "", 0xff242424, this::installUpdate);
        install.setVisibility(View.GONE);
        showUpdate();
        label(box, "Use HTTPS or a trusted home network.", 12, 0xffababab);
        setContentView(root);
        if (server.isEmpty()) address.requestFocus();
        else connect.requestFocus();
        root.post(() -> {
            if (web == null && foreground && !returning && root.isAttachedToWindow())
                discover(nearby, search);
        });
    }

    private void discover(LinearLayout nearby, Button search) {
        if (search.getTag() != null) return;
        search.setTag(true);
        search.setText("Looking on this network…");
        int setup = generation;
        new Thread(() -> {
            Map<String, String> found = Servers.nearby();
            runOnUiThread(() -> {
                if (setup != generation || isDestroyed() || isFinishing()) return;
                for (String url : Servers.saved(getPreferences(0)).keySet()) found.remove(url);
                if (nearby.hasFocus()) search.requestFocus();
                nearby.removeAllViews();
                for (Map.Entry<String, String> entry : found.entrySet())
                    serverRow(nearby, entry.getKey(), entry.getValue(), false);
                search.setTag(null);
                search.setText(found.isEmpty() ? "No new servers found  ·  Search again" : "Search again");
            });
        }, "tv-discovery").start();
    }

    private void section(LinearLayout box, String title) {
        TextView heading = label(box, title, 14, 0xffc7c7c7);
        heading.setPadding(0, dp(15), 0, 0);
        heading.setTypeface(Typeface.DEFAULT_BOLD);
    }

    private void serverRow(LinearLayout box, String url, String name, boolean saved) {
        LinearLayout row = new LinearLayout(this);
        box.addView(row, new LinearLayout.LayoutParams(-1, -2));
        Button choose = button(row, Servers.label(url, name), 0xff242424, () -> open(url));
        choose.setSingleLine();
        choose.setEllipsize(TextUtils.TruncateAt.START);
        choose.setPadding(dp(10), 0, dp(10), 0);
        LinearLayout.LayoutParams params = (LinearLayout.LayoutParams) choose.getLayoutParams();
        params.width = 0;
        params.weight = 1;
        if (!saved) return;
        Button forget = button(row, "Forget", 0xff242424, () ->
                new AlertDialog.Builder(this)
                        .setTitle("Forget server?")
                        .setMessage("Remove " + url + " from this TV’s saved servers?")
                        .setNegativeButton("Cancel", null)
                        .setPositiveButton("Forget", (dialog, which) -> {
                            Servers.forget(getPreferences(0), url);
                            if (server.equals(url)) server = getPreferences(0).getString("server", "");
                            chooser("");
                        }).show());
        forget.setContentDescription("Forget " + url);
        LinearLayout.LayoutParams side = (LinearLayout.LayoutParams) forget.getLayoutParams();
        side.width = dp(84);
        side.leftMargin = dp(8);
    }

    // Older TV keyboards report Enter as IME_NULL, with separate key down/up events.
    static boolean submit(int action, KeyEvent event, Runnable send) {
        if (event != null
                && (event.getKeyCode() == KeyEvent.KEYCODE_ENTER
                        || event.getKeyCode() == KeyEvent.KEYCODE_NUMPAD_ENTER)) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0)
                send.run();
            return true;
        }
        if (action != EditorInfo.IME_ACTION_GO && action != EditorInfo.IME_ACTION_DONE)
            return false;
        send.run();
        return true;
    }

    private void connect(boolean compatibility) {
        String value = normalize(address.getText().toString());
        if (value == null) {
            status.setText("Enter a host name or IP address, without a path or sign-in details.");
            status.setTextColor(0xffff8383);
            address.requestFocus();
            return;
        }
        server = value;
        ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
                .hideSoftInputFromWindow(address.getWindowToken(), 0);
        if (compatibility) useCompatibility();
        else open(value);
    }

    private void useCompatibility() {
        // Keep the address picker underneath the player so Back can change servers.
        chooser("");
        returning = true;
        startActivity(new Intent(this, Compatibility.class).putExtra("server", server));
    }

    private void open(String origin) {
        closeWeb();
        server = normalize(origin);
        if (server == null) {
            server = "";
            chooser("Invalid server address.");
            return;
        }
        final int session = ++generation;
        final WebView view;
        try {
            view = new WebView(this);
        } catch (RuntimeException | LinkageError error) {
            useCompatibility();
            return;
        }
        web = view;
        install = null;
        address = null;
        status = null;
        WebSettings settings = view.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportZoom(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setTextZoom(100);
        settings.setUserAgentString(
                settings.getUserAgentString() + " " + PLATFORM + " TruongFlixTV/1");
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false);
        view.setBackgroundColor(0xff141414);
        view.setOnLongClickListener(v -> true);
        view.setWebViewClient(
                new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, String url) {
                        return !sameOrigin(Uri.parse(url));
                    }

                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        return !sameOrigin(req.getUrl());
                    }

                    @Override
                    public void onPageStarted(WebView v, String url, android.graphics.Bitmap icon) {
                        if (v != web) return;
                        ready = false;
                        if (!sameOrigin(Uri.parse(url))) {
                            v.stopLoading();
                            problem(v, "The server tried to open another site.");
                        }
                    }

                    @Override
                    public void onPageFinished(WebView v, String url) {
                        if (v == web && sameOrigin(Uri.parse(url))) checkReady(view, session, 0);
                    }

                    @Override
                    public void onReceivedError(
                            WebView v, WebResourceRequest req, WebResourceError error) {
                        if (req.isForMainFrame())
                            problem(v, "Couldn’t connect. Check the server and your network.");
                    }

                    @Override
                    public void onReceivedHttpError(
                            WebView v, WebResourceRequest req, WebResourceResponse response) {
                        if (req.isForMainFrame())
                            problem(v, "Server returned HTTP " + response.getStatusCode() + ". Check the address.");
                    }

                    @Override
                    public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                        problem(
                                v,
                                "The TV browser closed. Reconnect or try the compatibility"
                                        + " player.");
                        return true;
                    }
                });
        view.setWebChromeClient(
                new WebChromeClient() {
                    @Override
                    public android.graphics.Bitmap getDefaultVideoPoster() {
                        return null;
                    }

                    @Override
                    public void onPermissionRequest(PermissionRequest request) {
                        request.deny();
                    }

                    @Override
                    public void onProgressChanged(WebView v, int progress) {
                        if (progress > 75 && !ready && v == web) checkReady(view, session, 0);
                    }
                });
        view.setDownloadListener((url, userAgent, cd, mime, length) -> {});
        FrameLayout root = new FrameLayout(this);
        root.addView(view);
        ProgressBar spinner = new ProgressBar(this);
        spinner.setTag("loading");
        root.addView(spinner, new FrameLayout.LayoutParams(dp(48), dp(48), Gravity.CENTER));
        setContentView(root);
        view.requestFocus();
        boolean known = server.equals(getPreferences(0).getString("server", ""))
                || Servers.saved(getPreferences(0)).containsKey(server);
        view.loadUrl(server + (known ? "/" : "/#tf-tv-sign-in"));
        handler.postDelayed(
                () -> {
                    if (web == view && !ready)
                        chooser(
                                "Server unavailable. Update TruongFlix or try the compatibility"
                                        + " player.");
                },
                25000);
    }

    private void problem(WebView v, String message) {
        handler.post(
                () -> {
                    if (web == v) chooser(message);
                });
    }

    private void checkReady(WebView view, int session, int count) {
        if (session != generation || ready || web != view) return;
        // Older Fire OS and Android TV browsers cannot execute the module entry
        // point. Detect the features before waiting for a UI that will never mount.
        view.evaluateJavascript(
                // A legacy page leaves the sign-in fragment intact. Drop only this
                // origin's previous browser session before showing its library.
                "(function(){if(location.hash==='#tf-tv-sign-in' &&"
                        + " document.documentElement.dataset.tvReady==='true'){"
                        + "history.replaceState(history.state,'','/');"
                        + "sessionStorage.removeItem('tf-remote-who');"
                        + "if(localStorage.getItem('tf-remote-token')){"
                        + "localStorage.removeItem('tf-remote-token');"
                        + "document.documentElement.dataset.tvReady='false';location.reload();return false;}}"
                        + "return ('noModule' in document.createElement('script') &&"
                        + " typeof AbortController==='function') ?"
                        + " (document.documentElement.dataset.tvReady==='true' &&"
                        + " !!document.querySelector('#root > *')) : 'legacy';})()",
                value -> {
                    if (session != generation || web != view || ready) return;
                    if ("\"legacy\"".equals(value)) {
                        if (foreground) useCompatibility();
                        else chooser("This TV needs the compatibility player.");
                    } else if ("true".equals(value)) {
                        ready = true;
                        View spinner = getWindow().getDecorView().findViewWithTag("loading");
                        if (spinner != null) spinner.setVisibility(View.GONE);
                        checkLogin();
                        media.setActive(foreground);
                        showUpdate();
                    } else if (count < 50)
                        handler.postDelayed(() -> checkReady(view, session, count + 1), 200);
                });
    }

    // A reachable sign-in page isn't a successful connection yet. Support older
    // servers by recognizing their signed-in screens without reading any secrets.
    private void checkLogin() {
        WebView view = web;
        if (!ready || view == null || remembered || !foreground) return;
        view.evaluateJavascript(
                "document.documentElement.dataset.tfSignedIn==='true'||"
                        + "!!document.querySelector('[data-tv-entry=profiles],[data-tv-card]')",
                value -> {
                    if (!ready || web != view || remembered) return;
                    handler.removeCallbacks(checkLogin);
                    if ("true".equals(value)) {
                        remembered = true;
                        Servers.remember(getPreferences(0), server);
                    } else if (foreground) handler.postDelayed(checkLogin, 1000);
                });
    }

    private void closeWeb() {
        ++generation;
        remote.reset();
        ready = false;
        remembered = false;
        media.setActive(false);
        handler.removeCallbacksAndMessages(null);
        if (web == null) return;
        WebView old = web;
        web = null;
        if (old.getParent() instanceof ViewGroup) ((ViewGroup) old.getParent()).removeView(old);
        old.destroy();
    }

    // Only fixed button names travel to the web app. The return value handles
    // Back at the root and requests the system IME for a focused text field.
    private void press(String action, boolean release, boolean repeat, boolean controller) {
        final WebView view = web;
        if (!foreground) return;
        if (view == null) {
            // Hat switches and analogue sticks arrive as joystick motion on some TVs.
            if (!controller || release) return;
            int code;
            switch (action) {
                case "up": code = KeyEvent.KEYCODE_DPAD_UP; break;
                case "down": code = KeyEvent.KEYCODE_DPAD_DOWN; break;
                case "left": code = KeyEvent.KEYCODE_DPAD_LEFT; break;
                case "right": code = KeyEvent.KEYCODE_DPAD_RIGHT; break;
                default: return;
            }
            super.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, code));
            super.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, code));
            return;
        }
        if (!ready) {
            if ("back".equals(action)) chooser("");
            return;
        }
        String script =
                "(function(){var el=document.activeElement;"
                        + ("accept".equals(action) && !release
                                ? "if(el &&"
                                      + " el.matches('input:not([type=range],[type=checkbox],[type=radio]),textarea,[contenteditable=true]'))return"
                                      + " 'keyboard';"
                                : "")
                        + "return window.dispatchEvent(new"
                        + " CustomEvent('tf-tv-input',{cancelable:true,detail:{action:'"
                        + action
                        + "',release:"
                        + release
                        + ",repeat:"
                        + repeat
                        + ",controller:"
                        + controller
                        + "}}))?'root':'handled'})()";
        view.evaluateJavascript(
                script,
                result -> {
                    if (view != web || release) return;
                    if ("\"keyboard\"".equals(result)) {
                        view.requestFocus();
                        ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
                                .showSoftInput(view, InputMethodManager.SHOW_IMPLICIT);
                    } else if ("back".equals(action) && !repeat && "\"root\"".equals(result))
                        chooser("");
                });
    }

    private void disconnect() {
        WebView view = web;
        if (!ready || view == null) {
            chooser("");
            return;
        }
        remote.reset();
        media.setActive(false);
        view.evaluateJavascript("window.dispatchEvent(new Event('tf-tv-disconnect'))", null);
        handler.postDelayed(
                () -> {
                    if (view == web) chooser("");
                },
                500);
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (web != null && event.getKeyCode() == KeyEvent.KEYCODE_MENU) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0)
                disconnect();
            return true;
        }
        if (web != null && remote.key(event)) return true;
        if (web == null && event.getKeyCode() == KeyEvent.KEYCODE_BUTTON_B) {
            if (event.getAction() == KeyEvent.ACTION_UP) finish();
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    public boolean dispatchGenericMotionEvent(MotionEvent event) {
        return remote.motion(event) || super.dispatchGenericMotionEvent(event);
    }

    @Override
    public void onBackPressed() {
        if (web != null) press("back", false, false, false);
        else finish();
    }

    @Override
    protected void onPause() {
        checkLogin();
        foreground = false;
        handler.removeCallbacks(checkLogin);
        remote.reset();
        media.setActive(false);
        if (web != null) {
            web.evaluateJavascript("window.dispatchEvent(new Event('tf-tv-background'))", null);
            web.onPause();
        }
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        foreground = true;
        if (returning) {
            returning = false;
            chooser("");
        }
        if (web != null) {
            web.onResume();
            checkLogin();
        }
        media.setActive(ready);
        showUpdate();
    }

    @Override
    protected void onDestroy() {
        closeWeb();
        media.release();
        super.onDestroy();
    }
}
