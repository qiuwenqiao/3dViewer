package com.itensoft.nl3dviewer;

import android.os.Handler;
import android.os.Looper;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Owns the Rust 3D document on a single serial preparation queue with atomic cancellation. */
final class NL3DNativeDocument {
    interface OpenCompletion {
        void onComplete(long docHandle, JSONArray nodes, JSONObject metrics, JSONArray animations, Throwable error);
    }

    private static final class Cancellation {
        private long handle = NL3DNativeBridge.cancelTokenNew();
        synchronized long handle() { return handle; }
        synchronized void cancel() { if (handle != 0) NL3DNativeBridge.cancelTrigger(handle); }
        synchronized void close() {
            if (handle != 0) {
                NL3DNativeBridge.cancelTokenFree(handle);
                handle = 0;
            }
        }
    }

    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> new Thread(r, "NL3D document preparation"));
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Cancellation opening = new Cancellation();
    private volatile boolean closed;
    private long docHandle;

    void open(File file, String displayName, NL3DViewerView.OnlineGrantProvider grantProvider, OpenCompletion completion) {
        executor.execute(() -> {
            long handle = 0;
            JSONArray nodes = null;
            JSONObject metrics = null;
            JSONArray animations = null;
            Throwable failure = null;
            try {
                if (closed) return;
                handle = grantProvider != null
                        ? NL3DNativeBridge.openProtectedPath(file.getAbsolutePath(), displayName, opening.handle(), grantProvider)
                        : NL3DNativeBridge.openPath(file.getAbsolutePath(), displayName, opening.handle());
                if (closed) {
                    NL3DNativeBridge.documentFree(handle);
                    return;
                }
                nodes = new JSONArray(NL3DNativeBridge.nodesJson(handle));
                metrics = new JSONObject(NL3DNativeBridge.metricsJson(handle));
                animations = new JSONArray(NL3DNativeBridge.animationsJson(handle));
                docHandle = handle;
            } catch (Exception | LinkageError | OutOfMemoryError error) {
                if (handle != 0) NL3DNativeBridge.documentFree(handle);
                failure = error;
            } finally {
                opening.close();
            }
            final long finalHandle = handle;
            final JSONArray finalNodes = nodes;
            final JSONObject finalMetrics = metrics;
            final JSONArray finalAnimations = animations;
            final Throwable finalFailure = failure;
            main.post(() -> {
                if (!closed) {
                    completion.onComplete(finalHandle, finalNodes, finalMetrics, finalAnimations, finalFailure);
                }
            });
        });
    }

    void cancelOpening() {
        opening.cancel();
    }

    void close(Runnable afterReaders) {
        if (closed) return;
        closed = true;
        opening.cancel();
        executor.execute(() -> {
            if (docHandle != 0) {
                NL3DNativeBridge.documentFree(docHandle);
                docHandle = 0;
            }
            opening.close();
            if (afterReaders != null) afterReaders.run();
        });
        executor.shutdown();
    }
}
