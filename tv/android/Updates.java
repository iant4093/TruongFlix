package app.truongflix.tv;

import android.app.PendingIntent;
import android.content.*;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.os.Build;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;

/**
 * Only the native server picker can start an install. Web content never receives this capability.
 */
public final class Updates {
    private static final String RELEASES = "https://github.com/iant4093/TruongFlix/releases/";
    private static final long DAY = 86_400_000L;
    final String version;
    private final String hash;

    private Updates(String version, String hash) {
        this.version = version;
        this.hash = hash;
    }

    private static PackageInfo installed(Context context) throws Exception {
        return context.getPackageManager()
                .getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNATURES);
    }

    private static byte[] read(String url, int limit) throws Exception {
        URL target = new URL(url);
        for (int i = 0; i < 5; i++) {
            if (!target.getProtocol().equals("https")
                    || !(target.getHost().equals("github.com")
                            || target.getHost().endsWith(".githubusercontent.com")))
                throw new IOException("Invalid release host");
            HttpURLConnection connection = (HttpURLConnection) target.openConnection();
            try {
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(5000);
                connection.setReadTimeout(10000);
                connection.setRequestProperty("User-Agent", "TruongFlix-TV");
                int status = connection.getResponseCode();
                if (status >= 300 && status < 400) {
                    target = new URL(target, connection.getHeaderField("Location"));
                    continue;
                }
                if (status != 200 || connection.getContentLength() > limit)
                    throw new IOException("Release unavailable");
                try (InputStream in = connection.getInputStream()) {
                    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                    byte[] buffer = new byte[8192];
                    int n;
                    while ((n = in.read(buffer)) != -1) {
                        if (bytes.size() + n > limit) throw new IOException("Update too large");
                        bytes.write(buffer, 0, n);
                    }
                    return bytes.toByteArray();
                }
            } finally {
                connection.disconnect();
            }
        }
        throw new IOException("Too many redirects");
    }

    static Updates check(Context context) {
        SharedPreferences prefs = context.getSharedPreferences("updates", Context.MODE_PRIVATE);
        long age = System.currentTimeMillis() - prefs.getLong("checked", 0);
        if (age < 0 || age >= DAY) {
            try {
                String json =
                        new String(
                                read(RELEASES + "latest/download/tv-latest.json", 4096),
                                StandardCharsets.UTF_8);
                JSONObject feed = new JSONObject(json);
                String version = feed.getString("version");
                String hash = feed.getString("apkSha256");
                if (version.matches("[1-9][0-9]?\\.[0-9]{1,2}\\.[0-9]{1,5}")
                        && hash.matches("[0-9a-f]{64}")) {
                    prefs.edit()
                            .putString("version", version)
                            .putString("hash", hash)
                            .putLong("checked", System.currentTimeMillis())
                            .apply();
                }
            } catch (Exception ignored) {
                // Offline TVs can continue to use the last valid response.
            }
        }
        try {
            String version = prefs.getString("version", "");
            String[] parts = version.split("\\.");
            if (parts.length != 3) return null;
            int code =
                    Integer.parseInt(parts[0]) * 10000000
                            + Integer.parseInt(parts[1]) * 100000
                            + Integer.parseInt(parts[2]);
            if (code > installed(context).versionCode)
                return new Updates(version, prefs.getString("hash", ""));
        } catch (Exception ignored) {
            // An unavailable feed should never block connecting to the server.
        }
        return null;
    }

    PackageInstaller.Session stage(Context context) throws Exception {
        byte[] bytes =
                read(RELEASES + "download/v" + version + "/TruongFlix-TV.apk", 8 * 1024 * 1024);
        StringBuilder actual = new StringBuilder();
        for (byte value : MessageDigest.getInstance("SHA-256").digest(bytes))
            actual.append(String.format(Locale.ROOT, "%02x", value & 255));
        if (!hash.equals(actual.toString())) throw new IOException("Invalid checksum");

        File file = File.createTempFile("tv-", ".apk", context.getCacheDir());
        try {
            try (FileOutputStream out = new FileOutputStream(file)) {
                out.write(bytes);
            }
            PackageInfo current = installed(context);
            PackageInfo next =
                    context.getPackageManager()
                            .getPackageArchiveInfo(file.getPath(), PackageManager.GET_SIGNATURES);
            if (next == null
                    || !current.packageName.equals(next.packageName)
                    || !version.equals(next.versionName)
                    || next.versionCode <= current.versionCode
                    || current.signatures == null
                    || current.signatures.length == 0
                    || !Arrays.equals(current.signatures, next.signatures))
                throw new IOException("Unexpected package or signer");
        } finally {
            file.delete();
        }

        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params =
                new PackageInstaller.SessionParams(
                        PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(context.getPackageName());
        params.setSize(bytes.length);
        if (Build.VERSION.SDK_INT >= 31)
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED);
        int id = installer.createSession(params);
        try {
            PackageInstaller.Session session = installer.openSession(id);
            try (OutputStream out = session.openWrite("base.apk", 0, bytes.length)) {
                out.write(bytes);
                session.fsync(out);
            }
            return session;
        } catch (Exception e) {
            installer.abandonSession(id);
            throw e;
        }
    }

    static void confirm(Context context, PackageInstaller.Session session) {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
        Intent receiver = new Intent(context, Result.class);
        PendingIntent callback = PendingIntent.getBroadcast(context, 0, receiver, flags);
        session.commit(callback.getIntentSender());
    }

    public static final class Result extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            int status =
                    intent.getIntExtra(
                            PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            if (status == PackageInstaller.STATUS_SUCCESS) return;
            if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm != null) {
                    try {
                        context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                        return;
                    } catch (RuntimeException ignored) {
                    }
                }
            }
            Toast.makeText(
                            context,
                            "Update not installed. Try installing the latest APK from GitHub.",
                            Toast.LENGTH_LONG)
                    .show();
        }
    }
}
