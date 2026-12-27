package app.truongflix.tv;

import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;

/** Only authenticated origins are remembered. A server name is a label, never an address. */
final class Servers {
    private static final int LIMIT = 8;
    private static final int MAX_REPLY = 1024;

    static LinkedHashMap<String, String> saved(SharedPreferences prefs) {
        LinkedHashMap<String, String> entries = new LinkedHashMap<>();
        try {
            JSONArray list = new JSONArray(prefs.getString("servers", "[]"));
            for (int i = 0; i < list.length() && i < LIMIT; i++) {
                JSONArray entry = list.optJSONArray(i);
                if (entry == null) continue;
                String url = TV.normalize(entry.optString(0, ""));
                if (url != null) entries.put(url, clean(entry.optString(1, "")));
            }
        } catch (Exception ignored) {
            // Keep manual setup and the old single-address preference available.
        }
        return entries;
    }

    private static void write(SharedPreferences prefs, LinkedHashMap<String, String> entries) {
        JSONArray list = new JSONArray();
        for (String url : entries.keySet()) {
            if (list.length() == LIMIT) break;
            list.put(new JSONArray().put(url).put(entries.get(url)));
        }
        SharedPreferences.Editor edit = prefs.edit().putString("servers", list.toString());
        for (String key : prefs.getAll().keySet()) {
            if (!key.startsWith("compat:")) continue;
            boolean retained = false;
            for (int i = 0; i < list.length(); i++) {
                if (key.equals("compat:" + list.optJSONArray(i).optString(0))) retained = true;
            }
            if (!retained) edit.remove(key);
        }
        if (entries.isEmpty()) edit.remove("server");
        else edit.putString("server", entries.keySet().iterator().next());
        edit.apply();
    }

    static void forget(SharedPreferences prefs, String url) {
        LinkedHashMap<String, String> entries = saved(prefs);
        entries.remove(url);
        write(prefs, entries);
    }

    static void remember(SharedPreferences prefs, String url) {
        LinkedHashMap<String, String> recent = new LinkedHashMap<>();
        recent.put(url, "");
        recent.putAll(saved(prefs));
        write(prefs, recent);
        // Older servers have no public info route. Never block playback or replace
        // the selected origin with a value supplied by a server.
        new Thread(() -> {
            String name = fetchName(url);
            if (name.isEmpty()) return;
            new Handler(Looper.getMainLooper()).post(() -> {
                LinkedHashMap<String, String> current = saved(prefs);
                if (current.containsKey(url) && !name.equals(current.get(url))) {
                    current.put(url, name);
                    write(prefs, current);
                }
            });
        }, "tv-server-name").start();
    }

    static String label(String url, String name) {
        return name.isEmpty() ? url : name + "  ·  " + Uri.parse(url).getAuthority();
    }

    private static String clean(String name) {
        return name.length() <= 64 && !name.matches("(?s).*[\\p{Cntrl}\\u202a-\\u202e\\u2066-\\u2069].*")
                ? name.trim() : "";
    }

    private static String nameOf(JSONObject info) {
        Object port = info.opt("port");
        if (!"truongflix".equals(info.opt("type"))
                || !Integer.valueOf(1).equals(info.opt("version"))
                || !(info.opt("id") instanceof String)
                || !info.optString("id").matches("[0-9a-f]{32}")
                || !(port instanceof Integer) || (int) port < 1 || (int) port > 65535
                || !(info.opt("name") instanceof String)) return "";
        return clean(info.optString("name"));
    }

    static LinkedHashMap<String, String> nearby() {
        LinkedHashMap<String, String> found = new LinkedHashMap<>();
        byte[] query = "TruongFlix/1 discover".getBytes(StandardCharsets.US_ASCII);
        try (DatagramSocket socket = new DatagramSocket()) {
            socket.setBroadcast(true);
            socket.send(new DatagramPacket(query, query.length,
                    InetAddress.getByName("255.255.255.255"), 8733));
            long deadline = android.os.SystemClock.elapsedRealtime() + 1800;
            byte[] bytes = new byte[MAX_REPLY + 1];
            for (int count = 0; count < 48 && found.size() < 12; count++) {
                long left = deadline - android.os.SystemClock.elapsedRealtime();
                if (left <= 0) break;
                socket.setSoTimeout((int) left);
                DatagramPacket packet = new DatagramPacket(bytes, bytes.length);
                socket.receive(packet);
                InetAddress peer = packet.getAddress();
                if (!(peer instanceof Inet4Address) || !peer.isSiteLocalAddress()
                        || packet.getLength() > MAX_REPLY) continue;
                try {
                    JSONObject info = new JSONObject(
                            new String(bytes, 0, packet.getLength(), StandardCharsets.UTF_8));
                    String name = nameOf(info);
                    if (name.isEmpty()) continue;
                    // Ignore advertised locations. Only the datagram's sender can be selected.
                    String url = TV.normalize("http://" + peer.getHostAddress() + ":" + info.getInt("port"));
                    if (url != null && !found.containsKey(url)) found.put(url, name);
                } catch (Exception ignored) {
                    // A malformed response must not hide other servers on the network.
                }
            }
        } catch (Exception ignored) {
            // Timeout, or a network that blocks broadcasts. Manual setup always works.
        }
        return found;
    }

    private static String fetchName(String url) {
        HttpURLConnection request = null;
        try {
            request = (HttpURLConnection) new URL(url + "/api/server/info").openConnection();
            request.setInstanceFollowRedirects(false);
            request.setConnectTimeout(2500);
            request.setReadTimeout(2500);
            request.setUseCaches(false);
            if (request.getResponseCode() != 200) return "";
            try (InputStream input = request.getInputStream()) {
                byte[] bytes = new byte[MAX_REPLY + 1];
                int length = 0, n;
                while ((n = input.read(bytes, length, bytes.length - length)) > 0) {
                    length += n;
                    if (length > MAX_REPLY) return "";
                }
                return nameOf(new JSONObject(new String(bytes, 0, length, StandardCharsets.UTF_8)));
            }
        } catch (Exception ignored) {
            return "";
        } finally {
            if (request != null) request.disconnect();
        }
    }
}
