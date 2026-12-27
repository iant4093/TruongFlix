package app.truongflix.tv;

import android.app.Activity;
import android.graphics.Color;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.*;
import android.text.InputType;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;

import org.json.*;

import java.io.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.*;

/** Library and native player for older devices without a supported WebView. */
public final class Compatibility extends Activity {
    private final ExecutorService work = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private String host = "", auth = "", key = "";
    private String installation;
    private boolean connecting;
    // Only the temporary code belongs on screen. Keep the polling secret
    // in memory until approval, cancellation or expiry.
    private String pairSecret;
    private long pairUntil;
    private final Runnable poll = this::pollPair;
    private int profile, position, epoch;
    private JSONArray profiles, titles;
    private JSONObject stream, playing;
    private VideoView video;
    private LinearLayout column;
    private TextView message;
    private Runnable previous;
    private long tick;
    private int lastPosition;
    private boolean prepared, foreground, paused;
    private int consumedKey = -1;
    private boolean seeking, scheduled;
    private final Runnable commitSeek =
            new Runnable() {
                @Override
                public void run() {
                    if (player == null || !prepared) return;
                    scheduled = false;
                    // Old MediaPlayer releases seek only to keyframes. Native HLS can
                    // also return the right time while displaying the previous segment.
                    // Coalesce repeats, then start the new stream at the requested frame.
                    if (Build.VERSION.SDK_INT < 26 || "hls".equals(stream.optString("mode"))) {
                        double dest = positionSeconds();
                        finishVideo(false, true);
                        open(playing, dest, true, paused);
                        return;
                    }
                    player.setOnSeekCompleteListener(
                            p -> {
                                if (p == player && !scheduled) {
                                    seeking = false;
                                    p.setOnSeekCompleteListener(null);
                                }
                            });
                    seekNative(lastPosition);
                }
            };
    private Posters posters;
    private MediaPlayer player;
    private final Remote remote = new Remote(this::action);
    private TextView overlay;
    private final Runnable hide =
            () -> {
                if (video != null && video.isPlaying()) overlay.setVisibility(View.GONE);
            };

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
                | WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
        host = getIntent().getStringExtra("server");
        if (TV.normalize(host) == null) {
            finish();
            return;
        }
        // Per server, never a device hardware ID or a saved credential.
        installation = getSharedPreferences("TV", 0).getString("compat:" + host, null);
        if (installation == null) installation = UUID.randomUUID().toString().replace("-", "");
        login();
    }

    private int px(int value) {
        return (int) (value * getResources().getDisplayMetrics().density);
    }

    private TextView text(String s, int size) {
        TextView v = new TextView(this);
        v.setTextColor(Color.WHITE);
        v.setText(s);
        v.setTextSize(size);
        v.setPadding(0, 0, 0, px(10));
        column.addView(v);
        return v;
    }

    private void screen(String name, Runnable back) {
        cancelPair();
        if (column != null)
            ((android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
                    .hideSoftInputFromWindow(column.getWindowToken(), 0);
        if (posters != null) {
            posters.close();
            posters = null;
        }
        epoch++;
        previous = back;
        column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setBackgroundColor(0xff141414);
        column.setPadding(px(54), px(28), px(54), px(20));
        setContentView(column);
        text("TRUONGFLIX", 18).setTextColor(0xffff3644);
        text(name, 26);
        message = text("", 14);
    }

    private EditText input(String hint, boolean secret) {
        EditText field = new EditText(this);
        field.setSingleLine(true);
        field.setHint(hint);
        field.setInputType(
                secret
                        ? InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD
                        : InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        column.addView(field);
        return field;
    }

    private Button button(String name, Runnable run) {
        Button b = new Button(this);
        b.setText(name);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        b.setBackgroundColor(0xff343434);
        b.setOnFocusChangeListener((v, f) -> v.setBackgroundColor(f ? 0xffe50914 : 0xff343434));
        b.setOnClickListener(v -> run.run());
        column.addView(b);
        return b;
    }

    private void signOut() {
        if (!auth.isEmpty()) request("/logout", object(), null);
        auth = "";
        key = "";
    }

    private void login() {
        signOut();
        connecting = false;
        screen("Connect to your server", null);
        message.setText(host + "  ·  Use HTTPS or a trusted home network.");
        EditText code = input("Six-digit access code", true);
        // Leave the D-pad free to reach the phone option until Select opens the keyboard.
        code.setShowSoftInputOnFocus(false);
        code.setOnClickListener(v -> {
            code.requestFocus();
            ((android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
                    .showSoftInput(code, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT);
        });
        Runnable connect =
                () -> {
                    if (code.length() != 6) {
                        message.setText("Enter your six-digit access code.");
                        return;
                    }
                    if (connecting) return;
                    connecting = true;
                    request("/login", object("code", code.getText().toString(),
                            "installation", installation), this::signedIn);
                };
        submit(code, "Connect", connect);
        button("Sign in with your phone", this::pairPhone);
    }

    private void signedIn(Object reply) {
        auth = ((JSONObject) reply).optString("token", "");
        if (auth.isEmpty()) {
            connecting = false;
            message.setText("Sign-in failed. Check the server and access code.");
            return;
        }
        request("/profiles", null, r -> {
            profiles = (JSONArray) r;
            getSharedPreferences("TV", 0).edit().putString("compat:" + host, installation).apply();
            Servers.remember(getSharedPreferences("TV", 0), host);
            viewers();
        });
    }

    private void pairPhone() {
        if (connecting) return;
        signOut();
        screen("Sign in with your phone", this::login);
        message.setText(host);
        TextView digits = text("Getting a code…", 36);
        text("On your signed-in phone, open the owner’s profile menu and choose Link a device."
                + " Enter this code within two minutes.", 16);
        button("Use access code", this::login).requestFocus();
        pairSecret = "";
        request("/pair/start", object(), value -> {
            JSONObject ticket = (JSONObject) value;
            String code = ticket.optString("code", "");
            pairSecret = ticket.optString("secret", "");
            int seconds = Math.min(ticket.optInt("expiresIn"), 120);
            if (!code.matches("[0-9]{6}") || pairSecret.isEmpty() || seconds < 1) {
                pairError(0);
                return;
            }
            digits.setText(code);
            pairUntil = SystemClock.elapsedRealtime() + seconds * 1000L;
            main.postDelayed(poll, 1800);
        });
    }

    private void pollPair() {
        if (pairSecret == null) return;
        if (SystemClock.elapsedRealtime() >= pairUntil) {
            pairError(410);
            return;
        }
        request("/pair/status", object("secret", pairSecret, "installation", installation), value -> {
            JSONObject state = (JSONObject) value;
            if (!state.optString("token", "").isEmpty()) {
                pairSecret = null; // A redeemed code is already invalid.
                signedIn(state);
            } else if (state.optBoolean("pending")) main.postDelayed(poll, 2000);
            else pairError(0);
        });
    }

    private void pairError(int status) {
        screen("Sign in with your phone", this::login);
        message.setText(status == 410 ? "This code has expired."
                : status == 429 ? "Wait a minute before requesting another code."
                : "Couldn’t link this TV. Try again or use your server access code.");
        button("New code", this::pairPhone).requestFocus();
        button("Use access code", this::login);
    }

    private void cancelPair() {
        main.removeCallbacks(poll);
        if (pairSecret != null && !pairSecret.isEmpty())
            request("/pair/cancel", object("secret", pairSecret), null);
        pairSecret = null;
    }

    private void submit(EditText field, String name, Runnable action) {
        Runnable send =
                () -> {
                    ((android.view.inputmethod.InputMethodManager)
                                    getSystemService(INPUT_METHOD_SERVICE))
                            .hideSoftInputFromWindow(field.getWindowToken(), 0);
                    action.run();
                };
        field.setImeOptions(EditorInfo.IME_ACTION_GO | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        field.setOnEditorActionListener((v, k, e) -> TV.submit(k, e, send));
        button(name, send);
        field.requestFocus();
    }

    interface Result {
        void accept(Object value);
    }

    interface Pick {
        void select(int index);
    }

    private void list(ArrayList<String> labels, int selected, Pick action) {
        if (labels.isEmpty()) {
            message.setText("No titles in this library.");
            return;
        }
        ListView view = new ListView(this);
        view.setAdapter(
                new ArrayAdapter<String>(this, android.R.layout.simple_list_item_1, labels) {
                    @Override
                    public View getView(int n, View reuse, ViewGroup root) {
                        TextView label = (TextView) super.getView(n, reuse, root);
                        label.setTextColor(Color.WHITE);
                        label.setTextSize(20);
                        return label;
                    }
                });
        view.setSelector(new android.graphics.drawable.ColorDrawable(0xffb20710));
        view.setOnItemClickListener((parent, v, n, id) -> action.select(n));
        column.addView(view);
        view.requestFocus();
        view.setSelection(selected);
    }

    private void viewers() {
        screen("Who’s watching?", this::login);
        ArrayList<String> labels = new ArrayList<>();
        for (int i = 0; i < profiles.length(); i++)
            labels.add(profiles.optJSONObject(i).optString("name"));
        list(
                labels,
                0,
                n -> {
                    JSONObject viewer = profiles.optJSONObject(n);
                    profile = viewer.optInt("id");
                    key = "";
                    position = 0;
                    if (viewer.optBoolean("locked")) {
                        screen(viewer.optString("name"), this::viewers);
                        EditText pin = input("PIN", true);
                        submit(
                                pin,
                                "Unlock",
                                () ->
                                        request(
                                                "/unlock",
                                                object(
                                                        "profile",
                                                        profile,
                                                        "pin",
                                                        pin.getText().toString()),
                                                v -> {
                                                    key = ((JSONObject) v).optString("key");
                                                    load();
                                                }));
                    } else load();
                });
    }

    private String query() {
        return "?profile=" + profile + "&key=" + Uri.encode(key);
    }

    private void load() {
        request(
                "/library" + query(),
                null,
                v -> {
                    titles = ((JSONObject) v).optJSONArray("all");
                    library();
                });
    }

    private void library() {
        screen("Library", this::viewers);
        if (titles == null || titles.length() == 0) {
            message.setText("No titles in this library.");
            return;
        }
        position = Math.min(position, titles.length() - 1);
        GridView grid = new GridView(this);
        int gap = px(10);
        int width = (getResources().getDisplayMetrics().widthPixels - px(108) - 4 * gap) / 5;
        grid.setColumnWidth(width);
        grid.setHorizontalSpacing(gap);
        grid.setVerticalSpacing(gap);
        grid.setNumColumns(5);
        grid.setSelector(new android.graphics.drawable.ColorDrawable(0xffe50914));
        posters = new Posters(this, host, titles, width);
        grid.setAdapter(posters);
        grid.setOnItemSelectedListener(
                new AdapterView.OnItemSelectedListener() {
                    public void onItemSelected(AdapterView<?> parent, View view, int n, long id) {
                        position = n;
                        JSONObject item = titles.optJSONObject(n);
                        message.setText(
                                item.optString("title")
                                        + (item.isNull("year")
                                                ? ""
                                                : "    " + item.optString("year"))
                                        + ("tv".equals(item.optString("kind"))
                                                ? "    TV Show"
                                                : "    Movie"));
                    }

                    public void onNothingSelected(AdapterView<?> parent) {}
                });
        grid.setOnItemClickListener(
                (parent, v, n, id) -> {
                    position = n;
                    request(
                            "/title"
                                    + query()
                                    + "&item="
                                    + Uri.encode(titles.optJSONObject(n).optString("key")),
                            null,
                            v1 -> detail((JSONObject) v1));
                });
        column.addView(grid);
        grid.requestFocus();
        grid.setSelection(position);
        message.setText(titles.optJSONObject(position).optString("title"));
    }

    private void detail(JSONObject data) {
        screen(data.optJSONObject("item").optString("title"), this::library);
        JSONObject suggested = data.optJSONObject("play");
        JSONArray episodes = data.optJSONArray("episodes");
        ArrayList<String> choices = new ArrayList<>();
        if (suggested == null) {
            message.setText("No playable file.");
            return;
        }
        message.setMaxLines(2);
        message.setText(data.optJSONObject("item").optString("overview", ""));
        choices.add(
                (suggested.optDouble("resume", 0) > 0 ? "Resume" : "Play")
                        + "    "
                        + suggested.optString("label"));
        for (int i = 0; i < episodes.length(); i++) {
            JSONObject e = episodes.optJSONObject(i);
            choices.add(
                    "S"
                            + e.optInt("season")
                            + " E"
                            + e.optInt("episode")
                            + "    "
                            + e.optString("title"));
        }
        list(
                choices,
                0,
                n -> {
                    JSONObject item = n == 0 ? suggested : episodes.optJSONObject(n - 1);
                    String type = item.optString("type", "episode");
                    int id = item.optInt("id");
                    boolean resuming =
                            item.optDouble("resume", 0) > 0
                                    || item.optDouble("progress", 0) > 0
                                            && !item.optBoolean("watched");
                    open(
                            object("type", type, "id", id),
                            -1,
                            Build.VERSION.SDK_INT < 26 && resuming);
                });
    }

    private void open(JSONObject item, double at, boolean convert) {
        open(item, at, convert, false);
    }

    private void open(JSONObject item, double at, boolean convert, boolean paused) {
        message.setText("Preparing playback…");
        JSONObject args =
                object(
                        "profile",
                        profile,
                        "key",
                        key,
                        "type",
                        item.optString("type"),
                        "id",
                        item.optInt("id"),
                        "formats",
                        new JSONArray().put("mp4:h264:aac"),
                        "startAtFrame",
                        true,
                        "noBFrames",
                        Build.VERSION.SDK_INT < 26,
                        "forceConversion",
                        convert);
        if (at >= 0)
            try {
                args.put("start", at);
            } catch (JSONException ignored) {
            }
        request("/play", args, s -> start((JSONObject) s, item, convert, paused));
    }

    private void start(JSONObject data, JSONObject item, boolean converted, boolean startPaused) {
        String path = data.optString("url");
        if (!path.startsWith("/stream/") || !foreground) {
            request("/stop", object("token", data.optString("token")), null);
            message.setText("Unable to start playback.");
            return;
        }
        epoch++;
        stream = data;
        paused = startPaused;
        playing = item;
        FrameLayout frame = new FrameLayout(this);
        frame.setBackgroundColor(Color.BLACK);
        final VideoView current = video = new VideoView(this);
        current.setKeepScreenOn(true);
        frame.addView(video, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        overlay = new TextView(this);
        overlay.setText("Preparing playback…");
        overlay.setTextSize(17);
        overlay.setPadding(px(32), px(14), px(32), px(14));
        overlay.setTextColor(Color.WHITE);
        overlay.setBackgroundColor(0xbb0c0c0c);
        frame.addView(overlay, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
        setContentView(frame);
        current.setOnPreparedListener(
                mp -> {
                    if (current != video) return;
                    player = mp;
                    final int start =
                            (int)
                                    Math.round(
                                            1000
                                                    * Math.max(
                                                            0,
                                                            data.optDouble("start", 0)
                                                                    - data.optDouble("offset", 0)));
                    Runnable ready =
                            () -> {
                                if (current != video || prepared) return;
                                prepared = true;
                                lastPosition = video.getCurrentPosition();
                                tick = SystemClock.elapsedRealtime();
                                if (foreground && !paused) video.start();
                                // Ask the decoder for a still even when the new HLS
                                // playlist begins at the requested playback position.
                                else if (paused && start <= 100) seekNative(0);
                                showControls();
                                main.post(progress);
                            };
                    if (start > 100) {
                        mp.setOnSeekCompleteListener(
                                source -> {
                                    source.setOnSeekCompleteListener(null);
                                    ready.run();
                                });
                        seekNative(start);
                        // A decoder that silently rejects the initial seek must not
                        // replace a good saved position with the beginning of the file.
                        main.postDelayed(
                                () -> {
                                    if (current != video || prepared) return;
                                    if (Math.abs(video.getCurrentPosition() - start) < 1000)
                                        ready.run();
                                    else {
                                        finishVideo(false);
                                        message.setText("Couldn’t resume this title.");
                                    }
                                },
                                30000);
                    } else ready.run();
                });
        current.setOnCompletionListener(
                mp -> {
                    if (current == video) finishVideo(true);
                });
        current.setOnErrorListener(
                (mp, a, b) -> {
                    if (current == video) {
                        double at = prepared ? positionSeconds() : data.optDouble("start", 0);
                        finishVideo(false);
                        if (!converted && "direct".equals(data.optString("mode")))
                            open(item, at, true, paused);
                        else message.setText("Cannot play this video.");
                    }
                    return true;
                });
        current.setVideoURI(Uri.parse(host + path));
        current.setOnClickListener(v -> action("start", false, false, false));
        current.requestFocus();
    }

    private void seekNative(int milliseconds) {
        if (Build.VERSION.SDK_INT >= 26) player.seekTo(milliseconds, MediaPlayer.SEEK_CLOSEST);
        else player.seekTo(milliseconds);
    }

    private String elapsed(double time) {
        int s = Math.max(0, (int) time);
        return String.format(Locale.ROOT, "%d:%02d", s / 60, s % 60);
    }

    private double positionSeconds() {
        return Math.max(0, stream.optDouble("offset", 0) + lastPosition / 1000.0);
    }

    private double duration() {
        double duration = stream.optDouble("duration", 0);
        return duration > 0
                ? duration
                : stream.optDouble("offset", 0) + Math.max(0, video.getDuration()) / 1000.0;
    }

    private void updateOverlay() {
        String status =
                (video.isPlaying() ? "Ⅱ   " : "▶   ")
                        + stream.optString("title")
                        + "      "
                        + elapsed(positionSeconds())
                        + " / "
                        + elapsed(duration())
                        + "       ← 10s     OK     10s →";
        // Refreshing unchanged text keeps older TVs redrawing the paused controls
        // and repeatedly notifies accessibility services.
        if (!status.contentEquals(overlay.getText())) overlay.setText(status);
    }

    private void showControls() {
        if (!prepared) return;
        updateOverlay();
        overlay.setVisibility(View.VISIBLE);
        main.removeCallbacks(hide);
        main.postDelayed(hide, 3200);
    }

    private final Runnable progress =
            new Runnable() {
                @Override
                public void run() {
                    if (video == null || !prepared) return;
                    if (!seeking) lastPosition = video.getCurrentPosition();
                    if (overlay.getVisibility() == View.VISIBLE) {
                        updateOverlay();
                    }
                    if (SystemClock.elapsedRealtime() - tick >= 8000) report(false);
                    main.postDelayed(this, 500);
                }
            };

    private void report(boolean completed) {
        if (!prepared || duration() <= 0) return;
        long now = SystemClock.elapsedRealtime();
        int pos = video.getCurrentPosition();
        if (pos > 0 && !seeking) lastPosition = pos;
        JSONObject payload =
                object(
                        "profile",
                        profile,
                        "key",
                        key,
                        "token",
                        stream.optString("token"),
                        "type",
                        playing.optString("type"),
                        "id",
                        playing.optInt("id"),
                        "time",
                        completed ? duration() : positionSeconds(),
                        "duration",
                        duration(),
                        "watched",
                        video.isPlaying() ? Math.min((now - tick) / 1000.0, 10) : 0);
        tick = now;
        request(
                "/progress",
                payload,
                v -> {
                    if (!((JSONObject) v).isNull("blocked")) finishVideo(false);
                });
    }

    private void finishVideo(boolean completed) {
        finishVideo(completed, false);
    }

    private void finishVideo(boolean completed, boolean replacing) {
        if (video == null) return;
        remote.reset();
        main.removeCallbacks(commitSeek);
        main.removeCallbacks(progress);
        main.removeCallbacks(hide);
        report(completed);
        request("/stop", object("token", stream.optString("token")), null);
        prepared = false;
        player = null;
        seeking = false;
        scheduled = false;
        VideoView old = video;
        video = null;
        old.stopPlayback();
        stream = null;
        if (replacing) {
            // Leave the player overlay in place during a seek instead of flashing
            // the library and loading all its posters. Back cancels the new stream.
            epoch++;
            previous = this::library;
            message = overlay;
            message.setVisibility(View.VISIBLE);
        } else library();
    }

    private void action(String name, boolean release, boolean repeated, boolean controller) {
        if (release || video == null) return;
        if (name.equals("back") || name.equals("stop")) {
            finishVideo(false);
            return;
        }
        if (!prepared) return;
        if (name.equals("left")
                || name.equals("seekBack")
                || name.equals("right")
                || name.equals("seekForward")) {
            double dest =
                    Math.max(
                            0,
                            Math.min(
                                    duration() - 0.5,
                                    positionSeconds()
                                            + ((name.equals("left") || name.equals("seekBack"))
                                                    ? -10
                                                    : 10)));
            double offset = stream.optDouble("offset", 0);
            lastPosition = (int) Math.round(1000 * (dest - offset));
            seeking = true;
            scheduled = true;
            main.removeCallbacks(commitSeek);
            main.postDelayed(commitSeek, 120);
        } else if (!repeated) {
            if (name.equals("next") && stream.optJSONObject("next") != null) {
                JSONObject next = stream.optJSONObject("next");
                finishVideo(false);
                open(next, -1, false);
                return;
            }
            boolean toggle = name.equals("accept") || name.equals("start");
            if (name.equals("pause") || toggle && !paused) {
                paused = true;
                report(false);
                video.pause();
            } else if (name.equals("play") || toggle) {
                paused = false;
                video.start();
                tick = SystemClock.elapsedRealtime();
            }
        }
        showControls();
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        if (e.getAction() == KeyEvent.ACTION_UP && e.getKeyCode() == consumedKey) {
            consumedKey = -1;
            if (video != null) remote.key(e);
            return true;
        }
        if (video != null && remote.key(e)) {
            if (e.getAction() == KeyEvent.ACTION_DOWN) consumedKey = e.getKeyCode();
            return true;
        }
        if (e.getKeyCode() == KeyEvent.KEYCODE_BUTTON_B) {
            if (e.getAction() == KeyEvent.ACTION_UP) onBackPressed();
            return true;
        }
        return super.dispatchKeyEvent(e);
    }

    @Override
    public boolean dispatchGenericMotionEvent(MotionEvent e) {
        return video != null && remote.motion(e) || super.dispatchGenericMotionEvent(e);
    }

    @Override
    public void onBackPressed() {
        if (video != null) finishVideo(false);
        else if (previous != null) previous.run();
        else finish();
    }

    @Override
    protected void onPause() {
        foreground = false;
        if (pairSecret != null) login();
        remote.reset();
        if (video != null && prepared) {
            paused = true;
            report(false);
            video.pause();
        }
        super.onPause();
    }

    @Override
    protected void onStop() {
        if (video != null) finishVideo(false);
        super.onStop();
    }

    @Override
    protected void onResume() {
        super.onResume();
        foreground = true;
    }

    @Override
    protected void onDestroy() {
        epoch++;
        cancelPair();
        main.removeCallbacksAndMessages(null);
        if (posters != null) posters.close();
        if (stream != null) request("/stop", object("token", stream.optString("token")), null);
        signOut();
        work.shutdown();
        super.onDestroy();
    }

    private static JSONObject object(Object... pairs) {
        JSONObject out = new JSONObject();
        try {
            for (int i = 0; i < pairs.length; i += 2) out.put((String) pairs[i], pairs[i + 1]);
        } catch (JSONException e) {
            throw new IllegalArgumentException(e);
        }
        return out;
    }

    private void request(String route, JSONObject payload, Result result) {
        final int version = epoch;
        final String server = host, bearer = auth;
        boolean pairing = route.startsWith("/pair/");
        // A start reply can arrive even after Back destroyed this activity.
        // Send its cancellation independently of any pending status request.
        Executor executor = "/pair/cancel".equals(route)
                ? task -> new Thread(task, "tv-pair-cancel").start() : work;
        executor.execute(
                () -> {
                    HttpURLConnection c = null;
                    int status = 0;
                    try {
                        c = (HttpURLConnection) new URL(server + "/api" + route).openConnection();
                        c.setInstanceFollowRedirects(false);
                        c.setConnectTimeout(8000);
                        c.setReadTimeout(pairing ? 8000 : 35000);
                        if (!pairing) c.setRequestProperty("X-TF-Token", bearer);
                        c.setRequestProperty("User-Agent", "TruongFlix " + TV.PLATFORM);
                        if (payload != null) {
                            c.setDoOutput(true);
                            c.setRequestProperty("Content-Type", "application/json");
                            try (OutputStream out = c.getOutputStream()) {
                                out.write(payload.toString().getBytes("UTF-8"));
                            }
                        }
                        status = c.getResponseCode();
                        if (status != 200)
                            throw new IOException(
                                    "Request failed ("
                                            + status
                                            + "). Check access or reconnect.");
                        StringBuilder body = new StringBuilder();
                        try (BufferedReader reader =
                                new BufferedReader(
                                        new InputStreamReader(c.getInputStream(), "UTF-8"))) {
                            char[] buf = new char[4096];
                            int len;
                            while ((len = reader.read(buf)) != -1) {
                                if (body.length() + len > (pairing ? 4096 : 16 * 1024 * 1024))
                                    throw new IOException("Reply too large");
                                body.append(buf, 0, len);
                            }
                        }
                        Object value = new JSONTokener(body.toString()).nextValue();
                        if (result != null)
                            main.post(
                                    () -> {
                                        if (version == epoch && !isDestroyed()) {
                                            try {
                                                result.accept(value);
                                            } catch (RuntimeException invalid) {
                                                if (pairing) pairError(0);
                                                else message.setText("Unexpected server response.");
                                            }
                                        } else if ("/pair/start".equals(route) && value instanceof JSONObject) {
                                            String secret = ((JSONObject) value).optString("secret", "");
                                            if (!secret.isEmpty())
                                                request("/pair/cancel", object("secret", secret), null);
                                        } else if ("/play".equals(route)
                                                && value instanceof JSONObject
                                                && !work.isShutdown()) {
                                            request(
                                                    "/stop",
                                                    object(
                                                            "token",
                                                            ((JSONObject) value)
                                                                    .optString("token")),
                                                    null);
                                        }
                                    });
                    } catch (Exception e) {
                        final int failure = status;
                        main.post(
                                () -> {
                                    if (version == epoch && result != null) {
                                        if (pairing) {
                                            pairError(failure);
                                            return;
                                        }
                                        if ("/login".equals(route) || "/profiles".equals(route)) {
                                            connecting = false;
                                            signOut();
                                        }
                                        if (video != null) finishVideo(false);
                                        message.setText(
                                                "Could not reach the server or access this title."
                                                    + " Check your address and code.");
                                    }
                                });
                    } finally {
                        if (c != null) c.disconnect();
                    }
                });
    }
}
