# iOS 三维模型原生查看组件（`NL3DViewer.xcframework`）

采用与 `dxfViewer 2.0`（`NLCADViewer`）一致的纯原生跨端架构：共享 `model3d-core` / `model3d-ffi` Rust 原生解析核与 Metal 渲染管线。正式组件不链接 `WebKit` / `JavaScriptCore`，不打包 HTML / JS / WASM，不启动本地 HTTP 服务，模型全程在设备本地离线处理。

## 支持格式

- **当前已内置原生离线解析**：`.sldprt`（SolidWorks 零件，含内联透明度恢复）、`.glb` / `.gltf`（glTF 2.0，线性 `COLOR_0` 顶点色与 PBR 材质贴图）、`.fbx`（ASCII / Binary via `ufbx`）、`.obj`（含同目录 `.mtl` 与贴图）、`.stl`（ASCII / Binary + 16 位面色）、`.ply`（ASCII / Binary LE & BE）、`.off`、`.bim`（dotbim）、`.3mf`、`.amf`、`.3ds`、`.wrl`（VRML97）、`.dae`（Collada）。
- **C++ 静态库扩展格式（分步接入）**：`.stp` / `.step`、`.igs` / `.iges`、`.brep` / `.brp`、`.fcstd`（OpenCASCADE）、`.ifc`（web-ifc）及 Draco 压缩 glTF，在未链接对应 C++ 扩展库时返回明确结构化报错。

## 宿主集成

产物位于 `Build/NL3DViewer.xcframework` 及同名 ZIP，包含真机 `ios-arm64` 与模拟器 `ios-arm64_x86_64-simulator`，最低支持 **iOS 15.0**。宿主 App 选择 **Embed & Sign**，无需安装 Rust 或编译查看器源码：

```objc
#import <NL3DViewer/NL3DViewer.h>

NL3DViewerController *viewer = [[NL3DViewerController alloc]
    initWithFileURL:[NSURL fileURLWithPath:localModelPath]
    displayFileName:@"外壳.sldprt"];
viewer.language = @"zh-CN";
viewer.deleteFileOnClose = NO; // 仅对可销毁的临时解密副本设为 YES
[self.navigationController pushViewController:viewer animated:YES];
```

- 交互支持单指轨道旋转、双指平移与捏合缩放、双击恢复等轴测全图。
- 顶部原生操作栏支持视角切换、构件显隐、透视/正交切换、轴向剖切、全图复位与模型信息，按钮触控区域不小于 44×44pt 并支持动态字体自动换行。
- 预览期间自动禁用系统侧滑返回与弹窗下滑关闭手势，退出后恢复宿主原有设置。
- 关闭页面时先取消未完成的解析、等待串行队列排空并释放文档句柄后，再按 `deleteFileOnClose` 删除临时副本。

## 构建与二进制验收

```sh
sh ios/NL3DViewer/build-component.sh
python3 ios/NL3DViewer/tests/run-binary-tests.py
sh ios/NL3DViewer/install-component.sh ../MobileApp
```

`run-binary-tests.py` 仅链接分发的 `Build/NL3DViewer.xcframework`（不编译任何组件源码），在 iOS 模拟器中校验零 WebKit 依赖、多格式渲染截图（含透明材质）、标准视角与控制复位、系统返回手势恢复、弹窗锁定、取消重开、`deleteFileOnClose` 清理与损坏文件报错。
