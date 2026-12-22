package app.truongflix.tv;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.text.TextUtils;
import android.util.LruCache;
import android.view.*;
import android.widget.*;

import org.json.*;

import java.io.*;
import java.net.*;
import java.util.concurrent.*;

/** Small, bounded thumbnail cache for devices that can't run a current WebView. */
final class Posters extends BaseAdapter {
    private final Activity owner;
    private final String host;
    private final JSONArray items;
    private final int width;
    private final ThreadPoolExecutor loads =
            new ThreadPoolExecutor(
                    2,
                    2,
                    0,
                    TimeUnit.SECONDS,
                    new ArrayBlockingQueue<>(20),
                    new ThreadPoolExecutor.DiscardOldestPolicy());
    private final LruCache<String, Bitmap> cache =
            new LruCache<String, Bitmap>(8 * 1024 * 1024) {
                @Override
                protected int sizeOf(String key, Bitmap b) {
                    return b.getAllocationByteCount();
                }
            };

    Posters(Activity owner, String host, JSONArray items, int width) {
        this.owner = owner;
        this.host = host;
        this.items = items;
        this.width = width;
    }

    void close() {
        loads.shutdownNow();
        cache.evictAll();
    }

    public int getCount() {
        return items.length();
    }

    public JSONObject getItem(int i) {
        return items.optJSONObject(i);
    }

    public long getItemId(int i) {
        return i;
    }

    private int px(int dp) {
        return Math.round(dp * owner.getResources().getDisplayMetrics().density);
    }

    public View getView(int i, View reuse, ViewGroup parent) {
        JSONObject item = getItem(i);
        LinearLayout cell = (LinearLayout) reuse;
        if (cell == null) {
            cell = new LinearLayout(owner);
            cell.setOrientation(LinearLayout.VERTICAL);
            cell.setPadding(px(4), px(4), px(4), px(4));
            FrameLayout image = new FrameLayout(owner);
            image.setBackground(new ColorDrawable(0xff282828));
            ImageView art = new ImageView(owner);
            art.setScaleType(ImageView.ScaleType.CENTER_CROP);
            TextView placeholder = new TextView(owner);
            placeholder.setGravity(Gravity.CENTER);
            placeholder.setTextColor(0xffededed);
            placeholder.setTextSize(15);
            placeholder.setPadding(px(8), 0, px(8), 0);
            image.addView(placeholder, -1, -1);
            image.addView(art, -1, -1);
            cell.addView(image, -1, (width - px(8)) * 3 / 2);
            TextView label = new TextView(owner);
            label.setSingleLine(true);
            label.setEllipsize(TextUtils.TruncateAt.END);
            label.setTextSize(14);
            label.setBackgroundColor(0xff141414);
            label.setTextColor(Color.WHITE);
            label.setPadding(px(4), px(5), px(4), px(5));
            cell.addView(label, -1, -2);
        }
        String title = item.optString("title");
        FrameLayout frame = (FrameLayout) cell.getChildAt(0);
        ((TextView) frame.getChildAt(0)).setText(title);
        ((TextView) cell.getChildAt(1)).setText((item.optBoolean("watched") ? "✓  " : "") + title);
        ImageView view = (ImageView) frame.getChildAt(1);
        String uri = item.optString("poster", "");
        if (uri.startsWith("/") && !uri.startsWith("//")) uri = host + uri;
        view.setTag(uri);
        view.setImageDrawable(null);
        if (uri.startsWith(host + "/") || uri.startsWith("https://image.tmdb.org/")) {
            Bitmap cached = cache.get(uri);
            if (cached != null) view.setImageBitmap(cached);
            else {
                final String url = uri;
                loads.execute(() -> load(url, view));
            }
        }
        return cell;
    }

    private void load(String url, ImageView view) {
        HttpURLConnection http = null;
        try {
            http = (HttpURLConnection) new URL(url).openConnection();
            http.setConnectTimeout(4000);
            http.setReadTimeout(5000);
            http.setInstanceFollowRedirects(false);
            if (http.getResponseCode() != 200) return;
            ByteArrayOutputStream data = new ByteArrayOutputStream();
            try (InputStream in = http.getInputStream()) {
                byte[] buffer = new byte[8192];
                int size;
                while ((size = in.read(buffer)) != -1) {
                    if (data.size() + size > 2 * 1024 * 1024 || loads.isShutdown()) return;
                    data.write(buffer, 0, size);
                }
            }
            byte[] bytes = data.toByteArray();
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
            if (options.outWidth < 1
                    || options.outHeight < 1
                    || options.outHeight > 8192
                    || options.outWidth > 8192) return;
            options.inJustDecodeBounds = false;
            options.inSampleSize = 1;
            while (Math.max(options.outHeight, options.outWidth) / options.inSampleSize > width * 2)
                options.inSampleSize *= 2;
            Bitmap art = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
            if (art == null || loads.isShutdown()) return;
            cache.put(url, art);
            owner.runOnUiThread(
                    () -> {
                        if (!loads.isShutdown() && url.equals(view.getTag()))
                            view.setImageBitmap(art);
                    });
        } catch (IOException ignored) {
            /* The title remains visible. */
        } finally {
            if (http != null) http.disconnect();
        }
    }
}
