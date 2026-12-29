package com.itensoft.nl3dviewer;

final class NL3DNativeBridge {
    static {
        System.loadLibrary("nl3dviewer");
    }

    static native boolean canPreviewFilename(String filename);
    static native String supportedExtensions();

    static native long cancelTokenNew();
    static native void cancelTrigger(long tokenHandle);
    static native void cancelTokenFree(long tokenHandle);

    static native long openPath(String filePath, String logicalFilename, long cancelTokenHandle);
    static native long openProtectedPath(String filePath, String logicalFilename, long cancelTokenHandle, NL3DViewerView.OnlineGrantProvider grantProvider);
    static native void documentFree(long docHandle);
    static native void releaseCpuBuffers(long docHandle);

    static native String nodesJson(long docHandle);
    static native String metricsJson(long docHandle);
    static native String animationsJson(long docHandle);
    static native boolean setNodeVisible(long docHandle, int nodeId, boolean visible);
    static native boolean setAnimationTime(long docHandle, int clipIndex, float timeSeconds);

    static native boolean fitCamera(long docHandle, int preset, int viewportWidth, int viewportHeight, boolean orthographic, float[] outCamera14);

    static native int[] uploadSceneToGL(long docHandle, int vbo, int ibo, float[] outBbox6);
    static native int drawSceneGL(
            long docHandle,
            int program,
            int vao,
            float[] camera14,
            int viewportWidth,
            int viewportHeight,
            int[] textureIds,
            int fallbackWhiteTex,
            boolean sectionEnabled,
            int sectionAxis,
            float sectionOffset
    );

    private NL3DNativeBridge() {}
}
