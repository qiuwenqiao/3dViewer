//////////////////////////////////////////////////////////////////////////
//Desc:  在 OCCT 传递 STEP 实体前修正几何与表示关系，传递后补齐离散面的样式。
#pragma once

#include <GeomToStep_MakeDirection.hxx>
#include <Interface_Static.hxx>
#include <Interface_UndefinedContent.hxx>
#include <STEPConstruct.hxx>
#include <STEPConstruct_Styles.hxx>
#include <STEPControl_Reader.hxx>
#include <StepData_StepModel.hxx>
#include <StepData_UndefinedEntity.hxx>
#include <StepGeom_Axis2Placement3d.hxx>
#include <StepGeom_CartesianPoint.hxx>
#include <StepGeom_ConicalSurface.hxx>
#include <StepGeom_Direction.hxx>
#include <StepGeom_Line.hxx>
#include <StepGeom_Pcurve.hxx>
#include <StepGeom_Plane.hxx>
#include <StepGeom_SurfaceCurve.hxx>
#include <StepRepr_ShapeRepresentationRelationship.hxx>
#include <StepShape_AdvancedBrepShapeRepresentation.hxx>
#include <StepShape_EdgeCurve.hxx>
#include <StepShape_EdgeLoop.hxx>
#include <StepShape_FaceOuterBound.hxx>
#include <StepShape_FaceSurface.hxx>
#include <StepShape_FacetedBrepShapeRepresentation.hxx>
#include <StepShape_ManifoldSurfaceShapeRepresentation.hxx>
#include <StepShape_OrientedEdge.hxx>
#include <StepShape_PolyLoop.hxx>
#include <StepShape_ShapeDefinitionRepresentation.hxx>
#include <StepShape_VertexPoint.hxx>
#include <StepVisual_Colour.hxx>
#include <StepVisual_ComplexTriangulatedFace.hxx>
#include <StepVisual_StyledItem.hxx>
#include <StepVisual_TessellatedFace.hxx>
#include <StepVisual_TessellatedSolid.hxx>
#include <TopExp_Explorer.hxx>
#include <XCAFDoc_ColorTool.hxx>
#include <XCAFDoc_DocumentTool.hxx>
#include <XCAFDoc_ShapeTool.hxx>
#include <XCAFDoc_VisMaterialTool.hxx>
#include <XSControl_TransferReader.hxx>
#include <XSControl_WorkSession.hxx>
#include <Standard_Version.hxx>
#if OCC_VERSION_HEX >= 0x070800
#include <TColStd_HArray1OfInteger.hxx>
#include <TColStd_HArray1OfTransient.hxx>
#endif
#include <array>
#include <charconv>
#include <cctype>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <unordered_map>
#include <unordered_set>
#include <vector>

//////////////////////////////////////////////////////////////////////////
//Desc:  按 STEP 原始单位读取空间点，避免装配中各表示使用不同长度单位。
//Params: [IN] point STEP 坐标点
//        [OUT] value 三维坐标
//Result: 坐标完整时返回 true
static bool readPoint(const Handle(StepGeom_CartesianPoint)& point, gp_Pnt& value) {
    if (point.IsNull() || point->NbCoordinates() != 3) return false;
    value.SetCoord(point->CoordinatesValue(1), point->CoordinatesValue(2), point->CoordinatesValue(3));
    return true;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从 STEP 方向比取得单位向量。
//Params: [IN] direction 原始方向
//        [OUT] value 归一化方向
//Result: 缺失、非三维或零向量时返回 false
static bool readDirection(const Handle(StepGeom_Direction)& direction, gp_Vec& value) {
    if (direction.IsNull() || direction->NbDirectionRatios() != 3) return false;
    value.SetCoord(direction->DirectionRatiosValue(1), direction->DirectionRatiosValue(2),
                   direction->DirectionRatiosValue(3));
    if (value.Magnitude() <= gp::Resolution()) return false;
    value.Normalize();
    return true;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  根据外环重建与分面体顶点不符的支撑平面。
//Params: [IN/OUT] face 仅替换当前面的支撑，保留其他面引用的原平面
//        [IN] plane 原支撑平面
static void repairFacet(const Handle(StepShape_FaceSurface)& face, const Handle(StepGeom_Plane)& plane) {
    auto bound = Handle(StepShape_FaceOuterBound)::DownCast(face->BoundsValue(1));
    if (bound.IsNull()) return;
    auto loop = Handle(StepShape_PolyLoop)::DownCast(bound->Bound());
    auto pos = plane->Position();
    gp_Pnt origin;
    gp_Vec axis;
    if (loop.IsNull() || loop->Polygon().IsNull() || loop->NbPolygon() < 3 || pos.IsNull() ||
        !readPoint(pos->Location(), origin) || !readDirection(pos->Axis(), axis)) return;

    std::vector<gp_Pnt> points(loop->NbPolygon());
    bool onPlane = true;
    for (int i = 1; i <= loop->NbPolygon(); ++i) {
        if (!readPoint(loop->PolygonValue(i), points[i - 1])) return;
        if (std::abs(gp_Vec(origin, points[i - 1]).Dot(axis)) > Precision::Confusion()) onPlane = false;
    }
    if (onPlane) return;

    // 共用占位平面时，以外环有向面积确定法向。非共面或退化的环不能推导出平面。
    gp_Vec normal;
    const gp_Vec first(points[0], points[1]);
    for (size_t i = 2; i < points.size(); ++i) {
        normal += gp_Vec(points[0], points[i - 1]).Crossed(gp_Vec(points[0], points[i]));
    }
    if (normal.Magnitude() <= gp::Resolution() || first.Magnitude() <= gp::Resolution()) return;
    normal.Normalize();
    for (const auto& point : points) {
        if (std::abs(gp_Vec(points[0], point).Dot(normal)) > Precision::Confusion()) return;
    }
    if (face->SameSense() != bound->Orientation()) normal.Reverse();
    Handle(StepGeom_Axis2Placement3d) frame = new StepGeom_Axis2Placement3d;
    frame->Init(pos->Name(), loop->PolygonValue(1), true, GeomToStep_MakeDirection(gp_Dir(normal)).Value(),
                true, GeomToStep_MakeDirection(gp_Dir(first)).Value());
    Handle(StepGeom_Plane) support = new StepGeom_Plane;
    support->Init(plane->Name(), frame);
    face->SetFaceGeometry(support);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  使圆锥参数起点与外环中反向的公共母线重合，避免跨接缝丢面。
//Params: [IN/OUT] face 待检查的锥面
//        [IN] cone 原圆锥曲面
static void alignCone(const Handle(StepShape_FaceSurface)& face, const Handle(StepGeom_ConicalSurface)& cone) {
    if (face->NbBounds() != 1 || face->BoundsValue(1).IsNull()) return;
    auto loop = Handle(StepShape_EdgeLoop)::DownCast(face->BoundsValue(1)->Bound());
    if (loop.IsNull() || loop->EdgeList().IsNull()) return;
    std::unordered_set<const StepShape_EdgeCurve*> lines;
    Handle(StepShape_EdgeCurve) seam;
    for (int i = 1; i <= loop->NbEdgeList(); ++i) {
        auto oriented = loop->EdgeListValue(i);
        if (oriented.IsNull()) return;
        auto edge = Handle(StepShape_EdgeCurve)::DownCast(oriented->EdgeElement());
        if (edge.IsNull()) return;
        auto curve = edge->EdgeGeometry();
        // 已有参数曲线依赖原 UV 坐标系，不能单独旋转支撑曲面。
        if (curve.IsNull() || curve->IsKind(STANDARD_TYPE(StepGeom_SurfaceCurve)) ||
            curve->IsKind(STANDARD_TYPE(StepGeom_Pcurve))) return;
        if (curve->IsKind(STANDARD_TYPE(StepGeom_Line)) && !lines.insert(edge.get()).second) seam = edge;
    }
    if (seam.IsNull()) return;
    auto vertex = Handle(StepShape_VertexPoint)::DownCast(seam->EdgeStart());
    auto pos = cone->Position();
    gp_Pnt origin, start;
    gp_Vec z, x;
    if (vertex.IsNull() || pos.IsNull() || !readPoint(pos->Location(), origin) ||
        !readPoint(Handle(StepGeom_CartesianPoint)::DownCast(vertex->VertexGeometry()), start) ||
        !readDirection(pos->Axis(), z) || !readDirection(pos->RefDirection(), x)) return;
    gp_Vec radial(origin, start);
    radial -= z * radial.Dot(z);
    if (radial.Magnitude() <= gp::Resolution() || radial.Normalized().Dot(x) > -1.0 + 1e-10) return;

    Handle(StepGeom_Axis2Placement3d) frame = new StepGeom_Axis2Placement3d;
    frame->Init(pos->Name(), pos->Location(), true, pos->Axis(), true,
                GeomToStep_MakeDirection(gp_Dir(-x)).Value());
    Handle(StepGeom_ConicalSurface) support = new StepGeom_ConicalSurface;
    support->Init(cone->Name(), frame, cone->Radius(), cone->SemiAngle());
    face->SetFaceGeometry(support);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  判断表示是否包含可作为产品几何的边界实体。
//Params: [IN] entity STEP 模型中的非空实体
//Result: 高级或分面边界表示返回 true
static bool isBrepRepresentation(const Handle(Standard_Transient)& entity) {
    return entity->IsKind(STANDARD_TYPE(StepShape_AdvancedBrepShapeRepresentation)) ||
           entity->IsKind(STANDARD_TYPE(StepShape_FacetedBrepShapeRepresentation));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将离散面的不等长三角带展开成每行恰好一个三角形的数组。
//Params: [IN] record 去除字符串内容、注释及空白的 STEP 实体记录
//        [IN/OUT] face 原始离散面，保留其顶点映射、法向和样式引用
static void expandStrips(const std::string& record, const Handle(StepVisual_ComplexTriangulatedFace)& face) {
    // 只处理扇形列表为空的三角带记录，最后一组嵌套列表为带索引。
    auto start = record.rfind(",((");
    if (start == std::string::npos) return;
    std::istringstream input(record.substr(start + 2));
    std::vector<std::array<int, 3>> triangles;
    char token;
    do {
        if (!(input >> token) || token != '(') return;
        int a = 0, b = 0, count = 0;
        do {
            int c;
            if (!(input >> c >> token) || c < 1 || c > face->Pnmax()) return;
            // 退化三角形只连接条带，仍占据一次奇偶翻转。
            if (count >= 2 && a != b && b != c && a != c) {
                // OCCT 以第 1、3、2 个点构造首个三角形。预先交换后两点以保持文件绕序。
                triangles.push_back({count % 2 ? b : a, c, count % 2 ? a : b});
            }
            a = b;
            b = c;
            ++count;
        } while (token == ',');
        if (count < 3 || token != ')' || !(input >> token)) return;
    } while (token == ',');
    std::string suffix;
    if (token != ')' || !(input >> suffix) || suffix != ",())" || triangles.empty()) return;

    // 7.8 起每条带独立存储，旧版本按首条带的长度分配矩形数组。
#if OCC_VERSION_HEX >= 0x070800
    Handle(TColStd_HArray1OfTransient) strips = new TColStd_HArray1OfTransient(1, int(triangles.size()));
    for (int i = 1; i <= strips->Upper(); ++i) {
        Handle(TColStd_HArray1OfInteger) row = new TColStd_HArray1OfInteger(1, 3);
        for (int j = 1; j <= 3; ++j) row->SetValue(j, triangles[i - 1][j - 1]);
        strips->SetValue(i, row);
    }
#else
    Handle(TColStd_HArray2OfInteger) strips = new TColStd_HArray2OfInteger(1, int(triangles.size()), 1, 3);
    for (int i = 1; i <= strips->UpperRow(); ++i) {
        for (int j = 1; j <= 3; ++j) strips->SetValue(i, j, triangles[i - 1][j - 1]);
    }
#endif
    face->SetTriangleStrips(strips);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从原件恢复 OCCT 按首行宽度读取时被截断的三角带。
//Params: [IN] path 已通过路径校验的根文件
//        [IN/OUT] faces 按 STEP 文件实体编号索引的复杂三角面
//Result: 读取文件成功时返回 true
static bool restoreStrips(const std::filesystem::path& path,
                          const std::unordered_map<int, Handle(StepVisual_ComplexTriangulatedFace)>& faces) {
    std::ifstream input(path, std::ios::binary);
    if (!input) return false;
    std::string record;
    char ch;
    while (input.get(ch)) {
        // 字符串和注释中也可能含有分号、实体编号或括号，不参与索引解析。
        if (ch == '\'') {
            while (input.get(ch) && ch != '\'') {}
        } else if (ch == '/' && input.peek() == '*') {
            input.get();
            while (input.get(ch) && !(ch == '*' && input.peek() == '/')) {}
            input.get();
        } else if (ch == ';') {
            if (!record.empty() && record[0] == '#') {
                int id;
                auto parsed = std::from_chars(record.data() + 1, record.data() + record.size(), id);
                if (parsed.ec == std::errc() && *parsed.ptr == '=') {
                    auto found = faces.find(id);
                    if (found != faces.end()) expandStrips(record, found->second);
                }
            }
            record.clear();
        } else if (!std::isspace(static_cast<unsigned char>(ch))) {
            record += ch;
        }
    }
    return input.eof() && !input.bad();
}

//////////////////////////////////////////////////////////////////////////
//Desc:  修复 OCCT 未识别的产品几何关联及影响网格化的面定义。
//Params: [IN/OUT] reader 已通过外参检查、尚未传递的 STEP 读取器
//        [IN] path 已通过校验的根文件路径
//        [OUT] solids 供形状传递后恢复面色的离散实体
//Result: 原件重新读取失败时返回 false
static bool prepareGeometry(STEPControl_Reader& reader, const std::filesystem::path& path,
                            std::vector<Handle(StepVisual_TessellatedSolid)>& solids) {
    std::unordered_map<int, Handle(StepVisual_ComplexTriangulatedFace)> strips;
    auto model = reader.StepModel();
    bool hasProduct = false, hasGeometry = false, changedRelations = false;
    for (int i = 1; i <= model->NbEntities(); ++i) {
        auto entity = model->Value(i);
        auto face = Handle(StepShape_FaceSurface)::DownCast(entity);
        if (!face.IsNull()) {
            if (face->Bounds().IsNull() || face->NbBounds() == 0) continue;
            auto plane = Handle(StepGeom_Plane)::DownCast(face->FaceGeometry());
            auto cone = Handle(StepGeom_ConicalSurface)::DownCast(face->FaceGeometry());
            if (!plane.IsNull()) repairFacet(face, plane);
            if (!cone.IsNull()) alignCone(face, cone);
        } else if (entity->IsKind(STANDARD_TYPE(StepShape_ShapeDefinitionRepresentation))) {
            hasProduct = true;
        } else if (isBrepRepresentation(entity) ||
                   entity->IsKind(STANDARD_TYPE(StepShape_ManifoldSurfaceShapeRepresentation))) {
            hasGeometry = true;
        } else if (auto solid = Handle(StepVisual_TessellatedSolid)::DownCast(entity)) {
            solids.push_back(solid);
        } else if (auto complexFace = Handle(StepVisual_ComplexTriangulatedFace)::DownCast(entity)) {
            strips.emplace(model->IdentLabel(entity), complexFace);
        } else if (auto unknown = Handle(StepData_UndefinedEntity)::DownCast(entity)) {
            if (std::string(unknown->StepType()) != "MECHANICAL_DESIGN_AND_DRAUGHTING_RELATIONSHIP") continue;
            auto args = unknown->UndefinedContent();
            if (args.IsNull() || args->NbParams() != 4 || !args->IsParamEntity(3) || !args->IsParamEntity(4)) continue;
            auto from = Handle(StepShape_ShapeRepresentation)::DownCast(args->ParamEntity(3));
            auto to = Handle(StepShape_ShapeRepresentation)::DownCast(args->ParamEntity(4));
            // 只连接实际指向 BREP 的关系，排除标注和制图辅助对象。
            if (from.IsNull() || !from->IsInstance(STANDARD_TYPE(StepShape_ShapeRepresentation)) ||
                to.IsNull() || !isBrepRepresentation(to)) continue;
            Handle(StepRepr_ShapeRepresentationRelationship) rel = new StepRepr_ShapeRepresentationRelationship;
            rel->Init(new TCollection_HAsciiString(""), new TCollection_HAsciiString(""), from, to);
            model->ReplaceEntity(i, rel);
            changedRelations = true;
        }
    }
    if (changedRelations) reader.WS()->ComputeGraph(true);
    // 单次转换独占一个进程。无产品定义时让 OCCT 直接从独立形状表示选取根节点。
    if (!hasProduct && hasGeometry) {
#if OCC_VERSION_HEX >= 0x070800
        model->InternalParameters.ReadProductMode = false;
#else
        Interface_Static::SetIVal("read.step.product.mode", 0);
#endif
    }
    return strips.empty() || restoreStrips(path, strips);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 AP242 离散面上单独指定的材质颜色写入对应的 XCAF 子形状。
//Params: [IN] reader 完成形状传递的 STEP 读取器
//        [IN/OUT] doc 用于 GLB 导出的装配文档
//        [IN] solids 从当前模型提取的离散实体
static void applyTessellatedColors(STEPControl_Reader& reader, const Handle(TDocStd_Document)& doc,
                                   const std::vector<Handle(StepVisual_TessellatedSolid)>& solids) {
    if (solids.empty()) return;

    STEPConstruct_Styles styles(reader.WS());
    if (!styles.LoadStyles()) return;
    std::unordered_map<const Standard_Transient*, Quantity_ColorRGBA> colors;
    for (int i = 1; i <= styles.NbStyles(); ++i) {
        auto style = styles.Style(i);
        auto item = style->Item();
        if (item.IsNull() || !item->IsKind(STANDARD_TYPE(StepVisual_TessellatedFace))) continue;
        Handle(StepVisual_Colour) surface, boundary, curve, render;
        double transparency = 0.0;
        bool component = false;
        Quantity_Color color;
        if (styles.GetColors(style, surface, boundary, curve, render, transparency, component) &&
            (!surface.IsNull() || !render.IsNull()) &&
            STEPConstruct_Styles::DecodeColor(surface.IsNull() ? render : surface, color)) {
            colors.emplace(item.get(), Quantity_ColorRGBA(color, float(1.0 - transparency)));
        }
    }
    auto shapes = XCAFDoc_DocumentTool::ShapeTool(doc->Main());
    auto colorTool = XCAFDoc_DocumentTool::ColorTool(doc->Main());
    for (const auto& solid : solids) {
        // OCCT 只登记了离散实体的传递结果。仅当各项与传递出的面一一对应时按原顺序着色。
        auto shape = STEPConstruct::FindShape(reader.WS()->TransferReader()->TransientProcess(), solid);
        TDF_Label label;
        if (shape.IsNull() || !shapes->Search(shape, label) || solid->Items().IsNull()) continue;
        std::vector<TopoDS_Shape> faces;
        for (TopExp_Explorer it(shape, TopAbs_FACE); it.More(); it.Next()) faces.push_back(it.Current());
        if (faces.size() != size_t(solid->NbItems())) continue;
        for (int i = 1; i <= solid->NbItems(); ++i) {
            auto color = colors.find(solid->ItemsValue(i).get());
            if (color == colors.end()) continue;
            auto sub = shapes->AddSubShape(label, faces[i - 1]);
            if (!sub.IsNull()) colorTool->SetColor(sub, color->second, XCAFDoc_ColorSurf);
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为未指定材质的开放曲面设置查看器默认底色，使 GLB 保留双面显示。
//Params: [IN/OUT] doc 已完成形状和颜色传递的装配文档
static void styleOpenSurfaces(const Handle(TDocStd_Document)& doc) {
    auto shapes = XCAFDoc_DocumentTool::ShapeTool(doc->Main());
    auto colors = XCAFDoc_DocumentTool::ColorTool(doc->Main());
    auto materials = XCAFDoc_DocumentTool::VisMaterialTool(doc->Main());
    TDF_LabelSequence labels;
    shapes->GetShapes(labels);
    for (int i = 1; i <= labels.Length(); ++i) {
        const auto& label = labels.Value(i);
        if (!shapes->IsSimpleShape(label) || colors->IsSet(label, XCAFDoc_ColorGen) ||
            colors->IsSet(label, XCAFDoc_ColorSurf) || materials->IsSetShapeMaterial(label)) continue;
        // glTF 无材质时默认剔除背面。OCCT 对有颜色的面导出双面材质，只为实体外的曲面补底色。
        if (TopExp_Explorer(shapes->GetShape(label), TopAbs_FACE, TopAbs_SOLID).More()) {
            constexpr double gray = 200.0 / 255.0;
            colors->SetColor(label, Quantity_Color(gray, gray, gray, Quantity_TOC_sRGB), XCAFDoc_ColorGen);
        }
    }
}
