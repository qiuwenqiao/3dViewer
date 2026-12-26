//////////////////////////////////////////////////////////////////////////
//Desc:  在 OCCT 传递 STEP 实体前修正几何与表示关系，传递后补齐离散面和装配实例的样式。
#pragma once

#include <GeomToStep_MakeDirection.hxx>
#include <Geom_BSplineCurve.hxx>
#include <Geom_Line.hxx>
#include <gp_Lin.hxx>
#include <StepGeom_CylindricalSurface.hxx>
#include <StepGeom_BSplineCurve.hxx>
#include <StepGeom_BSplineSurface.hxx>
#include <StepShape_ConnectedFaceSet.hxx>
#include <StepToGeom.hxx>
#include <Interface_Static.hxx>
#include <Interface_UndefinedContent.hxx>
#include <StepVisual_ContextDependentOverRidingStyledItem.hxx>
#include <StepShape_ContextDependentShapeRepresentation.hxx>
#include <StepRepr_NextAssemblyUsageOccurrence.hxx>
#include <StepRepr_ProductDefinitionShape.hxx>
#include <StepRepr_ShapeRepresentationRelationshipWithTransformation.hxx>
#include <StepRepr_ItemDefinedTransformation.hxx>
#include <STEPConstruct_Part.hxx>
#include <STEPConstruct_Assembly.hxx>
#include <StepBasic_ApplicationContext.hxx>
#include <StepBasic_UncertaintyMeasureWithUnit.hxx>
#include <STEPConstruct.hxx>
#include <STEPConstruct_Styles.hxx>
#include <STEPCAFControl_Reader.hxx>
#include <STEPControl_Reader.hxx>
#include <StepData_StepModel.hxx>
#include <StepData_UndefinedEntity.hxx>
#include <StepGeom_Axis2Placement3d.hxx>
#include <StepGeom_CartesianPoint.hxx>
#include <StepGeom_CartesianTransformationOperator2d.hxx>
#include <StepGeom_CartesianTransformationOperator3d.hxx>
#include <StepGeom_Circle.hxx>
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
//Desc:  为只有形状表示和坐标系变换的 STEP 补齐产品及实例关系。
//Params: [IN/OUT] reader 未传递的 STEP 模型，调用前已确认没有产品定义
//Result: 已构成装配时返回 true，无可用装配关系时返回 false
static bool buildStandaloneAssembly(STEPControl_Reader& reader) {
    auto model = reader.StepModel();
    std::unordered_map<const Standard_Transient*, Handle(StepShape_ShapeDefinitionRepresentation)> parts;
    std::vector<Handle(Standard_Transient)> additions;
    for (int i = 1; i <= model->NbEntities(); ++i) {
        auto rep = Handle(StepShape_ShapeRepresentation)::DownCast(model->Value(i));
        if (rep.IsNull() || (!isBrepRepresentation(rep) &&
            !rep->IsKind(STANDARD_TYPE(StepShape_ManifoldSurfaceShapeRepresentation)))) continue;
        Handle(StepBasic_ApplicationContext) context = new StepBasic_ApplicationContext;
        context->Init(new TCollection_HAsciiString(""));
        STEPConstruct_Part part;
        part.MakeSDR(rep, rep->Name(), context);
        parts.emplace(rep.get(), part.SDRValue());
        additions.push_back(part.SDRValue());
    }
    for (int i = 1; i <= model->NbEntities(); ++i) {
        auto rel = Handle(StepRepr_ShapeRepresentationRelationshipWithTransformation)::DownCast(model->Value(i));
        if (rel.IsNull()) continue;
        auto child = parts.find(rel->Rep1().get());
        auto parent = parts.find(rel->Rep2().get());
        auto transform = rel->TransformationOperator().ItemDefinedTransformation();
        if (child == parts.end() || parent == parts.end() || child == parent || transform.IsNull()) continue;
        auto origin = Handle(StepGeom_Axis2Placement3d)::DownCast(transform->TransformItem1());
        auto location = Handle(StepGeom_Axis2Placement3d)::DownCast(transform->TransformItem2());
        if (origin.IsNull() || location.IsNull()) continue;
        // 保留两端各自的长度单位，由 OCCT 在装配传递时换算坐标系。
        STEPConstruct_Assembly assembly;
        assembly.Init(child->second, parent->second, origin, location);
        assembly.MakeRelationship();
        additions.push_back(assembly.ItemValue());
    }
    if (additions.size() == parts.size()) return false;

    // 读入时分配的实体编号表和传递图只覆盖原有实体，扩充模型后必须同步重建。
    std::vector<int> labels;
    for (int i = 1; i <= model->NbEntities(); ++i) labels.push_back(model->IdentLabel(model->Value(i)));
    model->ClearLabels();
    for (const auto& entity : additions) model->AddWithRefs(entity);
    for (int i = 1; i <= int(labels.size()); ++i) model->SetIdentLabel(model->Value(i), labels[i - 1]);
    reader.WS()->SetModel(model);
    reader.WS()->ComputeGraph(true);
    reader.WS()->InitTransferReader(0);
    return true;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从 STEP 装配关系定位指定实例，恢复仅适用于此装配路径的表面涂装。
//Params: [IN] reader 已传递装配的读取器
//        [IN/OUT] doc 待写入实例颜色的装配文档
//        [IN] contexts 按覆盖样式编号索引的变换关系编号
static void applyOccurrenceColors(STEPCAFControl_Reader& reader, const Handle(TDocStd_Document)& doc,
                                  const std::unordered_map<int, int>& contexts) {
    if (contexts.empty()) return;
    auto model = reader.ChangeReader().StepModel();
    auto shapes = XCAFDoc_DocumentTool::ShapeTool(doc->Main());
    auto colors = XCAFDoc_DocumentTool::ColorTool(doc->Main());
    STEPConstruct_Styles styles(reader.ChangeReader().WS());
    std::unordered_map<int, Handle(StepShape_ContextDependentShapeRepresentation)> instances;
    for (int i = 1; i <= model->NbEntities(); ++i) {
        auto instance = Handle(StepShape_ContextDependentShapeRepresentation)::DownCast(model->Value(i));
        if (!instance.IsNull() && !instance->RepresentationRelation().IsNull()) {
            instances.emplace(model->IdentLabel(instance->RepresentationRelation()), instance);
        }
    }
    for (int i = 1; i <= model->NbEntities(); ++i) {
        auto style = Handle(StepVisual_ContextDependentOverRidingStyledItem)::DownCast(model->Value(i));
        if (style.IsNull()) continue;
        auto context = contexts.find(model->IdentLabel(style));
        if (context == contexts.end()) continue;
        auto found = instances.find(context->second);
        if (found == instances.end()) continue;
        auto instance = found->second;
        auto relation = instance->RepresentationRelation();
        auto product = instance->RepresentedProductRelation();
        if (product.IsNull() || relation->Rep1() != style->ItemAP242().Value()) continue;
        auto usage = Handle(StepRepr_NextAssemblyUsageOccurrence)::DownCast(product->Definition().Value());
        if (usage.IsNull()) continue;
        auto label = STEPCAFControl_Reader::FindInstance(usage, shapes, styles, reader.GetShapeLabelMap());
        Handle(StepVisual_Colour) surface, boundary, curve, render;
        double transparency = 0.0;
        bool component = false;
        Quantity_Color color;
        if (label.IsNull() || !styles.GetColors(style, surface, boundary, curve, render, transparency, component) ||
            (surface.IsNull() && render.IsNull()) ||
            !STEPConstruct_Styles::DecodeColor(surface.IsNull() ? render : surface, color)) continue;
        Quantity_ColorRGBA rgba(color, float(1.0 - transparency));
        TDF_LabelSequence labels;
        labels.Append(label);
        for (int j = 1; j <= labels.Length(); ++j) {
            TDF_Label current = labels.Value(j);
            colors->SetColor(current, rgba, XCAFDoc_ColorSurf);
            // GLB 导出器在叶节点上读取材质。共享定义不可改写，否则其他装配会被一起着色。
            TDF_Label definition;
            TDF_LabelSequence users, children;
            if (!shapes->GetReferredShape(current, definition) || shapes->GetUsers(definition, users) != 1) continue;
            if (shapes->GetComponents(definition, children)) {
                labels.Append(children);
            } else {
                colors->SetColor(definition, rgba, XCAFDoc_ColorSurf);
            }
        }
    }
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
//Desc:  补读省略两个继承字段、导致 OCCT 未初始化原点的二维或三维变换。
//Params: [IN] record 已去除名称及空白的原始记录
//        [IN/OUT] op 供副本引用的变换对象
//        [IN] entities 按文件编号查找变换的原点和方向
//Result: 参数完整且引用类型正确时返回 true
static bool restoreOperator(const std::string& record, const Handle(StepGeom_CartesianTransformationOperator)& op,
                            const std::unordered_map<int, Handle(Standard_Transient)>& entities) {
    auto start = record.find("(,");
    if (start == std::string::npos || record.back() != ')') return false;
    auto spatial = Handle(StepGeom_CartesianTransformationOperator3d)::DownCast(op);
    std::istringstream args(record.substr(start + 2, record.size() - start - 3));
    std::vector<std::string> fields;
    for (std::string field; std::getline(args, field, ',');) fields.push_back(field);
    if (fields.size() != (spatial.IsNull() ? 4 : 5)) return false;
    auto resolve = [&](const std::string& field) -> Handle(Standard_Transient) {
        if (field.empty() || field[0] != '#') return {};
        int id;
        auto end = field.data() + field.size();
        auto ref = std::from_chars(field.data() + 1, end, id);
        if (ref.ec != std::errc() || ref.ptr != end) return {};
        auto found = entities.find(id);
        return found == entities.end() ? Handle(Standard_Transient)() : found->second;
    };
    auto x = Handle(StepGeom_Direction)::DownCast(resolve(fields[0]));
    auto y = Handle(StepGeom_Direction)::DownCast(resolve(fields[1]));
    auto origin = Handle(StepGeom_CartesianPoint)::DownCast(resolve(fields[2]));
    if (origin.IsNull() || (x.IsNull() && fields[0] != "$") || (y.IsNull() && fields[1] != "$")) return false;
    double scale = 1.0;
    const bool hasScale = fields[3] != "$";
    if (hasScale) {
        std::istringstream number(fields[3]);
        if (!(number >> scale) || !number.eof() || !std::isfinite(scale)) return false;
    }
    Handle(TCollection_HAsciiString) name = new TCollection_HAsciiString("");
    if (spatial.IsNull()) {
        op->Init(name, !x.IsNull(), x, !y.IsNull(), y, origin, hasScale, scale);
    } else {
        auto z = Handle(StepGeom_Direction)::DownCast(resolve(fields[4]));
        if (z.IsNull() && fields[4] != "$") return false;
        spatial->Init(name, !x.IsNull(), x, !y.IsNull(), y, origin, hasScale, scale, !z.IsNull(), z);
    }
    return true;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从原件恢复 OCCT 截断的三角带、紧凑变换及未识别的实例样式上下文。
//Params: [IN] path 已通过路径校验的根文件
//        [IN/OUT] faces 按 STEP 文件实体编号索引的复杂三角面
//        [IN/OUT] contexts 为每个装配覆盖样式补齐对应的关系编号
//        [IN/OUT] entities 待恢复的变换及其引用对象
//Result: 读取文件并成功恢复变换时返回 true
static bool restoreStepRecords(const std::filesystem::path& path,
                          const std::unordered_map<int, Handle(StepVisual_ComplexTriangulatedFace)>& faces,
                          std::unordered_map<int, int>& contexts,
                          const std::unordered_map<int, Handle(Standard_Transient)>& entities) {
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
                    auto item = entities.find(id);
                    if (item != entities.end()) {
                        auto op = Handle(StepGeom_CartesianTransformationOperator)::DownCast(item->second);
                        if (!op.IsNull() && !restoreOperator(record, op, entities)) return false;
                    }
                    // OCCT 的样式选择类型未保留变换关系。只读取单个上下文，避免误配多级路径。
                    auto context = contexts.find(id);
                    auto pos = context == contexts.end() ? std::string::npos : record.rfind(",(#");
                    if (pos != std::string::npos) {
                        int relation;
                        auto end = record.data() + record.size();
                        auto ref = std::from_chars(record.data() + pos + 3, end, relation);
                        if (ref.ec == std::errc() && end - ref.ptr == 2 && ref.ptr[0] == ')' && ref.ptr[1] == ')') {
                            context->second = relation;
                        }
                    }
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
//Desc:  检查两条共端点样条是否都可能被连接公差吸附到同一条弦线。
//Params: [IN] edge 提供公共起点和终点的拓扑边
//        [IN] a 第一条边的样条曲线
//        [IN] b 第二条边的样条曲线
//Result: 控制点到弦线的最大距离，单位同原件；数据不完整时返回 RealLast()
static double splineStripDeviation(const Handle(StepShape_EdgeCurve)& edge,
                                    const Handle(StepGeom_BSplineCurve)& a, const Handle(StepGeom_BSplineCurve)& b) {
    auto first = Handle(StepShape_VertexPoint)::DownCast(edge->EdgeStart());
    auto last = Handle(StepShape_VertexPoint)::DownCast(edge->EdgeEnd());
    gp_Pnt origin, end;
    if (first.IsNull() || last.IsNull() ||
        !readPoint(Handle(StepGeom_CartesianPoint)::DownCast(first->VertexGeometry()), origin) ||
        !readPoint(Handle(StepGeom_CartesianPoint)::DownCast(last->VertexGeometry()), end)) return RealLast();
    gp_Vec direction(origin, end);
    if (direction.Magnitude() <= gp::Resolution()) return RealLast();
    direction.Normalize();
    double deviation = 0.0;
    for (const auto& curve : {a, b}) {
        if (curve->ControlPointsList().IsNull()) return RealLast();
        for (int i = 1; i <= curve->NbControlPointsList(); ++i) {
            gp_Pnt point;
            if (!readPoint(curve->ControlPointsListValue(i), point)) return RealLast();
            deviation = std::max(deviation, gp_Vec(origin, point).Crossed(direction).Magnitude());
        }
    }
    return deviation;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  检查短修剪边与双边修剪带的宽度，将完全重合的边还原为相邻面的公共边。
//Params: [IN/OUT] shell 可能包含退化修剪带的面集
//        [IN/OUT] deviation 样条曲面的最小非零边弦长或修剪带偏离上界，单位同原件
static void repairTrimStrips(const Handle(StepShape_ConnectedFaceSet)& shell, double& deviation) {
    if (shell->CfsFaces().IsNull()) return;
    std::unordered_map<const StepShape_Edge*, Handle(StepShape_Edge)> shared;
    std::vector<Handle(StepShape_Face)> kept;
    for (int i = 1; i <= shell->NbCfsFaces(); ++i) {
        auto face = Handle(StepShape_FaceSurface)::DownCast(shell->CfsFacesValue(i));
        kept.push_back(shell->CfsFacesValue(i));
        if (face.IsNull() || face->Bounds().IsNull() || face->NbBounds() != 1 ||
            face->BoundsValue(1).IsNull() || face->FaceGeometry().IsNull()) continue;
        auto loop = Handle(StepShape_EdgeLoop)::DownCast(face->BoundsValue(1)->Bound());
        if (loop.IsNull() || loop->EdgeList().IsNull()) continue;
        if (loop->NbEdgeList() > 2 && face->FaceGeometry()->IsKind(STANDARD_TYPE(StepGeom_BSplineSurface))) {
            // 连接公差超过短边长度时，投影可能把两个端点吸附到一起，破坏整个裁剪环。
            for (int j = 1; j <= loop->NbEdgeList(); ++j) {
                auto oriented = loop->EdgeListValue(j);
                if (oriented.IsNull()) continue;
                auto edge = Handle(StepShape_EdgeCurve)::DownCast(oriented->EdgeElement());
                if (edge.IsNull() || Handle(StepGeom_BSplineCurve)::DownCast(edge->EdgeGeometry()).IsNull()) continue;
                auto a = Handle(StepShape_VertexPoint)::DownCast(edge->EdgeStart());
                auto b = Handle(StepShape_VertexPoint)::DownCast(edge->EdgeEnd());
                gp_Pnt start, end;
                if (!a.IsNull() && !b.IsNull() &&
                    readPoint(Handle(StepGeom_CartesianPoint)::DownCast(a->VertexGeometry()), start) &&
                    readPoint(Handle(StepGeom_CartesianPoint)::DownCast(b->VertexGeometry()), end) &&
                    start.Distance(end) > 0.0) deviation = std::min(deviation, start.Distance(end));
            }
        }
        if (loop->NbEdgeList() != 2) continue;
        auto first = loop->EdgeListValue(1), second = loop->EdgeListValue(2);
        if (first.IsNull() || second.IsNull()) continue;
        auto a = Handle(StepShape_EdgeCurve)::DownCast(first->EdgeElement());
        auto b = Handle(StepShape_EdgeCurve)::DownCast(second->EdgeElement());
        if (a.IsNull() || b.IsNull() || a == b || a->EdgeStart().IsNull() || a->EdgeEnd().IsNull() ||
            a->EdgeStart() == a->EdgeEnd() || first->EdgeStart() != second->EdgeEnd() ||
            first->EdgeEnd() != second->EdgeStart()) continue;
        // 零宽圆柱带可能由方向相反的两条母线围成。只合并共用两端顶点且共线的直线，
        // 带参数曲线的周期接缝仍由 OCCT 处理。
        if (face->FaceGeometry()->IsKind(STANDARD_TYPE(StepGeom_CylindricalSurface))) {
            auto line1 = Handle(StepGeom_Line)::DownCast(a->EdgeGeometry());
            auto line2 = Handle(StepGeom_Line)::DownCast(b->EdgeGeometry());
            if (line1.IsNull() || line2.IsNull()) continue;
            auto l1 = StepToGeom::MakeLine(line1), l2 = StepToGeom::MakeLine(line2);
            if (!l1.IsNull() && !l2.IsNull() && l1->Lin().Direction().IsParallel(l2->Lin().Direction(), Precision::Angular()) &&
                l1->Lin().Distance(l2->Lin().Location()) <= Precision::Confusion()) {
                shared.emplace(b.get(), a);
                kept.pop_back();
            }
            continue;
        }
        auto c1 = Handle(StepGeom_BSplineCurve)::DownCast(a->EdgeGeometry());
        auto c2 = Handle(StepGeom_BSplineCurve)::DownCast(b->EdgeGeometry());
        if (c1.IsNull() || c2.IsNull()) continue;
        if (face->FaceGeometry()->IsKind(STANDARD_TYPE(StepGeom_BSplineSurface))) {
            // 连接公差大于窄带宽度时，两条不同的三维边会被投影到同一参数曲线上。
            deviation = std::min(deviation, splineStripDeviation(a, c1, c2));
        } else if (face->FaceGeometry()->IsKind(STANDARD_TYPE(StepGeom_Plane))) {
            if (a->EdgeStart() != b->EdgeStart() || a->SameSense() != b->SameSense()) continue;
            // 只有控制点、权重和节点均一致时才合并。仅端点相同的曲线仍可能围出真实面积。
            auto curve = StepToGeom::MakeBSplineCurve(c1);
            auto other = StepToGeom::MakeBSplineCurve(c2);
            if (!curve.IsNull() && !other.IsNull() && curve->IsEqual(other, 1.e-10)) {
                shared.emplace(b.get(), a);
                kept.pop_back();
            }
        }
    }
    if (shared.empty() || kept.empty()) return;
    Handle(StepShape_HArray1OfFace) faces = new StepShape_HArray1OfFace(1, int(kept.size()));
    for (int i = 1; i <= int(kept.size()); ++i) {
        auto face = kept[i - 1];
        faces->SetValue(i, face);
        if (face.IsNull() || face->Bounds().IsNull()) continue;
        for (int j = 1; j <= face->NbBounds(); ++j) {
            auto bound = face->BoundsValue(j);
            if (bound.IsNull()) continue;
            auto loop = Handle(StepShape_EdgeLoop)::DownCast(bound->Bound());
            if (loop.IsNull() || loop->EdgeList().IsNull()) continue;
            for (int k = 1; k <= loop->NbEdgeList(); ++k) {
                auto edge = loop->EdgeListValue(k);
                if (edge.IsNull()) continue;
                auto match = shared.find(edge->EdgeElement().get());
                if (match == shared.end()) continue;
                if (edge->EdgeElement()->EdgeStart() != match->second->EdgeStart()) {
                    edge->SetOrientation(!edge->Orientation());
                }
                edge->SetEdgeElement(match->second);
            }
        }
    }
    shell->SetCfsFaces(faces);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从未使用的边环中找出属于缺失平面边界的唯一闭环。
//Params: [IN] model 原始 STEP 模型
//        [IN/OUT] face 仅缺一个边界记录的平面
//Result: 所有边的参数曲线和邻面方向均能确认时补齐边界并返回 true
static bool restoreBound(const Handle(StepData_StepModel)& model, const Handle(StepShape_FaceSurface)& face) {
    std::unordered_set<const StepShape_EdgeLoop*> used;
    std::unordered_map<const StepShape_Edge*, int> adjacent;
    for (int i = 1; i <= model->NbEntities(); ++i) {
        auto bound = Handle(StepShape_FaceBound)::DownCast(model->Value(i));
        if (bound.IsNull()) continue;
        auto loop = Handle(StepShape_EdgeLoop)::DownCast(bound->Bound());
        if (loop.IsNull() || loop->EdgeList().IsNull()) continue;
        used.insert(loop.get());
        for (int j = 1; j <= loop->NbEdgeList(); ++j) {
            auto edge = loop->EdgeListValue(j);
            if (edge.IsNull()) continue;
            auto entry = adjacent.emplace(edge->EdgeElement().get(), edge->Orientation() == bound->Orientation() ? 1 : -1);
            if (!entry.second) entry.first->second = 0;
        }
    }
    Handle(StepShape_FaceBound) candidate;
    for (int i = 1; i <= model->NbEntities(); ++i) {
        auto loop = Handle(StepShape_EdgeLoop)::DownCast(model->Value(i));
        if (loop.IsNull() || used.count(loop.get()) || loop->EdgeList().IsNull() || loop->NbEdgeList() < 3) continue;
        int sense = 0;
        int j = 1;
        for (; j <= loop->NbEdgeList(); ++j) {
            auto oriented = loop->EdgeListValue(j);
            if (oriented.IsNull()) break;
            auto edge = Handle(StepShape_EdgeCurve)::DownCast(oriented->EdgeElement());
            if (edge.IsNull() || !adjacent[edge.get()]) break;
            auto curve = Handle(StepGeom_SurfaceCurve)::DownCast(edge->EdgeGeometry());
            if (curve.IsNull() || curve->AssociatedGeometry().IsNull()) break;
            bool onPlane = false;
            for (int k = 1; k <= curve->NbAssociatedGeometry(); ++k) {
                auto pc = curve->AssociatedGeometryValue(k).Pcurve();
                if (!pc.IsNull() && pc->BasisSurface() == face->FaceGeometry()) onPlane = true;
            }
            // 相邻面沿相反方向使用公共边，整环必须得出相同的方向。
            int direction = oriented->Orientation() ? -adjacent[edge.get()] : adjacent[edge.get()];
            if (!onPlane || (sense && direction != sense)) break;
            sense = direction;
        }
        if (j <= loop->NbEdgeList()) continue;
        if (!candidate.IsNull()) return false;
        candidate = new StepShape_FaceBound;
        candidate->Init(new TCollection_HAsciiString(""), loop, sense > 0);
    }
    if (candidate.IsNull()) return false;
    face->Bounds()->SetValue(1, candidate);
    return true;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  判断独立圆柱片的圆弧端点是否超出圆弧平面的连接公差。
//Params: [IN] face 唯一的曲面
//        [IN] tolerance 原件单位下的连接公差
//Result: 存在轴向偏移超差的圆弧时返回 true
static bool hasOffsetArc(const Handle(StepShape_FaceSurface)& face, double tolerance) {
    if (tolerance <= 0 || Handle(StepGeom_CylindricalSurface)::DownCast(face->FaceGeometry()).IsNull() ||
        face->Bounds().IsNull() || face->NbBounds() != 1 || face->BoundsValue(1).IsNull()) return false;
    auto loop = Handle(StepShape_EdgeLoop)::DownCast(face->BoundsValue(1)->Bound());
    if (loop.IsNull() || loop->EdgeList().IsNull()) return false;
    for (int i = 1; i <= loop->NbEdgeList(); ++i) {
        auto oriented = loop->EdgeListValue(i);
        if (oriented.IsNull()) continue;
        auto edge = Handle(StepShape_EdgeCurve)::DownCast(oriented->EdgeElement());
        if (edge.IsNull()) continue;
        auto circle = Handle(StepGeom_Circle)::DownCast(edge->EdgeGeometry());
        if (circle.IsNull()) continue;
        auto frame = circle->Position().Axis2Placement3d();
        gp_Pnt center, point;
        gp_Vec axis;
        if (frame.IsNull() || !readPoint(frame->Location(), center) || !readDirection(frame->Axis(), axis)) continue;
        for (const auto& end : {edge->EdgeStart(), edge->EdgeEnd()}) {
            auto vertex = Handle(StepShape_VertexPoint)::DownCast(end);
            if (!vertex.IsNull() && readPoint(Handle(StepGeom_CartesianPoint)::DownCast(vertex->VertexGeometry()), point)
                && std::abs(gp_Vec(center, point).Dot(axis)) > tolerance) return true;
        }
    }
    return false;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  修复 OCCT 未识别的产品几何关联及影响网格化的面定义。
//Params: [IN/OUT] reader 已通过外参检查、尚未传递的 STEP 读取器
//        [IN] path 已通过校验的根文件路径
//        [OUT] solids 供形状传递后恢复面色的离散实体
//        [OUT] contexts 供形状传递后恢复颜色的装配关系编号
//        [OUT] offsetArc 独立圆柱片具有偏离圆平面的弧端点
//Result: 读取失败或无法确定缺失的变换和边界时返回 false
static bool prepareGeometry(STEPControl_Reader& reader, const std::filesystem::path& path,
                            std::vector<Handle(StepVisual_TessellatedSolid)>& solids,
                            std::unordered_map<int, int>& contexts, bool& offsetArc) {
    std::unordered_map<int, Handle(StepVisual_ComplexTriangulatedFace)> strips;
    auto model = reader.StepModel();
    bool hasProduct = false, hasGeometry = false, hasPlacement = false;
    bool changedRelations = false;
    Handle(StepShape_FaceSurface) singleFace;
    int faceCount = 0;
    std::unordered_map<int, Handle(Standard_Transient)> operators;
    double deviation = RealLast(), tolerance = 0.0;
    for (int i = 1; i <= model->NbEntities(); ++i) {
        auto entity = model->Value(i);
        auto face = Handle(StepShape_FaceSurface)::DownCast(entity);
        if (!face.IsNull()) {
            ++faceCount;
            singleFace = face;
            if (face->Bounds().IsNull() || face->NbBounds() == 0) continue;
            auto plane = Handle(StepGeom_Plane)::DownCast(face->FaceGeometry());
            if (face->NbBounds() == 1 && face->BoundsValue(1).IsNull()) {
                if (plane.IsNull() || !restoreBound(model, face)) return false;
                changedRelations = true;
            }
            auto cone = Handle(StepGeom_ConicalSurface)::DownCast(face->FaceGeometry());
            if (!plane.IsNull()) repairFacet(face, plane);
            if (!cone.IsNull()) alignCone(face, cone);
        } else if (auto op = Handle(StepGeom_CartesianTransformationOperator)::DownCast(entity)) {
            if (op->LocalOrigin().IsNull()) operators.emplace(model->IdentLabel(entity), entity);
        } else if (auto shell = Handle(StepShape_ConnectedFaceSet)::DownCast(entity)) {
            repairTrimStrips(shell, deviation);
        } else if (auto measure = Handle(StepBasic_UncertaintyMeasureWithUnit)::DownCast(entity)) {
            if (!measure->ValueComponentMember().IsNull()) tolerance = std::max(tolerance, measure->ValueComponent());
        } else if (entity->IsKind(STANDARD_TYPE(StepShape_ShapeDefinitionRepresentation))) {
            hasProduct = true;
        } else if (entity->IsKind(STANDARD_TYPE(StepRepr_ShapeRepresentationRelationshipWithTransformation))) {
            hasPlacement = true;
        } else if (isBrepRepresentation(entity) ||
                   entity->IsKind(STANDARD_TYPE(StepShape_ManifoldSurfaceShapeRepresentation))) {
            hasGeometry = true;
        } else if (auto solid = Handle(StepVisual_TessellatedSolid)::DownCast(entity)) {
            solids.push_back(solid);
        } else if (entity->IsKind(STANDARD_TYPE(StepVisual_ContextDependentOverRidingStyledItem))) {
            contexts.emplace(model->IdentLabel(entity), 0);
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
    offsetArc = faceCount == 1 && hasOffsetArc(singleFace, tolerance);
    if (!operators.empty()) {
        for (int i = 1; i <= model->NbEntities(); ++i) {
            auto entity = model->Value(i);
            if (entity->IsKind(STANDARD_TYPE(StepGeom_CartesianPoint)) || entity->IsKind(STANDARD_TYPE(StepGeom_Direction)))
                operators.emplace(model->IdentLabel(entity), entity);
        }
        changedRelations = true;
    }
    if ((!strips.empty() || !contexts.empty() || !operators.empty()) &&
        !restoreStepRecords(path, strips, contexts, operators)) return false;
    if (changedRelations) reader.WS()->ComputeGraph(true);
    if (tolerance > std::max(deviation, Precision::Confusion())) {
#if OCC_VERSION_HEX >= 0x070800
        model->InternalParameters.ReadPrecisionMode = decltype(model->InternalParameters)::ReadMode_Precision_User;
        model->InternalParameters.ReadPrecisionVal = Precision::Confusion();
#else
        Interface_Static::SetIVal("read.precision.mode", 1);
        Interface_Static::SetRVal("read.precision.val", Precision::Confusion());
#endif
    }
    // 单次转换独占一个进程。无产品定义且未构成装配时，从独立形状表示选取根节点。
    if (!hasProduct && hasGeometry && (!hasPlacement || !buildStandaloneAssembly(reader))) {
#if OCC_VERSION_HEX >= 0x070800
        model->InternalParameters.ReadProductMode = false;
#else
        Interface_Static::SetIVal("read.step.product.mode", 0);
#endif
    }
    return true;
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
