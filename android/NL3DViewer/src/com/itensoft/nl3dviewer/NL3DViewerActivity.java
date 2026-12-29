package com.itensoft.nl3dviewer;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/** Ready-to-use native 3D preview Activity. Supports local File and content:// URI. */
public final class NL3DViewerActivity extends Activity {
    public static final String EXTRA_DISPLAY_NAME = "com.itensoft.nl3dviewer.displayName";
    public static final String EXTRA_LANGUAGE = "com.itensoft.nl3dviewer.language";
    /** Only enable for disposable local decrypted copies. Defaults to false. */
    public static final String EXTRA_DELETE_FILE_ON_CLOSE = "com.itensoft.nl3dviewer.deleteFileOnClose";
    private static final String EXTRA_PATH = "com.itensoft.nl3dviewer.path";

    private final Handler main = new Handler(Looper.getMainLooper());
    private ExecutorService importer;
    private Future<?> importTask;
    private volatile boolean destroyed;
    private NL3DViewerView viewer;
    private TextView title;
    private ProgressBar importProgress;
    private File localFile;
    private String displayName;
    private boolean importedCopy;

    public static Intent createIntent(Context context, File file) {
        if (file == null) throw new IllegalArgumentException("file is required");
        return new Intent(context, NL3DViewerActivity.class)
                .putExtra(EXTRA_PATH, file.getAbsolutePath())
                .putExtra(EXTRA_DISPLAY_NAME, file.getName());
    }

    public static Intent createIntent(Context context, Uri uri, String displayName) {
        if (uri == null) throw new IllegalArgumentException("uri is required");
        if ("file".equals(uri.getScheme())) {
            Intent intent = createIntent(context, new File(uri.getPath()));
            if (displayName != null) intent.putExtra(EXTRA_DISPLAY_NAME, displayName);
            return intent;
        }
        if (!"content".equals(uri.getScheme())) {
            throw new IllegalArgumentException("Use a local file or content:// URI");
        }
        return new Intent(context, NL3DViewerActivity.class)
                .setData(uri)
                .putExtra(EXTRA_DISPLAY_NAME, displayName)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
    }

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.rgb(15, 23, 42));
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets.consumeSystemWindowInsets();
        });

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        viewer = new NL3DViewerView(this);
        String lang = getIntent().getStringExtra(EXTRA_LANGUAGE);
        if (lang != null) viewer.setLanguage(lang);

        Button back = new Button(this);
        back.setText(viewer.getLanguage().startsWith("zh") ? "返回" : "Back");
        back.setOnClickListener(v -> finish());
        header.addView(back, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        title = new TextView(this);
        title.setTextColor(Color.WHITE);
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        header.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        root.addView(header, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        FrameLayout content = new FrameLayout(this);
        content.addView(viewer, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        importProgress = new ProgressBar(this);
        importProgress.setVisibility(View.GONE);
        content.addView(importProgress, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        root.addView(content, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        setContentView(root);
        root.requestApplyInsets();

        if (savedInstanceState != null && savedInstanceState.getString("localPath") != null) {
            localFile = new File(savedInstanceState.getString("localPath"));
            displayName = savedInstanceState.getString("displayName");
            importedCopy = savedInstanceState.getBoolean("importedCopy");
            openLocal();
        } else {
            displayName = getIntent().getStringExtra(EXTRA_DISPLAY_NAME);
            String path = getIntent().getStringExtra(EXTRA_PATH);
            if (path != null) {
                localFile = new File(path);
                if (displayName == null || displayName.isEmpty()) displayName = localFile.getName();
                openLocal();
            } else if (getIntent().getData() != null && "content".equals(getIntent().getData().getScheme())) {
                importUri(getIntent().getData());
            } else {
                viewer.openFile(null);
            }
        }
    }

    private void openLocal() {
        title.setText(displayName);
        importProgress.setVisibility(View.GONE);
        viewer.openFile(localFile, displayName);
    }

    private void importUri(Uri uri) {
        importProgress.setVisibility(View.VISIBLE);
        ContentResolver resolver = getApplicationContext().getContentResolver();
        File cacheDir = new File(getCacheDir(), "NL3DViewer");
        String requestedName = displayName;
        importer = Executors.newSingleThreadExecutor();
        importTask = importer.submit(() -> {
            File copy = null;
            try {
                String name = requestedName;
                if (name == null || name.isEmpty()) {
                    try (Cursor c = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                        if (c != null && c.moveToFirst()) name = c.getString(0);
                    }
                }
                if (name == null || name.isEmpty()) throw new IOException("Missing display filename");
                if (!cacheDir.isDirectory() && !cacheDir.mkdirs()) throw new IOException("Cannot create preview cache");
                copy = File.createTempFile("model-", ".bin", cacheDir);
                try (InputStream in = resolver.openInputStream(uri); FileOutputStream out = new FileOutputStream(copy)) {
                    if (in == null) throw new IOException("Cannot open content URI");
                    byte[] buf = new byte[64 * 1024];
                    long total = 0;
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        if (Thread.currentThread().isInterrupted() || destroyed) throw new IOException("Preview closed");
                        total += n;
                        if (total > NL3DViewerView.MAX_FILE_BYTES) throw new IOException("Model exceeds 256 MiB limit");
                        out.write(buf, 0, n);
                    }
                }
                final File imported = copy;
                final String finalName = name;
                main.post(() -> {
                    if (destroyed) { imported.delete(); return; }
                    localFile = imported;
                    importedCopy = true;
                    displayName = finalName;
                    openLocal();
                });
            } catch (IOException | RuntimeException e) {
                if (copy != null) copy.delete();
                main.post(() -> {
                    if (destroyed) return;
                    importProgress.setVisibility(View.GONE);
                    viewer.showImportError(viewer.getLanguage().startsWith("zh")
                            ? "无法读取模型：" + e.getMessage()
                            : "Cannot read model: " + e.getMessage());
                });
            }
        });
        importer.shutdown();
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (localFile != null) {
            state.putString("localPath", localFile.getAbsolutePath());
            state.putString("displayName", displayName);
            state.putBoolean("importedCopy", importedCopy);
        }
    }

    @Override protected void onPause() {
        if (viewer != null) viewer.onPause();
        super.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        if (viewer != null) viewer.onResume();
    }

    @Override protected void onDestroy() {
        destroyed = true;
        if (importTask != null) importTask.cancel(true);
        if (importer != null) importer.shutdownNow();
        File disposable = (isFinishing() && localFile != null
                && (importedCopy || getIntent().getBooleanExtra(EXTRA_DELETE_FILE_ON_CLOSE, false)))
                ? localFile : null;
        if (viewer != null) {
            viewer.closeAfterReading(disposable == null ? null : disposable::delete);
        } else if (disposable != null) {
            disposable.delete();
        }
        super.onDestroy();
    }
}
