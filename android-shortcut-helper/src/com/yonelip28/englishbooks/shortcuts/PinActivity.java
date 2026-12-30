package com.yonelip28.englishbooks.shortcuts;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.pm.ResolveInfo;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import android.widget.Toast;

import java.util.Collections;

/**
 * englishbooks-shortcut://pin?id=&lt;book&gt;&amp;title=&lt;name&gt;&amp;color=%23rrggbb  (+ optional "icon" extra: base64 picture)
 * Asks Android to add a home-screen shortcut that opens that book. Android shows its own "Add" confirmation.
 * The shortcut can only ever point at the reading app's own address.
 */
public class PinActivity extends Activity {
    private static final String APP = "https://englishbook28.netlify.app/";
    private static final int SIZE = 432; // adaptive icon: 108dp at xxxhdpi
    private static final int SAFE = 264; // the part every launcher mask keeps

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        Uri data = getIntent() == null ? null : getIntent().getData();
        if (data == null || !"englishbooks-shortcut".equals(data.getScheme())) {
            explain("העוזר מותקן.\nחזרו לאפליקציה ולחצו על כפתור קיצור הדרך של ספר או סרטון.");
            return;
        }
        try {
            pin(data);
        } catch (Exception e) {
            toast("לא הצלחנו ליצור את הקיצור");
        }
        finish();
    }

    private void pin(Uri data) {
        String id = data.getQueryParameter("id");
        if (id == null || !id.matches("[A-Za-z0-9_.:-]{1,120}")) {
            toast("הקיצור לא תקין");
            return;
        }
        if (Build.VERSION.SDK_INT < 26) {
            toast("צריך אנדרואיד 8 ומעלה");
            return;
        }
        String title = data.getQueryParameter("title");
        if (title == null || title.trim().length() == 0) title = "ספר";
        title = title.trim();
        if (title.length() > 60) title = title.substring(0, 60);

        ShortcutManager manager = getSystemService(ShortcutManager.class);
        if (manager == null || !manager.isRequestPinShortcutSupported()) {
            toast("מסך הבית של המכשיר לא תומך בקיצורי דרך");
            return;
        }
        Uri url = Uri.parse(APP).buildUpon().appendQueryParameter("open", id).build();
        ShortcutInfo info = new ShortcutInfo.Builder(this, "book-" + id)
                .setShortLabel(title)
                .setLongLabel(title)
                .setIcon(icon(title, data.getQueryParameter("color"), getIntent().getStringExtra("icon")))
                .setIntent(open(url))
                .build();
        for (ShortcutInfo pinned : manager.getPinnedShortcuts()) {
            if (pinned.getId().equals("book-" + id)) {
                // already pinned once (maybe removed since): refresh it, and ask again
                manager.updateShortcuts(Collections.singletonList(info));
                break;
            }
        }
        manager.requestPinShortcut(info, null);
    }

    /** Opens the book in the installed reading app; otherwise in Chrome; otherwise in any browser. */
    private Intent open(Uri url) {
        Intent intent = new Intent(Intent.ACTION_VIEW, url);
        intent.addCategory(Intent.CATEGORY_BROWSABLE);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        // MATCH_ALL: since Android 12 the plain query hides apps that are not verified owners of the address
        String chrome = null;
        for (ResolveInfo r : getPackageManager().queryIntentActivities(intent, 0x00020000 /* MATCH_ALL */)) {
            String name = r.activityInfo.packageName;
            if (name.startsWith("org.chromium.webapk.")) {
                intent.setPackage(name);
                return intent;
            }
            if ("com.android.chrome".equals(name)) chrome = name;
        }
        if (chrome != null) intent.setPackage(chrome);
        return intent;
    }

    /** The book's cover (or the video's picture) on the book's colour; without a picture, its first letter. */
    private Icon icon(String title, String color, String picture) {
        Bitmap out = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(out);
        int background = 0xFF1F3B36;
        try {
            if (color != null) background = Color.parseColor(color) | 0xFF000000;
        } catch (IllegalArgumentException ignored) {
            // keep the default colour
        }
        canvas.drawColor(background);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        Bitmap art = null;
        if (picture != null && picture.length() < 200000) {
            try {
                byte[] bytes = Base64.decode(picture, Base64.DEFAULT);
                art = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            } catch (IllegalArgumentException ignored) {
                art = null;
            }
        }
        if (art != null) {
            int w = art.getWidth();
            int h = art.getHeight();
            if (w >= h) { // wide picture: fill the icon, cut the sides
                int side = Math.min(w, h);
                canvas.drawBitmap(art, new Rect((w - side) / 2, (h - side) / 2, (w + side) / 2, (h + side) / 2), new Rect(0, 0, SIZE, SIZE), paint);
            } else { // a book cover: whole, in the middle
                int width = SAFE * w / h;
                canvas.drawBitmap(art, null, new Rect((SIZE - width) / 2, (SIZE - SAFE) / 2, (SIZE + width) / 2, (SIZE + SAFE) / 2), paint);
            }
        } else {
            paint.setColor(Color.WHITE);
            paint.setTextAlign(Paint.Align.CENTER);
            paint.setTextSize(170);
            paint.setFakeBoldText(true);
            String letter = title.substring(0, Character.charCount(title.codePointAt(0))).toUpperCase();
            canvas.drawText(letter, SIZE / 2f, SIZE / 2f - (paint.descent() + paint.ascent()) / 2, paint);
        }
        try {
            return (Icon) Icon.class.getMethod("createWithAdaptiveBitmap", Bitmap.class).invoke(null, out);
        } catch (Exception e) {
            return Icon.createWithBitmap(out);
        }
    }

    private void toast(String text) {
        Toast.makeText(this, text, Toast.LENGTH_LONG).show();
    }

    private void explain(String text) {
        new AlertDialog.Builder(this)
                .setMessage(text)
                .setPositiveButton("הבנתי", null)
                .setOnDismissListener(new DialogInterface.OnDismissListener() {
                    @Override
                    public void onDismiss(DialogInterface dialog) {
                        finish();
                    }
                })
                .show();
    }
}
