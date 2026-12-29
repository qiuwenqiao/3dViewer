package com.itensoft.nl3dviewer;

import android.app.ActivityManager;
import android.content.Context;
import android.graphics.Bitmap;
import android.opengl.GLES30;
import android.opengl.GLSurfaceView;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicReference;
import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.opengles.GL10;

/** OpenGL ES 3.0 renderer for NL3DViewer using direct C++ JNI uploads and 4x MSAA offscreen FBO. */
final class NL3DGLView extends GLSurfaceView implements GLSurfaceView.Renderer {
    interface Listener {
        void onSurfaceReady(int width, int height, boolean recreated);
        void onFrameDisplayed(JSONObject statistics, Throwable error);
    }

    interface SnapshotHandler {
        void onComplete(Bitmap bitmap, Throwable error);
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Listener listener;
    private final AtomicReference<SnapshotHandler> pendingSnapshot = new AtomicReference<>();

    private volatile boolean closed;
    private boolean initialized;
    private boolean hasCreatedSurfaceOnce;
    private boolean sceneUploaded;
    private boolean pendingUpload;
    private boolean cameraInitialized;
    private int pendingPreset = 0;
    private boolean pendingResetPreset;

    private long docHandle;
    private JSONObject baseMetrics;
    private final float[] camera = new float[14];
    private final float[] bbox = new float[6];
    private boolean orthographic;
    private boolean sectionEnabled;
    private int sectionAxis;
    private float sectionOffset = 0.5f;
    private boolean hasAnimations;
    private boolean animationPlaying;
    private int activeAnimationIndex;
    private float animationTimeSec;
    private long lastAnimFrameNanos;
    private boolean reportedFirstFrame;

    private int width;
    private int height;
    private int sampleCount = 4;
    private int program;
    private int vao;
    private int vbo;
    private int ibo;
    private int fallbackWhiteTex;
    private int[] textures = new int[0];
    private int msaaFbo;
    private int msaaColorRb;
    private int msaaDepthRb;

    NL3DGLView(Context context, Listener listener) {
        super(context);
        this.listener = listener;
        ActivityManager am = (ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
        if (am == null || am.getDeviceConfigurationInfo().reqGlEsVersion < 0x30000) {
            throw new IllegalStateException("设备不支持 OpenGL ES 3.0 / OpenGL ES 3.0 is unavailable");
        }
        setEGLContextClientVersion(3);
        setEGLConfigChooser(8, 8, 8, 8, 24, 0);
        setPreserveEGLContextOnPause(true);
        setRenderer(this);
        setRenderMode(RENDERMODE_WHEN_DIRTY);
    }

    void bindDocument(long handle, JSONObject metrics, boolean hasAnims, float[] restoreCamera) {
        queueEvent(() -> {
            if (closed) return;
            deleteSceneTextures();
            docHandle = handle;
            baseMetrics = metrics;
            sceneUploaded = false;
            pendingUpload = handle != 0;
            reportedFirstFrame = false;
            hasAnimations = handle != 0 && hasAnims;
            animationPlaying = hasAnimations;
            activeAnimationIndex = 0;
            animationTimeSec = 0f;
            lastAnimFrameNanos = 0L;
            if (restoreCamera != null && restoreCamera.length == 14) {
                System.arraycopy(restoreCamera, 0, camera, 0, 14);
                cameraInitialized = true;
                orthographic = camera[13] > 0.5f;
                pendingResetPreset = false;
            } else {
                cameraInitialized = false;
                pendingPreset = 0;
                pendingResetPreset = true;
            }
        });
        setRenderMode((handle != 0 && hasAnims) ? RENDERMODE_CONTINUOUSLY : RENDERMODE_WHEN_DIRTY);
        requestRender();
    }

    void setAnimationPlaying(boolean playing) {
        queueEvent(() -> {
            animationPlaying = hasAnimations && playing;
            lastAnimFrameNanos = 0L;
        });
        setRenderMode(playing ? RENDERMODE_CONTINUOUSLY : RENDERMODE_WHEN_DIRTY);
        requestRender();
    }

    void selectAnimation(int index) {
        queueEvent(() -> {
            activeAnimationIndex = Math.max(0, index);
            animationTimeSec = 0f;
            lastAnimFrameNanos = 0L;
        });
        requestRender();
    }

    @Override
    public void onPause() {
        queueEvent(() -> lastAnimFrameNanos = 0L);
        super.onPause();
    }

    void detachDocumentAndWait() {
        final Object lock = new Object();
        final boolean[] done = new boolean[]{false};
        queueEvent(() -> {
            docHandle = 0;
            sceneUploaded = false;
            pendingUpload = false;
            hasAnimations = false;
            animationPlaying = false;
            lastAnimFrameNanos = 0L;
            deleteSceneTextures();
            synchronized (lock) {
                done[0] = true;
                lock.notifyAll();
            }
        });
        setRenderMode(RENDERMODE_WHEN_DIRTY);
        requestRender();
        synchronized (lock) {
            long deadline = System.currentTimeMillis() + 500;
            while (!done[0] && System.currentTimeMillis() < deadline) {
                try { lock.wait(50); } catch (InterruptedException ignored) { break; }
            }
        }
    }

    void close() {
        closed = true;
        SnapshotHandler snap = pendingSnapshot.getAndSet(null);
        if (snap != null) snap.onComplete(null, new IllegalStateException("Preview closed"));
        detachDocumentAndWait();
    }

    void selectStandardView(int preset) {
        queueEvent(() -> {
            pendingPreset = preset;
            pendingResetPreset = true;
        });
        requestRender();
    }

    void setOrthographic(boolean ortho) {
        queueEvent(() -> {
            orthographic = ortho;
            if (cameraInitialized) {
                float dx = camera[0] - camera[3];
                float dy = camera[1] - camera[4];
                float dz = camera[2] - camera[5];
                float dist = Math.max((float) Math.sqrt(dx * dx + dy * dy + dz * dz), 1e-4f);
                float tanHalf = (float) Math.tan(camera[10] * 0.5f);
                if (ortho) {
                    float worldH = 2.0f * dist * tanHalf;
                    camera[9] = Math.max(worldH / Math.max(height, 1), 1e-6f);
                } else {
                    float worldH = camera[9] * Math.max(height, 1);
                    float newDist = Math.max(worldH / (2.0f * tanHalf), 1e-4f);
                    float scale = newDist / dist;
                    camera[0] = camera[3] + dx * scale;
                    camera[1] = camera[4] + dy * scale;
                    camera[2] = camera[5] + dz * scale;
                }
                camera[13] = ortho ? 1.0f : 0.0f;
            }
        });
        requestRender();
    }

    void zoomByFactor(double factor) {
        if (!Double.isFinite(factor) || factor <= 0.0) return;
        queueEvent(() -> {
            if (!cameraInitialized) return;
            float dx = camera[0] - camera[3];
            float dy = camera[1] - camera[4];
            float dz = camera[2] - camera[5];
            float dist = (float) Math.sqrt(dx * dx + dy * dy + dz * dz);
            float ex = bbox[3] - bbox[0], ey = bbox[4] - bbox[1], ez = bbox[5] - bbox[2];
            float diag = (float) Math.sqrt(ex * ex + ey * ey + ez * ez);
            float minDist = Math.max(diag * 0.05f, 1e-3f);
            float maxDist = Math.max(diag * 40.0f, 100.0f);
            float newDist = Math.min(maxDist, Math.max(minDist, (float) (dist / factor)));
            float scale = dist > 1e-6f ? (newDist / dist) : 1.0f;
            camera[0] = camera[3] + dx * scale;
            camera[1] = camera[4] + dy * scale;
            camera[2] = camera[5] + dz * scale;
            camera[9] = Math.max(1e-6f, Math.min(maxDist, (float) (camera[9] / factor)));
        });
        requestRender();
    }

    void orbitByRadians(float dAzimuth, float dElevation) {
        if (!Float.isFinite(dAzimuth) || !Float.isFinite(dElevation)) return;
        queueEvent(() -> {
            if (!cameraInitialized) return;
            float ox = camera[0] - camera[3], oy = camera[1] - camera[4], oz = camera[2] - camera[5];
            float dist = Math.max((float) Math.sqrt(ox * ox + oy * oy + oz * oz), 1e-4f);
            float[] dir = new float[]{ox / dist, oy / dist, oz / dist};
            float[] up = normalize(new float[]{camera[6], camera[7], camera[8]});

            // Yaw around world +Y
            dir = rotateAxisAngle(dir, new float[]{0, 1, 0}, dAzimuth);
            up = rotateAxisAngle(up, new float[]{0, 1, 0}, dAzimuth);

            // Pitch around camera right axis = normalize(cross(up, dir))
            float[] right = cross(up, dir);
            if (lenSq(right) < 1e-6f) right = new float[]{1, 0, 0};
            right = normalize(right);
            dir = normalize(rotateAxisAngle(dir, right, dElevation));
            up = normalize(cross(dir, right));

            camera[0] = camera[3] + dir[0] * dist;
            camera[1] = camera[4] + dir[1] * dist;
            camera[2] = camera[5] + dir[2] * dist;
            camera[6] = up[0]; camera[7] = up[1]; camera[8] = up[2];
        });
        requestRender();
    }

    void panByPixels(float dx, float dy) {
        if (!Float.isFinite(dx) || !Float.isFinite(dy)) return;
        queueEvent(() -> {
            if (!cameraInitialized) return;
            float[] fwd = normalize(new float[]{camera[3] - camera[0], camera[4] - camera[1], camera[5] - camera[2]});
            float[] up = normalize(new float[]{camera[6], camera[7], camera[8]});
            float[] right = normalize(cross(fwd, up));
            float[] trueUp = normalize(cross(right, fwd));

            float worldPerPixel;
            if (camera[13] > 0.5f) {
                worldPerPixel = camera[9];
            } else {
                float ox = camera[3] - camera[0], oy = camera[4] - camera[1], oz = camera[5] - camera[2];
                float dist = Math.max((float) Math.sqrt(ox * ox + oy * oy + oz * oz), 1e-4f);
                worldPerPixel = (2.0f * dist * (float) Math.tan(camera[10] * 0.5f)) / Math.max(height, 1);
            }
            float sx = (-right[0] * dx + trueUp[0] * dy) * worldPerPixel;
            float sy = (-right[1] * dx + trueUp[1] * dy) * worldPerPixel;
            float sz = (-right[2] * dx + trueUp[2] * dy) * worldPerPixel;
            camera[0] += sx; camera[1] += sy; camera[2] += sz;
            camera[3] += sx; camera[4] += sy; camera[5] += sz;
        });
        requestRender();
    }

    void setNodeVisible(int nodeId, boolean visible, Runnable afterUpdate) {
        queueEvent(() -> {
            if (docHandle != 0) {
                NL3DNativeBridge.setNodeVisible(docHandle, nodeId, visible);
            }
            if (afterUpdate != null) main.post(afterUpdate);
        });
        requestRender();
    }

    void setSectionPlane(boolean enabled, int axis, double normalizedOffset) {
        queueEvent(() -> {
            sectionEnabled = enabled;
            sectionAxis = Math.max(0, Math.min(2, axis));
            sectionOffset = (float) Math.max(0.0, Math.min(1.0, normalizedOffset));
        });
        requestRender();
    }

    float[] copyCameraState() {
        return cameraInitialized ? camera.clone() : null;
    }

    void takeSnapshot(SnapshotHandler handler) {
        if (!pendingSnapshot.compareAndSet(null, handler)) {
            handler.onComplete(null, new IllegalStateException("Snapshot in progress"));
            return;
        }
        requestRender();
    }

    @Override public void onSurfaceCreated(GL10 gl, EGLConfig config) {
        initialized = false;
        sceneUploaded = false;
        program = vao = vbo = ibo = fallbackWhiteTex = msaaFbo = msaaColorRb = msaaDepthRb = 0;
        textures = new int[0];
        try {
            int[] maxSamples = new int[1];
            GLES30.glGetIntegerv(GLES30.GL_MAX_SAMPLES, maxSamples, 0);
            sampleCount = maxSamples[0] >= 4 ? 4 : 1;

            int vert = compileShader(GLES30.GL_VERTEX_SHADER, readAsset("NL3DViewer/display.vert"));
            int frag = compileShader(GLES30.GL_FRAGMENT_SHADER, readAsset("NL3DViewer/display.frag"));
            program = GLES30.glCreateProgram();
            GLES30.glAttachShader(program, vert);
            GLES30.glAttachShader(program, frag);
            GLES30.glLinkProgram(program);
            GLES30.glDeleteShader(vert);
            GLES30.glDeleteShader(frag);
            int[] status = new int[1];
            GLES30.glGetProgramiv(program, GLES30.GL_LINK_STATUS, status, 0);
            if (status[0] == 0) {
                throw new IllegalStateException("Shader link failed: " + GLES30.glGetProgramInfoLog(program));
            }

            int[] arr = new int[1];
            GLES30.glGenVertexArrays(1, arr, 0); vao = arr[0];
            GLES30.glGenBuffers(1, arr, 0); vbo = arr[0];
            GLES30.glGenBuffers(1, arr, 0); ibo = arr[0];

            GLES30.glBindVertexArray(vao);
            GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, vbo);
            GLES30.glBindBuffer(GLES30.GL_ELEMENT_ARRAY_BUFFER, ibo);
            // 48-byte Model3dVertex layout: pos(3f) + normal(3f) + uv(2f) + linearColor(4f)
            GLES30.glEnableVertexAttribArray(0);
            GLES30.glVertexAttribPointer(0, 3, GLES30.GL_FLOAT, false, 48, 0);
            GLES30.glEnableVertexAttribArray(1);
            GLES30.glVertexAttribPointer(1, 3, GLES30.GL_FLOAT, false, 48, 12);
            GLES30.glEnableVertexAttribArray(2);
            GLES30.glVertexAttribPointer(2, 2, GLES30.GL_FLOAT, false, 48, 24);
            GLES30.glEnableVertexAttribArray(3);
            GLES30.glVertexAttribPointer(3, 4, GLES30.GL_FLOAT, false, 48, 32);
            GLES30.glBindVertexArray(0);

            GLES30.glGenTextures(1, arr, 0);
            fallbackWhiteTex = arr[0];
            GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, fallbackWhiteTex);
            GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MIN_FILTER, GLES30.GL_NEAREST);
            GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MAG_FILTER, GLES30.GL_NEAREST);
            ByteBuffer white = ByteBuffer.allocateDirect(4);
            white.put(new byte[]{(byte) 255, (byte) 255, (byte) 255, (byte) 255});
            white.flip();
            GLES30.glTexImage2D(GLES30.GL_TEXTURE_2D, 0, GLES30.GL_RGBA8, 1, 1, 0, GLES30.GL_RGBA, GLES30.GL_UNSIGNED_BYTE, white);

            initialized = true;
            checkGl("onSurfaceCreated");
        } catch (Exception | OutOfMemoryError error) {
            main.post(() -> { if (!closed) listener.onFrameDisplayed(null, error); });
        }
    }

    @Override public void onSurfaceChanged(GL10 gl, int w, int h) {
        this.width = w;
        this.height = h;
        if (!initialized || closed || w <= 0 || h <= 0) return;
        try {
            if (msaaFbo != 0) GLES30.glDeleteFramebuffers(1, new int[]{msaaFbo}, 0);
            if (msaaColorRb != 0) GLES30.glDeleteRenderbuffers(1, new int[]{msaaColorRb}, 0);
            if (msaaDepthRb != 0) GLES30.glDeleteRenderbuffers(1, new int[]{msaaDepthRb}, 0);
            msaaFbo = msaaColorRb = msaaDepthRb = 0;

            if (sampleCount > 1) {
                int[] ids = new int[1];
                GLES30.glGenFramebuffers(1, ids, 0); msaaFbo = ids[0];
                GLES30.glGenRenderbuffers(1, ids, 0); msaaColorRb = ids[0];
                GLES30.glGenRenderbuffers(1, ids, 0); msaaDepthRb = ids[0];
                GLES30.glBindRenderbuffer(GLES30.GL_RENDERBUFFER, msaaColorRb);
                GLES30.glRenderbufferStorageMultisample(GLES30.GL_RENDERBUFFER, sampleCount, GLES30.GL_RGBA8, w, h);
                GLES30.glBindRenderbuffer(GLES30.GL_RENDERBUFFER, msaaDepthRb);
                GLES30.glRenderbufferStorageMultisample(GLES30.GL_RENDERBUFFER, sampleCount, GLES30.GL_DEPTH_COMPONENT24, w, h);
                GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, msaaFbo);
                GLES30.glFramebufferRenderbuffer(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_RENDERBUFFER, msaaColorRb);
                GLES30.glFramebufferRenderbuffer(GLES30.GL_FRAMEBUFFER, GLES30.GL_DEPTH_ATTACHMENT, GLES30.GL_RENDERBUFFER, msaaDepthRb);
                if (GLES30.glCheckFramebufferStatus(GLES30.GL_FRAMEBUFFER) != GLES30.GL_FRAMEBUFFER_COMPLETE) {
                    // Fallback to direct default framebuffer if emulator/GPU rejects MSAA FBO.
                    GLES30.glDeleteFramebuffers(1, new int[]{msaaFbo}, 0);
                    GLES30.glDeleteRenderbuffers(1, new int[]{msaaColorRb}, 0);
                    GLES30.glDeleteRenderbuffers(1, new int[]{msaaDepthRb}, 0);
                    msaaFbo = msaaColorRb = msaaDepthRb = 0;
                    sampleCount = 1;
                }
                GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, 0);
            }
            boolean recreated = hasCreatedSurfaceOnce && !sceneUploaded;
            hasCreatedSurfaceOnce = true;
            main.post(() -> { if (!closed) listener.onSurfaceReady(w, h, recreated); });
        } catch (RuntimeException | OutOfMemoryError error) {
            main.post(() -> { if (!closed) listener.onFrameDisplayed(null, error); });
        }
    }

    @Override public void onDrawFrame(GL10 gl) {
        if (closed || !initialized || width <= 0 || height <= 0) return;
        try {
            if (pendingUpload && docHandle != 0) {
                pendingUpload = false;
                deleteSceneTextures();
                textures = NL3DNativeBridge.uploadSceneToGL(docHandle, vbo, ibo, bbox);
                sceneUploaded = true;
                checkGl("uploadSceneToGL");
            }
            if (sceneUploaded && docHandle != 0 && (pendingResetPreset || !cameraInitialized)) {
                pendingResetPreset = false;
                if (NL3DNativeBridge.fitCamera(docHandle, pendingPreset, width, height, orthographic, camera)) {
                    cameraInitialized = true;
                }
            }

            GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, msaaFbo != 0 ? msaaFbo : 0);
            GLES30.glViewport(0, 0, width, height);
            GLES30.glClearColor(30f / 255f, 41f / 255f, 59f / 255f, 1.0f); // #1e293b
            GLES30.glClearDepthf(1.0f);
            GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT | GLES30.GL_DEPTH_BUFFER_BIT);

            int drawnBatches = 0;
            if (sceneUploaded && docHandle != 0 && cameraInitialized) {
                if (hasAnimations) {
                    if (animationPlaying) {
                        long now = System.nanoTime();
                        if (lastAnimFrameNanos != 0L) {
                            float dt = Math.min((now - lastAnimFrameNanos) / 1_000_000_000f, 0.1f);
                            if (dt > 0f) {
                                animationTimeSec += dt;
                            }
                        }
                        lastAnimFrameNanos = now;
                    }
                    NL3DNativeBridge.setAnimationTime(docHandle, activeAnimationIndex, animationTimeSec);
                }
                drawnBatches = NL3DNativeBridge.drawSceneGL(
                        docHandle, program, vao, camera, width, height,
                        textures, fallbackWhiteTex, sectionEnabled, sectionAxis, sectionOffset
                );
            }

            if (msaaFbo != 0) {
                GLES30.glBindFramebuffer(GLES30.GL_READ_FRAMEBUFFER, msaaFbo);
                GLES30.glBindFramebuffer(GLES30.GL_DRAW_FRAMEBUFFER, 0);
                GLES30.glBlitFramebuffer(0, 0, width, height, 0, 0, width, height, GLES30.GL_COLOR_BUFFER_BIT, GLES30.GL_NEAREST);
                GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, 0);
            }
            GLES30.glFinish();
            checkGl("drawFrame");

            if (sceneUploaded && docHandle != 0 && (!reportedFirstFrame || !animationPlaying)) {
                reportedFirstFrame = true;
                JSONObject stats = baseMetrics != null ? new JSONObject(baseMetrics.toString()) : new JSONObject();
                stats.put("drawnBatchCount", drawnBatches);
                stats.put("orthographic", camera[13] > 0.5f);
                stats.put("sampleCount", sampleCount);
                stats.put("viewportPixels", new JSONArray().put(width).put(height));
                main.post(() -> { if (!closed) listener.onFrameDisplayed(stats, null); });
            }

            SnapshotHandler snap = pendingSnapshot.getAndSet(null);
            if (snap != null) {
                try {
                    if (!sceneUploaded || docHandle == 0) throw new IllegalStateException("3D model is not ready");
                    ByteBuffer buf = ByteBuffer.allocateDirect(width * height * 4);
                    GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, 0);
                    GLES30.glReadPixels(0, 0, width, height, GLES30.GL_RGBA, GLES30.GL_UNSIGNED_BYTE, buf);
                    checkGl("glReadPixels");
                    int[] pixels = new int[width * height];
                    for (int row = 0; row < height; row++) {
                        for (int col = 0; col < width; col++) {
                            int at = (row * width + col) * 4;
                            pixels[(height - 1 - row) * width + col] =
                                    0xff000000
                                    | ((buf.get(at) & 0xff) << 16)
                                    | ((buf.get(at + 1) & 0xff) << 8)
                                    | (buf.get(at + 2) & 0xff);
                        }
                    }
                    Bitmap bmp = Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888);
                    main.post(() -> {
                        if (closed) { bmp.recycle(); snap.onComplete(null, new IllegalStateException("Preview closed")); }
                        else snap.onComplete(bmp, null);
                    });
                } catch (RuntimeException | OutOfMemoryError error) {
                    main.post(() -> snap.onComplete(null, error));
                }
            }
        } catch (Exception | OutOfMemoryError error) {
            main.post(() -> { if (!closed) listener.onFrameDisplayed(null, error); });
            SnapshotHandler snap = pendingSnapshot.getAndSet(null);
            if (snap != null) main.post(() -> snap.onComplete(null, error));
        }
    }

    private void deleteSceneTextures() {
        if (textures != null && textures.length > 0) {
            GLES30.glDeleteTextures(textures.length, textures, 0);
            textures = new int[0];
        }
    }

    private int compileShader(int type, String source) {
        int shader = GLES30.glCreateShader(type);
        GLES30.glShaderSource(shader, source);
        GLES30.glCompileShader(shader);
        int[] status = new int[1];
        GLES30.glGetShaderiv(shader, GLES30.GL_COMPILE_STATUS, status, 0);
        if (status[0] == 0) {
            String log = GLES30.glGetShaderInfoLog(shader);
            GLES30.glDeleteShader(shader);
            throw new IllegalStateException("Shader compile failed: " + log);
        }
        return shader;
    }

    private String readAsset(String path) throws Exception {
        try (InputStream in = getContext().getAssets().open(path)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static void checkGl(String stage) {
        int err = GLES30.glGetError();
        if (err != GLES30.GL_NO_ERROR) {
            throw new IllegalStateException("OpenGL ES error 0x" + Integer.toHexString(err) + " at " + stage);
        }
    }

    private static float lenSq(float[] v) { return v[0] * v[0] + v[1] * v[1] + v[2] * v[2]; }

    private static float[] normalize(float[] v) {
        float l = (float) Math.sqrt(lenSq(v));
        return l > 1e-6f ? new float[]{v[0] / l, v[1] / l, v[2] / l} : new float[]{0, 1, 0};
    }

    private static float[] cross(float[] a, float[] b) {
        return new float[]{
                a[1] * b[2] - a[2] * b[1],
                a[2] * b[0] - a[0] * b[2],
                a[0] * b[1] - a[1] * b[0],
        };
    }

    private static float[] rotateAxisAngle(float[] v, float[] axis, float angle) {
        float[] k = normalize(axis);
        float c = (float) Math.cos(angle);
        float s = (float) Math.sin(angle);
        float dot = k[0] * v[0] + k[1] * v[1] + k[2] * v[2];
        float[] cr = cross(k, v);
        return new float[]{
                v[0] * c + cr[0] * s + k[0] * dot * (1.0f - c),
                v[1] * c + cr[1] * s + k[1] * dot * (1.0f - c),
                v[2] * c + cr[2] * s + k[2] * dot * (1.0f - c),
        };
    }
}
