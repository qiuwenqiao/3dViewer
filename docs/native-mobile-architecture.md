# 3dViewer 原生跨端架构、C ABI 与 iOS / Android 移动端接入设计

本文档定义 `3dViewer` 面向原生 iOS（`NL3DViewer.xcframework`）与原生 Android（`NL3DViewer.aar`）的演进架构、22 种三维格式端侧离线解析方案、共享 Rust/C++ 串行 C ABI 规范、平台渲染管线及脱离浏览器的自动化视觉回归体系。整体工程约束与宿主接入方式严格对齐 `dxfViewer 2.0` 原生组件（`NLCADViewer`）。

---

## 1. 设计目标与红线约束

1. **零浏览器运行时**：正式移动端组件不链接 `WebKit`、`WKWebView`、`Android WebView`、`JavaScriptCore`，不打包 HTML / JS / WASM，不启动本地 HTTP 服务，无需配置 ATS 或明文流量例外。
2. **全格式端侧离线解析**：全部 **22 种已启用三维格式**（不含暂未启用的 `.ipt`、`.3dm` 及 `.sldasm`）均在手机本地进程内离线解析与离散化，不依赖服务端预转换，满足加密三维图纸在端侧临时解密后纯本地预览的安全要求。
3. **单一原生几何与显示准备核**：格式解析、单位（毫米）与默认上方向（Y-up / Z-up）归一化、线性空间顶点色、材质与贴图解码、不透明与半透明绘制段拆分、相机取景与按视角深度排序全部收敛至共享 **Rust + C/C++ 原生核心**。iOS（Metal）、Android（OpenGL ES 3.0）、桌面无头视觉回归（`wgpu`）以及后续 Web（WASM + WebGL2）共用同一套核心代码，不再维护两套解析逻辑。
4. **安全生命周期与最小暴露面**：
   - 文件优先通过只读内存映射（`mmap`）传入 Rust 核心，避免大文件先整块读入 Objective-C `NSData` 或 Android JVM `byte[]` 堆引发峰值翻倍或 OOM。
   - 宿主接口仅返回轻量构件树目录、材质摘要与渲染统计信息，**不向宿主暴露三维源几何坐标**。
   - `deleteFileOnClose` 默认关闭，仅针对可销毁的临时解密副本显式开启；关闭页面时必须先触发原子取消标记，等待后台解析与帧准备串行队列完全退出并释放句柄后，再删除临时解密文件。

---

## 2. 跨端整体架构与目录规划

```text
3dViewer/
├─ crates/
│  ├─ part-viewer/             # 现有 SolidWorks (.sldprt) 解析器（迁入或复用于 model3d-core）
│  ├─ model3d-core/            # 22 格式统一解析路由、三维场景 IR、材质/贴图解码、相机与深度排序
│  ├─ model3d-ffi/             # iOS / Android / 鸿蒙共享串行 C ABI（staticlib + cdylib + rlib）与 JNI 桥
│  ├─ model3d-cli/             # 桌面无头原生 GPU（wgpu）离屏回放器，直接对接 tools/model-visual/
│  └─ model3d-wasm/            # 后续统一 Web 端 WASM 绑定（替代 Online3DViewer JS 解析层）
├─ vendor/                     # 锁定版本的第三方 C/C++ 静态库源码与 CMake 交叉编译脚本
│  ├─ occt-subset/             # OpenCASCADE 裁剪子集（STEP / IGES / BRep / Mesh / XCAF）
│  ├─ web-ifc-core/            # web-ifc C++17 纯几何内核（剥离 Emscripten 胶水）
│  ├─ ufbx/                    # 单文件 C99 FBX 解析库（ufbx.c / ufbx.h）
│  └─ draco/                   # Google Draco 几何解压 C++ 库
├─ ios/
│  └─ NL3DViewer/              # Metal 着色器、ObjC 控制器与视图、XCFramework 打包与模拟器二进制测试
├─ android/
│  └─ NL3DViewer/              # GLES 3.0 着色器、JNI 桥、Activity/View、AAR 打包与模拟器二进制测试
├─ tools/
│  └─ model-visual/            # 现有四引擎正交基准采集、分层像素比对与复核台账（原生与 Web 共用）
└─ docs/
   └─ native-mobile-architecture.md
```

```mermaid
flowchart TD
    subgraph Formats["22 种本地三维文件（只读 mmap / 字节流）"]
        F1["纯 Rust 解析组<br/>sldprt / glb / gltf / obj / stl / ply<br/>3mf / amf / 3ds / wrl / dae / off / bim"]
        F2["C/C++ 静态库 FFI 组<br/>stp / step / igs / iges / brep / brp / fcstd (OCCT)<br/>ifc (web-ifc C++) / fbx (ufbx) / Draco"]
    end

    subgraph Core["Rust 原生核心 (model3d-core + model3d-ffi)"]
        IR["统一三维场景 IR<br/>毫米归一化 · Y/Z-up 规范轴向 · 构件树 · PBR/Phong 材质"]
        PREP["GPU 连续缓冲准备 & 视图深度排序<br/>不透明批次 + 按包围球中心动态由远及近排序的半透明批次"]
    end

    F1 --> IR
    F2 --> IR
    IR --> PREP

    PREP --> IOS["iOS: NL3DViewer.xcframework<br/>Objective-C + Metal (MTKView, 4x MSAA)"]
    PREP --> AND["Android: NL3DViewer.aar<br/>Java/Kotlin + JNI DirectBuffer + OpenGL ES 3.0"]
    PREP --> CLI["无头回归: model3d-cli (wgpu)<br/>对接 tools/model-visual 四引擎 200 视角基准"]
    PREP --> WEB["Web 演进: model3d-wasm<br/>WebGL2 薄渲染层"]
```

---

## 3. 22 种三维格式端侧离线解析方案与体积预算

### 3.1 分格式解析内核、规范轴向与交叉编译矩阵

| 格式扩展名 | 规范上方向 | 原生解析内核选型 | 语言 / 构建方式 | 单 ABI 体积增量 | 许可证 |
| :--- | :---: | :--- | :--- | :---: | :---: |
| `.sldprt` | Y-up | 现有 `swz-part-viewer`（`cadmpeg` + 自研内联视觉透明度扫描） | 纯 Rust | ~0.6 MB | MIT / 自研 |
| `.glb`, `.gltf` | Y-up | Rust `gltf` + `image`（贴图解码）+ `draco` C++（`KHR_draco_mesh_compression`） | Rust + CMake 静态库 | ~1.2 MB | MIT / Apache-2.0 |
| `.obj`（含 `.mtl`） | Y-up | Rust 流式 OBJ/MTL 解析器（保留材质组、贴图采样参数与多边形耳切三角化） | 纯 Rust | ~0.2 MB | 自研 / MIT |
| `.stl`（ASCII/Binary） | Z-up | Rust 流式 STL 解析器（含 VisCAM/Materialise 16 位 RGB 面颜色与自动法线生成） | 纯 Rust | ~0.1 MB | 自研 / MIT |
| `.ply`（ASCII/Binary） | Y-up | Rust PLY 解析器（支持 `uchar/float` 顶点色、面索引与大小端二进制流） | 纯 Rust | ~0.15 MB | 自研 / MIT |
| `.off` | Y-up | Rust OFF 解析器（支持行内 `#` 注释、整数 `0..255` 与浮点 `0..1` 面色） | 纯 Rust | ~0.1 MB | 自研 |
| `.bim`（dotbim） | Z-up | Rust `serde_json` 解析器（多网格实例四元数变换 + 分面/构件 RGBA 颜色） | 纯 Rust | ~0.1 MB | MIT |
| `.3mf` | Z-up | Rust `zip` + `quick-xml`（解析 `core`、`m:colorgroup`、`m:basematerials`、组件变换与纹理） | 纯 Rust | ~0.35 MB | 自研 |
| `.amf` | Z-up | Rust `zip`（支持压缩与非压缩 AMF）+ `quick-xml`（`object/volume/material/color/constellation`） | 纯 Rust | ~0.2 MB | 自研 |
| `.3ds` | Z-up | Rust 二进制块解析器（`EDIT3DS` 多材质分面组 + `KEYF3DS` 枢轴与多实例变换矩阵） | 纯 Rust | ~0.2 MB | 自研 |
| `.wrl`（VRML97） | Y-up | Rust VRML97 词法/节点解析器（含 `IndexedFaceSet`、基本几何体及 `Extrusion.orientation` 螺旋挤出） | 纯 Rust | ~0.35 MB | 自研 |
| `.dae`（Collada） | 文件 `<up_axis>` | Rust `quick-xml`（几何网格、关节/节点层级矩阵、`<up_axis>` 识别、`RGB_ZERO` 透明修正） | 纯 Rust | ~0.4 MB | 自研 |
| `.fbx`（ASCII/Binary） | 文件 `UpAxis` | `ufbx`（单文件无依赖 C99 库，原生支持二进制与 ASCII FBX、层级单位换算与材质贴图） | `cc` crate 直接编译 | ~0.5 MB | MIT |
| `.stp`, `.step` | Y-up | OpenCASCADE XCAF（`STEPCAFControl_Reader` + `BRepMesh_IncrementalMesh`，复用 `native/step` 离散策略） | CMake C++17 静态库 | 共享 OCCT 核 | LGPL-2.1 + Exception |
| `.igs`, `.iges` | Y-up | OpenCASCADE XCAF（`IGESCAFControl_Reader` + 颜色/层级提取 + 增量三角化） | CMake C++17 静态库 | 共享 OCCT 核 | LGPL-2.1 + Exception |
| `.brep`, `.brp` | Y-up | OpenCASCADE `BRepTools::Read` + `BRepMesh_IncrementalMesh` | CMake C++17 静态库 | 共享 OCCT 核 | LGPL-2.1 + Exception |
| `.fcstd` | Z-up | Rust `zip` + `quick-xml`（解析 `Document.xml`、`App::Link`、容器 `Placement`、二进制 `ShapeAppearance` / `DiffuseColor`）+ 调用 OCCT 核按 `.brp` 去重离散 | Rust + 共享 OCCT 核 | 共享 OCCT 核 | 自研 + LGPL-2.1 |
| `.ifc` | Z-up（统一映射） | `web-ifc` C++17 核心（流式 STEP 词法与布尔开洞三角化，按材质提取 `IfcWindow` 半透明构件） | CMake C++17 静态库 | ~3.5 MB | MPL-2.0 / Apache-2.0 |

> **单架构二进制总增量估算**：
> - OpenCASCADE 裁剪静态库（仅编译 `TKernel`, `TKMath`, `TKG2d`, `TKG3d`, `TKGeomBase`, `TKGeomAlgo`, `TKBRep`, `TKTopAlgo`, `TKPrim`, `TKBO`, `TKShHealing`, `TKMesh`, `TKCDF`, `TKLCAF`, `TKCAF`, `TKXCAF`, `TKXSBase`, `TKDESTEP`, `TKDEIGES`，关闭 Draw / Tcl / VTK / FreeType / X11 / OpenGL 模块并开启 `-ffunction-sections -fdata-sections` + LTO 死代码裁剪）：每架构约 **16 ~ 21 MB**。
> - 加上 Rust 核心、`web-ifc`、`ufbx`、`draco` 与 `image` 解码器后，单 ABI（如 iOS `arm64` 或 Android `arm64-v8a`）最终原生库体积约 **22 ~ 28 MB**。
> - **许可证合规要求**：随 `NL3DViewer.xcframework` 与 `NL3DViewer.aar` 必须一并打包 `THIRD_PARTY_NOTICES.md`、`LGPL-2.1.txt`、`OCCT_EXCEPTION.txt` 与 `MPL-2.0.txt`；若 iOS 宿主需上架公开 App Store，须在法务合规清单中声明 OCCT 7.x（带 Open CASCADE Exception 1.0）或提供可重链接对象归档说明。

### 3.2 原生核心首发即须内置的 4 项兼容性与光学规则（源自本轮视觉比对根因结论）

1. **SolidWorks 内联透明度提取**：解析 `.sldprt` 时同时扫描 Native v4 原始 DEFLATE 块与 OLE2 `ZLB`/原始流中的 `moVisualProperties_c` / `0x80xx` 视觉记录（UTF-16LE 名称末尾偏移 `+32` 的 `f64` `transparency`），按 `alpha = 1.0 - transparency` 还原玻璃/半透明曲面材质。
2. **多材质半透明网格独立包围球拆分与深度排序**：同一网格内若包含多种半透明材质，必须在构建绘制批次时拆分为具有独立世界空间包围球（`center`, `radius`）的 `DrawBatch`；GPU 绘制阶段严格先绘制全部不透明批次（`depthWrite = true, blend = off`），再根据当前帧相机视线向量对可见半透明批次按包围球中心投影深度**由远及近动态排序**后绘制（`depthWrite = false, blend = src_alpha / one_minus_src_alpha`）。
3. **FreeCAD 1.0 装配与二进制外观流**：`.fcstd` 解析器必须支持 `App::Link`（含 `LinkTransform == false` 时抵消被引用体自身 `Placement`）及父级 `App::Part` / `Assembly::AssemblyObject` 四元数变换叠加；禁止按 `inLinkCount > 0` 粗暴丢弃被标注引用的构件，仅跳过归属于 `PartDesign::Body` 与 `App::Origin` 内部的中间特征；并完整解析 `GuiDocument.xml` 引用的二进制 `ShapeAppearance`（36 字节 `App::Material`）与 `DiffuseColor` 流。
4. **严格线性空间顶点色插值与 sRGB 材质色保护**：
   - `3MF / FBX / DAE / WRL / OBJ / 3DS / OFF / BIM / FCStd / SLDPRT` 中声明的 `sRGB` 漫反射色在转换到线性光照管线时只做**一次** `sRGB -> Linear` 转换，片元输出时做**一次** `Linear -> sRGB`（优先使用硬件 `MTLPixelFormatBGRA8Unorm_sRGB` / GLES 3.0 `GL_SRGB8_ALPHA8` 帧缓冲），严禁重复伽马压暗。
   - glTF 2.0 `COLOR_0` 顶点色（含 Draco 解压后的 `COLOR_0`）按规范存储在线性空间，顶点缓冲区直接写入线性浮点/归一化值，由 GPU 光栅化阶段在线性空间插值，绝不在顶点导入阶段提前转为 sRGB。

---

## 4. 跨端串行 C ABI 规范（`model3d_ffi.h`）

设计原则对齐 `dxfViewer` 的 `dwg-native-preview`：
- **单一所有权**：Rust 分配的不透明句柄（`Model3dDocument*`、`Model3dPreparedMesh*`、`Model3dCancelToken*`）和返回字符串只能由对应的 `model3d_*_free` 释放一次；帧缓冲指针为向句柄借用的连续只读内存切片，平台层完成 Metal `MTLBuffer` / GLES `glBufferData` 上传后即可通知 Rust 释放 CPU 侧几何副本（仅保留轻量构件树、包围球和变换供交互与上下文丢失恢复，或按内存预算保留）。
- **异常隔离**：所有 `extern "C"` 入口内部统一通过 `std::panic::catch_unwind` 包裹，任何错误或 panic 均写入当前线程的 `LAST_ERROR` 并返回空指针或 `false`，绝不跨 FFI 栈展开。
- **多文件与附带资源回调**：针对 `.gltf + .bin + *.png` 或 `.obj + .mtl + *.jpg` 等同目录多文件模型，默认支持在受控父目录内按相对路径安全只读解析（拒绝 `..` 路径穿越与符号链接越界），同时支持宿主通过回调按文件名提供内存流。

```c
#ifndef SWZ_MODEL3D_FFI_H
#define SWZ_MODEL3D_FFI_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct Model3dDocument      Model3dDocument;
typedef struct Model3dCancelToken   Model3dCancelToken;

/* ---------- 1. 错误处理与取消令牌 ---------- */

/** 返回当前调用线程最近一次失败的 UTF-8 错误文本（借用指针，无需释放，下次调用前有效）。 */
const char* model3d_last_error(void);

/** 释放由 Rust 返回的堆分配 UTF-8 字符串（如 JSON 目录）；允许传入 NULL。 */
void model3d_string_free(char* str);

/** 创建原子取消令牌，可安全跨线程调用 model3d_cancel_trigger 中断耗时 CAD 离散化。 */
Model3dCancelToken* model3d_cancel_token_new(void);
void model3d_cancel_trigger(const Model3dCancelToken* token);
void model3d_cancel_token_free(Model3dCancelToken* token);

/* ---------- 2. 文档打开、资源限制与生命周期 ---------- */

typedef struct Model3dOpenOptions {
    uint64_t max_file_bytes;       /* 单文件大小上限，默认 256 MiB */
    uint32_t max_triangles;        /* 三角面预算上限，默认 15,000,000 */
    float    linear_deflection;    /* CAD B-Rep 弦高相对精度（0 表示按包围盒对角线自适应） */
    float    angular_deflection;   /* CAD B-Rep 角度离散阈值（弧度，默认 0.35） */
    bool     allow_sibling_files;  /* 是否允许只读加载同目录无越界的 .mtl/.bin/贴图，默认 false（仅解包目录开启） */
} Model3dOpenOptions;

/**
 * 通过本地文件路径只读映射（mmap）并解析三维模型。
 * logical_filename: 原始逻辑文件名（如 "外壳.stp"），用于临时解密文件无扩展名时精确识别格式；可为 NULL。
 */
Model3dDocument* model3d_document_open_path(
    const char*               utf8_file_path,
    const char*               utf8_logical_filename,
    const Model3dOpenOptions* options,
    const Model3dCancelToken* cancel_token
);

/** 通过只读内存缓冲区解析三维模型（适用于小文件或单元测试）。 */
Model3dDocument* model3d_document_open_bytes(
    const uint8_t*            bytes,
    size_t                    length,
    const char*               utf8_logical_filename,
    const Model3dOpenOptions* options,
    const Model3dCancelToken* cancel_token
);

/** 释放 GPU 上传已消费的大型 CPU 顶点/索引/贴图像素缓冲，仅保留构件树、包围盒与绘制段元数据。 */
void model3d_document_release_cpu_buffers(Model3dDocument* doc);

/** 销毁文档句柄（必须在所有借用指针使用完毕且队列退出后调用）。 */
void model3d_document_free(Model3dDocument* doc);

/* ---------- 3. 固定布局连续 GPU 缓冲区描述（零拷贝上传） ---------- */

/** 48 字节紧凑交错顶点，所有三维坐标均已归一化至毫米（或模型世界单位）与规范右手坐标系（Y-up 渲染空间）。 */
typedef struct Model3dVertex {
    float position[3];     /* 世界/实例变换后或局部网格位置 */
    float normal[3];       /* 单位法向量 */
    float uv[2];           /* 主纹理坐标 */
    float linear_color[4]; /* 线性空间 RGBA 顶点色（无顶点色时为 [1, 1, 1, 1]） */
} Model3dVertex;

typedef enum Model3dShadingModel {
    MODEL3D_SHADING_PHONG    = 0,
    MODEL3D_SHADING_PHYSICAL = 1,
    MODEL3D_SHADING_UNLIT    = 2
} Model3dShadingModel;

typedef struct Model3dMaterialDesc {
    float    base_color_linear[4]; /* 线性空间漫反射/基础色 RGBA（alpha < 1 为半透明） */
    float    emissive_linear[3];   /* 线性空间自发光 RGB */
    float    specular_linear[3];   /* Phong 高光色 */
    float    metallic;             /* PBR 金属度 [0, 1] */
    float    roughness;            /* PBR 粗糙度 [0, 1] */
    float    shininess;            /* Phong 光泽度 */
    float    alpha_cutoff;         /* MASK 裁切阈值（0 表示不启用 alphaTest） */
    int32_t  base_color_tex_index; /* 贴图索引，无贴图为 -1 */
    int32_t  normal_tex_index;     /* 法线贴图索引，无贴图为 -1 */
    uint32_t shading_model;        /* Model3dShadingModel */
    bool     is_transparent;       /* true: 进入半透明动态深度排序通道，关闭 depthWrite */
    bool     double_sided;         /* CAD 开放曲面与薄壳默认双面受光绘制 */
    uint8_t  reserved[2];
} Model3dMaterialDesc;

typedef struct Model3dTextureDesc {
    uint32_t       width;
    uint32_t       height;
    uint16_t       wrap_s;         /* 0: Repeat, 1: ClampToEdge, 2: MirroredRepeat */
    uint16_t       wrap_t;
    bool           is_srgb;        /* 基础色贴图为 true（上传为 sRGB 纹理），法线/金属粗糙贴图为 false */
    uint8_t        reserved[3];
    const uint8_t* rgba8_pixels;   /* 长度 = width * height * 4，借用自 doc */
    size_t         byte_length;
} Model3dTextureDesc;

typedef struct Model3dDrawBatch {
    uint32_t node_id;              /* 所属构件节点 ID（用于构件显隐过滤） */
    uint32_t material_index;       /* 对应 Model3dMaterialDesc 索引 */
    uint32_t first_index;          /* 在全局 uint32 索引缓冲中的起始下标 */
    uint32_t index_count;          /* 三角形索引数量（3 的倍数） */
    float    world_transform[16];  /* 列主序 4x4 矩阵（直接上传为 Metal/GLES uniform） */
    float    sphere_center[3];     /* 世界空间包围球中心（供每帧半透明深度排序与视锥裁剪） */
    float    sphere_radius;        /* 世界空间包围球半径 */
    bool     is_transparent;       /* false: 不透明通道；true: 半透明通道 */
    bool     visible;              /* 当前构件显隐状态 */
    uint8_t  reserved[2];
} Model3dDrawBatch;

typedef struct Model3dSceneBuffers {
    const Model3dVertex*       vertices;
    size_t                     vertex_count;
    const uint32_t*            indices;
    size_t                     index_count;
    const Model3dMaterialDesc* materials;
    size_t                     material_count;
    size_t                     texture_count;
    const Model3dDrawBatch*    opaque_batches;
    size_t                     opaque_batch_count;
    const Model3dDrawBatch*    transparent_batches;
    size_t                     transparent_batch_count;
    float                      bbox_min[3];
    float                      bbox_max[3];
} Model3dSceneBuffers;

/** 获取连续场景缓冲视图（借用指针，不发生内存拷贝）。 */
bool model3d_document_scene_buffers(
    const Model3dDocument* doc,
    Model3dSceneBuffers*   out_buffers
);

/** 获取第 index 张已解码 RGBA8 贴图描述。 */
bool model3d_document_texture(
    const Model3dDocument* doc,
    size_t                 index,
    Model3dTextureDesc*    out_tex
);

/* ---------- 4. 构件目录、显隐控制、相机计算与每帧半透明排序 ---------- */

/** 返回轻量构件树目录 JSON（仅含 id、父节点 id、名称、默认可见性，不含几何坐标）；调用方须调用 model3d_string_free。 */
char* model3d_document_nodes_json(const Model3dDocument* doc);

/** 返回轻量统计与诊断 JSON（格式、单位、顶点数、三角面数、材质数、包围盒尺寸、解析耗时与告警）；须调用 model3d_string_free。 */
char* model3d_document_metrics_json(const Model3dDocument* doc);

/** 切换指定构件节点（及其子树）的可见性。 */
bool model3d_document_set_node_visible(Model3dDocument* doc, uint32_t node_id, bool visible);

typedef enum Model3dStandardView {
    MODEL3D_VIEW_ISO    = 0,
    MODEL3D_VIEW_FRONT  = 1,
    MODEL3D_VIEW_RIGHT  = 2,
    MODEL3D_VIEW_TOP    = 3,
    MODEL3D_VIEW_BACK   = 4,
    MODEL3D_VIEW_LEFT   = 5,
    MODEL3D_VIEW_BOTTOM = 6
} Model3dStandardView;

typedef struct Model3dCamera {
    float eye[3];
    float target[3];
    float up[3];
    float ortho_unit;       /* 正交模式下每物理像素对应的世界长度（与 tools/model-visual reference.json 完全一致） */
    float fov_y_radians;    /* 透视模式下垂直视场角（默认 45°） */
    float near_plane;
    float far_plane;
    bool  orthographic;     /* true: 正交投影；false: 透视投影 */
} Model3dCamera;

/** 按当前可见构件包围盒计算适配画布宽高（物理像素）的标准视角相机。 */
bool model3d_document_fit_camera(
    const Model3dDocument* doc,
    Model3dStandardView    preset,
    uint32_t               viewport_width,
    uint32_t               viewport_height,
    bool                   orthographic,
    Model3dCamera*         out_camera
);

/** 计算列主序 4x4 View-Projection 矩阵及三盏跟随相机的标准方向光方向，确保 iOS Metal / Android GLES / 无头 CLI 着色一致。 */
bool model3d_camera_matrices(
    const Model3dDocument* doc,
    const Model3dCamera*   camera,
    uint32_t               viewport_width,
    uint32_t               viewport_height,
    float                  out_view_matrix[16],
    float                  out_proj_matrix[16]
);

/**
 * 按当前相机位置与视线方向对可见半透明绘制段执行由远及近（Back-to-Front）深度排序，
 * 将排序后的 transparent_batches 下标写入 out_sorted_indices，返回实际可见的半透明批次数量。
 */
size_t model3d_document_sort_transparent(
    const Model3dDocument* doc,
    const Model3dCamera*   camera,
    uint32_t*              out_sorted_indices,
    size_t                 capacity
);

#ifdef __cplusplus
}
#endif

#endif /* SWZ_MODEL3D_FFI_H */
```

---

## 5. iOS 原生组件设计（`NL3DViewer.xcframework`）

### 5.1 分发形态与系统基线
- **产物**：`ios/NL3DViewer/Build/NL3DViewer.xcframework`（含真机 `ios-arm64` 与模拟器 `ios-arm64_x86_64-simulator`，最低支持 **iOS 15.0**）。
- **内部打包内容**：编译好的 Rust+C++ 静态库、预编译 Metal 着色器库（`NL3DViewer.metallib`）、本地化词条、第三方开源许可声明与 `PrivacyInfo.xcprivacy`。
- **宿主零源码依赖**：宿主 App（`MobileApp` / `itenapp`）只需 **Embed & Sign** 该 XCFramework，无需在宿主工程安装 Rust、CMake 或 OpenCASCADE。

### 5.2 Objective-C 公共头文件（对齐 `NLCADViewerController.h`）

```objc
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, NL3DStandardView) {
    NL3DStandardViewIsometric = 0,
    NL3DStandardViewFront     = 1,
    NL3DStandardViewRight     = 2,
    NL3DStandardViewTop       = 3,
    NL3DStandardViewBack      = 4,
    NL3DStandardViewLeft      = 5,
    NL3DStandardViewBottom    = 6,
};

@interface NL3DViewerController : UIViewController

@property (nonatomic, readonly) NSURL *fileURL;
/// 当本地路径为无扩展名的临时解密文件时，由宿主传入原始文件名（如 @"壳体.sldprt"）。
@property (nonatomic, copy, nullable) NSString *displayFileName;
@property (nonatomic, copy) NSString *language;
/// 仅对可销毁的临时解密副本设为 YES，默认 NO；关闭页面等待解析及渲染队列排空后删除。
@property (nonatomic) BOOL deleteFileOnClose;
@property (nonatomic, readonly, getter=isLoading) BOOL loading;
@property (nonatomic, readonly, nullable) NSError *lastError;

/// 轻量构件树与统计字典（不含源几何坐标）。
@property (nonatomic, readonly) NSArray<NSDictionary *> *modelNodes;
@property (nonatomic, readonly, nullable) NSDictionary *renderStatistics;

+ (BOOL)canPreviewURL:(NSURL *)url;
+ (BOOL)canPreviewFilename:(NSString *)filename;

- (instancetype)initWithFileURL:(NSURL *)fileURL NS_DESIGNATED_INITIALIZER;
- (instancetype)initWithFileURL:(NSURL *)fileURL
                displayFileName:(nullable NSString *)displayFileName;
- (instancetype)initWithNibName:(nullable NSString *)name bundle:(nullable NSBundle *)bundle NS_UNAVAILABLE;
- (instancetype)initWithCoder:(NSCoder *)coder NS_UNAVAILABLE;

/// 主线程视图控制接口
- (void)resetModelView;
- (void)selectStandardView:(NL3DStandardView)standardView;
- (void)setOrthographicProjection:(BOOL)orthographic;
- (void)zoomByFactor:(double)factor;
- (void)setNodeIdentifier:(NSNumber *)identifier visible:(BOOL)visible;
- (void)setSectionPlaneEnabled:(BOOL)enabled axis:(NSInteger)axis normalizedOffset:(double)offset;

/// 按画布物理像素截取当前三维画面（不含顶部/底部原生工具栏），供宿主缩略图与模拟器自动化验收复用。
- (void)takeSnapshotWithCompletion:(void (^)(UIImage * _Nullable image, NSError * _Nullable error))completion;

@end

NS_ASSUME_NONNULL_END
```

### 5.3 Metal 渲染管线与交互规范
- **渲染配置**：`MTKView` 采用 `MTLPixelFormatBGRA8Unorm_sRGB` 颜色附件（硬件自动执行线性到 sRGB 输出转换）、`MTLPixelFormatDepth32Float` 深度缓冲与 `sampleCount = 4` 多重采样抗锯齿；按需重绘（`paused = YES, enableSetNeedsDisplay = YES`），静止时零 GPU 空转功耗。
- **双通道深度绘制**：
  1. 不透明管线：`depthCompareFunction = MTLCompareFunctionLessEqual`，`depthWriteEnabled = YES`，混合关闭；
  2. 半透明管线：每帧调用 `model3d_document_sort_transparent` 获取由远及近批次顺序，`depthCompareFunction = MTLCompareFunctionLessEqual`，`depthWriteEnabled = NO`，开启标准 Alpha 混合；
  3. 剖切支持：片元着色器内置世界空间剖切平面 `dot(worldPos, sectionNormal) > sectionDistance` `discard_fragment()`。
- **手势与系统返回保护**：单指轨道旋转（Orbit）、双指平移（Pan）与围绕双指中心缩放（Pinch）、双击恢复默认等轴测全图（`resetModelView`）；与 `NLCADViewer` 一致，预览期间禁用系统侧滑返回与弹窗下滑关闭手势，退出页面时恢复宿主原设置。

---

## 6. Android 原生组件设计（`NL3DViewer.aar`）

### 6.1 分发形态与系统基线
- **产物**：`android/NL3DViewer/Build/NL3DViewer.aar`，`minSdkVersion = 26`（Android 8.0），内置 `arm64-v8a`、`armeabi-v7a`、`x86_64` 三个架构的 `libnl3dviewer.so`、GLSL ES 3.0 着色器与 `consumer-rules.pro` 混淆规则。
- **权限与网络**：不申请网络或外部存储权限，支持传入应用私有目录 `File` 或外部文件选择器授权的 `content://` `Uri`（后台流式复制到私有缓存目录并校验文件大小上限，关闭后自动清理缓存副本）。

### 6.2 Java / Kotlin 宿主接入接口（对齐 `NLCADViewerActivity` / `NLCADViewerView`）

```java
// 1. 独立预览页接入
Intent intent = NL3DViewerActivity.createIntent(context, new File(localModelPath));
intent.putExtra(NL3DViewerActivity.EXTRA_DISPLAY_NAME, "齿轮箱总成.stp");
intent.putExtra(NL3DViewerActivity.EXTRA_LANGUAGE, "zh-CN");
intent.putExtra(NL3DViewerActivity.EXTRA_DELETE_FILE_ON_CLOSE, false);
context.startActivity(intent);

// 2. 嵌入宿主现有布局接入
NL3DViewerView viewer = new NL3DViewerView(context);
container.addView(viewer, new ViewGroup.LayoutParams(MATCH_PARENT, MATCH_PARENT));
viewer.setLanguage("zh-CN");
viewer.setListener(new NL3DViewerView.Listener() {
    @Override public void onLoaded(NL3DViewerView view) { /* 首帧 GPU 绘制完成 */ }
    @Override public void onError(NL3DViewerView view, String message) { /* 显示真实解析或 GL 错误 */ }
});
viewer.openFile(new File(localModelPath), "齿轮箱总成.stp");
```

控制方法与 iOS 一一对应：
- `resetModelView()`、`selectStandardView(int view)`、`setOrthographicProjection(boolean ortho)`、`zoomByFactor(double factor)`、`panByPixels(float dx, float dy)`、`orbitByRadians(float dAzimuth, float dElevation)`
- `getModelNodes()`、`getRenderStatistics()`、`setNodeVisible(int nodeId, boolean visible)`
- `setSectionPlane(boolean enabled, int axis, double normalizedOffset)`
- `takeSnapshot((bitmap, error) -> { ... })`
- 生命周期：`onPause()`、`onResume()`、`close()`。当 Android 系统回收 EGL 上下文后，`onSurfaceCreated` 从存活的后台文档重新加载或重建 VBO/纹理（若已调用 `release_cpu_buffers`，则按保留的原文件只读映射在后台串行队列重传缓冲并恢复当前相机状态）。

### 6.3 JNI 零拷贝上传与 OpenGL ES 3.0 管线
- **避免 JVM 堆峰值**：JNI 层不构造 `float[]` / `int[]` Java 数组，直接由 C++ JNI 桥读取 `Model3dSceneBuffers` 的连续指针调用 `glBufferData(GL_ARRAY_BUFFER, ...)`、`glBufferData(GL_ELEMENT_ARRAY_BUFFER, ...)` 与 `glTexImage2D(GL_TEXTURE_2D, 0, GL_SRGB8_ALPHA8, ...)`，上传完毕立即调用 `model3d_document_release_cpu_buffers(doc)`。
- **帧缓冲与抗锯齿**：优先请求 4x MSAA `EGLConfig`（或离屏 `glRenderbufferStorageMultisample` + `glBlitFramebuffer`）并开启 `GL_FRAMEBUFFER_SRGB`（若部分低端 GLES 3.0 驱动不支持默认帧缓冲 sRGB 扩展，则在离屏 `GL_SRGB8_ALPHA8` FBO 渲染或由片元着色器统一通过 `uOutputLinearToSrgb` 开关精确输出 sRGB）。

---

## 7. 脱离浏览器的自动化视觉回归与移动端二进制验收

现有的 `tools/model-visual/` 四引擎基准体系**无需推翻**，通过新增原生回放后端即可覆盖“桌面原生核 + iOS 模拟器 + Android 模拟器”三级自动化比对：

1. **第一级：桌面无头原生 GPU 视觉回归（`crates/model3d-cli`）**
   - `model3d-cli render --file <model> --camera-json <reference.json> --out-dir <viewerDir>` 直接链接 `model3d-core` / `model3d-ffi`，使用 `wgpu`（Windows DX12/Vulkan、macOS Metal）离屏渲染与 `NL3DViewer` 完全一致的着色方程及 `unlit` 无光照本征色通道。
   - `node tools/model-visual/replay.mjs --backend native` 取代 Playwright 浏览器回放，直接将 `model3d-cli` 生成的无损 PNG 送入 `audit.mjs` 与 **eDrawings 2025 / Blender 4.2 / FreeCAD 26.3 / F3D 4.0** 的 50 个模型 / 200 个视角基准逐像素分层比对。
2. **第二级：iOS 分发二进制模拟器测试（`ios/NL3DViewer/tests/run-binary-tests.py`）**
   - 最小测试宿主 App **仅链接打包产出的 `Build/NL3DViewer.xcframework`**（不编译查看器源码），在 iOS Simulator 中逐个打开测试模型、锁定相同正交相机并调用 `takeSnapshotWithCompletion:` 导出 PNG，执行视觉一致性断言、手势缩放恢复、取消重开与 `deleteFileOnClose` 文件清理校验。
3. **第三级：Android 分发二进制模拟器测试（`android/NL3DViewer/tests/run-binary-tests.py`）**
   - 测试宿主 APK **仅依赖 `Build/NL3DViewer.aar`**（包含 `--minify` R8 混淆回归），通过 `adb` 驱动加载测试样本与 `content://` URI，校验 `takeSnapshot` 画面、EGL 上下文挂起恢复及临时缓存清理。

---

## 8. 分阶段落地路线与构建环境清单

### 8.1 实施里程碑
- **阶段 M1（Rust + C/C++ 22 格式原生核心与无头 GPU 视觉对齐）**：
  - 拉取并锁定 `occt-subset`、`web-ifc-core`、`ufbx`、`draco` 源码至 `vendor/`，打通 CMake 静态构建；
  - 完成 `crates/model3d-core`、`crates/model3d-ffi` 与 `crates/model3d-cli`；
  - 在不启动任何浏览器的前提下，用 `replay.mjs --backend native` + `audit.mjs` 跑通全部 22 种格式 / 50 个模型 / 200 个正交视角视觉验收，并为每类格式建立确定性 Rust/FFI 单元测试。
- **阶段 M2（Android `NL3DViewer.aar` 构建与模拟器二进制验收）**：
  - 用 Android NDK 交叉编译 `arm64-v8a`、`armeabi-v7a`、`x86_64` 三个架构静态库与 `libnl3dviewer.so`；
  - 完成 GLES 3.0 渲染器、`NL3DViewerView`、`NL3DViewerActivity` 与 `run-binary-tests.py` 批量回归。
- **阶段 M3（iOS `NL3DViewer.xcframework` 构建与模拟器/真机验收）**：
  - 在 macOS 构建机交叉编译 `aarch64-apple-ios` 与 `aarch64/x86_64-apple-ios-sim`；
  - 完成 Metal 渲染器、`NL3DViewerController`、`XCFramework` 打包与 iOS 模拟器 50 模型二进制回归。
- **阶段 M4（Web 端统一收口，可选）**：
  - 由同一套 `model3d-core` 编译 `model3d-wasm`，替换当前 `Online3DViewer + Three.js` 的 JS 解析层，实现 Web / iOS / Android 100% 同核。

### 8.2 构建机环境需求清单

| 目标产物 | 构建主机 | 必需工具链 |
| :--- | :--- | :--- |
| `model3d-core` / `model3d-ffi` / `model3d-cli` + 四引擎视觉比对 | Windows 10/11 x64（当前机器已满足编译基础） | Rust 1.85+、VS2022 MSVC C++17、CMake 3.21+（本机已有 `4.3.2`）、已安装的四大参照软件 |
| `NL3DViewer.aar` 及 Android 二进制测试 | Windows / Linux / macOS | JDK 17/21（本机已有 `C:\jdk21`）、Android SDK（Platform 33 + Build-Tools 33.0.0 + Emulator）、Android NDK r27+、Rust targets（`aarch64-linux-android`、`armv7-linux-androideabi`、`x86_64-linux-android`）、Python 3 |
| `NL3DViewer.xcframework` 及 iOS 二进制测试 | **macOS**（Apple Silicon 推荐） | Xcode 16+、Apple Metal Toolchain、CMake 3.21+、Rust targets（`aarch64-apple-ios`、`aarch64-apple-ios-sim`、`x86_64-apple-ios`）、Python 3 |
