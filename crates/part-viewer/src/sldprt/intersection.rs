//////////////////////////////////////////////////////////////////////////
//Desc:  根据相邻支撑曲面恢复交线切向，校正法向变化急剧的共享边采样。

use cadmpeg_ir::{
    CadIr,
    eval::{
        admission::EvaluationAdmission, analytic_surface_parameters, model_surface_partials_by_id,
        nurbs_surface_parameter_near_point,
    },
    geometry::{
        CurveGeometry, SolvedCurveGeometry, SolvedSurfaceGeometry, Surface, SurfaceGeometry,
        nurbs::{NurbsCurve, NurbsPoles3},
    },
    index::{ModelIndex, StandardIndex},
    math::{Point2, Point3, Vector3},
};
use cadmpeg_tessellate::{CoedgeTrace, Options, Tessellator};
use std::collections::{HashMap, HashSet};

//////////////////////////////////////////////////////////////////////////
//Desc:  在共享边采样前校正超出预览弦高或法向转角的曲线，两个邻面始终使用同一条空间曲线。
//Params: [IN/OUT] ir 已确定有向边区间的零件，未能核实支撑关系时保留原边界
pub(super) fn restore(ir: &mut CadIr) {
    let options = Options::default();
    let g = &ir.geometry;
    let index = ModelIndex::new_model_only(ir);
    let mut candidates = HashMap::new();
    let mut used = HashSet::new();
    for edge in &g.edges {
        let Some(id) = edge.curve() else { continue };
        // 同一载体被多条拓扑边裁剪时，单个区间的邻面不能约束整条曲线。
        if !used.insert(id) {
            candidates.remove(id);
            continue;
        }
        let Some(range) = edge.param_range() else {
            continue;
        };
        let Some(curve) = index.curves(id.as_str(), StandardIndex) else {
            continue;
        };
        let Some(SolvedCurveGeometry::Nurbs(n)) = curve.geometry.solved() else {
            continue;
        };
        let tolerance = edge.tolerance.map(|v| v.magnitude().get()).unwrap_or(0.0);
        let knots = n.knots().as_slice();
        let linear = n.degree() == 1
            && tolerance > options.chord
            && range.get() == [knots[0], knots[knots.len() - 1]];
        let cubic = n.degree() == 3
            && matches!(curve.geometry, CurveGeometry::Solved(_))
            && matches!(n.pole_rows(), NurbsPoles3::Polynomial { .. });
        if !n.periodic() && (linear || cubic) {
            candidates.insert(id, (n, range.get(), tolerance, Vec::new()));
        }
    }
    if candidates.is_empty() {
        return;
    }
    for coedge in &g.coedges {
        if let Some(edge) = index.edges(coedge.edge.as_str(), StandardIndex)
            && let Some(id) = edge.curve()
            && let Some((_, _, _, sides)) = candidates.get_mut(id)
            && let Some(ring) = index.loops(coedge.owner_loop.as_str(), StandardIndex)
            && let Some(face) = index.faces(ring.face.as_str(), StandardIndex)
            && let Some(surface) = index.surfaces(face.surface.as_str(), StandardIndex)
        {
            sides.push((coedge, face, surface));
        }
    }
    // 只需要原边的参数轨迹。多圈螺纹的同一空间点附近有多个解，反投影必须从本圈出发。
    let mut builder = Tessellator::new(
        ir,
        Options {
            max_vertices: 0,
            ..options
        },
    );
    let mut traces = HashMap::new();
    let mut fixed = HashMap::new();
    for (id, (n, range, tolerance, sides)) in candidates {
        let [a, b] = sides.as_slice() else { continue };
        if a.2.id == b.2.id {
            continue;
        }
        for (_, face, _) in &sides {
            if !traces.contains_key(&face.id)
                && let Ok(mesh) = builder.face(&face.id)
            {
                traces.insert(&face.id, mesh.coedges);
            }
        }
        let paths: Vec<_> = sides
            .iter()
            .filter_map(|(co, face, surface)| {
                let trace = traces.get(&face.id)?.iter().find(|e| e.coedge == co.id)?;
                Some((*surface, trace))
            })
            .collect();
        let [first, second] = paths.as_slice() else {
            continue;
        };
        let curve = if n.degree() == 1 {
            interpolate(&index, [*first, *second], n, tolerance, options.chord)
        } else {
            redistribute(&index, [*first, *second], id, n, range, options)
        };
        if let Some(curve) = curve {
            fixed.insert(id.clone(), curve);
        }
    }
    if fixed.is_empty() {
        return;
    }
    // 原二维曲线对应旧的参数分段。由相同的空间点反求两侧参数，避免残留旧的修剪线。
    let edges: HashSet<_> = g
        .edges
        .iter()
        .filter(|e| e.curve().is_some_and(|id| fixed.contains_key(id)))
        .map(|e| e.id.clone())
        .collect();
    for coedge in &mut ir.geometry.coedges {
        if edges.contains(&coedge.edge) {
            coedge.pcurves.clear();
        }
    }
    for curve in &mut ir.geometry.curves {
        if let Some(n) = fixed.remove(&curve.id) {
            curve.geometry = CurveGeometry::Solved(SolvedCurveGeometry::Nurbs(n));
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  求交线采样点在指定支撑面上的投影和法向。
//Params: [IN] index 零件索引
//        [IN] surface 支撑面
//        [IN] trace 当前拓扑边在此面上的原始采样
//        [IN] point 待投影的毫米制空间点
//Result: 返回投影距离及单位法向，无法定位参数或法向退化时返回 None。
fn project(
    index: &ModelIndex,
    surface: &Surface,
    trace: &CoedgeTrace,
    point: Point3,
) -> Option<(f64, Vector3)> {
    let uv = match &surface.geometry {
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Nurbs(n)) => {
            let (_, &[u, v]) = trace
                .points
                .iter()
                .zip(&trace.uv)
                .min_by(|(a, _), (b, _)| a.distance(point).total_cmp(&b.distance(point)))?;
            nurbs_surface_parameter_near_point(
                EvaluationAdmission::Standard,
                n,
                point,
                Some(Point2::new(u, v)),
            )
            .ok()??
            .get()
        }
        geometry => analytic_surface_parameters(geometry, point)?.get(),
    };
    let d = model_surface_partials_by_id(
        EvaluationAdmission::Standard,
        index,
        &surface.id,
        uv.u,
        uv.v,
    )
    .ok()?
    .into_raw();
    Some((d.point.distance(point), d.du.cross(d.dv).unit()?))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  保留原始交点和参数，用两面法向的叉积给出分段三次曲线的端部切向。
//Params: [IN] index 曲面求值索引
//        [IN] sides 两个邻面及各自的有向参数轨迹
//        [IN] source 原始一次样条
//        [IN] tolerance 文件记录的边公差，单位毫米
//        [IN] chord 查看器的弦高上限，单位毫米
//Result: 仅在原弦确实超差且曲线通过两侧贴合检查时返回新曲线，其他情况返回 None。
fn interpolate(
    index: &ModelIndex,
    sides: [(&Surface, &CoedgeTrace); 2],
    source: &NurbsCurve,
    tolerance: f64,
    chord: f64,
) -> Option<NurbsCurve> {
    let points = source.control_points();
    let params = source.knots().as_slice();
    let mut tangents = Vec::new();
    for p in &points {
        let [a, b] = sides.map(|(s, t)| project(index, s, t, p.get()));
        let (da, na) = a?;
        let (db, nb) = b?;
        if da.max(db) > chord {
            return None;
        }
        tangents.push(na.cross(nb).unit()?);
    }
    let mut poles = vec![points.first()?.get()];
    let mut knots = vec![params[0]];
    let mut needed = false;
    for i in 1..points.len() {
        let p = points[i - 1].get();
        let q = points[i].get();
        let delta = q.vector_from(p);
        let a = tangents[i - 1].scale(tangents[i - 1].dot(delta).signum());
        let b = tangents[i].scale(tangents[i].dot(delta).signum());
        // 以局部圆弧的三次贝塞尔控制臂长逼近，转角趋零时为弦长的三分之一。
        let h =
            2.0 * delta.norm() / (3.0 * (1.0 + ((1.0 + a.dot(b).clamp(-1.0, 1.0)) * 0.5).sqrt()));
        let mid = p.translated(delta, 0.5);
        let curved = mid.translated(a - b, 0.375 * h);
        if mid.distance(curved) > tolerance || params[i] >= params[i + 1] {
            return None;
        }
        for (s, trace) in sides {
            if project(index, s, trace, curved)?.0 > chord {
                return None;
            }
            needed |= project(index, s, trace, mid)?.0 > chord;
        }
        poles.extend([p.translated(a, h), q.translated(b, -h), q]);
        knots.extend([params[i]; 3]);
    }
    if !needed {
        return None;
    }
    knots.extend([*params.last()?; 4]);
    NurbsCurve::new(3, knots, NurbsPoles3::Polynomial { points: poles }, false).ok()
}

//////////////////////////////////////////////////////////////////////////
//Desc:  对沿边法向变化过快的三次样条重新分配参数，让两个邻面的边界同步加密。
//Params: [IN] index 零件的几何索引
//        [IN] sides 原曲线两侧的支撑面与边界采样
//        [IN] id 原曲线标识
//        [IN] curve 非有理三次样条
//        [IN] range 有向边的递增参数区间
//        [IN] options 预览弦高与法向夹角上限
//Result: 保持各段空间轨迹的三次样条，原采样达标或不能验证时返回 None。
fn redistribute(
    index: &ModelIndex,
    sides: [(&Surface, &CoedgeTrace); 2],
    id: &cadmpeg_ir::ids::CurveId,
    curve: &NurbsCurve,
    [low, high]: [f64; 2],
    options: Options,
) -> Option<NurbsCurve> {
    let cosine = options.angle.cos();
    let mut needed = false;
    for (surface, trace) in sides {
        let mut previous = None;
        for &[u, v] in &trace.uv {
            let d = model_surface_partials_by_id(
                EvaluationAdmission::Standard,
                index,
                &surface.id,
                u,
                v,
            )
            .ok()?
            .into_raw();
            let normal = d.du.cross(d.dv).unit()?;
            if previous.is_some_and(|n| normal.dot(n) < cosine) {
                needed = true;
                break;
            }
            previous = Some(normal);
        }
    }
    if !needed {
        return None;
    }
    let point = |t| {
        cadmpeg_ir::eval::model_curve_point_by_id(EvaluationAdmission::Standard, index, id, t)
            .ok()
            .map(|p| p.get())
    };
    let normals = |t| {
        let p = point(t)?;
        let [a, b] = sides.map(|(s, trace)| project(index, s, trace, p));
        let (da, na) = a?;
        let (db, nb) = b?;
        (da.max(db) <= options.chord).then_some([na, nb])
    };
    // 原节点之间为单段三次多项式，分段不能跨过原节点。
    let mut params = vec![low];
    params.extend(
        curve
            .knots()
            .as_slice()
            .iter()
            .copied()
            .filter(|&t| t > low && t < high),
    );
    params.push(high);
    params.dedup();
    let mut start = normals(low)?;
    let mut k = 1;
    while k < params.len() {
        // 网格器每个非零节点区间分配两个等参种子，最多 256 个。
        if params.len() > 129 {
            return None;
        }
        let end = normals(params[k])?;
        if (0..2).any(|i| start[i].dot(end[i]) < cosine) {
            let mid = (params[k - 1] + params[k]) * 0.5;
            if mid <= params[k - 1] || mid >= params[k] {
                return None;
            }
            params.insert(k, mid);
        } else {
            start = end;
            k += 1;
        }
    }
    // 由端点及两个三等分点精确反求贝塞尔控制点。各段占相同的参数长度，
    // 使几何近直但法向急转的短段也有独立的采样区间。
    let mut knots = vec![low];
    let mut poles = vec![point(low)?];
    for (i, ab) in params.windows(2).enumerate() {
        let step = (ab[1] - ab[0]) / 3.0;
        let p = point(ab[0])?;
        let q = point(ab[1])?;
        let delta = q.vector_from(p);
        let a = point(ab[0] + step)?.vector_from(p).scale(27.) - delta;
        let b = point(ab[1] - step)?.vector_from(p).scale(27.) - delta.scale(8.);
        poles.extend([
            p.translated(a.scale(2.) - b, 1. / 18.),
            p.translated(b.scale(2.) - a, 1. / 18.),
            q,
        ]);
        knots.extend([low + (high - low) * i as f64 / (params.len() - 1) as f64; 3]);
    }
    knots.extend([high; 4]);
    NurbsCurve::new(3, knots, NurbsPoles3::Polynomial { points: poles }, false).ok()
}
