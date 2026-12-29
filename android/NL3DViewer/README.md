# Android 三维模型原生查看组件（`NL3DViewer.aar`）

采用与 iOS 一致的共享 Rust 核心（`model3d-core` + `model3d-ffi`），通过 C++ JNI 零拷贝直传 OpenGL ES 3.0 顶点/索引与纹理缓冲，上传后立即释放 CPU 侧几何内存。正式 AAR 不使用 WebView / JavaScript / WASM，不启动本地 HTTP 服务，不申请网络或外部存储权限，三个 ABI 的 ELF LOAD 段均满足 16 KiB 页对齐。

## 集成

产物为 `Build/NL3DViewer.aar`，最低 **Android 8.0 / API 26**，内置 `arm64-v8a`、`armeabi-v7a`、`x86_64`：

```groovy
dependencies {
    implementation files('libs/NL3DViewer.aar')
}
```

### 1. 独立预览 Activity

```java
import com.itensoft.nl3dviewer.NL3DViewerActivity;

Intent intent = NL3DViewerActivity.createIntent(this, new File(localModelPath));
intent.putExtra(NL3DViewerActivity.EXTRA_DISPLAY_NAME, "齿轮箱.sldprt");
intent.putExtra(NL3DViewerActivity.EXTRA_LANGUAGE, "zh-CN");
intent.putExtra(NL3DViewerActivity.EXTRA_DELETE_FILE_ON_CLOSE, false);
startActivity(intent);
```

支持传入文件选择器授权的 `content://` URI（后台流式复制到应用私有缓存并校验 256 MiB 上限，关闭后自动清理副本）：

```java
startActivity(NL3DViewerActivity.createIntent(this, uri, null));
```

### 2. 嵌入宿主布局（`NL3DViewerView`）

```java
NL3DViewerView viewer = new NL3DViewerView(this);
container.addView(viewer, new ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
viewer.setLanguage("zh-CN");
viewer.setListener(new NL3DViewerView.Listener() {
    @Override public void onLoaded(NL3DViewerView view) { /* 首帧绘制完成 */ }
    @Override public void onError(NL3DViewerView view, String message) { /* 显示真实错误 */ }
});
viewer.openFile(new File(localModelPath), "齿轮箱.sldprt");
```

主线程控制接口与 iOS 对应：`resetModelView()`、`selectStandardView(int)`、`setOrthographicProjection(boolean)`、`zoomByFactor(double)`、`panByPixels(float, float)`、`orbitByRadians(float, float)`、`getModelNodes()`、`getRenderStatistics()`、`setNodeVisible(int, boolean)`、`setSectionPlane(boolean, int, double)`、`takeSnapshot(callback)`、`onPause()`、`onResume()`、`close()`。

## 构建与二进制验收

```sh
sh android/NL3DViewer/build-component.sh
python3 android/NL3DViewer/tests/run-binary-tests.py
python3 android/NL3DViewer/tests/run-binary-tests.py --minify
sh android/NL3DViewer/install-component.sh /path/to/android-project/app
```

`run-binary-tests.py` 仅链接分发 `Build/NL3DViewer.aar`（支持 `--minify` R8 混淆回归），校验零网页资源、16 KiB ELF 对齐，并在 Android 模拟器中测试多格式渲染、控制复位、取消重开、Activity/URI 导入、临时副本清理及损坏文件报错。
