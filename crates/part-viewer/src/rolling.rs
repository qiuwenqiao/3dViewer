//! 缺少曲面控制网或接触线的定半径圆角。仅在预览中使用，保留原始 ASM 记录。
use cadmpeg_ir::{
    CadIr,
    eval::{
        admission::EvaluationAdmission::Standard, analytic_surface_parameters,
        decode::nurbs_curve_point_at, model_surface_point_by_id,
    },
    geometry::{
        Curve, CurveGeometry, SolvedCurveGeometry, SolvedSurfaceGeometry as S, Surface,
        SurfaceGeometry,
        nurbs::{NurbsCurve, NurbsPoleGrid, NurbsPoles3, NurbsSurface, NurbsSurfaceAxis},
    },
    ids::{CurveId, EdgeId},
    index::{ModelIndex, StandardIndex},
    math::Point3,
    topology::{Coedge, Edge, EdgeCarrier, Face, LoopBoundary, Sense},
};
use std::collections::HashMap;
type Spine = (NurbsCurve, f64);

// 毫米。限制原生球心缓存的接触残差和预览曲面自身的插值误差。
const FIT: f64 = 0.001;
const CONTACT: f64 = 0.002;

// 两条接触线交于一点的圆角。保持三条共边的原始采样，尖点只生成一个顶点扇。
// 不让网格器沿已收缩为一点的第四条参数边反复细分。
pub(super) fn tip(
    idx: &ModelIndex,
    f: &Face,
    builder: &mut cadmpeg_tessellate::Tessellator,
    opts: cadmpeg_tessellate::Options,
) -> Option<cadmpeg_tessellate::FaceMesh> {
    let SurfaceGeometry::Solved(S::Nurbs(s)) =
        &idx.surfaces(f.surface.as_str(), StandardIndex)?.geometry
    else {
        return None;
    };
    let lp = idx.loops(f.loops.stated().next()?.as_str(), StandardIndex)?;
    let LoopBoundary::Ring(ring) = &lp.boundary else {
        return None;
    };
    if ring.coedges().len() != 3
        || !ring.coedges().iter().any(|k| {
            idx.coedges(k.as_str(), StandardIndex)
                .and_then(|c| idx.edges(c.edge.as_str(), StandardIndex))
                .and_then(|e| e.curve())
                .is_some_and(|id| id.as_str().starts_with("inventor:preview:rail#"))
        })
    {
        return None;
    }
    let saved = builder.options();
    builder.set_options(cadmpeg_tessellate::Options {
        max_vertices: 0,
        ..saved
    });
    let m = builder.face(&f.id);
    builder.set_options(saved);
    let mut m = m.ok()?;
    if m.coedges.len() != 3
        || m.coedges
            .iter()
            .any(|a| a.uv.len() < 2 || a.uv.len() != a.points.len())
    {
        return None;
    }
    let mut traces = m.coedges.clone();
    let cap = traces
        .iter()
        .position(|a| (a.uv.first().unwrap()[1] - a.uv.last().unwrap()[1]).abs() > 0.9)?;
    let mut edge = traces.remove(cap);
    if edge.uv[0][1] > 0.5 {
        edge.uv.reverse();
        edge.points.reverse();
    }
    if traces[0].uv[0][1] > 0.5 {
        traces.reverse()
    }
    for a in &mut traces {
        if a.uv[0][0] > 0.5 {
            a.uv.reverse();
            a.points.reverse()
        }
    }
    let n = traces[0].points.len() - 1;
    let k = edge.points.len() - 1;
    if traces[1].points.len() != n + 1 || (n + 1).checked_mul(k + 1)? > opts.max_vertices {
        return None;
    }
    let pole = if edge.uv[0][0] > 0.5 { 0 } else { n };
    if traces[0].points[pole].distance(traces[1].points[pole]) > 1e-8 {
        return None;
    }
    let reverse = s.normal_reversed() ^ (f.sense == Sense::Reversed);
    m.positions.clear();
    m.normals.clear();
    m.triangles.clear();
    let eval = |u, v| {
        cadmpeg_ir::eval::model_surface_partials_by_id(Standard, idx, &f.surface, u, v)
            .ok()
            .map(|p| p.into_raw())
    };
    let mut dev = m.deviation;
    for i in 0..=n {
        let u = i as f64 / n as f64;
        for j in 0..=k {
            let v = edge.uv[j][1];
            let t = eval(u, v)?;
            let p = if i == pole {
                traces[0].points[pole]
            } else if i == 0 || i == n {
                edge.points[j]
            } else if j == 0 {
                traces[0].points[i]
            } else if j == k {
                traces[1].points[i]
            } else {
                t.point
            };
            dev = dev.max(t.point.distance(p));
            let q = if i == pole {
                eval(u + (0.5 - u) * 1e-5, 0.5)?
            } else {
                t
            };
            let normal = q.du.cross(q.dv).unit()?;
            let a = m.positions.len();
            m.positions.push(p);
            m.normals
                .push(if reverse { normal.scale(-1.) } else { normal });
            if i > 0 && j > 0 {
                let b = a - k - 1;
                for mut tri in [[b - 1, a - 1, a], [b - 1, a, b]] {
                    if reverse {
                        tri.swap(1, 2)
                    }
                    let [x, y, z] = tri.map(|s| m.positions[s]);
                    if x == y || y == z || z == x {
                        continue;
                    }
                    let [u, v, w] = tri.map(|s| m.normals[s]);
                    if y.vector_from(x).cross(z.vector_from(x)).dot(u + v + w) <= 0.
                        || u.dot(v).min(v.dot(w)).min(w.dot(u)) < opts.angle.cos()
                    {
                        return None;
                    }
                    // 沿用网格器的三边中点、重心检查。尖端的多个参数共用一个三维位置。
                    for samples in [&tri[..2], &tri[1..], &[tri[2], tri[0]][..], &tri[..]] {
                        let weight = 1. / samples.len() as f64;
                        let uv = samples.iter().fold([0., 0.], |[u, v], &id| {
                            [
                                u + weight * (id / (k + 1)) as f64 / n as f64,
                                v + weight * edge.uv[id % (k + 1)][1],
                            ]
                        });
                        let point = eval(uv[0], uv[1])?.point;
                        let error = samples
                            .iter()
                            .map(|&id| m.positions[id].vector_from(point))
                            .reduce(|a, b| a + b)?
                            .norm()
                            * weight;
                        dev = dev.max(error);
                    }
                    m.triangles.push(tri);
                }
            }
        }
    }
    if dev + FIT > opts.chord || !crate::sphere::matches_trim(&m) {
        return None;
    }
    m.deviation = dev;
    m.refinement_exhausted = false;
    Some(m)
}

fn adjacent<'a>(idx: &ModelIndex<'a>, co: &Coedge) -> Option<&'a Face> {
    let mate = idx.coedges(co.radial_next.as_str(), StandardIndex)?;
    let lp = idx.loops(mate.owner_loop.as_str(), StandardIndex)?;
    idx.faces(lp.face.as_str(), StandardIndex)
}

fn support<'a>(idx: &ModelIndex<'a>, co: &Coedge) -> Option<&'a Surface> {
    idx.surfaces(adjacent(idx, co)?.surface.as_str(), StandardIndex)
}

// 先粗定位，再在相邻区间内缩小球心到点的距离。调用方另验球半径和拓扑端点。
fn nearest(g: &NurbsCurve, p: Point3) -> Option<(f64, Point3)> {
    let knots = g.knots().as_slice();
    let (lo, hi) = (knots[0], *knots.last()?);
    let point = |t: f64| {
        nurbs_curve_point_at(Standard, g, t.clamp(lo, hi))
            .ok()
            .map(|v| v.get())
    };
    let mut d = f64::INFINITY;
    let mut j = 0;
    for k in 0..=32 {
        let dist = point(lo + (hi - lo) * k as f64 / 32.)?.distance(p);
        if dist < d {
            d = dist;
            j = k;
        }
    }
    let step = (hi - lo) / 32.;
    let mut a = (lo + (j as f64 - 1.) * step).max(lo);
    let mut b = (lo + (j as f64 + 1.) * step).min(hi);
    for _ in 0..36 {
        let u = (2. * a + b) / 3.;
        let v = (a + 2. * b) / 3.;
        if point(u)?.distance(p) < point(v)?.distance(p) {
            b = v
        } else {
            a = u
        }
    }
    let t = (a + b) / 2.;
    Some((t, point(t)?))
}

// 内切和外切都沿球心连线接触。内切时若支撑球较大，接触点在反向延长线上。
fn rolling_foot(g: &NurbsCurve, radius: f64, p: Point3, r: f64) -> Option<Point3> {
    let (_, q) = nearest(g, p)?;
    let d = p.distance(q);
    let n = q.vector_from(p).unit()?;
    let contact = p.translated(n, if radius > r && d < radius { -r } else { r });
    ((contact.distance(q) - radius).abs() <= CONTACT).then_some(contact)
}

fn foot(
    idx: &ModelIndex,
    s: &Surface,
    p: Point3,
    r: f64,
    spines: &HashMap<usize, Spine>,
) -> Option<Point3> {
    if let SurfaceGeometry::Solved(S::Unknown { record: Some(id) }) = &s.geometry {
        let (g, rad) = spines.get(
            &id.as_str()
                .strip_prefix("inventor:brep:spline#")?
                .parse::<usize>()
                .ok()?,
        )?;
        return rolling_foot(g, *rad, p, r);
    }
    if let SurfaceGeometry::Solved(S::Nurbs(n)) = &s.geometry {
        let (_, q) = cadmpeg_ir::eval::nurbs_surface_parameter_and_point_near_point(
            Standard, n, p, None,
        ).ok()??;
        return ((p.distance(q.get()) - r).abs() <= CONTACT).then_some(q.get());
    }
    if !matches!(
        s.geometry,
        SurfaceGeometry::Solved(S::Plane(_) | S::Torus(_) | S::Cylinder(_))
    ) {
        return None;
    }
    let uv = analytic_surface_parameters(&s.geometry, p)?.get();
    let q = model_surface_point_by_id(Standard, idx, &s.id, uv.u, uv.v)
        .ok()?
        .get();
    ((p.distance(q) - r).abs() <= CONTACT).then_some(q)
}

pub(super) fn ends(idx: &ModelIndex, e: &Edge) -> Option<[Point3; 2]> {
    let ends = e.ends.as_ref()?;
    let point = |v: &cadmpeg_ir::ids::VertexId| {
        let v = idx.vertices(v.as_str(), StandardIndex)?;
        Some(
            idx.points(v.point.as_str(), StandardIndex)?
                .position()
                .get(),
        )
    };
    Some([point(&ends.start)?, point(&ends.end)?])
}

fn recover(
    idx: &ModelIndex,
    f: &Face,
    (spine, r): &Spine,
    spines: &HashMap<usize, Spine>,
) -> Option<(NurbsSurface, Vec<(EdgeId, Curve, EdgeCarrier)>)> {
    let lp = idx.loops(f.loops.stated().next()?.as_str(), StandardIndex)?;
    let LoopBoundary::Ring(ring) = &lp.boundary else {
        return None;
    };
    if f.loops.stated().count() != 1 || !(3..=6).contains(&ring.coedges().len()) {
        return None;
    }
    let k = spine.knots().as_slice();
    let (lo, hi) = (k[0], *k.last()?);
    let mut rails = vec![];
    for id in ring.coedges() {
        let co = idx.coedges(id.as_str(), StandardIndex)?;
        let e = idx.edges(co.edge.as_str(), StandardIndex)?;
        if !matches!(e.carrier, EdgeCarrier::Endpoints(_)) {
            let curve = idx.curves(e.curve()?.as_str(), StandardIndex)?;
            if !matches!(
                curve.geometry.solved(),
                Some(SolvedCurveGeometry::Circle(_) | SolvedCurveGeometry::Nurbs(_))
            ) {
                return None;
            }
            continue;
        }
        let surf = support(idx, co)?;
        let [u, v] = ends(idx, e)?;
        let [a, b] = e.param_range()?.get();
        // ASM 的拓扑边可能反向引用轨迹。仅把两个端点都落在接触线上的区间
        // 视为本面的侧边，其余相交边由对应的相邻圆角构造。
        for sign in [1., -1.] {
            let (x, y) = (sign * a, sign * b);
            if x == y || x.min(y) < lo - 1e-8 || x.max(y) > hi + 1e-8 {
                continue;
            }
            let pos = |t: f64| {
                foot(
                    idx,
                    surf,
                    nurbs_curve_point_at(Standard, spine, t.clamp(lo, hi))
                        .ok()?
                        .get(),
                    *r,
                    spines,
                )
            };
            if pos(x).is_some_and(|p| p.distance(u) < CONTACT)
                && pos(y).is_some_and(|p| p.distance(v) < CONTACT)
            {
                rails.push((co, e, surf, x, y));
                break;
            }
        }
    }
    let [a, b] = rails.as_slice() else {
        return None;
    };
    // 相邻圆角裁掉侧边后，接触弧的端点可能越出这两段区间。
    // 反投影所有端部顶点，保留实际裁剪需要的球心范围。
    let (mut lo, mut hi) = (
        a.3.min(a.4).min(b.3.min(b.4)),
        a.3.max(a.4).max(b.3.max(b.4)),
    );
    for id in ring.coedges() {
        let co = idx.coedges(id.as_str(), StandardIndex)?;
        let e = idx.edges(co.edge.as_str(), StandardIndex)?;
        if rails.iter().any(|(_, edge, _, _, _)| edge.id == e.id) {
            continue;
        }
        for p in ends(idx, e)? {
            let (t, q) = nearest(spine, p)?;
            if (p.distance(q) - r).abs() > CONTACT {
                return None;
            }
            lo = lo.min(t);
            hi = hi.max(t);
        }
    }
    // 在两支撑面上投影球心。以接触点为端点，用有理二次圆弧表示每个截面。
    // 沿球心轨迹逐次加密，在相邻截面的中间复算两条接触线及弧中点。
    let section = |u: f64| {
        let t = lo + (hi - lo) * u;
        let c = nurbs_curve_point_at(Standard, spine, t.clamp(lo, hi))
            .ok()?
            .get();
        let p = foot(idx, a.2, c, *r, spines)?;
        let q = foot(idx, b.2, c, *r, spines)?;
        let m = (p.vector_from(c) + q.vector_from(c)).scale(0.5);
        let w = m.norm() / r;
        if w <= 1e-8 || !w.is_finite() {
            return None;
        }
        Some(([p, c.translated(m, 1. / (w * w)), q], w))
    };
    let mut n = 8;
    let rows = loop {
        let rows = (0..=n)
            .map(|j| section(j as f64 / n as f64))
            .collect::<Option<Vec<_>>>()?;
        let mut ok = true;
        for (j, pair) in rows.windows(2).enumerate() {
            let (mid, w) = section((j as f64 + 0.5) / n as f64)?;
            if (0..3).any(|k| {
                (pair[0].0[k].vector_from(mid[k]) + pair[1].0[k].vector_from(mid[k])).norm() * 0.5
                    > FIT
            }) || ((pair[0].1 + pair[1].1) * 0.5 - w).abs() * r > FIT
            {
                ok = false;
                break;
            }
        }
        if ok {
            break rows;
        }
        if n >= 1024 {
            return None;
        }
        n *= 2;
    };
    let mut points = Vec::with_capacity(n + 1);
    let mut weights = Vec::with_capacity(n + 1);
    for (p, w) in rows {
        points.push(p.to_vec());
        weights.push(vec![1., w, 1.]);
    }
    let knots = std::iter::once(0.)
        .chain((0..=n).map(|i| i as f64 / n as f64))
        .chain([1.])
        .collect::<Vec<_>>();
    let mut curves = vec![];
    let mut reverse = false;
    for (j, (co, e, _, u, v)) in rails.iter().enumerate() {
        let mut pts = points.iter().map(|row| row[j * 2]).collect::<Vec<_>>();
        let (u, v) = ((u - lo) / (hi - lo), (v - lo) / (hi - lo));
        let backward = u > v;
        let range = if backward {
            pts.reverse();
            [1. - u, 1. - v]
        } else {
            [u, v]
        };
        let range = range.map(|x| x.clamp(0., 1.));
        if j == 0 {
            reverse = backward ^ (co.sense != f.sense);
        }
        let id = CurveId::mint(&format!(
            "inventor:preview:rail#{}",
            e.id.as_str().strip_prefix("inventor:brep:entity#")?
        ))
        .ok()?;
        let carrier = EdgeCarrier::new(Some(id.clone()), Some(range)).ok()?;
        let curve = NurbsCurve::new(
            1,
            knots.clone(),
            NurbsPoles3::Polynomial { points: pts },
            false,
        )
        .ok()?;
        curves.push((
            e.id.clone(),
            Curve {
                id,
                source_object: None,
                parameter_range: None,
                geometry: CurveGeometry::Solved(SolvedCurveGeometry::Nurbs(curve)),
            },
            carrier,
        ));
    }
    let surf = NurbsSurface::new(
        NurbsSurfaceAxis::new(1, knots, false),
        NurbsSurfaceAxis::new(2, vec![0., 0., 0., 1., 1., 1.], false),
        NurbsPoleGrid::from_lanes(points, Some(weights)).ok()?,
        reverse,
    )
    .ok()?;
    Some((surf, curves))
}

// 支撑圆与球面同轴，滚动球心沿圆周运动。用截面圆和支撑圆还原
// 内侧圆角，接触纬圈由两球外切决定。两条共边必须一起恢复。
fn spherical_fillet(
    idx: &ModelIndex,
    f: &Face,
    (spine, radius): &Spine,
) -> Option<(S, Vec<(EdgeId, Curve, EdgeCarrier)>)> {
    use cadmpeg_ir::geometry::analytic::{CircleCurve, TorusSurface};
    use std::f64::consts::TAU;
    if f.loops.stated().count() != 1 {
        return None;
    }
    let id = f.loops.stated().next()?;
    let LoopBoundary::Ring(ring) = &idx.loops(id.as_str(), StandardIndex)?.boundary else {
        return None;
    };
    let mut seam = None;
    let mut base = None;
    let mut rails = Vec::new();
    for id in ring.coedges() {
        let co = idx.coedges(id.as_str(), StandardIndex)?;
        let e = idx.edges(co.edge.as_str(), StandardIndex)?;
        let peer = adjacent(idx, co)?;
        let mate = idx.surfaces(peer.surface.as_str(), StandardIndex)?;
        if matches!(e.carrier, EdgeCarrier::Endpoints(_)) {
            let SurfaceGeometry::Solved(S::Sphere(s)) = &mate.geometry else {
                return None;
            };
            // 仅处理球面外侧，球面一侧没有参数线的共边。
            let other = idx.coedges(co.radial_next.as_str(), StandardIndex)?;
            if peer.sense != Sense::Forward || !other.pcurves.is_empty() || other.sense == co.sense
            {
                return None;
            }
            rails.push((co, e, s));
        } else {
            let c = idx.curves(e.curve()?.as_str(), StandardIndex)?;
            let SolvedCurveGeometry::Circle(c) = c.geometry.solved()? else {
                if matches!(mate.geometry, SurfaceGeometry::Solved(S::Cylinder(_)))
                    && matches!(c.geometry.solved()?, SolvedCurveGeometry::Nurbs(_))
                {
                    continue;
                }
                return None;
            };
            let slot = if mate.id == f.surface {
                &mut seam
            } else {
                &mut base
            };
            if slot.replace(c).is_some_and(|prev| prev != c) {
                return None;
            }
        }
    }
    let [(a, _, s), (b, _, other)] = rails.as_slice() else {
        return None;
    };
    if s != other || a.sense != b.sense || a.edge == b.edge {
        return None;
    }
    let (seam, base) = (seam?, base?);
    let p = s.center().get();
    let axis = p.vector_from(base.center().get()).unit()?;
    let v = seam.center().get().vector_from(p);
    let center = p.translated(axis, v.dot(axis));
    let major = seam.center().get().distance(center);
    let minor = seam.radius().get();
    let reference = seam.center().get().vector_from(center).unit()?;
    let d = center.distance(base.center().get());
    if reference.dot(axis).abs() > 1e-8
        || axis
            .cross(reference)
            .cross(*seam.frame().axis().as_raw())
            .norm()
            > 1e-8
        || major <= minor
        || (*radius - minor).abs() > FIT
        || axis.cross(*base.frame().axis().as_raw()).norm() > 1e-8
        || (d.hypot(major - base.radius().get()) - minor).abs() > FIT
        || (v.norm() - minor - s.radius().get()).abs() > FIT
    {
        return None;
    }
    // 轨迹是近似 B 样条。核实每段的球心都在上述圆周上。
    for span in spine.knots().as_slice().windows(2).filter(|w| w[1] > w[0]) {
        for i in 0..=8 {
            let t = span[0] + (span[1] - span[0]) * (i as f64 / 8.);
            let q = nurbs_curve_point_at(Standard, spine, t)
                .ok()?
                .get()
                .vector_from(center);
            if q.dot(axis).hypot(q.cross(axis).norm() - major) > FIT {
                return None;
            }
        }
    }
    let scale = s.radius().get() / v.norm();
    let origin = p.translated(axis, v.dot(axis) * scale);
    let r = major * scale;
    let mut curves = Vec::new();
    let mut total = 0.;
    for (co, e, _) in rails {
        let [start, end] = ends(idx, e)?;
        let z = if co.sense == Sense::Forward {
            axis.scale(-1.)
        } else {
            axis
        };
        let x = start.vector_from(origin).unit()?;
        let y = end.vector_from(origin);
        let h = y.dot(z.cross(x)).atan2(y.dot(x)).rem_euclid(TAU);
        if h == 0.
            || [start, end].iter().any(|p| {
                let u = p.vector_from(origin);
                u.dot(axis).hypot(u.cross(axis).norm() - r) > 1e-7
            })
        {
            return None;
        }
        total += h;
        let circle = CircleCurve::try_new(origin, z, x, r).ok()?;
        let id = CurveId::mint(format!(
            "inventor:preview:rail#{}",
            e.id.as_str().strip_prefix("inventor:brep:entity#")?
        ))
        .ok()?;
        let carrier = EdgeCarrier::new(Some(id.clone()), Some([0., h])).ok()?;
        curves.push((
            e.id.clone(),
            Curve {
                id,
                source_object: None,
                parameter_range: None,
                geometry: CurveGeometry::Solved(SolvedCurveGeometry::Circle(circle)),
            },
            carrier,
        ));
    }
    if (total - TAU).abs() > 1e-8 {
        return None;
    }
    let t = TorusSurface::try_new(center, axis, reference, major, minor).ok()?;
    Some((S::Torus(t), curves))
}

pub(super) fn build(ir: &mut CadIr, spines: &HashMap<usize, Spine>) {
    if spines.is_empty() {
        return;
    }
    let idx = ModelIndex::new_model_only(ir);
    let mut edges = HashMap::new();
    let mut surfaces = HashMap::new();
    let mut replaced = std::collections::HashSet::new();
    let mut converted = std::collections::HashSet::new();
    for f in &ir.geometry.faces {
        let Some(s) = idx.surfaces(f.surface.as_str(), StandardIndex) else {
            continue;
        };
        let id = match &s.geometry {
            SurfaceGeometry::Solved(S::Unknown { record: Some(id) }) => id,
            SurfaceGeometry::Procedural { construction, .. } => {
                use cadmpeg_ir::geometry::procedural_surfaces::ProceduralSurfaceDefinition;
                let Some(ProceduralSurfaceDefinition::Unknown {
                    record: Some(id), ..
                }) = idx
                    .procedural_surfaces(construction.as_str(), StandardIndex)
                    .map(|s| s.definition())
                else {
                    continue;
                };
                id
            }
            _ => continue,
        };
        let Some(spine) = id
            .as_str()
            .strip_prefix("inventor:brep:spline#")
            .and_then(|k| k.parse::<usize>().ok())
            .and_then(|i| spines.get(&i))
        else {
            continue;
        };
        let patch = if matches!(s.geometry, SurfaceGeometry::Procedural { .. }) {
            // 替换参数域时不能使另一张面仍引用旧参数线。
            if ir
                .geometry
                .faces
                .iter()
                .any(|g| g.surface == f.surface && g.id != f.id)
            {
                continue;
            }
            spherical_fillet(&idx, f, spine)
        } else {
            recover(&idx, f, spine, spines).map(|(n, c)| (S::Nurbs(n), c))
        };
        if let Some((surf, curves)) = patch {
            if let SurfaceGeometry::Procedural { construction, .. } = &s.geometry {
                replaced.insert(construction.clone());
                converted.extend(f.loops.stated().cloned());
            }
            surfaces.insert(s.id.clone(), surf);
            for (e, c, b) in curves {
                edges.insert(e, (c, b));
            }
        }
    }
    // 原拟合面的参数线不能在新环面上求值。保留空间边方向，
    // 圆角靠近轴线的一侧与支撑球外法向一致，取反向环面。
    if !replaced.is_empty() {
        ir.geometry
            .procedural_surfaces
            .retain(|s| !replaced.contains(&s.id));
        for c in &mut ir.geometry.coedges {
            if converted.contains(&c.owner_loop) {
                c.pcurves.clear();
            }
        }
        for f in &mut ir.geometry.faces {
            if f.loops.stated().any(|id| converted.contains(id)) {
                f.sense = Sense::Reversed;
            }
        }
    }
    for e in &mut ir.geometry.edges {
        if let Some((c, b)) = edges.remove(&e.id) {
            e.carrier = b;
            ir.geometry.curves.push(c);
        }
    }
    for s in &mut ir.geometry.surfaces {
        if let Some(n) = surfaces.remove(&s.id) {
            s.geometry = SurfaceGeometry::Solved(n)
        }
    }
}
