//////////////////////////////////////////////////////////////////////////
//Desc:  将 OCCT 网页接口无法直接传递的 STEP 几何表示整理为等价的内存输入。
import { OutlineTypes, StepOutline } from './stepoutline.js';
import { StepFile, StepRecords } from './stepinput.js';
import { RefineStepSurfaces } from './stepmesh.js';
import { IndexStepStyle } from './stepstyles.js';
import { Box3, Vector3 } from 'three';

const SolidRepresentations = new Set (['ADVANCED_BREP_SHAPE_REPRESENTATION', 'FACETED_BREP_SHAPE_REPRESENTATION']);
const GeometryTypes = new Set ([
    ...SolidRepresentations, 'MANIFOLD_SURFACE_SHAPE_REPRESENTATION', 'SHAPE_REPRESENTATION',
    'MECHANICAL_DESIGN_AND_DRAUGHTING_RELATIONSHIP', 'COMPLEX_TRIANGULATED_FACE', 'TRIANGULATED_FACE',
    'SHAPE_DEFINITION_REPRESENTATION', 'PRODUCT_DEFINITION_SHAPE', 'PRODUCT_DEFINITION',
    'NEXT_ASSEMBLY_USAGE_OCCURRENCE', 'CONTEXT_DEPENDENT_SHAPE_REPRESENTATION',
    'MAPPED_ITEM', 'REPRESENTATION_MAP',
    'FACE_SURFACE', 'POLY_LOOP', 'PLANE', 'ADVANCED_FACE', 'FACE_OUTER_BOUND', 'FACE_BOUND',
    'EDGE_LOOP', 'ORIENTED_EDGE', 'EDGE_CURVE', 'VERTEX_POINT', 'CONICAL_SURFACE', 'AXIS2_PLACEMENT_3D',
    'CARTESIAN_POINT', 'DIRECTION', 'LINE', 'VECTOR', 'SURFACE_CURVE', 'SEAM_CURVE', 'PCURVE',
    'CYLINDRICAL_SURFACE', 'CIRCLE', 'GEOMETRIC_SET', 'GEOMETRIC_CURVE_SET',
    'CARTESIAN_TRANSFORMATION_OPERATOR_2D', 'CARTESIAN_TRANSFORMATION_OPERATOR_3D',
    'B_SPLINE_CURVE_WITH_KNOTS', 'B_SPLINE_SURFACE_WITH_KNOTS', 'UNCERTAINTY_MEASURE_WITH_UNIT',
    'SURFACE_OF_LINEAR_EXTRUSION', 'DEFINITIONAL_REPRESENTATION'
]);

//////////////////////////////////////////////////////////////////////////
//Desc:  把各条三角带按自身长度展开，保留局部顶点编号、法向和几何关联。
//Params: [IN] value 复杂三角面实体内容
//Result: 普通三角面内容，含扇形或索引不完整时保留原记录
//Note:  OCCT 按首条带的长度读取后续带，会截掉较长带末端的三角形。
function ExpandStrips (value)
{
    const strips = /,\s*\(\s*(\([\d,\s]+\)(?:\s*,\s*\([\d,\s]+\))*)\s*\)\s*,\s*\(\s*\)\s*\)$/.exec (value);
    if (!strips) return value;
    const triangles = [];
    for (const match of strips[1].matchAll (/\(([^)]+)\)/g)) {
        const indices = match[1].split (',').map (Number);
        if (indices.length < 3 || indices.some (i => !Number.isSafeInteger (i) || i < 1)) return value;
        for (let i = 2; i < indices.length; ++i) {
            const a = indices[i - 2], b = indices[i - 1], c = indices[i];
            // 重复顶点仅用于转接条带，不产生有效面积，奇偶次序仍按原位置计算。
            if (a === b || b === c || a === c) continue;
            triangles.push (i % 2 ? `(${b},${a},${c})` : `(${a},${b},${c})`);
        }
    }
    if (!triangles.length) return value;
    return FillTriangulatedPnindex (value.slice ('COMPLEX_'.length, strips.index) + ',(' + triangles.join (',') + '))');
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为 AP242 离散三角面补全省略的恒等顶点索引表 pnindex。
//Params: [IN] value TRIANGULATED_FACE 实体内容
//Result: 补全 1..pnmax 后的实体内容；非空索引或非法数量时保持原记录
//Note:  ISO 10303-42 允许 pnindex 为空列表 () 表示按 1..pnmax 顺序引用坐标表，
//       但旧版 OCCT 将空列表误判为零顶点并跳过整个面。
function FillTriangulatedPnindex (value)
{
    const m = /^TRIANGULATED_FACE\s*\(\s*'(?:''|[^'])*'\s*,\s*#\d+\s*,\s*(\d+)\s*,/i.exec (value);
    if (!m) return value;
    const pnmax = Number (m[1]);
    if (!Number.isSafeInteger (pnmax) || pnmax < 3 || pnmax > 1000000) return value;
    // 定位紧跟在 geometric_link（$ 或 #id）之后的空 pnindex 列表 ()，其后是三角形索引列表 ((...))。
    const emptyPn = /(,\s*(?:\$|#\d+)\s*,\s*)\(\s*\)(\s*,\s*\(\s*\()/;
    if (!emptyPn.test (value)) return value;
    const indices = Array.from ({ length: pnmax }, (_, i) => i + 1).join (',');
    return value.replace (emptyPn, `$1(${indices})$2`);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  取得三维点或方向的原始坐标。
//Params: [IN] entity 点或方向记录
//Result: 有限三维坐标，缺失或维度不符时返回 null
function Coordinates (entity)
{
    const values = entity?.value.match (/\(([^()]+)\)\s*\)$/)?.[1].split (',').map (Number);
    return values?.length === 3 && values.every (Number.isFinite) ? new Vector3 (...values) : null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按外环的实际方向为不在所引平面上的多边形建立独立支承面。
//Params: [IN] face 平面多边形面
//        [IN] get 按引用读取实体
//        [IN] add 向内存副本追加几何记录并返回新编号
//Result: 修正后的面记录；原平面有效或无法确定平面时保持原面
function RepairFacet (face, get, add)
{
    const plane = get (face.refs.at (-1));
    const bound = get (face.refs[0]);
    const loop = get (bound?.refs[0]);
    if (plane?.type !== 'PLANE' || bound?.type !== 'FACE_OUTER_BOUND' || loop?.type !== 'POLY_LOOP') return face.value;
    const placement = get (plane.refs[0]);
    const origin = Coordinates (get (placement?.refs[0]));
    const axis = Coordinates (get (placement?.refs[1]))?.normalize ();
    const points = loop.refs.map (ref => Coordinates (get (ref)));
    if (!origin || !axis || points.length < 3 || points.some (p => !p)) return face.value;
    const onPlane = (o, n) => points.every (p => Math.abs (p.clone ().sub (o).dot (n)) <= 1e-7);
    if (onPlane (origin, axis)) return face.value;

    // 有些分面体的所有面共用同一个占位平面。用有向面积确定外环法向，不能修改共享平面。
    const normal = new Vector3 ();
    const edges = points.slice (1).map (p => p.clone ().sub (points[0]));
    for (let i = 1; i < edges.length; ++i) normal.add (new Vector3 ().crossVectors (edges[i - 1], edges[i]));
    if (!normal.lengthSq () || !edges[0].lengthSq () || !onPlane (points[0], normal.normalize ())) return face.value;
    if (/\.F\.\s*\)$/i.test (bound.value) !== /\.F\.\s*\)$/i.test (face.value)) normal.negate ();
    const z = add (DirectionRecord (normal));
    const x = add (DirectionRecord (edges[0].normalize ()));
    const frame = add (`AXIS2_PLACEMENT_3D('',${loop.refs[0]},${z},${x})`);
    const support = add (`PLANE('',${frame})`);
    return face.value.replace (/#\d+(?=\s*,\s*\.[TF]\.\s*\)$)/i, support);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  取得二维参数空间的点或方向坐标。
//Params: [IN] entity 参数点或方向记录
//Result: 二维坐标数组，缺失或维度不符时返回 null
function Coordinates2D (entity)
{
    const values = entity?.value.match (/\(([^()]+)\)\s*\)$/)?.[1].split (',').map (Number);
    return values?.length === 2 && values.every (Number.isFinite) ? values : null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 STEP 实数格式写出新三维点。
//Params: [IN] vector 三维坐标
//Result: 不含编号和分号的点记录
function PointRecord (vector)
{
    const values = vector.toArray ().map (v => v.toExponential (16).toUpperCase ());
    return `CARTESIAN_POINT('',(${values.join (',')}))`;
}

const NullFirstArg = /^(\w+\s*\(\s*'(?:''|[^'])*'\s*,\s*)\$(?:\s*\/\*[\s\S]*?\*\/)?(?=\s*,)/i;

//////////////////////////////////////////////////////////////////////////
//Desc:  从参数曲线与端点恢复缺失三维母线的曲面曲线。
//Params: [IN] id 曲面曲线编号
//        [IN] entry 曲面曲线实体
//        [IN] edgeByCurve 按几何曲线索引的边记录
//        [IN] get 按引用读取实体
//        [IN] add 向内存副本追加几何记录并返回新编号
//        [IN] tolerance 文件连接公差
//Result: 补全三维曲线后的记录，无法唯一确定时保持原记录
function RepairNullSurfaceCurve (id, entry, edgeByCurve, get, add, tolerance)
{
    if (!NullFirstArg.test (entry.value)) return entry.value;
    const edge = edgeByCurve.get (id);
    if (!edge) return entry.value;
    const firstPtRef = get (edge.refs[0])?.refs[0], lastPtRef = get (edge.refs[1])?.refs[0];
    const a = Coordinates (get (firstPtRef)), b = Coordinates (get (lastPtRef));
    if (!a || !b) return entry.value;
    const reversed = /\.F\.\s*\)$/i.test (edge.value);
    let hasLine = false;
    for (const pcRef of entry.refs) {
        const pc = get (pcRef);
        if (pc?.type !== 'PCURVE') continue;
        const surf = get (pc.refs[0]);
        const curve2d = get (get (pc.refs[1])?.refs[0]);
        if (curve2d?.type === 'LINE') {
            hasLine = true;
            continue;
        }
        if (surf?.type === 'PLANE' && curve2d?.type === 'B_SPLINE_CURVE_WITH_KNOTS') {
            const frame = get (surf.refs[0]);
            const origin = Coordinates (get (frame?.refs[0]));
            const z = Coordinates (get (frame?.refs[1]))?.normalize ();
            const x = Coordinates (get (frame?.refs[2]))?.normalize ();
            if (!origin || !z || !x) continue;
            const y = z.clone ().cross (x).normalize ();
            const lifted = [];
            for (const ptRef of curve2d.refs) {
                const uv = Coordinates2D (get (ptRef));
                if (!uv) {
                    lifted.length = 0;
                    break;
                }
                lifted.push (origin.clone ().addScaledVector (x, uv[0]).addScaledVector (y, uv[1]));
            }
            if (lifted.length < 2) continue;
            const start = reversed ? b : a, end = reversed ? a : b;
            const eps = Math.max (tolerance * 100, 1e-4);
            if (lifted[0].distanceTo (start) > eps || lifted.at (-1).distanceTo (end) > eps) continue;
            const refs3d = lifted.map (pt => add (PointRecord (pt)));
            const curve3d = add (curve2d.value.replace (/\([#\d,\s]+\)/, '(' + refs3d.join (',') + ')'));
            return entry.value.replace (NullFirstArg, '$1' + curve3d);
        }
    }
    if (!hasLine || a.distanceTo (b) <= tolerance) return entry.value;
    const dir = (reversed ? a.clone ().sub (b) : b.clone ().sub (a)).normalize ();
    const line = add ("LINE(''," + (reversed ? lastPtRef : firstPtRef) + ',' +
        add ("VECTOR(''," + add (DirectionRecord (dir)) + ',1.)') + ')');
    return entry.value.replace (NullFirstArg, '$1' + line);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从面上各边的参数曲线与三维顶点重建缺失母线的线性拉伸曲面。
//Params: [IN] id 线性拉伸曲面编号
//        [IN] entry 线性拉伸曲面实体
//        [IN] pcurvesBySurface 按曲面索引的 (edge, pcurve) 列表
//        [IN] get 按引用读取实体
//        [IN] add 向内存副本追加几何记录并返回新编号
//Result: 补全母线后的记录，非直线母线或样本不足时保持原记录
function RepairNullExtrusion (id, entry, pcurvesBySurface, get, add)
{
    if (!NullFirstArg.test (entry.value)) return entry.value;
    const vec = get (entry.refs[0]);
    if (vec?.type !== 'VECTOR') return entry.value;
    const dir = Coordinates (get (vec.refs[0]))?.normalize ();
    const mag = Number (vec.value.match (/,\s*([+-]?[\d.]+(?:[Ee][+-]?\d+)?)\s*\)$/)?.[1]);
    if (!dir || !Number.isFinite (mag) || mag === 0) return entry.value;
    const extrude = dir.multiplyScalar (mag);
    const links = pcurvesBySurface.get (id);
    if (!links?.length) return entry.value;
    const samples = [];
    let hasLineAlongU = false;
    for (const { edge, pcurve } of links) {
        const a = Coordinates (get (get (edge.refs[0])?.refs[0]));
        const b = Coordinates (get (get (edge.refs[1])?.refs[0]));
        const curve2d = get (get (pcurve.refs[1])?.refs[0]);
        if (!a || !b || !curve2d) continue;
        if (curve2d.type === 'LINE') {
            const p2 = Coordinates2D (get (curve2d.refs[0]));
            const d2 = Coordinates2D (get (get (curve2d.refs[1])?.refs[0]));
            if (!p2 || !d2) continue;
            const len = Math.hypot (d2[0], d2[1]);
            if (len === 0) continue;
            const ux = d2[0] / len, uy = d2[1] / len;
            if (Math.abs (uy) < 1e-9 && Math.abs (ux) > 0.9) {
                hasLineAlongU = true;
            } else if (Math.abs (ux) < 1e-9 && Math.abs (uy) > 0.9) {
                const proj = b.clone ().sub (a).dot (extrude);
                const start3d = proj * uy >= 0 ? a : b;
                samples.push ({ u: p2[0], point: start3d.clone ().addScaledVector (extrude, -p2[1]) });
            }
        } else if (curve2d.type === 'B_SPLINE_CURVE_WITH_KNOTS' && curve2d.refs.length >= 2) {
            const pts = curve2d.refs.map (ref => Coordinates2D (get (ref)));
            if (pts.some (pt => !pt)) continue;
            const u0 = pts[0][0];
            if (pts.every (pt => Math.abs (pt[0] - u0) <= 1e-6)) {
                const dv = pts.at (-1)[1] - pts[0][1];
                const proj = b.clone ().sub (a).dot (extrude);
                const start3d = proj * dv >= 0 ? a : b;
                samples.push ({ u: u0, point: start3d.clone ().addScaledVector (extrude, -pts[0][1]) });
            }
        }
    }
    if (!hasLineAlongU || samples.length < 2) return entry.value;
    const first = samples[0];
    const second = samples.find (s => Math.abs (s.u - first.u) > 1e-6);
    if (!second) return entry.value;
    const du = second.point.clone ().sub (first.point).divideScalar (second.u - first.u);
    const speed = du.length ();
    if (speed <= 1e-12) return entry.value;
    const origin = first.point.clone ().addScaledVector (du, -first.u);
    const line = add (`LINE('',${add (PointRecord (origin))},${add (`VECTOR('',${add (DirectionRecord (du.divideScalar (speed)))},${speed.toExponential (16).toUpperCase ()})`)})`);
    return entry.value.replace (NullFirstArg, '$1' + line);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 STEP 实数格式写出新坐标轴。
//Params: [IN] vector 三维方向
//Result: 不含编号和分号的方向记录
function DirectionRecord (vector)
{
    const values = vector.toArray ().map (v => v.toExponential (16).toUpperCase ());
    return `DIRECTION('',(${values.join (',')}))`;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用拓扑端点重建偏离边界的直线，避免内核投影端点后破坏相邻平面的闭环。
//Params: [IN] edge 引用直线的边
//        [IN] get 按引用读取实体
//        [IN] add 向内存副本追加几何记录并返回新编号
//        [IN] tolerance 文件长度单位下的连接公差
//Result: 修正后的边记录，端点不完整或直线在公差内时保持原值
function AlignStraightEdge (edge, get, add, tolerance)
{
    const [start, end, ref] = edge.refs;
    const [origin, vector] = get (ref).refs;
    const axis = Coordinates (get (get (vector)?.refs[0]));
    const point = Coordinates (get (origin));
    const first = get (start)?.refs[0], last = get (end)?.refs[0];
    const a = Coordinates (get (first)), b = Coordinates (get (last));
    if (!axis?.lengthSq () || !point || !a || !b || a.distanceTo (b) <= tolerance) return edge.value;
    axis.normalize ();
    if (point.clone ().sub (a).cross (axis).length () <= tolerance &&
        point.sub (b).cross (axis).length () <= tolerance) return edge.value;
    // 同一条支承直线可以被多条边共用，仅替换当前边的引用，并保留曲线方向标志。
    const reversed = /\.F\.\s*\)$/i.test (edge.value);
    const direction = add (DirectionRecord ((reversed ? a.sub (b) : b.sub (a)).normalize ()));
    const line = add ("LINE(''," + (reversed ? last : first) + ',' + add ("VECTOR(''," + direction + ',1.)') + ')');
    return edge.value.replace (/#\d+(?=\s*,\s*\.[TF]\.\s*\)$)/i, line);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将圆锥角度零点对齐到与参考方向相反的实际接缝，避免周期裁剪丢失半圈网格。
//Params: [IN] face 含直线接缝的锥面
//        [IN] get 按引用读取实体
//        [IN] add 向内存副本追加几何记录并返回新编号
//Result: 使用独立锥面的面记录，无反向接缝时返回原记录
//Note:  只处理由三维曲线定义的边界，不能改变已有参数曲线的坐标系。
function AlignCone (face, get, add)
{
    const cone = get (face.refs.at (-1));
    if (cone?.type !== 'CONICAL_SURFACE' || face.refs.length !== 2) return face.value;
    const loop = get (get (face.refs[0])?.refs[0]);
    if (loop?.type !== 'EDGE_LOOP') return face.value;
    const edges = loop.refs.map (ref => get (get (ref)?.refs[0]));
    const seen = new Set ();
    let seam = null;
    for (const edge of edges) {
        if (edge?.type !== 'EDGE_CURVE') return face.value;
        const curve = get (edge.refs[2]);
        if (curve?.type === 'SURFACE_CURVE' || curve?.type === 'SEAM_CURVE' || curve?.type === 'PCURVE') return face.value;
        if (seen.has (edge) && curve?.type === 'LINE') seam = edge;
        seen.add (edge);
    }
    if (!seam) return face.value;
    const frame = get (cone.refs[0]);
    const origin = Coordinates (get (frame?.refs[0]));
    const z = Coordinates (get (frame?.refs[1]))?.normalize ();
    const x = Coordinates (get (frame?.refs[2]))?.normalize ();
    const point = Coordinates (get (get (seam.refs[0])?.refs[0]));
    if (!origin || !z || !x || !point) return face.value;
    const radial = point.sub (origin);
    radial.addScaledVector (z, -radial.dot (z)).normalize ();
    if (radial.dot (x) > -1 + 1e-10) return face.value;
    const direction = add (DirectionRecord (x.negate ()));
    const placement = add (`AXIS2_PLACEMENT_3D('',${frame.refs[0]},${frame.refs[1]},${direction})`);
    const support = add (cone.value.replace (/^\w+\s*\(\s*'(?:''|[^'])*'\s*,\s*#\d+/i, "CONICAL_SURFACE(''," + placement));
    return face.value.replace (/#\d+(?=\s*,\s*\.[TF]\.\s*\)$)/i, support);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  根据参数曲线所属平面和邻面共边方向恢复缺失的面边界。
//Params: [IN] face 缺少唯一边界的平面
//        [IN] entities 原件几何索引
//        [IN] add 向内存副本追加边界并返回编号
//Result: 恢复后的面记录，无法唯一确定时保留原记录
function RestoreBound (face, entities, add)
{
    const get = ref => entities.get (ref);
    const forward = entry => /\.T\.\s*\)$/i.test (entry.value);
    const used = new Set ();
    const adjacent = new Map ();
    for (const bound of entities.values ()) {
        if (bound.type !== 'FACE_BOUND' && bound.type !== 'FACE_OUTER_BOUND') continue;
        used.add (bound.refs[0]);
        const loop = get (bound.refs[0]);
        if (loop?.type !== 'EDGE_LOOP') continue;
        for (const ref of loop.refs) {
            const edge = get (ref);
            if (edge?.type !== 'ORIENTED_EDGE') continue;
            const id = edge.refs[0];
            adjacent.set (id, adjacent.has (id) ? null : forward (edge) === forward (bound));
        }
    }
    let candidate = null;
    for (const [id, loop] of entities) {
        if (loop.type !== 'EDGE_LOOP' || used.has (id) || loop.refs.length < 3) continue;
        let orientation;
        const matches = loop.refs.every (ref => {
            const edge = get (ref);
            const other = adjacent.get (edge?.refs[0]);
            const curve = get (get (edge?.refs[0])?.refs[2]);
            if (other == null || curve?.type !== 'SURFACE_CURVE' || !curve.refs.some (p =>
                get (p)?.type === 'PCURVE' && get (p).refs[0] === face.refs[1])) return false;
            // 同一实体的相邻面必须沿相反方向使用公共边。
            const sense = forward (edge) !== other;
            orientation ??= sense;
            return orientation === sense;
        });
        if (!matches) continue;
        if (candidate) return face.value;
        candidate = "FACE_BOUND(''," + id + (orientation ? ',.T.)' : ',.F.)');
    }
    return candidate ? face.value.replace (/#\d+(?=\s*\)\s*,\s*#)/, add (candidate)) : face.value;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  检查独立圆柱片的圆弧端点是否偏离圆弧所在平面。
//Params: [IN] face 圆柱片
//        [IN] get 按引用读取实体
//        [IN] tolerance 文件声明的连接公差
//Result: 圆弧与拓扑端点的轴向间距超过公差时返回 true
function HasOffsetArc (face, get, tolerance)
{
    const loop = get (get (face.refs[0])?.refs[0]);
    if (loop?.type !== 'EDGE_LOOP' || !tolerance) return false;
    for (const ref of loop.refs) {
        const edge = get (get (ref)?.refs[0]);
        const circle = get (edge?.refs[2]);
        if (circle?.type !== 'CIRCLE') continue;
        const frame = get (circle.refs[0]);
        const center = Coordinates (get (frame?.refs[0]));
        const axis = Coordinates (get (frame?.refs[1]))?.normalize ();
        if (!center || !axis) continue;
        for (const vertex of edge.refs.slice (0, 2)) {
            const point = Coordinates (get (get (vertex)?.refs[0]));
            if (point && Math.abs (point.sub (center).dot (axis)) > tolerance) return true;
        }
    }
    return false;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  计算样条曲面修剪边的最短弦长或共端点修剪带相对弦线的偏离上界。
//Params: [IN] face 待检查的曲面记录
//        [IN] get 按引用读取实体
//        [IN/OUT] limits 按原件单位记录可能被连接公差吞没的最小尺寸
function CheckSplineTrim (face, get, limits)
{
    if (face.refs.length !== 2 || get (face.refs[1])?.type !== 'B_SPLINE_SURFACE_WITH_KNOTS') return;
    const loop = get (get (face.refs[0])?.refs[0]);
    if (loop?.type !== 'EDGE_LOOP') return;
    if (loop.refs.length > 2) {
        for (const ref of loop.refs) {
            const edge = get (get (ref)?.refs[0]);
            if (get (edge?.refs[2])?.type !== 'B_SPLINE_CURVE_WITH_KNOTS') continue;
            const start = Coordinates (get (get (edge.refs[0])?.refs[0]));
            const end = Coordinates (get (get (edge.refs[1])?.refs[0]));
            if (start && end && !start.equals (end)) limits.chord = Math.min (limits.chord, start.distanceTo (end));
        }
        return;
    }
    const [first, second] = loop.refs.map (get);
    if (first?.type !== 'ORIENTED_EDGE' || second?.type !== 'ORIENTED_EDGE') return;
    // 底层曲线可以反向存储，按环中的实际行进方向核对首尾。
    const reverse = /\.T\.\s*\)$/i.test (first.value) === /\.T\.\s*\)$/i.test (second.value);
    const a = get (first.refs[0]), b = get (second.refs[0]);
    if (a?.type !== 'EDGE_CURVE' || b?.type !== 'EDGE_CURVE' || a === b ||
        a.refs[0] !== b.refs[reverse ? 1 : 0] || a.refs[1] !== b.refs[reverse ? 0 : 1]) return;
    const origin = Coordinates (get (get (a.refs[0])?.refs[0]));
    const end = Coordinates (get (get (a.refs[1])?.refs[0]));
    if (!origin || !end || origin.equals (end)) return;
    const direction = end.sub (origin).normalize ();
    let deviation = 0;
    for (const edge of [a, b]) {
        const curve = get (edge.refs[2]);
        if (curve?.type !== 'B_SPLINE_CURVE_WITH_KNOTS' || !curve.refs.length) return;
        for (const ref of curve.refs) {
            const point = Coordinates (get (ref));
            if (!point) return;
            deviation = Math.max (deviation, point.sub (origin).cross (direction).length ());
        }
    }
    limits.strip = Math.min (limits.strip, deviation);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为独立形状补充产品入口，并在交给 OCCT 前规范化几何引用。
//Params: [IN] source STEP 文件句柄，[IN/OUT] params 按裁剪范围调整的网格参数
//Result: 共用一次原件读取生成的内核输入与装配样式索引。
export function PrepareStepGeometry (source, params = null, aliases = null, onOutline = null)
{
    const records = [], surfaces = [];
    let checkStrips = false, end = -1;
    const entities = new Map ();
    const placements = [];
    let lastId = 0;
    let hasProduct = false;
    for (const entry of StepRecords (source)) {
        // 只改写会话已解析的外部文档引用。零件在虚拟目录中使用唯一短名，避免不同目录同名冲突。
        if (aliases?.size && /\b(?:DOCUMENT_FILE|EXTERNAL_SOURCE|DOCUMENT_WITH_CLASS|APPLIED_EXTERNAL_IDENTIFICATION_ASSIGNMENT)\s*\(/i.test (entry.value)) {
            entry.value = entry.value.replace (/'((?:''|[^'])*)'/g, (original, raw) => {
                const path = raw.replaceAll ("''", "'").replace (/\\X2\\((?:[\da-f]{4})+)\\X0\\/gi,
                    (_, hex) => hex.replace (/.{4}/g, code => String.fromCharCode (parseInt (code, 16))));
                const alias = aliases.get (path) ?? aliases.get (new TextDecoder ().decode (Uint8Array.from (path, c => c.charCodeAt (0))));
                return alias ? "'" + alias + "'" : original;
            });
        }
        const {id, value} = entry;
        records.push (entry);
        if (!id) {
            if (/\bENDSEC$/i.test (value)) end = records.length - 1;
            continue;
        }
        lastId = Math.max (lastId, Number (id.slice (1)));
        const type = /^\w+/.exec (value)?.[0].toUpperCase ();
        if (!type && /\bRATIONAL_B_SPLINE_SURFACE\s*\(/i.test (value)) surfaces.push (entry);
        if (params && !checkStrips && (type === 'B_SPLINE_SURFACE_WITH_KNOTS' ||
            (!type && /\bB_SPLINE_SURFACE_WITH_KNOTS\s*\(/i.test (value)))) checkStrips = true;
        if (!type && /\bREPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION\s*\(/i.test (value) &&
            /\bSHAPE_REPRESENTATION_RELATIONSHIP\s*\(/i.test (value)) {
            const refs = value.replace (/'(?:''|[^'])*'/g, '').match (/#\d+/g);
            if (refs?.length === 3) placements.push ({ relation: id, child: refs[0], parent: refs[1], transform: refs[2] });
        }
        if (type === 'SHAPE_DEFINITION_REPRESENTATION') hasProduct = true;
        if (!GeometryTypes.has (type) && !(onOutline && OutlineTypes.has (type))) continue;
        const refs = value.includes ('#') ? value.replace (/'(?:''|[^'])*'/g, '').match (/#\d+/g) || [] : [];
        entities.set (id, { type, value, refs, record: entry });
    }

    const get = ref => entities.get (ref);
    const preview = onOutline && StepOutline (entities, placements, Coordinates);
    if (preview) {
        // 同一面上的多个边界参与联合剖分。把各面分开统计，独立零件的孔不会相互放大预算。
        let boundaryPairs = 0;
        for (const {type, refs} of entities.values ()) {
            if (type !== 'ADVANCED_FACE' && type !== 'FACE_SURFACE' && type !== 'FACE') continue;
            const count = refs.length - (type === 'FACE' ? 0 : 1);
            if (count > 1) boundaryPairs += count * (count - 1) / 2;
        }
        // 修正后的记录可供低内存时提取局部面，进入整模解析前随预览释放。
        if (preview.faces.length) preview.records = records;
        onOutline (preview.lines, boundaryPairs, preview);
    }
    const limits = { strip: Infinity, chord: Infinity };
    let tolerance = 1e-7;
    if (params) {
        const vertices = new Box3 (), poles = new Box3 ();
        let faceCount = 0, cylinder = null;
        for (const entry of entities.values ()) {
            if (entry.type === 'ADVANCED_FACE') {
                ++faceCount;
                if (get (entry.refs[1])?.type === 'CYLINDRICAL_SURFACE') cylinder = entry;
                if (checkStrips) CheckSplineTrim (entry, get, limits);
            } else if (entry.type === 'UNCERTAINTY_MEASURE_WITH_UNIT') {
                const measure = /\bLENGTH_MEASURE\s*\(\s*([+\d.E-]+)/i.exec (entry.value);
                if (measure) tolerance = Math.max (tolerance, Number (measure[1]));
            } else if (checkStrips && entry.type === 'VERTEX_POINT') {
                const point = Coordinates (get (entry.refs[0]));
                if (point) vertices.expandByPoint (point);
            } else if (entry.type === 'B_SPLINE_SURFACE_WITH_KNOTS' &&
                /^\w+\s*\(\s*'(?:''|[^'])*'\s*,\s*(?:1\s*,|\d+\s*,\s*1\s*,)/.test (entry.value)) {
                for (const ref of entry.refs) {
                    const point = Coordinates (get (ref));
                    if (point) poles.expandByPoint (point);
                }
            }
        }
        // 直纹支承面可远超裁剪范围。OCCT 用控制网包围盒计算弦高，按拓扑顶点跨度抵消数量级偏差。
        const span = vertices.getSize (new Vector3 ()).manhattanLength ();
        const support = poles.getSize (new Vector3 ()).manhattanLength ();
        if (span > 0 && support > 100 * span && params.linearDeflectionType === 'bounding_box_ratio') {
            params.linearDeflection *= span / support;
        }
        // 偏离圆平面的端点与圆弧之间存在跳变。单片模型沿用 OCCT 默认转角，避免加密到跳变处形成尖条。
        if (faceCount === 1 && cylinder && HasOffsetArc (cylinder, get, tolerance)) {
            params.angularDeflection = 0.5;
        }
    }
    let edgeByCurve = null, pcurvesBySurface = null;
    for (const entry of entities.values ()) {
        if ((entry.type === 'SURFACE_CURVE' || entry.type === 'SURFACE_OF_LINEAR_EXTRUSION') &&
            NullFirstArg.test (entry.value)) {
            edgeByCurve = new Map ();
            pcurvesBySurface = new Map ();
            for (const edge of entities.values ()) {
                if (edge.type !== 'EDGE_CURVE' || !edge.refs[2]) continue;
                edgeByCurve.set (edge.refs[2], edge);
                const curve = get (edge.refs[2]);
                if (curve?.type !== 'SURFACE_CURVE') continue;
                for (const ref of curve.refs) {
                    const pc = get (ref);
                    if (pc?.type !== 'PCURVE' || !pc.refs[0]) continue;
                    if (!pcurvesBySurface.has (pc.refs[0])) pcurvesBySurface.set (pc.refs[0], []);
                    pcurvesBySurface.get (pc.refs[0]).push ({ edge, pcurve: pc });
                }
            }
            break;
        }
    }
    const added = [];
    const definitions = new Map ();
    const add = value => {
        const id = '#' + (++lastId);
        added.push ({id, value});
        return id;
    };
    RefineStepSurfaces (surfaces, get, add);
    for (const [id, entry] of entities) {
        const { type, refs, value } = entry;
        let replacement = value;
        if (!hasProduct && (SolidRepresentations.has (type) || type === 'MANIFOLD_SURFACE_SHAPE_REPRESENTATION')) {
            // STEPCAF 只从产品定义传递形状。每个独立表示沿用自己的单位和几何上下文。
            const app = add ("APPLICATION_CONTEXT('')");
            const context = add (`PRODUCT_CONTEXT('',${app},'mechanical')`);
            const product = add (`PRODUCT('${id.slice (1)}','','',(${context}))`);
            const formation = add (`PRODUCT_DEFINITION_FORMATION('','',${product})`);
            const design = add (`PRODUCT_DEFINITION_CONTEXT('',${app},'design')`);
            const definition = add (`PRODUCT_DEFINITION('design','',${formation},${design})`);
            definitions.set (id, definition);
            const shape = add (`PRODUCT_DEFINITION_SHAPE('','',${definition})`);
            add (`SHAPE_DEFINITION_REPRESENTATION(${shape},${id})`);
        } else if (type === 'SHAPE_REPRESENTATION') {
            // 独立辅助直线的两端在 OCCT 中可达 ±2e100，会把全模弦高放大到无法离散圆孔。
            // 网页接口只输出面网格。仅从表示中的辅助集合排除无限直线，不动实体边的曲线引用。
            const items = [];
            for (const ref of refs.slice (0, -1)) {
                const set = get (ref);
                if (set?.type === 'GEOMETRIC_SET' || set?.type === 'GEOMETRIC_CURVE_SET') {
                    const bounded = set.refs.filter (item => get (item)?.type !== 'LINE');
                    if (bounded.length !== set.refs.length) {
                        if (bounded.length) items.push (add (set.type + "('',(" + bounded.join (',') + '))'));
                        continue;
                    }
                }
                items.push (ref);
            }
            if (items.length && (items.length !== refs.length - 1 || items.some ((item, i) => item !== refs[i]))) {
                replacement = value.replace (/\([#\d,\s]+\)(?=\s*,\s*#\d+\s*\)$)/, '(' + items.join (',') + ')');
            }
        } else if (type.startsWith ('CARTESIAN_TRANSFORMATION_OPERATOR_') &&
            value.replace (/'(?:''|[^'])*'/g, '').split (',').length === (type.endsWith ('3D') ? 6 : 5)) {
            // 紧凑写法省略两个继承字段。只插入空字段，保留名称字节、方向、原点与缩放。
            replacement = value.replace ('(', "('','',");
        } else if (type === 'UNCERTAINTY_MEASURE_WITH_UNIT') {
            // 短边端点和窄带双边都可能被连接公差吸附。仅窄带需要同时约束网格弦高。
            const measure = /\bLENGTH_MEASURE\s*\(\s*([+\d.E-]+)/i.exec (value);
            if (measure && Number (measure[1]) > Math.max (Math.min (limits.chord, limits.strip), 1e-7)) {
                replacement = value.replace (measure[0], 'LENGTH_MEASURE(1.E-7');
                if (Number (measure[1]) > limits.strip) params.linearDeflection = Math.min (params.linearDeflection, 0.00005);
            }
        } else if (type === 'MECHANICAL_DESIGN_AND_DRAUGHTING_RELATIONSHIP' &&
            get (refs[0])?.type === 'SHAPE_REPRESENTATION' && SolidRepresentations.has (get (refs[1])?.type)) {
            replacement = value.replace (/^\w+/, 'SHAPE_REPRESENTATION_RELATIONSHIP');
        } else if (type === 'COMPLEX_TRIANGULATED_FACE') {
            replacement = ExpandStrips (value);
        } else if (type === 'TRIANGULATED_FACE') {
            replacement = FillTriangulatedPnindex (value);
        } else if (type === 'SURFACE_CURVE' && edgeByCurve) {
            replacement = RepairNullSurfaceCurve (id, entry, edgeByCurve, get, add, tolerance);
        } else if (type === 'SURFACE_OF_LINEAR_EXTRUSION' && pcurvesBySurface) {
            replacement = RepairNullExtrusion (id, entry, pcurvesBySurface, get, add);
        } else if (type === 'EDGE_CURVE' && get (refs[2])?.type === 'LINE') {
            replacement = AlignStraightEdge (entry, get, add, tolerance);
        } else if (type === 'FACE_SURFACE') {
            replacement = RepairFacet (entry, get, add);
        } else if (type === 'ADVANCED_FACE') {
            replacement = refs.length === 2 && !get (refs[0]) && get (refs[1])?.type === 'PLANE'
                ? RestoreBound (entry, entities, add) : AlignCone (entry, get, add);
        }
        if (replacement !== value) entry.record.value = replacement;
    }
    // 只有形状表示的文件也可能包含装配。补齐实例关系后，OCCT 才会按各自的单位
    // 读取两端坐标系并应用原有变换，不能把子件和父件都作为原点处的独立根。
    for (const { relation, child, parent } of placements) {
        if (child === parent || !definitions.has (child) || !definitions.has (parent)) continue;
        const usage = add (`NEXT_ASSEMBLY_USAGE_OCCURRENCE('${relation.slice (1)}','','',${definitions.get (parent)},${definitions.get (child)},$)`);
        const shape = add (`PRODUCT_DEFINITION_SHAPE('','',${usage})`);
        add (`CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(${relation},${shape})`);
    }
    // 部分 AP203/Creo 装配用 SHAPE_DEFINITION_REPRESENTATION(PDS(NAUO), SR(MAPPED_ITEM)) 表达子件位姿，
    // 缺少 CONTEXT_DEPENDENT_SHAPE_REPRESENTATION 时 OCCT 会丢弃整棵装配树。
    const cdsrPds = new Set ();
    const pdToSr = new Map ();
    const pdToCtx = new Map ();
    const mappedNauos = [];
    for (const entry of entities.values ()) {
        if (entry.type === 'CONTEXT_DEPENDENT_SHAPE_REPRESENTATION' && entry.refs[1]) {
            cdsrPds.add (entry.refs[1]);
        }
    }
    for (const entry of entities.values ()) {
        if (entry.type !== 'SHAPE_DEFINITION_REPRESENTATION' || entry.refs.length < 2) continue;
        const [pdsId, srId] = entry.refs;
        const pds = get (pdsId);
        const targetId = pds?.type === 'PRODUCT_DEFINITION_SHAPE' ? pds.refs[0] : null;
        const target = get (targetId);
        if (target?.type === 'PRODUCT_DEFINITION') {
            pdToSr.set (targetId, srId);
            const sr = get (srId);
            if (sr?.refs?.length) pdToCtx.set (targetId, sr.refs.at (-1));
        } else if (target?.type === 'NEXT_ASSEMBLY_USAGE_OCCURRENCE' && !cdsrPds.has (pdsId)) {
            mappedNauos.push ({ pdsId, nauo: target, srId });
        }
    }
    if (mappedNauos.length) {
        const fallbackCtx = [...pdToCtx.values ()][0];
        for (const { pdsId, nauo, srId } of mappedNauos) {
            const parentPd = nauo.refs[0];
            const sr = get (srId);
            const mi = get (sr?.refs[0]);
            if (mi?.type !== 'MAPPED_ITEM') continue;
            const rmap = get (mi.refs[0]);
            if (rmap?.type !== 'REPRESENTATION_MAP' || !rmap.refs[0] || !rmap.refs[1] || !mi.refs[1]) continue;
            const origAxis = rmap.refs[0], childRep = rmap.refs[1], targetAxis = mi.refs[1];
            let parentRep = pdToSr.get (parentPd);
            if (!parentRep) {
                const ctx = sr.refs.at (-1) || fallbackCtx;
                if (!ctx) continue;
                parentRep = add (`SHAPE_REPRESENTATION('',(${targetAxis}),${ctx})`);
                const parentPds = add (`PRODUCT_DEFINITION_SHAPE('','',${parentPd})`);
                add (`SHAPE_DEFINITION_REPRESENTATION(${parentPds},${parentRep})`);
                pdToSr.set (parentPd, parentRep);
            }
            const idt = add (`ITEM_DEFINED_TRANSFORMATION('','',${origAxis},${targetAxis})`);
            const rel = add (`(REPRESENTATION_RELATIONSHIP('','',${childRep},${parentRep})REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(${idt})SHAPE_REPRESENTATION_RELATIONSHIP())`);
            add (`CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(${rel},${pdsId})`);
        }
    }
    if (added.length) {
        if (end < 0) throw Error ('STEP 数据段缺少结束标记');
        // 细分螺纹可能生成大量控制点，避免把它们展开为函数实参。
        const trailer = records.splice (end);
        for (const entry of added) records.push (entry);
        for (const entry of trailer) records.push (entry);
    }
    // 几何修正结束，OCCT 只需要记录，释放临时拓扑关系。
    entities.clear ();
    const styles = new Map ();
    const file = StepFile (records, entry => IndexStepStyle (styles, entry));
    return { file, styles };
}
