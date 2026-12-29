package com.itensoft.nl3dviewer;

import android.app.AlertDialog;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.util.AttributeSet;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.util.Locale;

/** Native offline 3D model preview view. All instance methods must be called on the UI thread. */
public final class NL3DViewerView extends FrameLayout {
    public enum State { CLOSED, LOADING, LOADED, FAILED }

    public interface Listener {
        void onLoaded(NL3DViewerView view);
        void onError(NL3DViewerView view, String message);
    }

    public interface SnapshotCallback {
        void onComplete(Bitmap bitmap, String error);
    }

    public interface OnlineGrantProvider {
        /**
         * Called on a background worker thread with a fresh 32-byte X25519 public key.
         * Must return 136 bytes: 64-byte SWZPHX01 context header + 72-byte HPKE sealed grant.
         */
        byte[] requestGrant(byte[] publicKey32) throws Exception;
    }

    public static final int VIEW_ISOMETRIC = 0;
    public static final int VIEW_FRONT     = 1;
    public static final int VIEW_RIGHT     = 2;
    public static final int VIEW_TOP       = 3;
    public static final int VIEW_BACK      = 4;
    public static final int VIEW_LEFT      = 5;
    public static final int VIEW_BOTTOM    = 6;

    static final long MAX_FILE_BYTES = 256L * 1024L * 1024L;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final FrameLayout canvas;
    private final ProgressBar progress;
    private final TextView errorLabel;
    private final FlowToolbar toolbar;
    private final Button[] buttons = new Button[6];

    private NL3DGLView glView;
    private NL3DNativeDocument document;
    private Listener listener;
    private String language = Locale.getDefault().getLanguage().equals("zh") ? "zh-CN" : "en-US";
    private State state = State.CLOSED;
    private String errorMessage = "";
    private JSONArray modelNodes = new JSONArray();
    private JSONArray modelAnimations = new JSONArray();
    private boolean animationPlaying;
    private int activeAnimationIndex;
    private JSONObject renderStatistics;
    private File currentFile;
    private String currentDisplayName;
    private OnlineGrantProvider currentGrantProvider;
    private boolean orthographic;
    private boolean sectionEnabled;
    private int sectionAxis;
    private double sectionOffset = 0.5;
    private long openingGeneration;
    private Runnable timeoutTask;
    private float prevTwoFingerX, prevTwoFingerY;
    private boolean twoFingerPanning;

    public NL3DViewerView(Context context) { this(context, null); }
    public NL3DViewerView(Context context, AttributeSet attrs) { this(context, attrs, 0); }
    public NL3DViewerView(Context context, AttributeSet attrs, int style) {
        super(context, attrs, style);
        LinearLayout content = new LinearLayout(context);
        content.setOrientation(LinearLayout.VERTICAL);

        toolbar = new FlowToolbar(context);
        for (int i = 0; i < buttons.length; i++) {
            buttons[i] = new Button(context);
            toolbar.addView(buttons[i]);
        }
        buttons[0].setOnClickListener(v -> chooseView());
        buttons[1].setOnClickListener(v -> chooseNodes());
        buttons[2].setOnClickListener(v -> setOrthographicProjection(!orthographic));
        buttons[3].setOnClickListener(v -> chooseSection());
        buttons[4].setOnClickListener(v -> resetModelView());
        buttons[5].setOnClickListener(v -> showInformation());

        content.addView(toolbar, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        canvas = new FrameLayout(context);
        canvas.setBackgroundColor(Color.rgb(30, 41, 59));
        content.addView(canvas, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1));
        addView(content, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        progress = new ProgressBar(context);
        progress.setVisibility(GONE);
        canvas.addView(progress, new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.CENTER));

        errorLabel = new TextView(context);
        errorLabel.setTextColor(Color.WHITE);
        errorLabel.setGravity(Gravity.CENTER);
        int pad = Math.round(24 * getResources().getDisplayMetrics().density);
        errorLabel.setPadding(pad, pad, pad, pad);
        errorLabel.setVisibility(GONE);
        canvas.addView(errorLabel, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.CENTER));

        updateToolbar();
    }

    public static boolean canPreview(File file) {
        return file != null && canPreviewName(file.getName());
    }

    public static boolean canPreviewName(String filename) {
        if (filename == null || filename.isEmpty()) return false;
        return NL3DNativeBridge.canPreviewFilename(filename);
    }

    public State getState() { return state; }
    public boolean isLoading() { return state == State.LOADING; }
    public String getErrorMessage() { return errorMessage; }
    public String getLanguage() { return language; }
    public void setListener(Listener listener) { requireMain(); this.listener = listener; }

    public JSONArray getModelNodes() {
        try { return new JSONArray(modelNodes.toString()); } catch (Exception e) { return new JSONArray(); }
    }

    public boolean hasAnimations() {
        return modelAnimations.length() > 0;
    }

    public JSONArray getAnimations() {
        try { return new JSONArray(modelAnimations.toString()); } catch (Exception e) { return new JSONArray(); }
    }

    public boolean isAnimationPlaying() {
        return hasAnimations() && animationPlaying;
    }

    public int getActiveAnimationIndex() {
        return activeAnimationIndex;
    }

    public void setAnimationPlaying(boolean playing) {
        requireMain();
        if (!hasAnimations()) return;
        animationPlaying = playing;
        if (glView != null) glView.setAnimationPlaying(playing);
    }

    public void selectAnimation(int index) {
        requireMain();
        if (!hasAnimations()) return;
        int clamped = Math.max(0, Math.min(modelAnimations.length() - 1, index));
        activeAnimationIndex = clamped;
        if (glView != null) glView.selectAnimation(clamped);
    }

    public JSONObject getRenderStatistics() {
        if (renderStatistics == null) return null;
        try { return new JSONObject(renderStatistics.toString()); } catch (Exception e) { return null; }
    }

    public void setLanguage(String value) {
        requireMain();
        String norm = value == null ? "" : value.trim().toLowerCase(Locale.ROOT);
        language = (norm.equals("en") || norm.equals("en-us")) ? "en-US" : "zh-CN";
        updateToolbar();
    }

    public void openFile(File file) {
        openFile(file, file == null ? "" : file.getName());
    }

    public void openFile(File file, String displayName) {
        requireMain();
        openInternal(file, displayName, null, null);
    }

    public void openProtectedFile(File file, String displayName, OnlineGrantProvider grantProvider) {
        requireMain();
        if (grantProvider == null) {
            showError(text("缺少在线授权处理器。", "Missing online grant provider."));
            return;
        }
        openInternal(file, displayName, grantProvider, null);
    }

    private void openInternal(File file, String displayName, OnlineGrantProvider grantProvider, float[] restoreCamera) {
        closeAfterReading(null);
        errorMessage = "";
        errorLabel.setVisibility(GONE);
        String name = (displayName != null && !displayName.isEmpty()) ? displayName : (file == null ? "" : file.getName());
        if (file == null || !file.isFile() || !file.canRead()) {
            showError(text("无法读取三维模型文件。", "The 3D model file is unreadable."));
            return;
        }
        long maxBytes = grantProvider != null ? (MAX_FILE_BYTES + 16L * 1024L * 1024L) : MAX_FILE_BYTES;
        if (file.length() > maxBytes) {
            showError(text("模型文件超过 256 MiB 上限。", "Model exceeds the 256 MiB size limit."));
            return;
        }

        currentFile = file;
        currentDisplayName = name;
        currentGrantProvider = grantProvider;
        long attempt = ++openingGeneration;
        state = State.LOADING;
        progress.setVisibility(VISIBLE);

        try {
            document = new NL3DNativeDocument();
            glView = new NL3DGLView(getContext(), new NL3DGLView.Listener() {
                @Override public void onSurfaceReady(int width, int height, boolean recreated) {
                    if (attempt != openingGeneration || state == State.CLOSED) return;
                    if (recreated && currentFile != null) {
                        // EGL context was lost after CPU buffers were freed; reload from file preserving camera.
                        float[] saved = glView != null ? glView.copyCameraState() : null;
                        openInternal(currentFile, currentDisplayName, currentGrantProvider, saved);
                    }
                }
                @Override public void onFrameDisplayed(JSONObject statistics, Throwable error) {
                    if (attempt != openingGeneration || state == State.CLOSED || state == State.FAILED) return;
                    if (error != null) {
                        showError(errorMessageOf(error));
                        return;
                    }
                    renderStatistics = statistics;
                    if (state == State.LOADING) {
                        state = State.LOADED;
                        progress.setVisibility(GONE);
                        cancelTimeout();
                        updateToolbar();
                        if (listener != null) listener.onLoaded(NL3DViewerView.this);
                    }
                }
            });
            bindGestures(glView);
            canvas.addView(glView, 0, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

            timeoutTask = () -> {
                if (attempt == openingGeneration) {
                    showError(text("模型加载超时，请返回后重试。", "The 3D model took too long to load. Please reopen it."));
                }
            };
            main.postDelayed(timeoutTask, 150_000);

            document.open(file, name, grantProvider, (docHandle, nodes, metrics, animations, error) -> {
                if (attempt != openingGeneration || state == State.CLOSED) return;
                if (error != null) {
                    if (!"CANCELLED".equals(error.getMessage())) showError(errorMessageOf(error));
                    return;
                }
                modelNodes = nodes != null ? nodes : new JSONArray();
                modelAnimations = animations != null ? animations : new JSONArray();
                activeAnimationIndex = 0;
                animationPlaying = modelAnimations.length() > 0;
                renderStatistics = metrics;
                if (glView != null) {
                    glView.bindDocument(docHandle, metrics, animationPlaying, restoreCamera);
                }
                updateToolbar();
            });
        } catch (RuntimeException | LinkageError | OutOfMemoryError error) {
            showError(errorMessageOf(error));
        }
    }

    public void resetModelView() {
        requireMain();
        if (glView != null) glView.selectStandardView(VIEW_ISOMETRIC);
    }

    public void selectStandardView(int view) {
        requireMain();
        if (glView != null) glView.selectStandardView(view);
    }

    public void setOrthographicProjection(boolean ortho) {
        requireMain();
        orthographic = ortho;
        if (glView != null) glView.setOrthographic(ortho);
        updateToolbar();
    }

    public void zoomByFactor(double factor) {
        requireMain();
        if (glView != null) glView.zoomByFactor(factor);
    }

    public void panByPixels(float dx, float dy) {
        requireMain();
        if (glView != null) glView.panByPixels(dx, dy);
    }

    public void orbitByRadians(float dAzimuth, float dElevation) {
        requireMain();
        if (glView != null) glView.orbitByRadians(dAzimuth, dElevation);
    }

    public void setNodeVisible(int nodeId, boolean visible) {
        requireMain();
        if (glView == null) return;
        for (int i = 0; i < modelNodes.length(); i++) {
            JSONObject obj = modelNodes.optJSONObject(i);
            if (obj != null && obj.optInt("id", -1) == nodeId) {
                try { obj.put("visible", visible); } catch (Exception ignored) {}
            }
        }
        glView.setNodeVisible(nodeId, visible, null);
    }

    public void setSectionPlane(boolean enabled, int axis, double normalizedOffset) {
        requireMain();
        sectionEnabled = enabled;
        sectionAxis = Math.max(0, Math.min(2, axis));
        sectionOffset = Math.max(0.0, Math.min(1.0, normalizedOffset));
        if (glView != null) glView.setSectionPlane(sectionEnabled, sectionAxis, sectionOffset);
        updateToolbar();
    }

    public void takeSnapshot(SnapshotCallback callback) {
        requireMain();
        if (glView == null || state != State.LOADED) {
            callback.onComplete(null, text("三维模型尚未显示。", "3D model is not ready."));
            return;
        }
        glView.takeSnapshot((bmp, err) -> callback.onComplete(bmp, err == null ? null : errorMessageOf(err)));
    }

    public void onPause() {
        requireMain();
        if (glView != null) glView.onPause();
    }

    public void onResume() {
        requireMain();
        if (glView != null) glView.onResume();
    }

    public void close() {
        requireMain();
        closeAfterReading(null);
    }

    void closeAfterReading(Runnable afterReaders) {
        openingGeneration++;
        cancelTimeout();
        state = State.CLOSED;
        progress.setVisibility(GONE);
        if (glView != null) {
            glView.close();
            canvas.removeView(glView);
            glView = null;
        }
        if (document != null) {
            document.close(afterReaders);
            document = null;
        } else if (afterReaders != null) {
            afterReaders.run();
        }
        modelNodes = new JSONArray();
        modelAnimations = new JSONArray();
        animationPlaying = false;
        activeAnimationIndex = 0;
        renderStatistics = null;
        currentGrantProvider = null;
        updateToolbar();
    }

    void showImportError(String message) {
        requireMain();
        showError(message);
    }

    private void showError(String message) {
        openingGeneration++;
        cancelTimeout();
        state = State.FAILED;
        errorMessage = message == null ? "" : message;
        progress.setVisibility(GONE);
        errorLabel.setText(errorMessage);
        errorLabel.setVisibility(VISIBLE);
        if (glView != null) {
            glView.close();
            canvas.removeView(glView);
            glView = null;
        }
        if (document != null) {
            document.close(null);
            document = null;
        }
        renderStatistics = null;
        updateToolbar();
        if (listener != null) listener.onError(this, errorMessage);
    }

    private void bindGestures(NL3DGLView surface) {
        ScaleGestureDetector scale = new ScaleGestureDetector(getContext(), new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            @Override public boolean onScale(ScaleGestureDetector detector) {
                zoomByFactor(detector.getScaleFactor());
                return true;
            }
        });
        GestureDetector gesture = new GestureDetector(getContext(), new GestureDetector.SimpleOnGestureListener() {
            @Override public boolean onDown(MotionEvent e) { return true; }
            @Override public boolean onScroll(MotionEvent e1, MotionEvent e2, float dx, float dy) {
                if (!scale.isInProgress() && e2.getPointerCount() == 1) {
                    orbitByRadians(dx * 0.008f, dy * 0.008f);
                }
                return true;
            }
            @Override public boolean onDoubleTap(MotionEvent e) {
                resetModelView();
                return true;
            }
        });
        surface.setOnTouchListener((v, event) -> {
            scale.onTouchEvent(event);
            gesture.onTouchEvent(event);
            if (event.getPointerCount() == 2) {
                float cx = 0.5f * (event.getX(0) + event.getX(1));
                float cy = 0.5f * (event.getY(0) + event.getY(1));
                if (twoFingerPanning && event.getActionMasked() == MotionEvent.ACTION_MOVE) {
                    panByPixels(cx - prevTwoFingerX, cy - prevTwoFingerY);
                }
                prevTwoFingerX = cx;
                prevTwoFingerY = cy;
                twoFingerPanning = true;
            } else {
                twoFingerPanning = false;
            }
            return true;
        });
    }

    private void chooseView() {
        String[] labels = new String[]{
                text("等轴测", "Isometric"), text("前视图", "Front"), text("右视图", "Right"),
                text("俯视图", "Top"), text("后视图", "Back"), text("左视图", "Left"), text("仰视图", "Bottom")
        };
        new AlertDialog.Builder(getContext())
                .setTitle(text("视角", "Views"))
                .setItems(labels, (d, which) -> selectStandardView(which))
                .setNegativeButton(text("关闭", "Close"), null)
                .show();
    }

    private void chooseNodes() {
        int count = Math.min(modelNodes.length(), 80);
        if (count == 0) return;
        String[] names = new String[count];
        boolean[] checked = new boolean[count];
        int[] ids = new int[count];
        for (int i = 0; i < count; i++) {
            JSONObject obj = modelNodes.optJSONObject(i);
            ids[i] = obj != null ? obj.optInt("id", i + 1) : (i + 1);
            names[i] = obj != null ? obj.optString("name", "Part " + ids[i]) : ("Part " + ids[i]);
            checked[i] = obj == null || obj.optBoolean("visible", true);
        }
        new AlertDialog.Builder(getContext())
                .setTitle(text("构件", "Parts"))
                .setMultiChoiceItems(names, checked, (d, which, isChecked) -> setNodeVisible(ids[which], isChecked))
                .setPositiveButton(text("关闭", "Close"), null)
                .show();
    }

    private void chooseSection() {
        String[] items = new String[]{
                text("关闭剖切", "Off"),
                text("X 轴剖切", "X Axis"),
                text("Y 轴剖切", "Y Axis"),
                text("Z 轴剖切", "Z Axis"),
        };
        int selected = sectionEnabled ? (sectionAxis + 1) : 0;
        new AlertDialog.Builder(getContext())
                .setTitle(text("剖切", "Section"))
                .setSingleChoiceItems(items, selected, (d, which) -> {
                    if (which == 0) setSectionPlane(false, 0, 0.5);
                    else setSectionPlane(true, which - 1, 0.5);
                    d.dismiss();
                })
                .setNegativeButton(text("关闭", "Close"), null)
                .show();
    }

    private void showInformation() {
        StringBuilder sb = new StringBuilder(text("三维模型在设备本地离线解析与渲染。", "3D model is parsed and rendered locally on device."));
        if (renderStatistics != null) {
            sb.append("\n").append(text("格式：", "Format: ")).append(renderStatistics.optString("format", ""));
            sb.append("\n").append(text("三角面：", "Triangles: ")).append(renderStatistics.optLong("triangleCount", 0));
            sb.append("\n").append(text("构件数：", "Parts: ")).append(modelNodes.length());
        }
        if (!errorMessage.isEmpty()) sb.append("\n").append(errorMessage);
        new AlertDialog.Builder(getContext())
                .setTitle(text("模型信息", "Model information"))
                .setMessage(sb.toString())
                .setPositiveButton(text("关闭", "Close"), null)
                .show();
    }

    private void updateToolbar() {
        boolean dark = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        toolbar.setBackgroundColor(dark ? Color.rgb(24, 30, 38) : Color.rgb(242, 244, 247));
        buttons[0].setText(text("视角", "Views"));
        buttons[1].setText(text("构件", "Parts"));
        buttons[2].setText(orthographic ? text("正交", "Ortho") : text("透视", "Persp"));
        buttons[3].setText(text("剖切", "Section"));
        buttons[4].setText(text("全图", "Fit"));
        buttons[5].setText(text("信息", "Info"));
        boolean ready = state == State.LOADED;
        buttons[0].setEnabled(ready);
        buttons[1].setEnabled(ready && modelNodes.length() > 0);
        buttons[2].setEnabled(ready);
        buttons[3].setEnabled(ready);
        buttons[4].setEnabled(ready);
        buttons[5].setEnabled(true);
    }

    private void cancelTimeout() {
        if (timeoutTask != null) {
            main.removeCallbacks(timeoutTask);
            timeoutTask = null;
        }
    }

    private String text(String zh, String en) {
        return language.startsWith("zh") ? zh : en;
    }

    private static String errorMessageOf(Throwable error) {
        return (error != null && error.getMessage() != null && !error.getMessage().isEmpty())
                ? error.getMessage()
                : String.valueOf(error);
    }

    private static void requireMain() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            throw new IllegalStateException("NL3DViewerView methods must be called on the main thread");
        }
    }

    private static final class FlowToolbar extends ViewGroup {
        FlowToolbar(Context context) { super(context); }

        @Override protected void onMeasure(int widthSpec, int heightSpec) {
            int maxWidth = MeasureSpec.getMode(widthSpec) == MeasureSpec.UNSPECIFIED ? Integer.MAX_VALUE : MeasureSpec.getSize(widthSpec);
            float density = getResources().getDisplayMetrics().density;
            int minSize = Math.round(48 * density);
            int pad = Math.round(4 * density);
            int x = pad, y = pad, rowHeight = minSize;
            for (int i = 0; i < getChildCount(); i++) {
                View child = getChildAt(i);
                child.setMinimumWidth(minSize);
                child.setMinimumHeight(minSize);
                measureChild(child, MeasureSpec.makeMeasureSpec(Math.max(minSize, maxWidth - pad * 2), MeasureSpec.AT_MOST),
                        MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED));
                int cw = Math.max(minSize, child.getMeasuredWidth());
                int ch = Math.max(minSize, child.getMeasuredHeight());
                if (x > pad && x + cw + pad > maxWidth) {
                    x = pad;
                    y += rowHeight + pad;
                    rowHeight = minSize;
                }
                x += cw + pad;
                rowHeight = Math.max(rowHeight, ch);
            }
            setMeasuredDimension(resolveSize(maxWidth, widthSpec), resolveSize(y + rowHeight + pad, heightSpec));
        }

        @Override protected void onLayout(boolean changed, int l, int t, int r, int b) {
            int maxWidth = r - l;
            float density = getResources().getDisplayMetrics().density;
            int minSize = Math.round(48 * density);
            int pad = Math.round(4 * density);
            int x = pad, y = pad, rowHeight = minSize;
            for (int i = 0; i < getChildCount(); i++) {
                View child = getChildAt(i);
                int cw = Math.max(minSize, child.getMeasuredWidth());
                int ch = Math.max(minSize, child.getMeasuredHeight());
                if (x > pad && x + cw + pad > maxWidth) {
                    x = pad;
                    y += rowHeight + pad;
                    rowHeight = minSize;
                }
                child.layout(x, y, x + cw, y + ch);
                x += cw + pad;
                rowHeight = Math.max(rowHeight, ch);
            }
        }
    }
}
