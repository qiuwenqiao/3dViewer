//////////////////////////////////////////////////////////////////////////
//Desc:  将单个 STEP 或隔离硬链接沙盒内的多文件 STEP 装配转换为预览 GLB。
//       所有输入输出均严格限定在服务端分配的独立工作目录内，禁止越权访问沙盒外路径。
#include <BRepBndLib.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <BRep_Tool.hxx>
#include <Geom_BSplineSurface.hxx>
#include <RWGltf_CafWriter.hxx>
#include <STEPCAFControl_Reader.hxx>
#include <STEPConstruct_ExternRefs.hxx>
#include <TDocStd_Document.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Face.hxx>
#include <XCAFDoc_DocumentTool.hxx>
#include <XCAFDoc_ShapeTool.hxx>
#include "StepGeometry.hxx"
#include <algorithm>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>

namespace fs = std::filesystem;

//////////////////////////////////////////////////////////////////////////
//Desc:  判断目标路径是否在沙盒根目录内部，防止恶意 STEP 外部引用逃逸到工作目录外
//Params: [IN] root 规范化后的沙盒根目录
//        [IN] candidate 待校验路径
//Result: candidate 位于 root 内部时返回 true
static bool isInsideSandbox(const fs::path& root, const fs::path& candidate) {
    std::error_code ec;
    fs::path canonRoot = fs::weakly_canonical(root, ec);
    if (ec) return false;
    fs::path canonCand = fs::weakly_canonical(candidate, ec);
    if (ec) return false;
    auto rIt = canonRoot.begin();
    auto cIt = canonCand.begin();
    for (; rIt != canonRoot.end(); ++rIt, ++cIt) {
        if (cIt == canonCand.end() || *rIt != *cIt) return false;
    }
    return true;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  对一个方向只有一跨、另一方向密集绕行的有理直纹面补充横向节点。
//Params: [IN/OUT] shape 待离散化形状，插入节点不改变曲面或参数范围
static void refineRuledSurfaces(const TopoDS_Shape& shape) {
    // 螺纹侧面的两排控制点之间缺少采样，OCCT 可能跨圈连边。16 等分时
    // 实测网格内半径与实体一致，仅收紧全局弦高或法向转角无法消除跨孔三角形。
    constexpr int divisions = 16;
    for (TopExp_Explorer face(shape, TopAbs_FACE); face.More(); face.Next()) {
        TopLoc_Location location;
        auto surface = Handle(Geom_BSplineSurface)::DownCast(
            BRep_Tool::Surface(TopoDS::Face(face.Current()), location));
        if (surface.IsNull() || surface->UDegree() != 1 || surface->NbUPoles() != 2 ||
            surface->VDegree() != 2 || surface->NbVPoles() <= 2 * divisions ||
            surface->IsUPeriodic() || !surface->IsURational() || surface->IsVRational()) continue;
        const double start = surface->UKnot(1);
        const double step = (surface->UKnot(2) - start) / divisions;
        for (int i = 1; i < divisions; ++i) {
            surface->InsertUKnot(start + step * i, 1, 0.0);
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  使用与网页 STEP 导入器相同的弦高和角度公差离散化实体
//Params: [IN/OUT] shape 写入三角网格的自由形状
//        [IN] offsetArc 独立圆柱片的圆弧端点是否超出圆平面的连接公差
//        [OUT] hasTriangulatedFace 至少存在一个有效三角面时置为 true
//Result: 网格化失败或有面缺失时返回 false，避免缓存残缺装配
static bool meshShape(const TopoDS_Shape& shape, bool offsetArc, bool& hasTriangulatedFace) {
    Bnd_Box box;
    // GLB 仅离散面。独立的无限辅助直线不参与弦高计算，否则其范围会把圆孔粗化为四边形。
    for (TopExp_Explorer face(shape, TopAbs_FACE); face.More(); face.Next()) {
        BRepBndLib::Add(face.Current(), box, false);
    }
    if (box.IsVoid()) return true; // STEP 装配允许仅含定位信息或缺失外参的空节点。
    double x, y, z, xmax, ymax, zmax;
    box.Get(x, y, z, xmax, ymax, zmax);
    double deflection = ((xmax - x) + (ymax - y) + (zmax - z)) / 3.0 * 0.001;
    // 当未裁剪的支承面远大于拓扑范围时，用实际裁剪边界重新计算弦高，避免椭圆孔退化为折线。
    Bnd_Box vertices;
    for (TopExp_Explorer it(shape, TopAbs_VERTEX); it.More(); it.Next()) {
        vertices.Add(BRep_Tool::Pnt(TopoDS::Vertex(it.Current())));
    }
    if (!vertices.IsVoid()) {
        vertices.Get(x, y, z, xmax, ymax, zmax);
        const double span = (xmax - x) + (ymax - y) + (zmax - z);
        if (span > 0 && deflection > 100 * span / 3.0 * 0.001) {
            Bnd_Box trimmed;
            BRepBndLib::AddOptimal(shape, trimmed, false, false);
            if (!trimmed.IsVoid() && !trimmed.IsOpen()) {
                trimmed.Get(x, y, z, xmax, ymax, zmax);
                deflection = ((xmax - x) + (ymax - y) + (zmax - z)) / 3.0 * 0.001;
            }
        }
    }
    if (deflection < Precision::Confusion()) deflection = 1.0;
    refineRuledSurfaces(shape);
    // 与网页端一致，限制法向转角，避免螺旋 B 样条中段退化为零面积三角形。
    // 独立圆柱片的弧端点超差时保留默认转角，避免在端点跳变处加密出尖条。
    BRepMesh_IncrementalMesh mesh(shape, deflection, false, offsetArc ? 0.5 : 0.2, true);
    if (!mesh.IsDone()) return false;
    for (TopExp_Explorer face(shape, TopAbs_FACE); face.More(); face.Next()) {
        TopLoc_Location location;
        const auto& current = TopoDS::Face(face.Current());
        if (BRep_Tool::Triangulation(current, location).IsNull()) {
            // 整体弦高可能超过修剪带宽度。按局部面细分，仍未生成三角形时保留失败状态。
            Bnd_Box bounds;
            BRepBndLib::AddOptimal(current, bounds, false, false);
            if (bounds.IsVoid() || bounds.IsOpen()) return false;
            bounds.Get(x, y, z, xmax, ymax, zmax);
            const double localDeflection = ((xmax - x) + (ymax - y) + (zmax - z)) / 3.0 * 0.001;
            BRepMesh_IncrementalMesh local(current, std::max(Precision::Confusion(),
                std::min({deflection, localDeflection, 0.005})), false, 0.2, false);
            if (!local.IsDone() || BRep_Tool::Triangulation(current, location).IsNull()) return false;
        }
        hasTriangulatedFace = true;
    }
    return true;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  支持两种调用模式：
//       1. 默认无参模式：读取当前目录 input（禁止外参），输出 preview.glb（兼容旧版）
//       2. 多文件沙盒模式：--root-file <rel_path> --out <out_glb>，仅允许读取沙盒根目录内已授权外参
//Result: 0 表示导出完成，非零表示启动、安全校验、导入、网格化或导出失败
int main(int argc, char* argv[]) try {
#ifdef _WIN32
    // 父进程设置好作业对象的资源限制后才允许开始解析。
    if (std::cin.get() != '1') return 1;
#endif
    std::string rootRel;
    std::string outPath = "preview.glb";
    bool sandboxMode = false;
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--root-file" && i + 1 < argc) {
            rootRel = argv[++i];
            sandboxMode = true;
        } else if (arg == "--out" && i + 1 < argc) {
            outPath = argv[++i];
        } else {
            return 1;
        }
    }

    Handle(TDocStd_Document) doc = new TDocStd_Document("XmlXCAF");
    XCAFDoc_DocumentTool::SetLengthUnit(doc, 1.0, UnitsMethods_LengthUnit_Millimeter);
    STEPCAFControl_Reader reader;
    reader.SetColorMode(true);
    reader.SetNameMode(true);

    if (!sandboxMode) {
        std::ifstream input("input", std::ios::binary);
        if (!input || reader.ChangeReader().ReadStream("model.stp", input) != IFSelect_RetDone) return 2;
        // 单文件模式仅允许本次授权的单个原件，禁止装配引用工作目录以外的文件。
        STEPConstruct_ExternRefs refs(reader.ChangeReader().WS());
        refs.LoadExternRefs();
        if (refs.NbExternRefs() != 0) return 3;
    } else {
        fs::path sandboxRoot = fs::current_path();
        fs::path rootFile = sandboxRoot / fs::path(rootRel);
        if (!isInsideSandbox(sandboxRoot, rootFile) || !fs::is_regular_file(rootFile)) return 2;
        if (reader.ReadFile(rootFile.string().c_str()) != IFSelect_RetDone) return 2;
        // 二次核验所有声明的外部引用：仅允许指向沙盒内部文件或真正缺失的条目（跳过），绝不越出沙盒根目录。
        STEPConstruct_ExternRefs refs(reader.ChangeReader().WS());
        refs.LoadExternRefs();
        fs::path rootParent = rootFile.parent_path();
        for (int i = 1; i <= refs.NbExternRefs(); ++i) {
            const char* rawName = refs.FileName(i);
            if (!rawName || rawName[0] == '\0') continue;
            fs::path refPath(rawName);
            fs::path resolved = refPath.is_absolute() ? refPath : (rootParent / refPath);
            if (fs::exists(resolved) && !isInsideSandbox(sandboxRoot, resolved)) {
                return 3;
            }
        }
    }
    std::vector<Handle(StepVisual_TessellatedSolid)> solids;
    std::unordered_map<int, int> contexts;
    bool offsetArc = false;
    if (!prepareGeometry(reader.ChangeReader(), sandboxMode ? rootRel : "input", solids, contexts, offsetArc)) return 2;
    if (!reader.Transfer(doc)) return 3;
    applyTessellatedColors(reader.ChangeReader(), doc, solids);
    applyOccurrenceColors(reader, doc, contexts);
    styleOpenSurfaces(doc);

    auto shapes = XCAFDoc_DocumentTool::ShapeTool(doc->Main());
    TDF_LabelSequence labels;
    shapes->GetFreeShapes(labels);
    if (labels.IsEmpty()) return 4;
    bool hasTriangulatedFace = false;
    for (int i = 1; i <= labels.Length(); ++i) {
        if (!meshShape(shapes->GetShape(labels.Value(i)), offsetArc, hasTriangulatedFace)) return 5;
    }
    if (!hasTriangulatedFace) return 5;

    RWGltf_CafWriter writer(outPath.c_str(), true);
    auto& coordinates = writer.ChangeCoordinateSystemConverter();
    coordinates.SetInputCoordinateSystem(RWMesh_CoordinateSystem_Yup);
    coordinates.SetOutputCoordinateSystem(RWMesh_CoordinateSystem_Yup);
    coordinates.SetInputLengthUnit(0.001);
    coordinates.SetOutputLengthUnit(1.0);
    writer.SetMergeFaces(true);
    TColStd_IndexedDataMapOfStringString info;
    return writer.Perform(doc, info, Message_ProgressRange()) ? 0 : 6;
} catch (...) {
    return 7;
}
