package com.itensoft.nl3dviewer.tests;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import com.itensoft.nl3dviewer.NL3DViewerActivity;
import com.itensoft.nl3dviewer.NL3DViewerView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

public final class BinaryPreviewHost extends Activity {
    private final Handler main = new Handler(Looper.getMainLooper());
    private NL3DViewerView viewer;
    private boolean finished;

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        FrameLayout root = new FrameLayout(this);
        viewer = new NL3DViewerView(this);
        viewer.setLanguage("zh-CN");
        root.addView(viewer, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        String mode = getIntent().getStringExtra("mode");
        if (mode == null) mode = "view";
        String sample = getIntent().getStringExtra("sample");
        if (sample == null) sample = "two_parts.obj";

        try {
            copyAsset("two_parts.obj");
            copyAsset("two_parts.mtl");
            copyAsset(sample);
        } catch (Exception e) {
            writeResult(false, "Copy asset failed: " + e.getMessage(), null);
            return;
        }

        File sampleFile = new File(getFilesDir(), sample);
        switch (mode) {
            case "view":
                runView(sampleFile, sample, false);
                break;
            case "controls":
                runView(sampleFile, sample, true);
                break;
            case "cancelReopen":
                runCancelReopen(sampleFile, sample);
                break;
            case "activity":
                runActivityMode(sampleFile, sample, false, false);
                break;
            case "uri":
                runActivityMode(sampleFile, sample, true, false);
                break;
            case "delete":
                runActivityMode(sampleFile, sample, false, true);
                break;
            case "invalid":
                runInvalid();
                break;
            default:
                writeResult(false, "Unknown mode: " + mode, null);
        }
    }

    private void copyAsset(String name) throws Exception {
        File out = new File(getFilesDir(), name);
        try (InputStream in = getAssets().open(name); FileOutputStream fos = new FileOutputStream(out)) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) != -1) fos.write(buf, 0, n);
        } catch (Exception ignored) {
            // Optional asset
        }
    }

    private void runView(File file, String name, boolean runControls) {
        viewer.setListener(new NL3DViewerView.Listener() {
            @Override public void onLoaded(NL3DViewerView v) {
                if (finished) return;
                v.takeSnapshot((initial, err) -> {
                    if (initial == null || err != null) {
                        writeResult(false, "Initial snapshot failed: " + err, null);
                        return;
                    }
                    savePng(initial, "preview.png");
                    double nonBg = nonBackgroundRatio(initial);
                    if (!runControls) {
                        JSONObject extra = new JSONObject();
                        try {
                            extra.put("nonBackgroundRatio", nonBg);
                            extra.put("nodeCount", v.getModelNodes().length());
                            extra.put("statistics", v.getRenderStatistics());
                        } catch (Exception ignored) {}
                        initial.recycle();
                        writeResult(nonBg > 0.01, nonBg > 0.01 ? null : "Blank preview image", extra);
                        return;
                    }
                    // Exercise full control API then reset and compare pixels.
                    v.selectStandardView(NL3DViewerView.VIEW_FRONT);
                    v.setOrthographicProjection(true);
                    v.zoomByFactor(1.4);
                    v.orbitByRadians(0.4f, 0.2f);
                    v.panByPixels(20, -10);
                    v.setSectionPlane(true, 0, 0.5);
                    JSONArray nodes = v.getModelNodes();
                    int firstId = nodes.length() > 0 ? nodes.optJSONObject(0).optInt("id", -1) : -1;
                    if (firstId > 0) v.setNodeVisible(firstId, false);

                    main.postDelayed(() -> {
                        if (firstId > 0) v.setNodeVisible(firstId, true);
                        v.setSectionPlane(false, 0, 0.5);
                        v.setOrthographicProjection(false);
                        v.resetModelView();
                        main.postDelayed(() -> v.takeSnapshot((reset, rErr) -> {
                            if (reset == null || rErr != null) {
                                initial.recycle();
                                writeResult(false, "Reset snapshot failed: " + rErr, null);
                                return;
                            }
                            savePng(reset, "reset.png");
                            double diff = diffRatio(initial, reset);
                            initial.recycle();
                            reset.recycle();
                            JSONObject extra = new JSONObject();
                            try {
                                extra.put("nonBackgroundRatio", nonBg);
                                extra.put("resetDiffRatio", diff);
                                extra.put("nodeCount", nodes.length());
                                extra.put("statistics", v.getRenderStatistics());
                            } catch (Exception ignored) {}
                            boolean ok = nonBg > 0.01 && diff < 0.01;
                            writeResult(ok, ok ? null : ("Reset mismatch diff=" + diff), extra);
                        }), 250);
                    }, 250);
                });
            }

            @Override public void onError(NL3DViewerView v, String message) {
                writeResult(false, message, null);
            }
        });
        viewer.openFile(file, name);
    }

    private void runCancelReopen(File file, String name) {
        viewer.openFile(file, name);
        main.postDelayed(() -> runView(file, name, false), 40);
    }

    private void runActivityMode(File file, String name, boolean useUri, boolean deleteOnClose) {
        File target = file;
        if (deleteOnClose) {
            target = new File(getFilesDir(), "disposable_copy.bin");
            try (InputStream in = new java.io.FileInputStream(file); FileOutputStream out = new FileOutputStream(target)) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            } catch (Exception e) {
                writeResult(false, "Copy disposable failed: " + e.getMessage(), null);
                return;
            }
        }
        Intent intent;
        if (useUri) {
            Uri uri = Uri.parse("content://" + getPackageName() + ".models/" + name);
            intent = NL3DViewerActivity.createIntent(this, uri, null);
        } else {
            intent = NL3DViewerActivity.createIntent(this, target);
            intent.putExtra(NL3DViewerActivity.EXTRA_DISPLAY_NAME, name);
        }
        intent.putExtra(NL3DViewerActivity.EXTRA_LANGUAGE, "zh-CN");
        intent.putExtra(NL3DViewerActivity.EXTRA_DELETE_FILE_ON_CLOSE, deleteOnClose);
        startActivityForResult(intent, 1001);
        final File checkFile = target;
        // Finish the launched preview activity after it renders so we verify lifecycle & cleanup.
        main.postDelayed(() -> finishActivity(1001), 2200);
        main.postDelayed(() -> {
            boolean ok = !deleteOnClose || !checkFile.exists();
            JSONObject extra = new JSONObject();
            try {
                extra.put("deleteOnClose", deleteOnClose);
                extra.put("fileExistsAfterClose", checkFile.exists());
            } catch (Exception ignored) {}
            writeResult(ok, ok ? null : "Disposable file was not deleted on close", extra);
        }, 3200);
    }

    private void runInvalid() {
        File bad = new File(getFilesDir(), "corrupt.stl");
        try (FileOutputStream fos = new FileOutputStream(bad)) {
            fos.write("invalid 3d payload".getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {}
        viewer.setListener(new NL3DViewerView.Listener() {
            @Override public void onLoaded(NL3DViewerView v) { writeResult(false, "Expected corrupt STL to fail", null); }
            @Override public void onError(NL3DViewerView v, String message) {
                JSONObject extra = new JSONObject();
                try { extra.put("errorMessage", message); } catch (Exception ignored) {}
                writeResult(message != null && !message.isEmpty(), null, extra);
            }
        });
        viewer.openFile(bad, "corrupt.stl");
    }

    private void savePng(Bitmap bmp, String name) {
        try (FileOutputStream fos = new FileOutputStream(new File(getFilesDir(), name))) {
            bmp.compress(Bitmap.CompressFormat.PNG, 100, fos);
        } catch (Exception ignored) {}
    }

    private static double nonBackgroundRatio(Bitmap bmp) {
        int w = bmp.getWidth(), h = bmp.getHeight();
        int bg = bmp.getPixel(0, 0);
        int bgR = (bg >> 16) & 255, bgG = (bg >> 8) & 255, bgB = bg & 255;
        int nonBg = 0, total = w * h;
        int[] pixels = new int[total];
        bmp.getPixels(pixels, 0, w, 0, 0, w, h);
        for (int c : pixels) {
            int d = Math.abs(((c >> 16) & 255) - bgR) + Math.abs(((c >> 8) & 255) - bgG) + Math.abs((c & 255) - bgB);
            if (d > 18) nonBg++;
        }
        return (double) nonBg / Math.max(1, total);
    }

    private static double diffRatio(Bitmap a, Bitmap b) {
        int w = a.getWidth(), h = a.getHeight();
        if (w != b.getWidth() || h != b.getHeight()) return 1.0;
        int total = w * h;
        int[] pa = new int[total], pb = new int[total];
        a.getPixels(pa, 0, w, 0, 0, w, h);
        b.getPixels(pb, 0, w, 0, 0, w, h);
        int diff = 0;
        for (int i = 0; i < total; i++) {
            int ca = pa[i], cb = pb[i];
            int d = Math.abs(((ca >> 16) & 255) - ((cb >> 16) & 255))
                    + Math.abs(((ca >> 8) & 255) - ((cb >> 8) & 255))
                    + Math.abs((ca & 255) - (cb & 255));
            if (d > 12) diff++;
        }
        return (double) diff / Math.max(1, total);
    }

    private void writeResult(boolean ok, String error, JSONObject extra) {
        if (finished) return;
        finished = true;
        try {
            JSONObject obj = extra != null ? extra : new JSONObject();
            obj.put("ok", ok);
            if (error != null) obj.put("error", error);
            try (FileOutputStream fos = new FileOutputStream(new File(getFilesDir(), "result.json"))) {
                fos.write(obj.toString(2).getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {}
    }

    @Override protected void onPause() { if (viewer != null) viewer.onPause(); super.onPause(); }
    @Override protected void onResume() { super.onResume(); if (viewer != null) viewer.onResume(); }
    @Override protected void onDestroy() { if (viewer != null) viewer.close(); super.onDestroy(); }
}
