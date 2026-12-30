//////////////////////////////////////////////////////////////////////////
//Desc:  生成 Inventor 独立草图的线框，恢复不能直接三角化的参数曲面。
use super::*;
use cadmpeg_codec_inventor::SketchPreview;
use cadmpeg_ir::codec::{CodecBackend, Decoded};
use cadmpeg_ir::design::ops::sketch::PlanarCurve;
use cadmpeg_ir::eval::helix_nurbs::helix_surface_nurbs;
use cadmpeg_ir::geometry::procedural_surfaces::ProceduralSurfaceDefinition;
use cadmpeg_ir::geometry::torus_sheet::{Sheet, spindle_sheet_selections};
use cadmpeg_ir::scalar::PositiveLength;
use std::f64::consts::TAU;

//////////////////////////////////////////////////////////////////////////
//Desc:  本地原件与受控输入共用容器解析及草图读取逻辑。
//Params: [IN] bytes 未加密的 IPT 文件
//Result: 零件及独立草图，格式、预算或校验失败时返回解码错误。
pub(super) fn read(bytes: &[u8]) -> Result<(DecodeResult, SketchPreview), DecodeFailure> {
    let arena = DecodeArena::new();
    let policy = DecodePolicy::default();
    let demand = DecodeDemand::at(DecodeDepth::Geometry).with_native(NativeDemand::None);
    let (ctx, root) = DecodeContext::from_root_bytes_at(bytes, &arena, &policy, demand)?;
    let snapshot = cadmpeg_container::compound::CompoundSnapshot::new(&ctx, root)?;
    let (decoded, sketch) = preview(&ctx, snapshot, root)?;
    let part = DecodeResult::from_decoded_with(
        &ctx, decoded, InventorCodec::FORMAT, &Default::default(), ContentDigest::Omit,
    )?;
    ctx.finish_session()?;
    Ok((part, sketch))
}

// 本地和范围读取共用解码预算，在进入网格器前统一校正曲面方向。
pub(super) fn preview<'a>(
    ctx: &DecodeContext<'a>,
    snapshot: cadmpeg_container::compound::CompoundSnapshot<'a>,
    root: cadmpeg_core::decode::View<'a>,
) -> Result<(Decoded, SketchPreview), cadmpeg_core::CodecError> {
    let (mut decoded, sketch) = InventorCodec::preview(ctx, snapshot, root)?;
    crate::rolling::build(&mut decoded.ir, &sketch.rolling);
    orient_spindles(&mut decoded.ir, ctx)?;
    restore_plane_curves(&mut decoded.ir);
    Ok((decoded, sketch))
}

// 平面参数曲线可以逐控制点映射到三维，保持节点、权重与参数不变。
// 仅恢复原拟合偏离端点、映射后两个拓扑端点均吻合的参数边。
fn restore_plane_curves(ir: &mut CadIr) {
    use cadmpeg_ir::geometry::{
        CurveGeometry, SolvedCurveGeometry, procedural_curves::ProceduralCurveDefinition,
        surface_curves::SurfaceCurveFamily,
    };
    if !ir.geometry.procedural_curves.iter().any(|p| matches!(p.definition(),
        ProceduralCurveDefinition::SurfaceCurve { family: SurfaceCurveFamily::Parametric { .. }, .. }))
    {
        return;
    }
    let model = cadmpeg_ir::index::ModelIndex::new_model_only(ir);
    let mut fixes = HashMap::new();
    for edge in &ir.geometry.edges {
        if let Some(id) = edge.curve()
            && !fixes.contains_key(id)
            && let Some(n) = plane_curve(&model, edge)
        {
            fixes.insert(id.clone(), n);
        }
    }
    for curve in &mut ir.geometry.curves {
        if let Some(n) = fixes.remove(&curve.id)
            && let CurveGeometry::Procedural { cache, .. } = &mut curve.geometry
        {
            *cache = Some(SolvedCurveGeometry::Nurbs(n));
        }
    }
}

fn plane_curve(
    model: &cadmpeg_ir::index::ModelIndex,
    edge: &cadmpeg_ir::topology::Edge,
) -> Option<cadmpeg_ir::geometry::nurbs::NurbsCurve> {
    use cadmpeg_ir::eval::{
        admission::EvaluationAdmission::Standard, decode::nurbs_curve_point_at, surface_partials_solved,
    };
    use cadmpeg_ir::geometry::{
        CurveGeometry, SolvedCurveGeometry, nurbs::{NurbsCurve, NurbsPoles3}, pcurve::PcurveGeometry,
        procedural_curves::ProceduralCurveDefinition, surface_curves::SurfaceCurveFamily,
    };
    use cadmpeg_ir::index::StandardIndex;
    let cadmpeg_ir::topology::EdgeCarrier::Bounded(id, range) = &edge.carrier else { return None };
    let CurveGeometry::Procedural { construction, cache: Some(SolvedCurveGeometry::Nurbs(old)) } =
        &model.curves(id.as_str(), StandardIndex)?.geometry else { return None };
    let ProceduralCurveDefinition::SurfaceCurve { family: SurfaceCurveFamily::Parametric { context, .. }, .. } =
        model.procedural_curves(construction.as_str(), StandardIndex)?.definition() else { return None };
    let mut sides = context.sides().iter().filter(|s| s.pcurve.is_some());
    let side = sides.next()?;
    let pc = side.pcurve.as_ref()?;
    if sides.next().is_some() || pc.parameter_range.is_some() { return None; }
    let PcurveGeometry::Nurbs { nurbs, .. } = &pc.geometry else { return None };
    let SurfaceGeometry::Solved(s @ SolvedSurfaceGeometry::Plane(_)) =
        &model.surfaces(side.surface.as_ref()?.as_str(), StandardIndex)?.geometry else { return None };
    let [l, h]: [f64; 2] = (*range).into();
    let [a, b] = crate::rolling::ends(model, edge)?;
    let gap = |n: &NurbsCurve| {
        let p = nurbs_curve_point_at(Standard, n, l).ok()?.get();
        let q = nurbs_curve_point_at(Standard, n, h).ok()?.get();
        Some(p.distance(a).max(q.distance(b)))
    };
    if gap(old)? <= 1e-7 { return None; }
    let poles = nurbs.control_points().into_iter().map(|p| {
        let p = p.get();
        Some(surface_partials_solved(Standard, s, p.u, p.v).ok()?.into_raw().point)
    }).collect::<Option<Vec<_>>>()?;
    let weights = nurbs.weights().map(|w| w.iter().map(|v| v.get()).collect());
    let points = NurbsPoles3::from_lanes(poles, weights).ok()?;
    let n = NurbsCurve::new(nurbs.degree(), nurbs.knots().clone(), points, nurbs.periodic()).ok()?;
    (gap(&n)? <= 1e-7).then_some(n)
}

// cadmpeg 合并面内与共边二分耗尽的标记。锥尖扇形通过面内校验后，
// 只接受同一个采样缓存中邻面已确认的、反向逐点相同的边界。
pub(super) fn cone_edges_confirmed(
    model: &cadmpeg_ir::index::ModelIndex,
    mesh: &cadmpeg_tessellate::FaceMesh,
    builder: &mut cadmpeg_tessellate::Tessellator<'_>,
    chord: f64,
) -> Option<()> {
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry};
    use cadmpeg_ir::index::StandardIndex;
    if mesh.coedges.is_empty() { return None; }
    for trace in &mesh.coedges {
        let co = model.coedges(trace.coedge.as_str(), StandardIndex)?;
        let edge = model.edges(co.edge.as_str(), StandardIndex)?;
        if matches!(trace.points.as_slice(), [a,b] if a == b)
            && matches!(model.curves(edge.curve()?.as_str(), StandardIndex)?.geometry,
                CurveGeometry::Solved(SolvedCurveGeometry::Degenerate(_)))
        {
            continue;
        }
        let other = model.coedges(co.radial_next.as_str(), StandardIndex)?;
        if other.radial_next != co.id || other.edge != co.edge { return None; }
        let id = &model.loops(other.owner_loop.as_str(), StandardIndex)?.face;
        let peer = builder.face(id).ok()?;
        if peer.refinement_exhausted || peer.deviation > chord
            || !peer.coedges.iter().any(|e| e.coedge == other.id && e.points.iter().rev().eq(&trace.points))
        {
            return None;
        }
    }
    Some(())
}

// 即使首轮无法生成任何网格，也能从原始闭合圆边取得小圆锥的实际底半径。
pub(super) fn cone_rim_radius(
    index: &cadmpeg_ir::index::ModelIndex, face: &cadmpeg_ir::topology::Face,
) -> Option<f64> {
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry};
    use cadmpeg_ir::index::StandardIndex;
    use cadmpeg_ir::topology::LoopBoundary;
    let surface = index.surfaces(face.surface.as_str(), StandardIndex)?;
    if !matches!(surface.geometry, SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cone(_))) {
        return None;
    }
    face.loops.boundary()?.into_iter().filter_map(|id| {
        let LoopBoundary::Ring(ring) = &index.loops(id.as_str(), StandardIndex)?.boundary else { return None };
        let [cid] = ring.coedges() else { return None };
        let edge = index.edges(index.coedges(cid.as_str(), StandardIndex)?.edge.as_str(), StandardIndex)?;
        let ends = edge.ends.as_ref()?;
        let curve = index.curves(edge.curve()?.as_str(), StandardIndex)?;
        let CurveGeometry::Solved(SolvedCurveGeometry::Circle(c)) = &curve.geometry else { return None };
        (ends.start == ends.end).then_some(c.radius().get())
    }).reduce(f64::min)
}

// 偏置内壁的多个裁剪环可能只切掉很小的缺口。细分未收敛时，
// 总面积接近不能证明孔口贯通，优先保留原件给出的裁剪网格。
pub(super) fn is_offset(ir: &CadIr, surface: &SurfaceGeometry) -> bool {
    let SurfaceGeometry::Procedural { construction, .. } = surface else { return false };
    ir.geometry.procedural_surfaces.iter().any(|s| {
        s.id == *construction && matches!(s.definition(), ProceduralSurfaceDefinition::Offset(_))
    })
}

// 圆角或圆柱与孔相交时，跨孔的细长三角形也能满足弦高约束。
// 对复杂裁剪的长边采样，与同一面原件网格的平面、三条边分别做半空间检查。
// 允许原件显示网格的离散误差，限制作比较的点数，避免大网格两两遍历。
fn crosses_trim(mesh: &cadmpeg_tessellate::FaceMesh, stored: &cadmpeg_tessellate::FaceMesh) -> bool {
    use cadmpeg_ir::math::Point3;
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for p in &stored.positions {
        for (i, x) in [p.x, p.y, p.z].into_iter().enumerate() {
            lo[i] = lo[i].min(x);
            hi[i] = hi[i].max(x);
        }
    }
    // 狭长圆角的离散误差取决于截面宽度，沿轴向长度放大容差会漏掉侧孔。
    let mut spans = [0, 1, 2].map(|i| hi[i] - lo[i]);
    spans.sort_by(f64::total_cmp);
    let span = spans[2];
    let tol = (span * 0.02).min(spans[1] * 0.08).max(2. * Options::default().chord);
    let contains = |p: Point3| stored.triangles.iter().any(|t| {
        let [a, b, c] = t.map(|k| stored.positions[k]);
        let n = b.vector_from(a).cross(c.vector_from(a));
        let margin = tol * n.norm();
        if n.dot(p.vector_from(a)).abs() > margin { return false; }
        [(a,b), (b,c), (c,a)].into_iter().all(|(u,v)| {
            let e = v.vector_from(u);
            n.dot(e.cross(p.vector_from(u))) >= -margin * e.norm()
        })
    });
    let mut remaining = (500_000 / stored.triangles.len()).min(2500);
    for t in &mesh.triangles {
        let [a,b,c] = t.map(|k| mesh.positions[k]);
        for (u,v) in [(a,b), (b,c), (c,a)] {
            let d = v.vector_from(u);
            if d.norm() < span * 0.35 { continue; }
            for k in 1..6 {
                if remaining == 0 { return false; }
                remaining -= 1;
                let s = f64::from(k) / 6.;
                if !contains(Point3::new(u.x + d.x*s, u.y + d.y*s, u.z + d.z*s)) {
                    return true;
                }
            }
        }
    }
    false
}

// 容差顶点可能位于圆弧参数端点的内侧。网格器反复二分后会先走到
// 参数端点，再沿原方向折回顶点。记录实际越过顶点且投影仍在弦高内的情况。
pub(super) fn folded_corners(
    ir: &CadIr, model: &cadmpeg_ir::index::ModelIndex, chord: f64,
) -> HashSet<cadmpeg_ir::ids::VertexId> {
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry};
    use cadmpeg_ir::index::StandardIndex;
    let mut vertices = HashSet::new();
    for edge in &ir.geometry.edges {
        let Some(ends) = &edge.ends else { continue };
        let Some(range) = edge.param_range() else { continue };
        if ends.start == ends.end { continue; }
        for (j, id) in [&ends.start, &ends.end].into_iter().enumerate() {
            let Some(v) = model.vertices(id.as_str(), StandardIndex) else { continue };
            let Some(t) = v.tolerance.filter(|t| t.get() > chord) else { continue };
            let Some(CurveGeometry::Solved(SolvedCurveGeometry::Circle(c))) = edge.curve()
                .and_then(|key| model.curves(key.as_str(), StandardIndex)).map(|c| &c.geometry)
            else { continue };
            let Some(point) = model.points(v.point.as_str(), StandardIndex) else { continue };
            let p = point.position().get().vector_from(c.center().get());
            let n = *c.frame().axis().as_raw();
            let x = *c.frame().reference().as_raw();
            let (s, b) = range.get()[j].sin_cos();
            let at = x.scale(b) + n.cross(x).scale(s);
            let radius = c.radius().get();
            let turn = at.cross(p).dot(n).atan2(at.dot(p));
            let overshoot = if j == 0 { turn } else { -turn };
            if overshoot * radius > chord
                && (p - at.scale(radius)).norm() <= t.get()
                && (p.cross(n).norm() - radius).hypot(p.dot(n)) <= chord
            {
                vertices.insert(id.clone());
            }
        }
    }
    vertices
}

// 共用同一个容差顶点的圆弧必须在相邻面上作相同的收拢。只合并顶点
// 容差球内的连续采样点，并用新弦到圆轴的最近及最远距离校验整段弦高。
pub(super) fn join_corner(
    model: &cadmpeg_ir::index::ModelIndex,
    corners: &HashSet<cadmpeg_ir::ids::VertexId>,
    mesh: &mut cadmpeg_tessellate::FaceMesh,
    options: Options,
) {
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry};
    use cadmpeg_ir::index::StandardIndex;
    use cadmpeg_ir::math::{Point3, Vector3};
    if corners.is_empty() { return; }
    let key = |p: Point3| [p.x, p.y, p.z].map(f64::to_bits);
    let mut merge = HashMap::new();
    for trace in &mesh.coedges {
        if trace.points.len() < 3 { continue; }
        let Some(co) = model.coedges(trace.coedge.as_str(), StandardIndex) else { continue };
        let Some(e) = model.edges(co.edge.as_str(), StandardIndex) else { continue };
        let Some(CurveGeometry::Solved(SolvedCurveGeometry::Circle(c))) = e.curve()
            .and_then(|k| model.curves(k.as_str(), StandardIndex)).map(|c| &c.geometry)
        else { continue };
        for id in e.vertices().filter(|v| corners.contains(*v)) {
            let Some(v) = model.vertices(id.as_str(), StandardIndex) else { continue };
            let Some(vertex) = model.points(v.point.as_str(), StandardIndex) else { continue };
            let Some(t) = v.tolerance else { continue };
            let p = vertex.position().get();
            let mut points = trace.points.clone();
            if points[0] != p { points.reverse(); }
            if points[0] != p { continue; }
            let Some(stop) = points.iter().position(|q| q.distance(p) > t.get()) else { continue };
            if stop <= 1 || stop == points.len() - 1 { continue; }
            let axis = *c.frame().axis().as_raw();
            let radial = |v: Vector3| v - axis.scale(axis.dot(v));
            let [a, b] = [p, points[stop]].map(|q| crate::sphere::rounded(q, c.center().get()));
            let (u, w) = (radial(a), radial(b));
            let r = c.radius().get();
            let d = w - u;
            if d.dot(d) == 0. { continue; }
            let near = (u + d.scale((-u.dot(d) / d.dot(d)).clamp(0., 1.))).norm();
            let far = u.norm().max(w.norm());
            let height = axis.dot(a).abs().max(axis.dot(b).abs());
            if (r - near).max(far - r).hypot(height) > options.chord
                || u.dot(w) < u.norm() * w.norm() * options.angle.cos()
            {
                continue;
            }
            for q in &points[1..stop] {
                merge.insert(key(*q), p);
            }
        }
    }
    if merge.is_empty() { return; }
    let Some((trim, edges)) = crate::sphere::boundary_diff(mesh) else { return };
    let mut candidate = mesh.clone();
    let mut remap = Vec::with_capacity(mesh.positions.len());
    for (i, &p) in mesh.positions.iter().enumerate() {
        let Some(&v) = merge.get(&key(p)) else { remap.push(i); continue };
        let Some(j) = mesh.positions.iter().position(|&q| q == v) else { return };
        remap.push(j);
    }
    for e in &mut candidate.coedges {
        for p in &mut e.points {
            if let Some(&v) = merge.get(&key(*p)) { *p = v; }
        }
        e.points.dedup();
    }
    candidate.triangles.clear();
    for &t in &mesh.triangles {
        let tri = t.map(|j| remap[j]);
        if tri != t {
            let [x, y, z] = tri;
            if x == y || y == z || z == x { continue; }
            let [a, b, c] = tri.map(|j| crate::sphere::rounded(mesh.positions[j], Point3::new(0., 0., 0.)));
            let normal = mesh.normals[x] + mesh.normals[y] + mesh.normals[z];
            if (b - a).cross(c - a).dot(normal) <= 0. { return; }
        }
        candidate.triangles.push(tri);
    }
    // 原网格可能还有其他未配对的边，禁止引入新的断边或反向片。
    let Some((new_trim, new_edges)) = crate::sphere::boundary_diff(&candidate) else { return };
    if !candidate.triangles.is_empty() && new_trim.is_subset(&trim) && new_edges.is_subset(&edges) {
        *mesh = candidate;
    }
}

// 容差端点偏离曲线时，细分会把偏移量挤到末段，转角无法收敛。
// 用控制多边形约束整段曲线，包含共边两侧各自的三维曲线。
// 同一半角锥内的正向控制边限制转角，凸包到导出线段的距离限制弦高。
fn chord_error(
    model: &cadmpeg_ir::index::ModelIndex,
    edge: &cadmpeg_ir::topology::Edge,
    co: &cadmpeg_ir::topology::Coedge,
    options: Options,
    require_offset: bool,
) -> Option<f64> {
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry};
    use cadmpeg_ir::geometry::procedural_curves::ProceduralCurveDefinition;
    use cadmpeg_ir::index::StandardIndex;
    use cadmpeg_ir::topology::EdgeCarrier;
    let EdgeCarrier::Bounded(id, range) = &edge.carrier else { return None };
    let ends = edge.ends.as_ref()?;
    let [a, b] = crate::rolling::ends(model, edge)?;
    let dir = b.vector_from(a).unit()?;
    let length = a.distance(b);
    let [l, h]: [f64; 2] = (*range).into();
    let point = |t| cadmpeg_ir::eval::model_curve_point_by_id(
        cadmpeg_ir::eval::admission::EvaluationAdmission::Standard, model, id, t,
    ).ok().map(|p| p.get());
    let (p, q) = (point(l)?, point(h)?);
    let mut error = p.distance(a).max(q.distance(b));
    if require_offset && error <= 1e-7 { return None; }
    for (gap, vertex) in [(p.distance(a), &ends.start), (q.distance(b), &ends.end)] {
        let tol = model.vertices(vertex.as_str(), StandardIndex)?.tolerance.map_or(0., |t| t.get());
        if gap > tol + 1e-7 { return None; }
    }
    let other = model.coedges(co.radial_next.as_str(), StandardIndex)?;
    let local = [&co.use_curve, &other.use_curve].into_iter().flatten().map(|c| &c.curve);
    for cid in std::iter::once(id).chain(local) {
        let mut poles: Vec<_> = match &model.curves(cid.as_str(), StandardIndex)?.geometry {
            CurveGeometry::Solved(SolvedCurveGeometry::Line(_)) if cid == id => vec![p, q],
            CurveGeometry::Procedural { construction, cache: Some(SolvedCurveGeometry::Nurbs(n)) }
                if matches!(model.procedural_curves(construction.as_str(), StandardIndex)?.definition(),
                    ProceduralCurveDefinition::SurfaceCurve { .. }) =>
                n.control_points().into_iter().map(|p| p.get()).collect(),
            CurveGeometry::Solved(SolvedCurveGeometry::Nurbs(n)) if cid != id =>
                n.control_points().into_iter().map(|p| p.get()).collect(),
            _ => return None,
        };
        if poles.first()?.distance(a) > poles.last()?.distance(a) { poles.reverse(); }
        if !poles.windows(2).all(|w| w[1].vector_from(w[0]).unit()
            .is_some_and(|v| v.dot(dir) >= (options.angle * 0.5).cos())) { return None; }
        for p in poles {
            let t = (p.vector_from(a).dot(dir) / length).clamp(0., 1.);
            let x = crate::sphere::rounded(a, p);
            let y = crate::sphere::rounded(b, p);
            error = error.max((x + (y - x).scale(t)).norm());
        }
    }
    (error <= options.chord).then_some(error)
}

fn stored_chord(
    facets: &cadmpeg_codec_inventor::Facets,
    a: cadmpeg_ir::math::Point3,
    b: cadmpeg_ir::math::Point3,
    chord: f64,
) -> bool {
    use cadmpeg_ir::math::Point3;
    let point = |i: usize| {
        let [x, y, z] = facets.positions[i].map(f64::from);
        Point3::new(x, y, z)
    };
    facets.triangles.iter().filter(|t| {
        let tri = t.map(|i| point(i as usize));
        let [x, y, z] = tri;
        y.vector_from(x).cross(z.vector_from(x)).norm() > 0. && (0..3).any(|i| {
            let (p, q) = (tri[i], tri[(i + 1) % 3]);
            p.distance(a).max(q.distance(b)).min(p.distance(b).max(q.distance(a))) < chord * 0.01
        })
    }).take(2).count() == 1
}

// 薄壁两侧的圆弧若独立二分，弦会在尖端相交，平面三角化即使成功也可能漏掉整段裁剪边。
// 用有理二次曲线精确表示原圆弧，按相同弧长从共端点划分节点，两侧的相邻面共用新参数化。
fn align_trim_arcs(ir: &mut CadIr) {
    use cadmpeg_ir::{
        geometry::{
            Curve, CurveGeometry, SolvedCurveGeometry,
            analytic::CircleCurve,
            nurbs::{NurbsCurve, NurbsPoles3},
        },
        ids::{CurveId, EdgeId},
        index::StandardIndex,
        math::Point3,
        topology::{EdgeCarrier, LoopBoundary},
    };
    struct Arc<'a> {
        edge: &'a EdgeId,
        circle: &'a CircleCurve,
        range: [f64; 2],
        ends: [Point3; 2],
        length: f64,
    }
    fn split(arc: &Arc, spans: usize, step: f64, forward: bool) -> Option<NurbsCurve> {
        let [a, b] = arc.range;
        let c = arc.circle;
        let o = c.center().get();
        let x = *c.frame().reference().as_raw();
        let y = c.frame().axis().as_raw().cross(x);
        let r = c.radius().get();
        let offset = |i: usize| {
            if i == spans {
                arc.length
            } else {
                i as f64 * step
            }
        };
        let mut pts = Vec::new();
        let mut weights = Vec::new();
        let mut knots = vec![0.];
        for k in 0..=2 * spans {
            let j = if forward { k } else { 2 * spans - k };
            let p = offset(j / 2);
            let q = offset(j.div_ceil(2));
            let angle = (p + q) / (2. * r);
            let (sn, cs) = (if forward { a + angle } else { b - angle }).sin_cos();
            let w = if k % 2 == 0 {
                let u = k as f64 / (2 * spans) as f64;
                knots.extend([u, u]);
                1.
            } else {
                ((q - p) / (2. * r)).cos()
            };
            if w <= 0. {
                return None;
            }
            pts.push(o.translated(x.scale(cs) + y.scale(sn), r / w));
            weights.push(w);
        }
        knots.push(1.);
        NurbsCurve::new(
            2,
            knots,
            NurbsPoles3::from_lanes(pts, Some(weights)).ok()?,
            false,
        )
        .ok()
    }
    if !ir.geometry.loops.iter().any(
        |l| matches!(&l.boundary, LoopBoundary::Ring(r) if (2..=3).contains(&r.coedges().len())),
    ) {
        return;
    }
    let options = crate::tolerance::sampling(ir, Options::default());
    let model = cadmpeg_ir::index::ModelIndex::new_model_only(ir);
    let mut probe = None;
    let mut edits = HashMap::new();
    'faces: for face in &ir.geometry.faces {
        let mut loops = face.loops.stated();
        let (Some(id), None) = (loops.next(), loops.next()) else {
            continue;
        };
        let Some(LoopBoundary::Ring(ring)) =
            model.loops(id.as_str(), StandardIndex).map(|l| &l.boundary)
        else {
            continue;
        };
        if !(2..=3).contains(&ring.coedges().len())
            || !matches!(
                model
                    .surfaces(face.surface.as_str(), StandardIndex)
                    .map(|s| &s.geometry),
                Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Plane(_)))
            )
        {
            continue;
        }
        let mut arcs = Vec::new();
        for key in ring.coedges() {
            let Some(co) = model.coedges(key.as_str(), StandardIndex) else {
                continue 'faces;
            };
            let Some(e) = model.edges(co.edge.as_str(), StandardIndex) else {
                continue 'faces;
            };
            let Some(curve) = e
                .curve()
                .and_then(|id| model.curves(id.as_str(), StandardIndex))
                .and_then(|s| s.geometry.solved())
            else {
                continue 'faces;
            };
            let c = match curve {
                SolvedCurveGeometry::Circle(c) => c,
                SolvedCurveGeometry::Line(_) => continue,
                _ => continue 'faces,
            };
            // 带参数线的面必须保留原参数域。
            if !co.pcurves.is_empty()
                || co.use_curve.is_some()
                || model
                    .coedges(co.radial_next.as_str(), StandardIndex)
                    .is_none_or(|m| {
                        m.radial_next != co.id || !m.pcurves.is_empty() || m.use_curve.is_some()
                    })
            {
                continue 'faces;
            }
            let Some([a, b]) = e.param_range().map(|t| t.get()) else {
                continue 'faces;
            };
            let Some(ends) = crate::rolling::ends(&model, e) else {
                continue 'faces;
            };
            if b <= a || b - a > TAU || edits.contains_key(&e.id) {
                continue 'faces;
            }
            arcs.push(Arc {
                edge: &e.id,
                circle: c,
                range: [a, b],
                ends,
                length: (b - a) * c.radius().get(),
            });
        }
        if arcs.len() < 2 {
            continue;
        }
        let trial = probe.get_or_insert_with(|| Tessellator::new(ir, options));
        let Ok(mesh) = trial.face(&face.id) else {
            continue;
        };
        if mesh.refinement_exhausted
            || mesh.deviation > options.chord
            || crate::sphere::matches_trim(&mesh)
        {
            continue;
        }
        arcs.sort_by(|a, b| b.length.total_cmp(&a.length));
        // 每个节点区间至少采样两段。保留原采样密度，并给半圈分成两条弧的另一侧留出中点。
        let step = arcs
            .iter()
            .map(|arc| {
                let r = arc.circle.radius().get();
                2. * r * (2. * (1. - options.chord / r).clamp(-1., 1.).acos()).min(options.angle)
            })
            .fold(f64::INFINITY, f64::min);
        let segments = mesh
            .coedges
            .iter()
            .map(|e| e.points.len() / 2)
            .max()
            .unwrap_or(0);
        let n = ((arcs[0].length / step).ceil() as usize)
            .max(segments)
            .max(2);
        if n > options.max_vertices / 2 {
            continue;
        }
        let n = n.next_multiple_of(2);
        let step = arcs[0].length / n as f64;
        let mut changes = Vec::new();
        for arc in &arcs {
            let (count, stride) = if ring.coedges().len() == 2 {
                (n, arc.length / n as f64)
            } else {
                ((arc.length / step).round() as usize, step)
            };
            if count == 0 {
                continue;
            }
            let Some(spline) = split(arc, count, stride, arcs[0].ends.contains(&arc.ends[0]))
            else {
                continue 'faces;
            };
            changes.push((arc.edge.clone(), spline));
        }
        if changes.len() >= 2 {
            edits.extend(changes)
        }
    }
    if edits.is_empty() {
        return;
    }
    for (i, edge) in ir.geometry.edges.iter_mut().enumerate() {
        let Some(n) = edits.remove(&edge.id) else {
            continue;
        };
        let Ok(id) = CurveId::mint(format!("inventor:preview:arc#{i}")) else {
            continue;
        };
        let Ok(carrier) = EdgeCarrier::new(Some(id.clone()), Some([0., 1.])) else {
            continue;
        };
        edge.carrier = carrier;
        ir.geometry.curves.push(Curve {
            id,
            source_object: None,
            parameter_range: None,
            geometry: CurveGeometry::Solved(SolvedCurveGeometry::Nurbs(n)),
        });
    }
}

// 容差边可能一侧已按原件直连，另一侧仍然在端点处折返。两侧均有
// 独立拟合曲线时，先用控制多边形和两份存储网格确认，再统一采样。
pub(super) fn shared_chords(ir: &mut CadIr, display: &HashMap<FaceId, cadmpeg_codec_inventor::Facets>) {
    use cadmpeg_ir::geometry::{Curve, CurveGeometry, SolvedCurveGeometry, analytic::LineCurve};
    use cadmpeg_ir::ids::CurveId;
    use cadmpeg_ir::index::StandardIndex;
    use cadmpeg_ir::topology::EdgeCarrier;
    align_trim_arcs(ir);
    if display.is_empty() || !ir.geometry.coedges.iter().any(|c| c.use_curve.is_some()) {
        return;
    }
    let options = Options::default();
    let model = cadmpeg_ir::index::ModelIndex::new_model_only(ir);
    let mut probe = None;
    let mut lines = HashMap::new();
    for co in &ir.geometry.coedges {
        if co.use_curve.is_none() || co.id.as_str() >= co.radial_next.as_str() {
            continue;
        }
        let Some(other) = model.coedges(co.radial_next.as_str(), StandardIndex) else { continue };
        if other.use_curve.is_none() || other.radial_next != co.id { continue; }
        let Some(edge) = model.edges(co.edge.as_str(), StandardIndex) else { continue };
        let Some([a, b]) = crate::rolling::ends(&model, edge) else { continue };
        let Some(dir) = b.vector_from(a).unit() else { continue };
        let Some(left) = model.loops(co.owner_loop.as_str(), StandardIndex) else { continue };
        let Some(right) = model.loops(other.owner_loop.as_str(), StandardIndex) else { continue };
        if left.face == right.face || chord_error(&model, edge, co, options, true).is_none()
            || ![&left.face, &right.face].into_iter().all(|id|
                display.get(id).is_some_and(|f| stored_chord(f, a, b, options.chord)))
        {
            continue;
        }
        let trial = probe.get_or_insert_with(|| Tessellator::new(ir,
            Options { max_vertices: 0, ..crate::tolerance::sampling(ir, options) }));
        // 两侧可能仅一侧从参数曲线取点。以直接采样的空间边确认折返。
        if [(&left.face, co), (&right.face, other)].into_iter().any(|(face, side)| {
            trial.face(face).is_ok_and(|m| m.coedges.iter().any(|e| {
                e.coedge == side.id && !e.from_pcurve && e.points.windows(3).any(|w| {
                    w[1].vector_from(w[0]).unit().zip(w[2].vector_from(w[1]).unit())
                        .is_some_and(|(u, v)| u.dot(v) < options.angle.cos())
                })
            }))
        }) {
            lines.insert(edge.id.clone(), (a, dir));
        }
    }
    if lines.is_empty() { return; }
    for (i, edge) in ir.geometry.edges.iter_mut().enumerate() {
        let Some(&(a, dir)) = lines.get(&edge.id) else { continue };
        let Ok(line) = LineCurve::try_new(a, dir) else { continue };
        let Ok(id) = CurveId::mint(format!("inventor:preview:chord#{i}")) else { continue };
        edge.carrier = EdgeCarrier::Curve(id.clone());
        ir.geometry.curves.push(Curve {
            id, source_object: None, parameter_range: None,
            geometry: CurveGeometry::Solved(SolvedCurveGeometry::Line(line)),
        });
    }
}

// 每个零件只在需要修整平面时复制一次。记录改过的边，下一面仍从原始几何开始。
#[derive(Default)]
pub(super) struct PlaneRepair {
    part: Option<CadIr>,
    changed: Vec<usize>,
}

// 容差顶点可偏离支撑直线。反复向支撑直线细分会在端点折返。
// 仅当原件两侧都沿两个拓扑端点直连时，按该线段重新三角化平面。
pub(super) fn straighten(
    repair: &mut PlaneRepair,
    ir: &CadIr,
    face: &cadmpeg_ir::topology::Face,
    model: &cadmpeg_ir::index::ModelIndex,
    corners: &HashSet<cadmpeg_ir::ids::VertexId>,
    mesh: &cadmpeg_tessellate::FaceMesh,
    data: &cadmpeg_codec_inventor::Facets,
    display: &HashMap<FaceId, cadmpeg_codec_inventor::Facets>,
    options: Options,
) -> Option<cadmpeg_tessellate::FaceMesh> {
    use cadmpeg_ir::geometry::{Curve, CurveGeometry, SolvedCurveGeometry, analytic::LineCurve};
    use cadmpeg_ir::ids::CurveId;
    use cadmpeg_ir::topology::EdgeCarrier;
    use cadmpeg_ir::index::StandardIndex;
    if !mesh.refinement_exhausted {
        return None;
    }
    let chord = options.chord;
    let mut lines = HashMap::new();
    let mut residual = 0f64;
    let mut uncertain = false;
    for trace in &mesh.coedges {
        if trace.points.len() < 3 {
            continue;
        }
        let Some(co) = model.coedges(trace.coedge.as_str(), StandardIndex) else { continue };
        let Some(edge) = model.edges(co.edge.as_str(), StandardIndex) else { continue };
        let Some(cid) = edge.curve() else { continue };
        let Some(curve) = model.curves(cid.as_str(), StandardIndex) else { continue };
        let Some([a, b]) = crate::rolling::ends(model, edge) else { continue };
        let Some(ends) = &edge.ends else { continue };
        let Some(dir) = b.vector_from(a).unit() else { continue };
        let tolerance = |id: &cadmpeg_ir::ids::VertexId| {
            model.vertices(id.as_str(), StandardIndex).and_then(|v| v.tolerance).map_or(0., |t| t.get())
        };
        let outside = if let CurveGeometry::Solved(SolvedCurveGeometry::Line(line)) = &curve.geometry {
            [(a, &ends.start), (b, &ends.end)].into_iter().any(|(p, id)| {
                let off = p.vector_from(line.origin().get()).cross(*line.direction().as_raw()).norm();
                off > chord && off <= tolerance(id) + 1e-7
            }) && trace.points.iter().any(|p| p.vector_from(a).cross(dir).norm() > chord)
        } else { false };
        let gap = if outside {
            None
        } else {
            if trace.from_pcurve || !trace.points.windows(3).any(|w| {
                w[1].vector_from(w[0]).unit().zip(w[2].vector_from(w[1]).unit())
                    .is_some_and(|(u, v)| u.dot(v) < options.angle.cos())
            }) { continue; }
            let Some(error) = chord_error(model, edge, co, options, false) else { continue };
            Some(error)
        };
        let Some(other) = model.coedges(co.radial_next.as_str(), StandardIndex)
            .filter(|c| c.radial_next == co.id && c.owner_loop != co.owner_loop)
            .and_then(|c| model.loops(c.owner_loop.as_str(), StandardIndex))
            .and_then(|ring| display.get(&ring.face))
        else { continue };
        if !std::ptr::eq(data, other) && stored_chord(data, a, b, chord) && stored_chord(other, a, b, chord) {
            if let Some(error) = gap {
                residual = residual.max(error);
            } else {
                uncertain = true;
            }
            lines.insert(edge.id.clone(), (a, dir));
        }
    }
    if lines.is_empty() { return None; }
    let part = repair.part.get_or_insert_with(|| ir.clone());
    for i in repair.changed.drain(..) {
        part.geometry.edges[i].carrier = ir.geometry.edges[i].carrier.clone();
    }
    part.geometry.curves.truncate(ir.geometry.curves.len());
    for (i, edge) in part.geometry.edges.iter_mut().enumerate() {
        let Some(&(a, dir)) = lines.get(&edge.id) else { continue };
        let id = CurveId::mint(format!("inventor:preview:line#{i}")).ok()?;
        repair.changed.push(i);
        edge.carrier = EdgeCarrier::Curve(id.clone());
        part.geometry.curves.push(Curve {
            id, source_object: None, parameter_range: None,
            geometry: CurveGeometry::Solved(SolvedCurveGeometry::Line(LineCurve::try_new(a, dir).ok()?)),
        });
    }
    // 面积不符的平面此前可能已经加密。除了要修正的直线，保留每段原采样。
    let mut fixed = std::iter::once(options).chain(crate::strips::finer_planes(options))
        .find_map(|limits| {
            let sampling = crate::tolerance::sampling(ir, limits);
            let m = Tessellator::new(part, sampling).face(&face.id).ok()?;
            let preserved = m.coedges.len() == mesh.coedges.len()
                && m.coedges.iter().zip(&mesh.coedges).all(|(new, old)| {
                    new.coedge == old.coedge && (new.points == old.points ||
                        new.points.len() == 2 && model.coedges(new.coedge.as_str(), StandardIndex)
                            .is_some_and(|c| lines.contains_key(&c.edge)))
                });
            (preserved && !m.triangles.is_empty()).then_some(m)
        })?;
    if uncertain {
        finish_plane(&mut fixed);
    } else {
        fixed.deviation = fixed.deviation.max(residual);
        if fixed.refinement_exhausted || fixed.deviation > chord || !crate::sphere::matches_trim(&fixed) { return None; }
    }
    join_corner(model, corners, &mut fixed, options);
    // 原始曲边也可能绕过容差顶点。不得因拉直相邻边而撕开已有的闭环。
    if fixed.triangles.is_empty() || crate::sphere::matches_trim(mesh) && !crate::sphere::matches_trim(&fixed) {
        return None;
    }
    Some(fixed)
}

// 容差端点偏离平面时，细分点可能投影到同一单精度坐标，连线就成了
// 垂直于面的短边。只合并面内点，保留原始裁剪点以及整圈有向边。
fn merge_projected(mesh: &mut cadmpeg_tessellate::FaceMesh) {
    use cadmpeg_ir::math::Point3;
    let Some(&normal) = mesh.normals.first() else { return };
    let rounded = |i: usize| {
        let p = mesh.positions[i];
        Point3::new(p.x as f32 as f64, p.y as f32 as f64, p.z as f32 as f64)
    };
    let boundary = |i| mesh.coedges.iter().any(|e| e.points.contains(&mesh.positions[i]));
    let key = |i| {
        let p = rounded(i);
        [p.x, p.y, p.z].map(f64::to_bits)
    };
    // 连续二分的多个面内点可能已经舍入为同一坐标，必须整组处理。
    let mut merge = HashMap::new();
    for &t in &mesh.triangles {
        let [a, b, c] = t.map(rounded);
        let n = b.vector_from(a).cross(c.vector_from(a));
        if n.dot(normal) != 0. || n.norm() == 0. { continue; }
        for j in 0..3 {
            let (u, v) = (t[j], t[(j+1)%3]);
            let edge = rounded(u).vector_from(rounded(v));
            if edge.cross(normal).norm() > f64::EPSILON * edge.norm() { continue; }
            let (from, to) = if boundary(u) { (v, u) } else { (u, v) };
            if !boundary(from) && boundary(to) {
                merge.insert(key(from), to);
            }
        }
    }
    if merge.is_empty() { return; }
    let Some(before) = crate::sphere::boundary_diff(mesh) else { return };
    let mut triangles = Vec::with_capacity(mesh.triangles.len());
    for &old in &mesh.triangles {
        let t = old.map(|i| merge.get(&key(i)).copied().unwrap_or(i));
        if t != old {
            let [a,b,c] = t;
            if a == b || b == c || c == a { continue; }
            let [p,q,r] = t.map(rounded);
            if q.vector_from(p).cross(r.vector_from(p)).dot(normal) <= 0. { return; }
        }
        triangles.push(t);
    }
    std::mem::swap(&mut mesh.triangles, &mut triangles);
    if crate::sphere::boundary_diff(mesh) != Some(before) {
        mesh.triangles = triangles;
    }
}

fn finish_plane(mesh: &mut cadmpeg_tessellate::FaceMesh) {
    merge_projected(mesh);
    // 端点与原始直线的偏差仍然存在，不能将新网格计为已达标。
    mesh.refinement_exhausted = true;
    let Some(ring) = mesh.coedges.iter()
        .find(|e| e.points.len() > 2 && e.points.first() == e.points.last())
    else { return };
    let Some(edges) = crate::sphere::unpaired(mesh) else { return };
    // 闭合曲线和直边环只在一个顶点相接时，展开环可能多连一片。
    // 必须已覆盖全部有向裁剪段，且余下三条边正好构成这个三角形。
    if edges.len() == 3
        && let Some(i) = mesh.triangles.iter().position(|t| {
            let p = t.map(|j| crate::sphere::vertex_key(mesh.positions[j]));
            (0..3).all(|j| edges.contains(&(p[j], p[(j+1)%3])))
        })
    {
        mesh.triangles.swap_remove(i);
    } else if edges.len() == 4 && mesh.coedges.len() == 4 {
        // 连线中间还可能插入面内点。保留闭合曲线内的原片，把另三条
        // 直边恢复成单片，验证所有裁剪段和内部边后才接受。
        let mut ids = mesh.coedges.iter().filter(|e| e.points.len() == 2)
            .filter_map(|e| mesh.positions.iter().position(|p| p == &e.points[0]));
        let (Some(i), Some(j), Some(k)) = (ids.next(), ids.next(), ids.next()) else { return };
        let tri = [i, j, k];
        let [a, b, c] = tri.map(|q| mesh.positions[q]);
        if !tri.iter().any(|&q| mesh.positions[q] == ring.points[0])
            || b.vector_from(a).cross(c.vector_from(a)).dot(mesh.normals[i]) <= 0.
        {
            return;
        }
        let key = |p: &cadmpeg_ir::math::Point3| [p.x, p.y, p.z].map(f64::to_bits);
        let points: HashSet<_> = ring.points.iter().map(key).collect();
        let old = mesh.triangles.clone();
        mesh.triangles.retain(|t| t.iter().all(|&q| points.contains(&key(&mesh.positions[q]))));
        mesh.triangles.push(tri);
        if !crate::sphere::matches_trim(mesh) {
            mesh.triangles = old;
        }
    }
}

// 只对无解、未收敛且覆盖异常、或明确越过裁剪域的面采用原件网格。保留精度提示。
pub(super) fn display_mesh(
    facets: &cadmpeg_codec_inventor::Facets,
    old: Option<&cadmpeg_tessellate::FaceMesh>,
    multi_ring_sphere: Option<&cadmpeg_ir::geometry::analytic::SphereSurface>,
    multi_ring_offset: bool,
    complex_trim: bool,
) -> Option<cadmpeg_tessellate::FaceMesh> {
    use cadmpeg_ir::math::{Point3, Vector3};
    use cadmpeg_tessellate::FaceMesh;
    let positions: Vec<_> = facets.positions.iter().map(|p| {
        let [x,y,z] = p.map(f64::from);
        Point3::new(x,y,z)
    }).collect();
    let normals: Vec<_> = facets.normals.iter().map(|n| {
        let [x,y,z] = n.map(f64::from);
        Vector3::new(x,y,z)
    }).collect();
    let mut triangles = Vec::with_capacity(facets.triangles.len());
    for tri in &facets.triangles {
        let mut t = tri.map(|k| k as usize);
        let [a,b,c] = t.map(|k| positions[k]);
        let n = b.vector_from(a).cross(c.vector_from(a));
        if n.norm() == 0. { continue; }
        if t.iter().map(|&i| n.dot(normals[i])).sum::<f64>() < 0. {
            t.swap(1,2);
        }
        triangles.push(t);
    }
    if triangles.is_empty() { return None; }
    let stored = FaceMesh {
        positions, normals, triangles, coedges: Vec::new(),
        refinement_exhausted: true, deviation: 0.,
    };
    let area = |mesh: &FaceMesh| mesh.triangles.iter().map(|t| {
        let [a,b,c] = t.map(|k| mesh.positions[k]);
        b.vector_from(a).cross(c.vector_from(a)).norm()
    }).sum::<f64>();
    if let Some(mesh) = old {
        let ratio = area(mesh) / area(&stored);
        // 球面跨极点时，多个闭环围成的补域也可能满足弦高。
        // 仅当球冠越过原件所有显示顶点，且偏差远大于弦高时替换。
        if let Some(sphere) = multi_ring_sphere {
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for p in &stored.positions {
                for (j,x) in [p.x,p.y,p.z].into_iter().enumerate() {
                    lo[j] = lo[j].min(x);
                    hi[j] = hi[j].max(x);
                }
            }
            let margin = (0..3).map(|j| hi[j]-lo[j]).fold(0., f64::max) * 0.02 + Options::default().chord;
            let center = sphere.center().get();
            let mut verified = None;
            let outside = mesh.positions.iter().any(|p| {
                if ![p.x,p.y,p.z].into_iter().enumerate()
                    .any(|(j,x)| x > hi[j]+margin || x < lo[j]-margin) {
                    return false;
                }
                // 粗网格的弦三角形可以跨过球面极值而未采到极值点。
                // 从球心沿该方向的射线命中原件三角形，就仍在相同的裁剪域。
                if !*verified.get_or_insert_with(|| !mesh.refinement_exhausted
                    && mesh.deviation <= Options::default().chord
                    && !mesh.coedges.is_empty() && crate::sphere::matches_trim(mesh)) {
                    return true;
                }
                let d = p.vector_from(center);
                !stored.triangles.iter().any(|t| {
                    let [a,b,c] = t.map(|i| stored.positions[i].vector_from(center));
                    let det = a.cross(b).dot(c);
                    if det == 0. { return false; }
                    let sign = det.signum();
                    a.cross(b).dot(d)*sign >= 0. && b.cross(c).dot(d)*sign >= 0.
                        && c.cross(a).dot(d)*sign >= 0.
                })
            });
            if !outside { return None; }
        } else if !(complex_trim && crosses_trim(mesh, &stored)) {
            if !mesh.refinement_exhausted && mesh.deviation <= Options::default().chord { return None; }
            if !multi_ring_offset && (0.9..=1.1).contains(&ratio) { return None; }
        }
    }
    Some(stored)
}

// 自交环面的内叶上，经线绕轴的有向半径为负，参数法线与 Inventor 的面方向相反。
// 若沿用原方向，两个纬圈之间的窄带会被解释为跨过两极的补面。
// 仅在共享此曲面的边界采样都确认位于内叶时翻转，不根据管半径的符号猜测。
fn orient_spindles(ir: &mut CadIr, ctx: &DecodeContext<'_>) -> Result<(), cadmpeg_core::CodecError> {
    let inner: HashSet<_> = spindle_sheet_selections(ir, ctx)?
        .into_iter()
        .filter(|s| s.sheet == Ok(Sheet::Inner) && s.assumption.is_none())
        .map(|s| s.surface)
        .collect();
    if inner.is_empty() {
        return Ok(());
    }
    for face in &mut ir.geometry.faces {
        if inner.contains(&face.surface) {
            face.sense = match face.sense {
                Sense::Forward => Sense::Reversed,
                Sense::Reversed => Sense::Forward,
            };
        }
    }
    Ok(())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为失败面恢复可求值的支撑曲面，并用共享三维边界反求裁剪参数。
//Params: [IN/OUT] ir 当前预览使用的模型
//        [IN] missing 首轮没有生成三角形的面下标
//Note:  对已成功的面不再生成网格，拟合失败仍按缺面报告。
pub(super) fn restore_surfaces(ir: &mut CadIr, missing: &[usize]) {
    let g = &mut ir.geometry;
    let surfaces: HashSet<_> = missing.iter().map(|&i| &g.faces[i].surface).collect();
    let constructions: HashMap<_, _> = g.procedural_surfaces.iter()
        .map(|s| (&s.id, s.definition())).collect();
    let mut restored = HashSet::new();
    for surface in &mut g.surfaces {
        if !surfaces.contains(&surface.id) {
            continue;
        }
        if matches!(surface.geometry, SurfaceGeometry::Solved(
            SolvedSurfaceGeometry::Nurbs(_) | SolvedSurfaceGeometry::Cylinder(_)
        )) {
            restored.insert(&surface.id);
        }
        let SurfaceGeometry::Procedural { construction, cache } = &mut surface.geometry else {
            continue;
        };
        // 无缓存的螺旋面不支持直接反求。按原始路径、截面和导程拟合，给三角化保留弦高余量。
        if cache.is_none()
            && let Some(ProceduralSurfaceDefinition::Helix { construction: helix }) = constructions.get(construction)
            && let Some(tolerance) = PositiveLength::new(Options::default().chord * 0.01)
            && let Ok(nurbs) = helix_surface_nurbs(helix, tolerance)
        {
            *cache = Some(SolvedSurfaceGeometry::Nurbs(nurbs));
        }
        if matches!(cache, Some(SolvedSurfaceGeometry::Nurbs(_))) {
            restored.insert(&surface.id);
        }
    }
    // 原参数曲线可能跨错周期或首尾不合，窄圆柱壁甚至会被丢弃整个环。
    // 螺旋圆截面拟合后也由角度改为有理二次曲线参数。
    // 只去掉这些失败面上的二维参数，保留三维边、方向和所有环，不能直接填满曲面参数域。
    let faces: HashSet<_> = missing.iter().map(|&i| &g.faces[i])
        .filter(|face| restored.contains(&face.surface)).map(|face| &face.id).collect();
    let loops: HashSet<_> = g.loops.iter().filter(|l| faces.contains(&l.face)).map(|l| &l.id).collect();
    for edge in &mut g.coedges {
        if loops.contains(&edge.owner_loop) {
            edge.pcurves.clear();
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将圆、圆弧和椭圆按预览弦高及转角采样。
//Params: [IN] center 平面中心，毫米
//        [IN] axes 长轴方向的单位向量
//        [IN] radii 两个半轴长度，毫米
//        [IN] range 逆时针起止参数，弧度
//Result: 包含两个端点的折线，超过单面顶点预算时返回空序列。
fn arc(center: [f64; 2], axes: [f64; 2], radii: [f64; 2], range: [f64; 2]) -> Vec<[f64; 2]> {
    let options = Options::default();
    let radius = radii[0].max(radii[1]);
    let step = options.angle.min(2.0 * (1.0 - options.chord / radius).clamp(-1.0, 1.0).acos());
    let span = if range[1] < range[0] { range[1] - range[0] + TAU } else { range[1] - range[0] };
    let count = (span / step).ceil() as usize;
    if count == 0 || count >= options.max_vertices {
        return Vec::new();
    }
    (0..=count).map(|i| {
        let (sin, cos) = (range[0] + span * i as f64 / count as f64).sin_cos();
        let (u, v) = (radii[0] * cos, radii[1] * sin);
        [center[0] + u * axes[0] - v * axes[1], center[1] + u * axes[1] + v * axes[0]]
    }).collect()
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按草图自身坐标系生成独立折线，不给开放轮廓补面。
//Params: [IN] sketch 已定位的平面曲线及空间线段，单位毫米
//Result: 线框及显示限制，未读到可显示的线时返回明确原因。
pub(super) fn sketch_mesh(sketch: SketchPreview) -> Result<PartMesh, String> {
    let mut result = PartMesh::default();
    let mut incomplete = sketch.incomplete;
    for (frame, curve) in sketch.planar {
        let points = match curve {
            PlanarCurve::Point(_) => continue,
            PlanarCurve::Line { start, end } => vec![[start.u, start.v], [end.u, end.v]],
            PlanarCurve::Circle { center, radius } =>
                arc([center.u, center.v], [1.0, 0.0], [radius.get(); 2], [0.0, TAU]),
            PlanarCurve::Arc { center, radius, start, end } =>
                arc([center.u, center.v], [1.0, 0.0], [radius.get(); 2], [start.get(), end.get()]),
            PlanarCurve::Ellipse { center, major, radii, range } =>
                arc([center.u, center.v], major.get(), radii.map(|r| r.get()),
                    range.map_or([0.0, TAU], |angles| angles.map(|a| a.get()))),
            _ => Vec::new(),
        };
        if points.is_empty() {
            incomplete = true;
            continue;
        }
        for [u, v] in points {
            let p = frame.origin.get().translated(frame.x_axis.into(), u).translated(frame.y_axis.into(), v);
            result.positions.extend([p.x as f32, p.y as f32, p.z as f32]);
        }
        result.line_ends.push((result.positions.len() / 3) as u32);
    }
    for line in sketch.spatial {
        result.positions.extend(line.into_iter().flatten().map(|c| c as f32));
        result.line_ends.push((result.positions.len() / 3) as u32);
    }
    if result.line_ends.is_empty() {
        return Err("文件中没有可显示的三维零件或草图。".into());
    }
    result.warning = if incomplete {
        "文件中没有三维实体，部分草图元素无法显示。"
    } else {
        "文件中没有三维实体，仅显示草图线条。"
    }.into();
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadmpeg_ir::geometry::analytic::{CircleCurve, CylinderSurface, TorusSurface};
    use cadmpeg_ir::geometry::{Curve, CurveGeometry, SolvedCurveGeometry, Surface};
    use cadmpeg_ir::ids::{CoedgeId, CurveId, EdgeId, LoopId, PointId, ShellId, SurfaceId, VertexId};
    use cadmpeg_ir::math::{Point3, Vector3};
    use cadmpeg_ir::topology::{
        Coedge, Edge, EdgeCarrier, EdgeEnds, Face, FaceLoops, Loop, LoopBoundary, LoopRing, Point, Vertex,
    };
    use cadmpeg_ir::units::FinitePoint3;

    #[test]
    fn piston_extrusion_and_its_rolling_fillet_keep_the_trim_and_chord() {
        let bytes = include_bytes!("../../../tests/fixtures/profile-piston.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        for face in [7, 31, 74] {
            let mut mesh = PartMesh::default();
            let missing = append_faces(&ir, false, [face], &mut mesh, &mut 0, &preview.facets, false);
            assert!(missing.is_empty() && !mesh.indices.is_empty());
            // 不能填满宽 120 mm 的未裁剪拉伸面。
            assert!(mesh.positions.chunks_exact(3).all(|p| p[0].abs() < 28.));
            for tri in mesh.indices.chunks_exact(3) {
                for j in 0..3 {
                    let a = tri[j] as usize * 3;
                    let b = tri[(j + 1) % 3] as usize * 3;
                    let [y, z] = [1, 2].map(|k| {
                        (f64::from(mesh.positions[a + k]) + f64::from(mesh.positions[b + k])) * 0.5
                    });
                    let error = if face == 7 {
                        ((y - 30.8).hypot(z + 24.749733326410936) - 2.).abs()
                    } else {
                        // 两侧裙部关于 XZ 平面对称。按原始二次 Bézier 母线反解高度。
                        let dy = 42.4 - y.abs();
                        let l = 2. * (42.4 - 35.97490199152527);
                        let t = 2. * dy / (l + (l * l + 4. * (13.6 - l) * dy).sqrt());
                        (z + 20.8 * (1. - t).powi(2) + 42.56919985122315 * t * (1. - t)
                            + 23.2 * t * t).abs()
                    };
                    assert!(error <= 0.01, "活塞面 {face} 偏差 {error} mm");
                }
            }
        }
    }

    #[test]
    fn narrow_conical_chamfer_has_no_inverted_triangles() {
        let bytes = include_bytes!("../../../tests/fixtures/profile-piston.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let missing = append_faces(&ir, false, [73], &mut mesh, &mut 0, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        let vector = |data: &[f32], i: u32| {
            let i = 3 * i as usize;
            Vector3::new(data[i].into(), data[i + 1].into(), data[i + 2].into())
        };
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|k| vector(&mesh.positions, tri[k]));
            let [u, v, w] = [0, 1, 2].map(|k| vector(&mesh.normals, tri[k]));
            assert!((b - a).cross(c - a).dot(u + v + w) > 0., "锥面倒角翻转或退化");
            for p in [(a + b).scale(0.5), (b + c).scale(0.5), (c + a).scale(0.5)] {
                assert!((p.x.hypot(p.y) + p.z - 39.75).abs() <= 0.01);
            }
        }
    }

    #[test]
    fn pulley_chamfer_retains_both_rims_when_their_sampling_differs() {
        let bytes = include_bytes!("../../../tests/fixtures/profile-pulley.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [18], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        assert_eq!(uncertain, 0, "两圈分段数不同的锥形倒角仍未收敛");
        let mut boundary = HashSet::new();
        for tri in mesh.indices.chunks_exact(3) {
            for j in 0..3 {
                let (a, b) = (tri[j], tri[(j + 1) % 3]);
                if !boundary.remove(&(b, a)) {
                    assert!(boundary.insert((a, b)));
                }
                let [x, y, z] = [0, 1, 2].map(|k| {
                    (f64::from(mesh.positions[a as usize * 3 + k])
                        + f64::from(mesh.positions[b as usize * 3 + k])) * 0.5
                });
                let r = 8.288348476371775 + (z + 3.924224224191101) * 10_f64.to_radians().tan();
                assert!((x.hypot(y) - r).abs() <= 0.01);
            }
        }
        let mut rings = [0; 2];
        for (a, b) in boundary {
            let z = mesh.positions[a as usize * 3 + 2];
            assert_eq!(z, mesh.positions[b as usize * 3 + 2]);
            rings[usize::from(z > -4.)] += 1;
        }
        assert_eq!(rings, [64, 128]);
    }

    #[test]
    fn cone_trim_reserves_chord_for_curve_offset() {
        use cadmpeg_ir::geometry::analytic::ConeSurface;
        use cadmpeg_ir::scalar::NonNegativeLength;
        let bytes = include_bytes!("../../../tests/fixtures/profile-pulley.ipt");
        let (part, _) = read(bytes).unwrap();
        let (mut ir, _, _) = part.into_parts();
        let face = &ir.geometry.faces[18];
        let surface = ir.geometry.surfaces.iter_mut().find(|s| s.id == face.surface).unwrap();
        let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cone(c)) = &mut surface.geometry else {
            panic!("预期为圆锥侧面");
        };
        // 模拟轮圈的拟合边相对锥面内缩 0.0035 mm。
        *c = ConeSurface::new(c.origin(), *c.frame(),
            NonNegativeLength::new(c.radius().get() + 0.0035).unwrap(), c.ratio(), c.half_angle());
        // 只保留该锥面，避免由不相关的环面或球面触发预采样。
        let face = face.clone();
        ir.geometry.faces.retain(|f| f.id == face.id);
        ir.geometry.surfaces.retain(|s| s.id == face.surface);
        let options = Options::default();
        let index = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
        let mut builder = Tessellator::new(&ir, crate::tolerance::sampling(&ir, options));
        crate::tolerance::sample_trim(&ir, &index, &mut builder, options);
        let mesh = builder.face(&face.id).unwrap();
        assert_eq!(mesh.coedges.len(), 2);
        for edge in &mesh.coedges {
            assert!(edge.points.len() > 2);
            for pair in edge.points.windows(2) {
                let p = pair[0].translated(pair[1].vector_from(pair[0]), 0.5);
                let r = 8.291848476371775 + (p.z + 3.924224224191101) * 10_f64.to_radians().tan();
                let gap = (p.x.hypot(p.y) - r).abs() * 10_f64.to_radians().cos();
                assert!(gap <= options.chord, "锥面共享边中点偏差 {gap} mm");
            }
        }
        let mut output = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [0], &mut output, &mut uncertain, &HashMap::new(), false);
        assert!(missing.is_empty() && !output.indices.is_empty());
        for tri in output.indices.chunks_exact(3) {
            for j in 0..3 {
                let a = tri[j] as usize * 3;
                let b = tri[(j + 1) % 3] as usize * 3;
                let [x, y, z] = [0, 1, 2].map(|k| {
                    (f64::from(output.positions[a + k]) + f64::from(output.positions[b + k])) * 0.5
                });
                let r = 8.291848476371775 + (z + 3.924224224191101) * 10_f64.to_radians().tan();
                let gap = (x.hypot(y) - r).abs() * 10_f64.to_radians().cos();
                assert!(gap <= options.chord, "独立锥面偏差 {gap} mm");
            }
        }
        assert_eq!(uncertain, 0);
    }

    #[test]
    fn t_slot_bore_has_only_one_wall_across_the_unfolding_seam() {
        let bytes = include_bytes!("../../../tests/fixtures/t-slot-bore.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [8], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty());
        // 在 z=0 截取孔壁。正 x 半平面上的每条径向射线只应穿过一层。
        for slope in [0.25, 0.28, 0.31, 0.33] {
            let mut hits = 0;
            for tri in mesh.indices.chunks_exact(3) {
                let mut sides = Vec::new();
                for j in 0..3 {
                    let a = &mesh.positions[3 * tri[j] as usize..];
                    let b = &mesh.positions[3 * tri[(j + 1) % 3] as usize..];
                    if (a[2] > 0.) != (b[2] > 0.) {
                        let u = a[2] / (a[2] - b[2]);
                        let [x, y] = [0, 1].map(|k| a[k] + u * (b[k] - a[k]));
                        if x > 0. {
                            sides.push(y + slope * x);
                        }
                    }
                }
                if sides.len() == 2 && sides[0] * sides[1] < 0. {
                    hits += 1;
                }
            }
            assert_eq!(hits, 1, "孔壁重叠或缺失，斜率 {slope}");
        }
        assert_eq!(uncertain, 0);
    }

    #[test]
    fn rotor_cylinder_keeps_the_short_axial_edge_at_the_seam() {
        let bytes = include_bytes!("../../../tests/fixtures/slotted-rotor.ipt");
        let (part, _) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let index = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
        let face = &ir.geometry.faces[0];
        let options = Options::default();
        let mut builder = Tessellator::new(&ir, crate::tolerance::sampling(&ir, options));
        crate::tolerance::sample_trim(&ir, &index, &mut builder, options);
        let original = builder.face(&face.id).unwrap();
        let mesh = crate::strips::repair(&ir, &index, face, Some(&original), options)
            .unwrap_or_else(|| original.clone());
        // 槽壁上长约 0.108 mm 的轴向边必须直接连接两个端点。
        let at = |i: usize, z: f64| {
            let p = mesh.positions[i];
            (p.x - 43.948937).abs() < 1e-5 && (p.y + 23.843048).abs() < 1e-5 && (p.z - z).abs() < 1e-5
        };
        assert!(mesh.triangles.iter().any(|t| (0..3).any(|i| {
            at(t[i], -14.673429) && at(t[(i + 1) % 3], -14.565617)
        })), "展开缝缺少轴向槽边");
        assert_eq!(mesh.coedges, original.coedges);
        assert!(crate::sphere::matches_trim(&mesh));
        assert!(!mesh.refinement_exhausted);
    }

    #[test]
    fn cylinder_seam_does_not_span_the_roller_slot() {
        let bytes = include_bytes!("../../../tests/fixtures/slotted-roller.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [2, 11], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        // 侧视图中槽宽 0.2 mm，槽底位于 z=2.5。检查三角形三边与
        // 槽内横截面的交点，顶点都在槽外时仍可能跨过槽口。
        for tri in mesh.indices.chunks_exact(3) {
            for j in 0..3 {
                let a = 3 * tri[j] as usize;
                let b = 3 * tri[(j + 1) % 3] as usize;
                let (z0, z1) = (mesh.positions[a + 2], mesh.positions[b + 2]);
                if z0 <= 2. && z1 > 2. || z1 <= 2. && z0 > 2. {
                    let t = (2. - z0) / (z1 - z0);
                    let y = mesh.positions[a + 1] * (1. - t) + mesh.positions[b + 1] * t;
                    assert!(y.abs() >= 0.099999, "圆柱面跨过槽口 y={y} mm");
                }
            }
        }
        assert_eq!(uncertain, 0);
    }

    #[test]
    fn horn_torus_uses_the_limiting_normal_for_each_sector() {
        for (bytes, i) in [
            (include_bytes!("../../../tests/fixtures/switch-contact.ipt").as_slice(), 9),
            (include_bytes!("../../../tests/fixtures/horn-corner.ipt").as_slice(), 261),
        ] {
            let (part, _) = read(bytes).unwrap();
            let (ir, _, _) = part.into_parts();
            let index = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
            let face = &ir.geometry.faces[i];
            let options = Options::default();
            let mut builder = Tessellator::new(&ir, crate::tolerance::sampling(&ir, options));
            crate::tolerance::sample_trim(&ir, &index, &mut builder, options);
            let original = builder.face(&face.id).unwrap();
            let mesh = crate::strips::repair(&ir, &index, face, Some(&original), options)
                .unwrap_or_else(|| original.clone());
            assert!(!mesh.triangles.is_empty() && crate::sphere::matches_trim(&mesh));
            assert_eq!(mesh.coedges, original.coedges);
            for tri in &mesh.triangles {
                let [a, b, c] = tri.map(|j| mesh.positions[j]);
                let [x, y, z] = tri.map(|j| mesh.normals[j]);
                let normal = b.vector_from(a).cross(c.vector_from(a));
                assert!([x, y, z].into_iter().all(|n| normal.dot(n) > 0.), "面 {i} 尖点翻面");
                let cos = x.dot(y).min(y.dot(z)).min(z.dot(x));
                assert!(cos >= options.angle.cos(), "面 {i} 尖点法线跳变 {} rad", cos.acos());
            }
            assert!(!mesh.refinement_exhausted);
        }
    }

    #[test]
    fn motor_hub_torus_keeps_both_the_chord_and_the_normal_limit() {
        let bytes = include_bytes!("../../../tests/fixtures/motor-hub.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let face = &ir.geometry.faces[170];
        let surface = ir.geometry.surfaces.iter().find(|s| s.id == face.surface).unwrap();
        let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Torus(t)) = &surface.geometry else {
            panic!("预期为轮毂圆角");
        };
        let o = t.center().get();
        let axis = *t.frame().axis().as_raw();
        let options = Options::default();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [170], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        let vector = |data: &[f32], i: u32| {
            let j = 3 * i as usize;
            Vector3::new(data[j].into(), data[j + 1].into(), data[j + 2].into())
        };
        for tri in mesh.indices.chunks_exact(3) {
            for j in 0..3 {
                let (a, b) = (tri[j], tri[(j + 1) % 3]);
                let p = (vector(&mesh.positions, a) + vector(&mesh.positions, b)).scale(0.5)
                    - Vector3::new(o.x, o.y, o.z);
                let rho = p.cross(axis).norm() - t.major_radius().get();
                let gap = (rho.hypot(p.dot(axis)) - t.minor_radius().get().abs()).abs();
                assert!(gap <= options.chord, "轮毂圆角弦高 {gap} mm");
                let cos = vector(&mesh.normals, a).dot(vector(&mesh.normals, b));
                assert!(cos >= options.angle.cos() - 1e-6, "轮毂圆角法线夹角 {} rad", cos.acos());
            }
        }
        assert_eq!(uncertain, 0);
    }

    #[test]
    fn fillet_sampling_preserves_the_adjacent_flat_contacts() {
        let bytes = include_bytes!("../../../tests/fixtures/board-fillet.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [1856, 2338, 2340], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        assert_eq!(uncertain, 0, "圆角及相邻平面必须同时满足精度要求");
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|j| {
                let k = 3 * tri[j] as usize;
                let p = &mesh.positions[k..k + 3];
                Vector3::new(p[0].into(), p[1].into(), p[2].into())
            });
            let k = 3 * tri[0] as usize;
            let n = &mesh.normals[k..k + 3];
            assert!((b - a).cross(c - a).dot(Vector3::new(n[0].into(), n[1].into(), n[2].into())) > 0.);
        }
    }

    #[test]
    fn torus_trim_limits_surface_normals_even_when_the_curve_is_flat() {
        let bytes = include_bytes!("../../../tests/fixtures/mount-blends.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        for i in [0, 18] {
            let mut mesh = PartMesh::default();
            let mut uncertain = 0;
            let missing = append_faces(&ir, false, [i], &mut mesh, &mut uncertain, &preview.facets, false);
            assert!(missing.is_empty() && !mesh.indices.is_empty());
            for tri in mesh.indices.chunks_exact(3) {
                let [a, b, c] = [0, 1, 2].map(|j| {
                    let k = 3 * tri[j] as usize;
                    let n = &mesh.normals[k..k + 3];
                    Vector3::new(n[0].into(), n[1].into(), n[2].into())
                });
                let cos = a.dot(b).min(a.dot(c)).min(b.dot(c));
                assert!(cos >= Options::default().angle.cos() - 1e-6,
                    "圆角面 {i} 法线夹角 {} rad", cos.acos());
            }
            assert_eq!(uncertain, 0);
        }
    }

    #[test]
    fn round_helical_threads_stay_on_their_turn_across_the_profile_seam() {
        let bytes = include_bytes!("../../../tests/fixtures/round-threads.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (mut ir, _, _) = part.into_parts();
        let faces = [4, 5, 9, 10];
        restore_surfaces(&mut ir, &faces);
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, faces, &mut mesh, &mut uncertain, &preview.facets, true);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        let vector = |data: &[f32], i: u32| {
            let i = 3 * i as usize;
            Vector3::new(data[i].into(), data[i + 1].into(), data[i + 2].into())
        };
        for tri in mesh.indices.chunks_exact(3) {
            let [a,b,c] = [0,1,2].map(|k| vector(&mesh.positions, tri[k]));
            let [u,v,w] = [0,1,2].map(|k| vector(&mesh.normals, tri[k]));
            assert!((b-a).cross(c-a).dot(u+v+w) > 0., "圆弧牙侧翻折");
            assert!(u.dot(v).min(v.dot(w)).min(w.dot(u)) >= Options::default().angle.cos() - 1e-6,
                "牙底或牙顶法线跳变");
            for p in [(a+b).scale(0.5), (b+c).scale(0.5), (a+c).scale(0.5)] {
                let r = p.x.hypot(if p.y > 15. {p.y - 30.} else {p.y});
                assert!((2.2485..=2.3194).contains(&r) || (2.9395..=3.01).contains(&r),
                    "螺纹跨圈，弦中点半径 {r} mm");
            }
        }
        assert_eq!(uncertain, 0);
    }
    #[test]
    fn helical_flanks_have_no_inverted_triangles() {
        let bytes = include_bytes!("../../../tests/fixtures/helical-bores.ipt");
        check_orientation(bytes, [4, 10, 13, 19, 21, 34, 40, 45], true);
    }

    #[test]
    fn periodic_ball_path_preserves_the_bearing_fillet_normals() {
        check_rolling_normals(include_bytes!("../../../tests/fixtures/bearing-fillet.ipt"),
            [0, 3, 10, 12, 15, 21, 25, 26]);
    }

    #[test]
    fn open_ball_path_preserves_the_shaft_fillet_normals() {
        check_rolling_normals(include_bytes!("../../../tests/fixtures/shaft-fillet.ipt"),
            [0, 4, 16, 23, 26, 29, 30, 31]);
    }

    fn check_rolling_normals(bytes: &[u8], faces: [usize; 8]) {
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        for i in faces {
            let mut mesh = PartMesh::default();
            let mut uncertain = 0;
            let missing = append_faces(&ir, false, [i], &mut mesh, &mut uncertain, &preview.facets, false);
            assert!(missing.is_empty() && !mesh.indices.is_empty());
            assert_eq!(uncertain, 0, "圆角面 {i} 未收敛");
            let vector = |data: &[f32], k: u32| {
                let k = 3 * k as usize;
                Vector3::new(data[k].into(), data[k + 1].into(), data[k + 2].into())
            };
            for tri in mesh.indices.chunks_exact(3) {
                let [a, b, c] = [0, 1, 2].map(|k| vector(&mesh.positions, tri[k]));
                let [u, v, w] = [0, 1, 2].map(|k| vector(&mesh.normals, tri[k]));
                assert!((b - a).cross(c - a).dot(u + v + w) > 0., "圆角面 {i} 翻转");
                let cos = u.dot(v).min(v.dot(w)).min(w.dot(u));
                assert!(cos >= Options::default().angle.cos() - 1e-6, "圆角面 {i} 的法线突变");
            }
        }
    }

    #[test]
    fn pierced_rim_keeps_the_opening_and_both_bands() {
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/pierced-rim.ipt")).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [24], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        assert_eq!(uncertain, 0, "带内孔的轮辐曲面未收敛");
        assert!(mesh.positions.len() / 3 <= Options::default().max_vertices);
        let vector = |data: &[f32], k: u32| {
            let k = 3 * k as usize;
            Vector3::new(data[k].into(), data[k + 1].into(), data[k + 2].into())
        };
        // z=30 处沿 Y 投影，内孔两端约为 x=-420.62 和 -215.41 mm。
        let mut hits = [0; 3];
        // x=-292.735 的截面上，相邻孔壁的三维共边位于 z=124.825 mm。
        let mut rim = f64::INFINITY;
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|k| vector(&mesh.positions, tri[k]));
            let [u, v, w] = [0, 1, 2].map(|k| vector(&mesh.normals, tri[k]));
            assert!((b - a).cross(c - a).dot(u + v + w) > 0.);
            assert!(u.dot(v).min(v.dot(w)).min(w.dot(u)) >= Options::default().angle.cos() - 1e-6);
            for (p, q) in [(a, b), (b, c), (c, a)] {
                if (p.x > -292.735) != (q.x > -292.735) {
                    let z = p.z + (q.z - p.z) * (-292.735 - p.x) / (q.x - p.x);
                    if z > 0. {
                        rim = rim.min(z);
                    }
                }
            }
            for (j, x) in [-440., -320., -208.].into_iter().enumerate() {
                let side = [(a, b), (b, c), (c, a)].map(|(p, q)| {
                    (q.x - p.x) * (30. - p.z) - (q.z - p.z) * (x - p.x)
                });
                if side.iter().all(|&d| d > 0.) || side.iter().all(|&d| d < 0.) {
                    hits[j] += 1;
                }
            }
        }
        assert_eq!(hits, [1, 0, 1]);
        assert!((rim - 124.825).abs() <= Options::default().chord, "轮辐与孔壁分离，边界 z={rim}");
    }

    #[test]
    fn wrist_support_collapses_both_poles_without_reversed_slivers() {
        check_orientation(include_bytes!("../../../tests/fixtures/wrist-support.ipt"), [0], false);
    }

    #[test]
    fn connector_fillet_keeps_trim_endpoints_without_folded_columns() {
        check_orientation(include_bytes!("../../../tests/fixtures/connector-fillet.ipt"), [8, 32], false);
    }

    #[test]
    fn skewed_socket_screw_thread_keeps_both_triangles_facing_outward() {
        check_orientation(include_bytes!("../../../tests/fixtures/socket-thread.ipt"), [19], false);
    }

    #[test]
    fn coil_keeps_the_precise_winding_within_the_vertex_budget() {
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/coil-strip.ipt")).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [5], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        assert_eq!(uncertain, 0, "不应退回原存的粗网格");
        assert!(mesh.positions.len() / 3 <= Options::default().max_vertices);
        for tri in mesh.indices.chunks_exact(3) {
            let point = |j: usize| {
                let k = 3 * tri[j] as usize;
                Vector3::new(mesh.positions[k].into(), mesh.positions[k + 1].into(), mesh.positions[k + 2].into())
            };
            let (a, b, c) = (point(0), point(1), point(2));
            assert!((b - a).cross(c - a).norm() > 0., "线圈有退化三角形");
        }
    }

    #[test]
    fn trimmed_nut_thread_respects_chord_and_corner_angles() {
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/threaded-hex-nut.ipt")).unwrap();
        let (ir, _, _) = part.into_parts();
        let vector = |data: &[f32], i: u32| {
            let i = 3 * i as usize;
            Vector3::new(data[i].into(), data[i + 1].into(), data[i + 2].into())
        };
        for i in [4, 9, 10, 13, 15, 17, 19] {
            let mut mesh = PartMesh::default();
            let mut uncertain = 0;
            let missing = append_faces(&ir, false, [i], &mut mesh, &mut uncertain, &preview.facets, false);
            assert!(missing.is_empty() && !mesh.indices.is_empty());
            for tri in mesh.indices.chunks_exact(3) {
                let [a, b, c] = [0, 1, 2].map(|j| vector(&mesh.positions, tri[j]));
                let [u, v, w] = [0, 1, 2].map(|j| vector(&mesh.normals, tri[j]));
                if i == 4 {
                    // 牙顶在半径 2.512861 mm 的圆柱上，末段原来切入内孔 0.033 mm。
                    for p in [(a + b).scale(0.5), (b + c).scale(0.5), (a + c).scale(0.5)] {
                        let r = p.x.hypot(p.y);
                        assert!((r - 2.512861).abs() <= Options::default().chord, "牙顶弦中点半径 {r}");
                    }
                }
                assert!((b - a).cross(c - a).dot(u + v + w) > 0., "面 {i} 翻转或退化");
                let cos = u.dot(v).min(v.dot(w)).min(w.dot(u));
                assert!(cos >= Options::default().angle.cos() - 1e-6, "面 {i} 法线夹角 {}", cos.acos());
            }
            assert_eq!(uncertain, 0);
        }
    }

    #[test]
    fn oblique_thread_end_keeps_the_inner_turn_facing_outward() {
        // 斜切端的两条长边分别有 616 和 560 段，原剖分在内侧翻折。
        check_orientation(include_bytes!("../../../tests/fixtures/oblique-thread.ipt"), [46], false);
    }

    #[test]
    fn long_lead_screw_flanks_stay_on_the_same_turn_at_both_ends() {
        check_orientation(include_bytes!("../../../tests/fixtures/long-lead-screw.ipt"), [9, 11], true);
    }

    #[test]
    fn long_lead_screw_root_keeps_both_rims_and_the_cylindrical_wall() {
        let (part, _) = read(include_bytes!("../../../tests/fixtures/long-lead-screw.ipt")).unwrap();
        let (ir, _, _) = part.into_parts();
        let options = Options::default();
        let face = &ir.geometry.faces[1];
        let surface = ir.geometry.surfaces.iter().find(|s| s.id == face.surface).unwrap();
        let mut builder = Tessellator::new(&ir, Options {
            max_vertices: 0, ..crate::tolerance::sampling(&ir, options)
        });
        let mut wall = builder.face(&face.id).unwrap();
        let rings = face.loops.stated().count();
        assert_eq!(rings, 2);
        crate::rims::trimmed_band(&surface.geometry, face.sense, rings, &mut wall, options).unwrap();
        assert!(crate::sphere::matches_trim(&wall));
        assert!(!wall.triangles.is_empty());
        for t in &wall.triangles {
            let [a, b, c] = t.map(|i| crate::sphere::rounded(wall.positions[i], Point3::new(0., 0., 0.)));
            let mid = (a + b + c).scale(1. / 3.);
            assert!((mid.x.hypot(mid.z) - 4.).abs() <= options.chord);
            assert!((b - a).cross(c - a).dot(Vector3::new(mid.x, 0., mid.z)) > 0.);
        }
    }

    #[test]
    fn helical_probe_preserves_refined_shared_edges_on_nearby_flanks() {
        check_orientation(include_bytes!("../../../tests/fixtures/refined-flanks.ipt"), [6, 8], true);
    }

    #[test]
    fn threaded_cone_retains_the_valid_annulus_at_the_grease_fitting() {
        check_orientation(include_bytes!("../../../tests/fixtures/threaded-cone.ipt"), [0], false);
    }

    #[test]
    fn trimmed_helix_flanks_preserve_winding_at_oblique_ends() {
        check_orientation(include_bytes!("../../../tests/fixtures/imperial-thread.ipt"), [0, 4, 6], true);
    }

    #[test]
    fn spring_flank_keeps_its_winding_even_without_a_chord_warning() {
        check_orientation(include_bytes!("../../../tests/fixtures/flat-wire-spring.ipt"), [8], true);
    }

    #[test]
    fn interrupted_thread_keeps_triangular_and_folded_ends_on_the_correct_turn() {
        check_orientation(
            include_bytes!("../../../tests/fixtures/interrupted-thread.ipt"),
            [8, 17, 21, 45, 86, 147, 196, 217],
            true,
        );
    }

    #[test]
    fn interrupted_thread_checks_interior_chords_against_the_original_pitch() {
        let (part, _) = read(include_bytes!("../../../tests/fixtures/interrupted-thread.ipt")).unwrap();
        let (mut ir, _, _) = part.into_parts();
        restore_surfaces(&mut ir, &[17]);
        let options = Options::default();
        let index = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
        let mut builder = Tessellator::new(&ir, crate::tolerance::sampling(&ir, options));
        let mut faces = crate::trimmed::round_threads(&ir, &index, &mut builder, options, true);
        let mesh = faces.remove(&ir.geometry.faces[17].id).unwrap();
        // 两条螺旋边之间的内部弦。原始半径 8.75 mm，每转升高 1.5 mm，
        // 牙侧沿径向每收缩 1 mm，轴向下降 0.5 mm。
        check_thread_chords(&mesh, |u, v| {
            let drop = u * 20f64.sqrt();
            let r = 8.75 - 2. * drop;
            let h = -0.75 + 1.5 * v / std::f64::consts::TAU - drop;
            Point3::new(r * v.cos(), h, -r * v.sin())
        });
    }

    #[test]
    fn imperial_thread_checks_repaired_chords_against_the_original_pitch() {
        let (part, _) = read(include_bytes!("../../../tests/fixtures/imperial-thread.ipt")).unwrap();
        let (mut ir, _, _) = part.into_parts();
        restore_surfaces(&mut ir, &[0, 4, 6]);
        let options = Options::default();
        let index = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
        let mut builder = Tessellator::new(&ir, crate::tolerance::sampling(&ir, options));
        crate::trimmed::round_threads(&ir, &index, &mut builder, options, true);
        crate::trimmed::sample_strips(&ir, &index, &mut builder, options);
        let face = &ir.geometry.faces[6];
        let old = builder.face(&face.id).unwrap();
        let mesh = crate::strips::repair(&ir, &index, face, Some(&old), options).unwrap();
        // 32 牙/英寸，导程 0.79375 mm，轴向沿 X。
        check_thread_chords(&mesh, |u, v| {
            let r = 11.476620209841313 * (1. + 0.7545996887148128 * u);
            let x = -0.69453125 + 0.79375 * v / std::f64::consts::TAU + 5. * u;
            Point3::new(x, r * v.cos(), r * v.sin())
        });
    }

    fn check_thread_chords(mesh: &cadmpeg_tessellate::FaceMesh, surface: impl Fn(f64, f64) -> Point3) {
        let key = |p: Point3| [p.x, p.y, p.z].map(f64::to_bits);
        let boundary: HashMap<_, _> = mesh.coedges.iter()
            .flat_map(|e| e.points.iter().zip(&e.uv).map(|(&p, &uv)| (key(p), uv))).collect();
        let mut checked = 0;
        for t in &mesh.triangles {
            for i in 0..3 {
                let [a, b] = [t[i], t[(i + 1) % 3]].map(|j| mesh.positions[j]);
                if let (Some(x), Some(y)) = (boundary.get(&key(a)), boundary.get(&key(b))) {
                    let u = (x[0] + y[0]) * 0.5;
                    let v = (x[1] + y[1]) * 0.5;
                    let p = surface(u, v);
                    let gap = (crate::sphere::rounded(a, p) + crate::sphere::rounded(b, p)).norm() * 0.5;
                    assert!(gap <= Options::default().chord, "螺旋面弦中点偏差 {gap} mm");
                    checked += 1;
                }
            }
        }
        assert!(checked > 0);
    }

    #[test]
    fn split_lead_screw_flanks_keep_their_winding_and_chord() {
        check_orientation(include_bytes!("../../../tests/fixtures/split-lead-screw.ipt"), [8, 36, 80], false);
    }

    #[test]
    fn oblique_screw_trim_keeps_the_end_segment_within_chord() {
        check_orientation(include_bytes!("../../../tests/fixtures/split-socket-screw.ipt"), [24], false);
    }

    #[test]
    fn helical_wall_with_axial_end_keeps_both_turns_on_the_cylinder() {
        // 一段母线的经度完全相等，另一段累加三十余圈后相差一个浮点间距。
        check_orientation(include_bytes!("../../../tests/fixtures/split-lead-screw.ipt"), [85, 102], false);
    }

    #[test]
    fn orthogonal_taper_follows_the_support_normal_on_both_sides_of_the_knob() {
        check_orientation(include_bytes!("../../../tests/fixtures/orthogonal-knob.ipt"), [1, 18], false);
    }

    #[test]
    fn split_taper_tip_keeps_both_segments_on_each_fan_blade() {
        check_orientation(
            include_bytes!("../../../tests/fixtures/split-taper-fan.ipt"),
            [1, 12, 13, 18, 39, 42],
            false,
        );
    }

    #[test]
    fn crank_extrusion_preserves_both_trims_along_the_profile() {
        // 两侧分别由多段曲线构成，沿 U 推进，末端有恒定 U 的母线。
        check_orientation(include_bytes!("../../../tests/fixtures/crank-extrusion.ipt"), [79], false);
    }

    #[test]
    fn d_sub_screw_keeps_the_trimmed_flank_facing_outward() {
        // 二次加密后共边中点仍偏离曲面，不能改用折返的网格。
        check_orientation(include_bytes!("../../../tests/fixtures/d-sub-screw.ipt"), [5], false);
    }

    #[test]
    fn crank_curved_strip_keeps_the_short_end_facing_outward() {
        // 双向弯曲的窄面，短端的四段采样点几乎沿同一条参数线。
        check_orientation(include_bytes!("../../../tests/fixtures/crank-extrusion.ipt"), [63], false);
    }

    #[test]
    fn crank_long_rings_keep_their_orientation_and_project_from_any_start() {
        // 39 段闭合参数环、断开的参数环，以及三维采样起点轮换一段的 46 段环。
        check_orientation(include_bytes!("../../../tests/fixtures/crank-extrusion.ipt"), [70, 89, 99], false);
    }

    #[test]
    fn crank_poles_keep_sector_normals_and_outward_triangles() {
        // 一个接点在参数域覆盖整个端列，另一端的两侧还能有微小的拟合偏差。
        check_orientation(include_bytes!("../../../tests/fixtures/crank-pole.ipt"), [26, 35], false);
    }

    #[test]
    fn cable_shoe_three_edge_poles_keep_the_curved_corners() {
        check_orientation(include_bytes!("../../../tests/fixtures/cable-shoe.ipt"), [31, 42], false);
    }

    #[test]
    fn connector_tolerant_endpoints_do_not_fold_or_exhaust_plane_edges() {
        // 11 号面的两条直线和 72 号面的拟合曲线都偏离容差顶点。
        check_orientation(include_bytes!("../../../tests/fixtures/connector-edge.ipt"), [11, 72], false);
    }

    #[test]
    fn led_adjacent_planes_share_the_same_straight_trim_despite_vertex_tolerance() {
        let (part, mut preview) = read(include_bytes!("../../../tests/fixtures/led-tolerant-edge.ipt")).unwrap();
        let (ir, _, _) = part.into_parts();
        let model = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
        let edge = model.edges("inventor:brep:entity#662", cadmpeg_ir::index::StandardIndex).unwrap();
        let [a, b] = crate::rolling::ends(&model, edge).unwrap();
        for face in [25, 30] {
            let mut mesh = PartMesh::default();
            let mut uncertain = 0;
            let missing = append_faces(&ir, false, [face], &mut mesh, &mut uncertain, &preview.facets, false);
            assert!(missing.is_empty());
            let point = |j: u32| {
                let k = 3 * j as usize;
                let p = &mesh.positions[k..];
                cadmpeg_ir::math::Point3::new(p[0].into(), p[1].into(), p[2].into())
            };
            let mut count = 0;
            for t in mesh.indices.chunks_exact(3) {
                for j in 0..3 {
                    let (p, q) = (point(t[j]), point(t[(j + 1) % 3]));
                    if p.distance(a).max(q.distance(b)).min(p.distance(b).max(q.distance(a))) < 1e-5 {
                        count += 1;
                    }
                }
            }
            assert_eq!(count, 1, "面 {face} 没有沿共用端点闭合");
            if face == 25 {
                let mut builder = Tessellator::new(&ir, crate::tolerance::sampling(&ir, Options::default()));
                let original = builder.face(&ir.geometry.faces[face].id).unwrap();
                let curve = original.coedges.iter().find(|c|
                    c.coedge.as_str() == "inventor:brep:entity#385").unwrap();
                for p in &curve.points {
                    assert!(mesh.indices.iter().any(|&j| point(j).distance(*p) < 1e-5),
                        "修正直线不应降低相邻曲边采样精度 {p:?}");
                }
            }
            assert_eq!(uncertain, 1, "原始直线与顶点偏差超过 0.01 mm，必须保留告警");
            if face == 25 {
                // 原件可能在直边一侧保留端点重复的零面积片。它没有覆盖这条边。
                let facets = preview.facets.get_mut(&ir.geometry.faces[face].id).unwrap();
                let index = |p: Point3| facets.positions.iter().position(|v| {
                    let [x, y, z] = v.map(f64::from);
                    p.distance(Point3::new(x, y, z)) < 1e-5
                }).unwrap() as u32;
                let (i, j) = (index(a), index(b));
                facets.triangles.push([i, j, i]);
            }
        }
    }

    #[test]
    fn touching_plane_keeps_both_lobes_without_a_triangle_across_the_contact() {
        use cadmpeg_tessellate::{CoedgeTrace, FaceMesh};
        // 端点 0 和 3 重合，闭合曲线 0-1-2-0 与直边环 3-4-5-3 只接触于一点。
        let positions: Vec<_> = [(0.,0.), (1.,0.), (0.,1.), (0.,0.), (-1.,0.), (-1.,-1.)]
            .into_iter().map(|(x,y)| Point3::new(x,y,0.)).collect();
        let coedges = [vec![0,1,2,0], vec![3,4], vec![4,5], vec![5,3]].into_iter()
            .enumerate().map(|(i, ids)| CoedgeTrace {
                coedge: CoedgeId::mint(format!("test:ipt:contact#{i}")).unwrap(),
                uv: vec![], points: ids.into_iter().map(|j| positions[j]).collect(),
                from_pcurve: false, derived: None,
            }).collect();
        let mut mesh = FaceMesh {
            normals: vec![Vector3::new(0.,0.,1.); 6], positions, coedges,
            triangles: vec![[0,1,2], [3,4,5], [5,0,2]],
            deviation: 0.16, refinement_exhausted: true,
        };
        finish_plane(&mut mesh);
        assert_eq!(mesh.triangles, [[0,1,2], [3,4,5]]);
        assert!(crate::sphere::matches_trim(&mesh));
        assert!(mesh.refinement_exhausted);

        // 网格器也可能在错误的连线上插入偏离直边的点，外露的边会从三条变为四条。
        mesh.positions.push(Point3::new(-0.4, -0.5, 0.));
        mesh.normals.push(Vector3::new(0.,0.,1.));
        mesh.triangles = vec![[0,1,2], [5,6,4], [6,3,4], [5,0,2]];
        finish_plane(&mut mesh);
        assert_eq!(mesh.triangles.len(), 2);
        assert!(crate::sphere::matches_trim(&mesh));
        assert!(mesh.triangles.iter().all(|t| !t.contains(&6)));
    }

    #[test]
    fn trimmer_plane_has_no_perpendicular_triangles_after_rounding() {
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/trimmer-plane.ipt")).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        assert!(append_faces(&ir, false, [221], &mut mesh, &mut uncertain, &preview.facets, false).is_empty());
        assert_eq!(uncertain, 1);
        assert!(!mesh.indices.is_empty());
        for t in mesh.indices.chunks_exact(3) {
            let point = |j: u32| {
                let p = &mesh.positions[j as usize * 3..];
                Point3::new(p[0].into(), p[1].into(), p[2].into())
            };
            let [a, b, c] = [t[0], t[1], t[2]].map(point);
            assert!(b.vector_from(a).cross(c.vector_from(a)).y > 0., "平面上出现立片或翻面 {a:?} {b:?} {c:?}");
        }
    }

    #[test]
    fn folded_pole_on_knob_preserves_winding_without_a_chord_warning() {
        check_orientation(include_bytes!("../../../tests/fixtures/orthogonal-knob.ipt"), [16], false);
    }

    #[test]
    fn folded_poles_on_cover_keep_both_fillet_tips_after_shared_sampling() {
        check_orientation(include_bytes!("../../../tests/fixtures/pole-cover.ipt"), [144, 200], false);
    }

    #[test]
    fn screw_drive_plane_curves_meet_the_cone_without_folding() {
        check_orientation(include_bytes!("../../../tests/fixtures/drive-screw.ipt"), [6, 8, 9, 20, 26], false);
    }

    #[test]
    fn pointed_cones_close_the_apex_and_follow_the_reversing_trim() {
        let cover = include_bytes!("../../../tests/fixtures/pole-cover.ipt");
        check_orientation(cover, [55, 130], false);
        check_orientation(include_bytes!("../../../tests/fixtures/cone-housing.ipt"), [17], false);
    }

    #[test]
    fn pointed_cones_keep_the_elliptic_fan_sectors_open() {
        let fan = include_bytes!("../../../tests/fixtures/elliptic-fan.ipt");
        check_orientation(fan, [3, 6, 18, 26], false);
    }

    #[test]
    fn crank_pole_keeps_consistent_edges_after_f32_rounding() {
        let bytes = include_bytes!("../../../tests/fixtures/valve-crank.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [17, 19], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        let point = |i: u32| std::array::from_fn::<_, 3, _>(|k| mesh.positions[i as usize * 3 + k].to_bits());
        let mut edges = std::collections::HashSet::new();
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|k| point(tri[k]));
            for edge in [(a, b), (b, c), (c, a)] {
                assert!(edges.insert(edge), "相邻三角形重复使用同向边");
            }
        }
        assert_eq!(uncertain, 0);
    }

    #[test]
    fn shared_short_chord_preserves_the_cone_and_thread_without_a_gap() {
        let bytes = include_bytes!("../../../tests/fixtures/probe-thread.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (mut ir, _, _) = part.into_parts();
        let mesh = mesh_with_display(&mut ir, false, &preview.facets);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        // 螺纹收尾与锥面只共享这一条短边，导出后须一正一反各出现一次。
        let ends = [[0.86678666_f32, 1.4227568, -5.], [0.88705695, 1.4118366, -5.0007997]];
        let mut count = [0; 2];
        for t in mesh.indices.chunks_exact(3) {
            for j in 0..3 {
                let at = |k: usize| {
                    let i = t[k % 3] as usize * 3;
                    &mesh.positions[i..i+3]
                };
                for k in 0..2 {
                    if at(j) == ends[k] && at(j+1) == ends[1-k] { count[k] += 1; }
                }
            }
        }
        assert_eq!(count, [1, 1]);
    }

    #[test]
    fn rebuilt_cone_confirms_the_rim_with_the_adjoining_face() {
        check_orientation(include_bytes!("../../../tests/fixtures/clear-beak.ipt"), [1], false);
    }

    #[test]
    fn solved_blend_poles_keep_the_connecting_rod_fillets_outward() {
        check_orientation(include_bytes!("../../../tests/fixtures/rod-blend.ipt"), [30, 61], false);
    }

    #[test]
    fn inward_spherical_band_keeps_its_native_trim_and_normals() {
        use cadmpeg_ir::geometry::pcurve::{Pcurve, PcurveGeometry, PcurveNurbs};
        use cadmpeg_ir::ids::PcurveId;
        use cadmpeg_ir::math::Point2;
        use cadmpeg_ir::topology::PcurveUse;
        let sphere = SphereSurface::try_new(
            Point3::new(0., 0., 0.), Vector3::new(0., 0., 1.), Vector3::new(1., 0., 0.), -1.,
        ).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere), 0.8, [0.6, -0.6]);
        let id = PcurveId::mint("test:ipt:pcurve#latitude").unwrap();
        let v = -0.6_f64.asin();
        let nurbs = PcurveNurbs::from_lanes(
            1, vec![0., 0., TAU, TAU],
            vec![Point2::new(-TAU / 2., v), Point2::new(TAU / 2., v)], None, false,
        ).unwrap();
        ir.geometry.pcurves.push(Pcurve {
            id: id.clone(), metadata: Default::default(), geometry: PcurveGeometry::Nurbs { nurbs },
        });
        ir.geometry.coedges[0].pcurves.push(PcurveUse {
            pcurve: id, isoparametric: None, parameter_range: None,
        });
        normalize_spheres(&mut ir);
        let SurfaceGeometry::Solved(s) = &ir.geometry.surfaces[0].geometry else { panic!() };
        let boundary = &ir.geometry.pcurves[0].geometry;
        use cadmpeg_ir::eval::{admission::EvaluationAdmission::Standard,
            pcurve_point_and_tangent, surface_partials_solved};
        for i in 0..=16 {
            let t = TAU * i as f64 / 16.;
            let uv = pcurve_point_and_tangent(Standard, boundary, t).point.unwrap().get();
            let p = surface_partials_solved(Standard, s, uv.u, uv.v).unwrap().into_raw().point;
            assert!(p.distance(Point3::new(0.8 * t.cos(), 0.8 * t.sin(), 0.6)) < 1e-10);
        }
        let mesh = mesh_faces(&mut ir, false);
        assert!(!mesh.indices.is_empty() && mesh.warning.is_empty(), "{}", mesh.warning);
        for (p, n) in mesh.positions.chunks_exact(3).zip(mesh.normals.chunks_exact(3)) {
            assert!(p[2].abs() <= 0.60001);
            assert!(p[0] * n[0] + p[1] * n[1] + p[2] * n[2] < -0.999);
        }
    }

    #[test]
    fn rolling_fillet_on_a_spherical_end_keeps_the_contact_circle() {
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/resistor-fillet.ipt")).unwrap();
        let mesh = finish_inventor(part, preview).unwrap();
        assert_closed_rolling_solid(&mesh);
        // 两端球面都必须采到与内侧圆角相切的纬圈。
        for x in [-2.8883682433473057, 2.8883682433473057] {
            let mut quadrants = HashSet::new();
            for p in mesh.positions.chunks_exact(3) {
                if (f64::from(p[0]) - x).abs() < 1e-6
                    && (f64::from(p[1]).hypot(p[2].into()) - 0.8036708890933).abs() < 1e-6
                {
                    quadrants.insert((p[1] > 0., p[2] > 0.));
                }
            }
            assert_eq!(quadrants.len(), 4, "接触圆未覆盖整周，x = {x}");
        }
    }

    fn check_orientation<const N: usize>(bytes: &[u8], flanks: [usize; N], restore: bool) {
        let (part, preview) = read(bytes).unwrap();
        let (mut ir, _, _) = part.into_parts();
        let vector = |data: &[f32], i: u32| {
            let i = 3 * i as usize;
            Vector3::new(data[i].into(), data[i + 1].into(), data[i + 2].into())
        };
        if restore {
            restore_surfaces(&mut ir, &flanks);
        }
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, flanks, &mut mesh, &mut uncertain, &preview.facets, restore);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|k| vector(&mesh.positions, tri[k]));
            let [u, v, w] = [0, 1, 2].map(|k| vector(&mesh.normals, tri[k]));
            assert!((b - a).cross(c - a).dot(u + v + w) > 0., "三角形翻转或退化");
        }
        assert_eq!(uncertain, 0);
    }
    #[test]
    fn helical_bores_do_not_bridge_turns_on_nearly_cylindrical_cones() {
        let bytes = include_bytes!("../../../tests/fixtures/helical-bores.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        for i in [9, 26, 28, 29] {
            let mut mesh = PartMesh::default();
            let mut uncertain = 0;
            let missing = append_faces(&ir, false, [i], &mut mesh, &mut uncertain, &preview.facets, false);
            assert!(missing.is_empty() && !mesh.indices.is_empty());
            let id = &ir.geometry.faces[i].surface;
            let surface = ir.geometry.surfaces.iter().find(|s| &s.id == id).unwrap();
            let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cone(c)) = &surface.geometry else {
                panic!("预期为锥面");
            };
            let o = c.origin().get();
            for tri in mesh.indices.chunks_exact(3) {
                for j in 0..3 {
                    let a = tri[j] as usize * 3;
                    let b = tri[(j + 1) % 3] as usize * 3;
                    let mid = |k: usize| (f64::from(mesh.positions[a + k]) + f64::from(mesh.positions[b + k])) * 0.5;
                    let gap = ((mid(0) - o.x).hypot(mid(2) - o.z) - 1.543).abs();
                    assert!(gap <= 0.01, "螺纹孔面 {i} 跨圈偏差 {gap} mm");
                }
            }
            assert_eq!(uncertain, 0);
        }
    }

    #[test]
    fn helical_faucet_wall_keeps_the_original_thread_edges() {
        let bytes = include_bytes!("../../../tests/fixtures/spout.ipt");
        let (part, _) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let face = &ir.geometry.faces[90];
        let index = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
        let options = Options::default();
        let mut builder = Tessellator::new(&ir, crate::tolerance::sampling(&ir, options));
        crate::tolerance::sample_trim(&ir, &index, &mut builder, options);
        let original = builder.face(&face.id).unwrap();
        assert!(original.refinement_exhausted);
        let mesh = crate::strips::repair(&ir, &index, face, Some(&original), options).unwrap();
        assert!(!mesh.refinement_exhausted && !mesh.triangles.is_empty());
        assert_eq!(mesh.coedges.len(), original.coedges.len(), "螺纹切开后丢失共享边");
        assert!(crate::sphere::matches_trim(&mesh));
        for (old, new) in original.coedges.iter().zip(&mesh.coedges) {
            assert_eq!(old.points, new.points);
        }
        for tri in &mesh.triangles {
            let [a, b, c] = tri.map(|i| mesh.positions[i]);
            let n = b.vector_from(a).cross(c.vector_from(a));
            assert!(tri.iter().all(|&i| n.dot(mesh.normals[i]) > 0.));
        }
    }

    #[test]
    fn narrow_motor_walls_keep_their_circle_samples_instead_of_coarse_facets() {
        let bytes = include_bytes!("../../../tests/fixtures/motor-rims.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        for i in [18, 21] {
            let mut mesh = PartMesh::default();
            let mut uncertain = 0;
            let missing = append_faces(&ir, false, [i], &mut mesh, &mut uncertain, &preview.facets, false);
            assert!(missing.is_empty() && !mesh.indices.is_empty());
            for tri in mesh.indices.chunks_exact(3) {
                for j in 0..3 {
                    let a = tri[j] as usize * 3;
                    let b = tri[(j + 1) % 3] as usize * 3;
                    let mid = |k: usize| (f64::from(mesh.positions[a + k]) + f64::from(mesh.positions[b + k])) * 0.5;
                    let gap = (mid(0).hypot(mid(2)) - 12.45).abs();
                    assert!(gap <= 0.01, "电机圆柱面 {i} 弦高 {gap} mm");
                }
            }
            assert_eq!(uncertain, 0);
        }
    }

    #[test]
    fn thread_forming_tip_preserves_the_reversing_helix_and_cone_chord() {
        let bytes = include_bytes!("../../../tests/fixtures/thread-forming.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [23], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        let mut boundary = HashSet::new();
        let angle = 0.28221530164371067_f64;
        for tri in mesh.indices.chunks_exact(3) {
            for j in 0..3 {
                let (a, b) = (tri[j], tri[(j + 1) % 3]);
                if !boundary.remove(&(b, a)) {
                    assert!(boundary.insert((a, b)));
                }
                let [x, y, z] = [0, 1, 2].map(|k| {
                    (f64::from(mesh.positions[a as usize * 3 + k])
                        + f64::from(mesh.positions[b as usize * 3 + k])) * 0.5
                });
                let gap = (x.hypot(y) - 25.4) * angle.cos() - (z - 63.0093) * angle.sin();
                assert!(gap.abs() <= 0.01, "螺纹锥面偏差 {gap} mm");
            }
        }
        assert_eq!(uncertain, 0);
        let options = Options::default();
        let index = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
        let mut builder = Tessellator::new(&ir, crate::tolerance::sampling(&ir, options));
        crate::tolerance::sample_trim(&ir, &index, &mut builder, options);
        let face = &ir.geometry.faces[23];
        let mut original = builder.face(&face.id).unwrap();
        let mut rims = HashSet::new();
        for edge in &original.coedges {
            for pair in edge.points.windows(2) {
                let key = |i: usize| [pair[i].x, pair[i].y, pair[i].z].map(|x| (x as f32).to_bits());
                rims.insert((key(0), key(1)));
            }
        }
        assert_eq!(boundary.len(), rims.len());
        for (a, b) in boundary {
            let key = |i: u32| [0, 1, 2].map(|k| mesh.positions[i as usize * 3 + k].to_bits());
            assert!(rims.remove(&(key(a), key(b))), "锥面存在未与螺纹配对的边");
        }

        // 同一螺纹作为内孔时，轮廓方向、边界和细分点法线都必须反向。
        let surface = ir.geometry.surfaces.iter().find(|s| s.id == face.surface).unwrap();
        for edge in &mut original.coedges {
            edge.points.reverse();
            edge.uv.reverse();
        }
        crate::rims::trimmed_band(&surface.geometry, cadmpeg_ir::topology::Sense::Reversed, 2, &mut original, options).unwrap();
        assert!(crate::sphere::matches_trim(&original));
        for (p, n) in original.positions.iter().zip(&original.normals) {
            assert!(p.x * n.x + p.y * n.y < 0. && n.z > 0.);
        }
    }

    #[test]
    fn group_finish_replaces_imported_colors_only_on_faces_without_a_style() {
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/shift-gear.ipt")).unwrap();
        let mesh = finish_inventor(part, preview).unwrap();
        // 换挡齿轮的齿圈为金色，内圈为缎面青铜，文档默认材质是铝。
        let colors: Vec<_> = mesh.color_values.chunks_exact(4)
            .map(|c| std::array::from_fn::<_, 4, _>(|j| (c[j] * 255.).round() as u8))
            .collect();
        assert_eq!(colors.len(), 19);
        for (i, rgba) in colors.iter().enumerate() {
            let expected = if i % 2 == 0 { [179, 141, 1, 255] } else { [105, 77, 59, 255] };
            assert_eq!(*rgba, expected);
        }

        // 胎面有独立面样式，不能改为组的黑色橡胶。
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/tread.ipt")).unwrap();
        let mesh = finish_inventor(part, preview).unwrap();
        let rgba: Vec<_> = mesh.color_values.iter().map(|v| (v * 255.).round() as u8).collect();
        assert_eq!(rgba, [128, 128, 128, 255]);
    }

    #[test]
    fn explicit_face_finish_overrides_imported_roller_color() {
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/roller-finish.ipt")).unwrap();
        let mesh = finish_inventor(part, preview).unwrap();
        assert!(!mesh.indices.is_empty());
        assert_eq!(mesh.color_ranges, [0, (mesh.indices.len() / 3 - 1) as u32]);
        let rgba: Vec<_> = mesh.color_values.iter().map(|v| (v * 255.).round() as u8).collect();
        assert_eq!(rgba, [82, 82, 82, 255]);
    }

    #[test]
    fn cached_group_preserves_current_material_rgb_and_opacity() {
        for (bytes, expected) in [
            (include_bytes!("../../../tests/fixtures/clear-beak.ipt").as_slice(), [204, 204, 204, 117]),
            (include_bytes!("../../../tests/fixtures/aluminum-handle.ipt").as_slice(), [254, 254, 255, 255]),
            (include_bytes!("../../../tests/fixtures/polished-aluminum.ipt").as_slice(), [244, 244, 244, 255]),
        ] {
            let (part, preview) = read(bytes).unwrap();
            let mesh = finish_inventor(part, preview).unwrap();
            assert!(!mesh.indices.is_empty());
            let rgba: Vec<_> = mesh.color_values.iter().map(|v| (v * 255.).round() as u8).collect();
            assert_eq!(rgba, expected);
        }
    }

    #[test]
    fn finish_overrides_resolve_internal_names_in_localized_parts() {
        // 各取两个有表面处理的面，再检查未覆盖的组色。
        for (bytes, faces) in [
            (include_bytes!("../../../tests/fixtures/finish-switch.ipt").as_slice(),
                [(63, [179, 0, 0, 255]), (157, [0, 0, 0, 255]), (58, [76, 76, 76, 255])]),
            (include_bytes!("../../../tests/fixtures/finish-lens.ipt").as_slice(),
                [(7, [141, 182, 235, 168]), (9, [69, 69, 69, 255]), (10, [191, 191, 191, 255])]),
        ] {
            let (part, preview) = read(bytes).unwrap();
            let (ir, _, _) = part.into_parts();
            for (i, expected) in faces {
                let mut mesh = PartMesh::default();
                let missing = append_faces(&ir, false, [i], &mut mesh, &mut 0, &preview.facets, false);
                assert!(missing.is_empty() && !mesh.indices.is_empty());
                let rgba: Vec<_> = mesh.color_values.iter().map(|v| (v * 255.).round() as u8).collect();
                assert_eq!(rgba, expected, "面 {i} 外观不符");
            }
        }
    }

    #[test]
    fn finish_override_resolves_external_red_paint() {
        let bytes = include_bytes!("../../../tests/fixtures/finish-red.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let missing = append_faces(&ir, false, [4], &mut mesh, &mut 0, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        assert_eq!(mesh.color_values, [0.7, 0., 0., 1.]);
    }

    #[test]
    fn finish_override_uses_the_bound_material_only_on_the_lamp() {
        let bytes = include_bytes!("../../../tests/fixtures/finish-lamp.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        // 灯罩的 Yellow 来自外部材质库，中心小圆面另有 Clear - Yellow，
        // 背板沿用组色。三者不能互相覆盖。
        for (i, expected) in [
            (582, [221, 221, 13, 255]),
            (703, [212, 207, 0, 255]),
            (56, [191, 191, 191, 255]),
        ] {
            let mut mesh = PartMesh::default();
            let missing = append_faces(&ir, false, [i], &mut mesh, &mut 0, &preview.facets, false);
            assert!(missing.is_empty() && !mesh.indices.is_empty());
            let rgba: Vec<_> = mesh.color_values.iter().map(|v| (v * 255.).round() as u8).collect();
            assert_eq!(rgba, expected, "面 {i} 外观不符");
        }
    }

    #[test]
    fn named_link_keeps_the_following_occurrence_aligned() {
        let bytes = include_bytes!("../../../tests/fixtures/named-link.ipt");
        let (part, preview) = read(bytes).unwrap();
        let mesh = finish_inventor(part, preview).unwrap();
        assert_eq!(mesh.indices.len(), 12 * 3);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);

        // 第一条记录有 8 个 UTF-16 字符的链接名，长度损坏时不能越过第二条记录。
        let mut damaged = bytes.to_vec();
        assert_eq!(&damaged[67514..67518], &8_u32.to_le_bytes());
        damaged[67514..67518].copy_from_slice(&u32::MAX.to_le_bytes());
        let (part, preview) = read(&damaged).unwrap();
        assert!(finish_inventor(part, preview).unwrap().warning.contains("部分数据无法解析"));
    }

    #[test]
    fn legacy_linked_part_reads_both_occurrences_and_rejects_invalid_table_state() {
        let bytes = include_bytes!("../../../tests/fixtures/linked-part.ipt");
        let (part, preview) = read(bytes).unwrap();
        let mesh = finish_inventor(part, preview).unwrap();
        assert_eq!(mesh.indices.len(), 12 * 3);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);

        // 此样本 UFRxDoc 的两条实例记录之前是表状态，未知值仍须报告。
        let mut invalid = bytes.to_vec();
        assert_eq!(&invalid[69296..69304], &[2, 0, 0, 0, 1, 0, 0, 0]);
        invalid[69300] = 2;
        let (part, preview) = read(&invalid).unwrap();
        let damaged = finish_inventor(part, preview).unwrap();
        assert!(damaged.warning.contains("部分数据无法解析"), "{}", damaged.warning);

        // 状态有效但第二条记录的标题长度越界时也不能报告解析成功。
        invalid[69300] = 1;
        invalid[69803..69807].copy_from_slice(&u32::MAX.to_le_bytes());
        let (part, preview) = read(&invalid).unwrap();
        let damaged = finish_inventor(part, preview).unwrap();
        assert!(damaged.warning.contains("部分数据无法解析"), "{}", damaged.warning);
    }

    #[test]
    fn solid_face_overrides_keep_the_switch_green_and_opaque() {
        let bytes = include_bytes!("../../../tests/fixtures/green-switch.ipt");
        let (part, preview) = read(bytes).unwrap();
        let mesh = finish_inventor(part, preview).unwrap();
        let mut green = false;
        for color in mesh.color_values.chunks_exact(4) {
            let rgba = [0, 1, 2, 3].map(|i| (color[i] * 255.).round() as u8);
            if rgba[..3] == [11, 125, 54] {
                green = true;
                assert_eq!(rgba[3], 255, "绿色盖面不应透出内部金属层");
            }
        }
        assert!(green, "开关正面的局部绿色丢失");
    }

    #[test]
    fn rolling_ball_fillets_share_the_trimmed_bore_without_open_edges() {
        let bytes = include_bytes!("../../../tests/fixtures/rolling-bore.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (mut ir, _, _) = part.into_parts();
        // 原件中该环面有四条接触线。直接使用存储的 43 个三角形时弦高达 0.087 mm。
        let mut rim = PartMesh::default();
        let missing = append_faces(&ir, false, [58], &mut rim, &mut 0, &preview.facets, false);
        assert!(missing.is_empty() && !rim.indices.is_empty());
        for tri in rim.indices.chunks_exact(3) {
            for j in 0..3 {
                let a = tri[j] as usize * 3;
                let b = tri[(j + 1) % 3] as usize * 3;
                let [x, y, z] = [0, 1, 2].map(|k| {
                    (f64::from(rim.positions[a + k]) + f64::from(rim.positions[b + k])) * 0.5
                });
                let error = ((x.hypot(y) - 50.5).hypot(z - 68.) - 4.).abs();
                assert!(error <= 0.01, "缸孔圆角弦高 {error} mm");
            }
        }
        let mesh = mesh_with_display(&mut ir, false, &preview.facets);
        assert_closed_rolling_solid(&mesh);
    }

    #[test]
    fn nested_rolling_ball_contacts_extend_beyond_both_support_rails() {
        let bytes = include_bytes!("../../../tests/fixtures/rolling-conrod-cap.ipt");
        let (part, preview) = read(bytes).unwrap();
        let (mut ir, _, _) = part.into_parts();
        assert_eq!(ir.geometry.faces.len(), 54);
        // 两个六边圆角的端部由另一层圆角裁剪，不能只取两侧接触线的共同区间。
        let mesh = mesh_with_display(&mut ir, false, &preview.facets);
        assert_closed_rolling_solid(&mesh);
    }

    fn assert_closed_rolling_solid(mesh: &PartMesh) {
        assert!(!mesh.indices.is_empty());
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        let mut edges = HashSet::new();
        let point = |p: &[f32], i: u32| {
            let a = i as usize * 3;
            Vector3::new(p[a].into(), p[a + 1].into(), p[a + 2].into())
        };
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|k| point(&mesh.positions, tri[k]));
            let [u, v, w] = [0, 1, 2].map(|k| point(&mesh.normals, tri[k]));
            assert!((b - a).cross(c - a).dot(u + v + w) > 0., "圆角三角形反向");
            let key = |p: Vector3| [p.x, p.y, p.z].map(|x| if x == 0. { 0 } else { x.to_bits() });
            for (a, b) in [(key(a), key(b)), (key(b), key(c)), (key(c), key(a))] {
                assert!(edges.remove(&(b, a)) || edges.insert((a, b)), "重复有向边");
            }
        }
        assert!(edges.is_empty(), "有 {} 段边界未闭合", edges.len());
    }

    #[test]
    fn cylinder_keeps_shared_edges_after_local_refinement_stops() {
        let bytes = include_bytes!("../../../tests/fixtures/vertex-blend.ipt");
        let (ir, _, _) = read(bytes).unwrap().0.into_parts();
        let model = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
        let options = Options::default();
        let mut builder = cadmpeg_tessellate::Tessellator::new(
            &ir,
            crate::tolerance::sampling(&ir, options),
        );
        for i in [675, 676] {
            let face = &ir.geometry.faces[i];
            let original = builder.face(&face.id).unwrap();
            assert!(original.refinement_exhausted);
            let m = crate::strips::repair(&ir, &model, face, Some(&original), options).unwrap();
            assert!(!m.refinement_exhausted);
            assert_eq!(m.coedges.len(), original.coedges.len(), "丢失共享边，面 {i}");
            assert!(crate::sphere::matches_trim(&m), "网格边与孔口不符，面 {i}");
        }
    }

    #[test]
    fn thin_triangles_face_outward_in_viewer_coordinates() {
        // 分别覆盖裁剪条带和通用三角化输出。
        for (bytes, face) in [
            (include_bytes!("../../../tests/fixtures/thin-sponson.ipt").as_slice(), 3),
            (include_bytes!("../../../tests/fixtures/coin-tray.ipt").as_slice(), 25),
        ] {
            let (part, preview) = read(bytes).unwrap();
            let (ir, _, _) = part.into_parts();
            let mut mesh = PartMesh::default();
            let mut uncertain = 0;
            let missing = append_faces(&ir, false, [face], &mut mesh, &mut uncertain, &preview.facets, false);
            assert!(missing.is_empty() && !mesh.indices.is_empty());
            assert_eq!(uncertain, 0);
            let vector = |data: &[f32], k: u32| {
                let k = 3 * k as usize;
                Vector3::new(data[k].into(), data[k + 1].into(), data[k + 2].into())
            };
            for tri in mesh.indices.chunks_exact(3) {
                let [a, b, c] = [0, 1, 2].map(|k| vector(&mesh.positions, tri[k]));
                let [u, v, w] = [0, 1, 2].map(|k| vector(&mesh.normals, tri[k]));
                assert!((b - a).cross(c - a).dot(u + v + w) > 0., "{face} 号面单精度导出后窄三角片反向");
            }
        }
    }

    #[test]
    fn periodic_loft_keeps_the_blade_root_and_collapses_the_tip() {
        check_loft_rim(
            include_bytes!("../../../tests/fixtures/wind-propeller.ipt"),
            &[4, 9, 15],
        );
    }

    #[test]
    fn periodic_loft_unwraps_a_single_closed_rim() {
        check_loft_rim(
            include_bytes!("../../../tests/fixtures/loft-tip.ipt"),
            &[17],
        );
    }

    fn check_loft_rim(bytes: &[u8], faces: &[usize]) {
        let (part, preview) = read(bytes).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut builder = Tessellator::new(
            &ir,
            Options {
                max_vertices: 0,
                ..crate::tolerance::sampling(&ir, Options::default())
            },
        );
        for &i in faces {
            let mut mesh = PartMesh::default();
            let mut uncertain = 0;
            let missing = append_faces(
                &ir,
                false,
                [i],
                &mut mesh,
                &mut uncertain,
                &preview.facets,
                false,
            );
            assert!(missing.is_empty() && !mesh.indices.is_empty());
            assert_eq!(uncertain, 0, "放样面 {i} 未通过精度检查");
            let vector = |a: &[f32], k: u32| {
                let j = k as usize * 3;
                Vector3::new(a[j].into(), a[j + 1].into(), a[j + 2].into())
            };
            for tri in mesh.indices.chunks_exact(3) {
                let [a, b, c] = [0, 1, 2].map(|k| vector(&mesh.positions, tri[k]));
                let [u, v, w] = [0, 1, 2].map(|k| vector(&mesh.normals, tri[k]));
                assert!(
                    (b - a).cross(c - a).dot(u + v + w) > 0.,
                    "放样面 {i} 翻转或退化"
                );
            }
            let mut open = open_mesh_edges(&mesh);
            let key = |p: Point3| [p.x, p.y, p.z].map(|v| (v as f32).to_bits());
            let trace = builder.face(&ir.geometry.faces[i].id).unwrap();
            let mut boundary = std::collections::HashSet::new();
            for e in trace.coedges {
                for pair in e.points.windows(2) {
                    let (a, b) = (key(pair[0]), key(pair[1]));
                    if !boundary.remove(&(b, a)) {
                        assert!(boundary.insert((a, b)));
                    }
                }
            }
            assert!(!boundary.is_empty());
            for edge in boundary {
                assert!(open.remove(&edge), "放样面 {i} 丢失共边")
            }
            assert!(open.is_empty(), "放样面 {i} 在周期缝或极点仍有开口");
        }
    }

    #[test]
    fn periodic_loft_checks_shared_vertices_at_the_actual_seam() {
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/perforated-hub.ipt")).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        // 叶片的完整周期边从离侧边约 6.56 mm 的位置开始记录。
        let missing = append_faces(&ir, false, [6], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        assert_eq!(uncertain, 0, "完整周期边应在实际侧边处闭合");
    }

    #[test]
    fn offset_seam_keeps_the_closed_surface_and_reports_the_gap() {
        let (part, preview) = read(include_bytes!("../../../tests/fixtures/offset-seam.ipt")).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(&ir, false, [39], &mut mesh, &mut uncertain, &preview.facets, false);
        assert!(missing.is_empty() && !mesh.indices.is_empty(), "周期曲面不能消失");
        assert_eq!(uncertain, 1, "侧边偏差超过弦高，必须保留精度告警");
    }

    #[test]
    fn spring_fillet_does_not_replace_a_valid_strip_with_folded_triangles() {
        check_orientation(include_bytes!("../../../tests/fixtures/flat-wire-spring.ipt"), [5], false);
    }

    #[test]
    fn spring_cylinder_keeps_every_turn_of_the_multi_edge_slot() {
        let bytes = include_bytes!("../../../tests/fixtures/flat-wire-spring.ipt");
        let (ir, _, _) = read(bytes).unwrap().0.into_parts();
        for (i, radius) in [(1, 4.), (2, 2.75)] {
            let mut mesh = PartMesh::default();
            let mut uncertain = 0;
            let missing = append_faces(&ir, false, [i], &mut mesh, &mut uncertain, &HashMap::new(), false);
            assert!(missing.is_empty() && uncertain == 0, "螺旋槽侧壁 {i} 未重建");
            // 正 Y 半平面截取中间九圈，每隔 2 mm 有一段厚 0.4 mm 的实体。
            let mut cuts = Vec::new();
            for tri in mesh.indices.chunks_exact(3) {
                let p = [0, 1, 2].map(|k| {
                    let j = tri[k] as usize * 3;
                    let [x, y, z] = [0, 1, 2].map(|d| f64::from(mesh.positions[j + d]));
                    assert!((x.hypot(y) - radius).abs() < 0.01);
                    [x, y, z]
                });
                if p[0][1] <= 0. { continue; }
                let mut heights = Vec::new();
                for k in 0..3 {
                    let [x, _, z] = p[k];
                    let [u, _, h] = p[(k + 1) % 3];
                    if (x > 0.) != (u > 0.) {
                        heights.push(z - x * (h - z) / (u - x));
                    }
                }
                if let [a, b] = heights.as_slice() {
                    cuts.push([a.min(*b), a.max(*b)]);
                }
            }
            cuts.sort_by(|a, b| a[0].total_cmp(&b[0]));
            let mut spans: Vec<[f64; 2]> = Vec::new();
            for [a, b] in cuts {
                if let Some([_, end]) = spans.last_mut() && (a - *end).abs() < 1e-5 {
                    *end = b;
                } else {
                    spans.push([a, b]);
                }
            }
            assert_eq!(spans.len(), 11);
            for (k, &[a, b]) in spans[1..10].iter().enumerate() {
                let z = 2.5 + k as f64 * 2.;
                assert!((a - z + 0.2).abs() < 0.01 && (b - z - 0.2).abs() < 0.01);
            }
        }
    }

    #[test]
    fn fan_cylinder_keeps_distinct_columns_after_f32_export() {
        check_orientation(include_bytes!("../../../tests/fixtures/slotted-fan.ipt"), [5], true);
    }

    #[test]
    fn cylinder_wall_keeps_twenty_staggered_holes_across_the_seam() {
        let bytes = include_bytes!("../../../tests/fixtures/perforated-hub.ipt");
        let (ir, _, _) = read(bytes).unwrap().0.into_parts();
        let i = ir.geometry.faces.iter().position(|face| face.loops.stated().count() == 22).unwrap();
        let mut mesh = PartMesh::default();
        let missing = append_faces(&ir, false, [i], &mut mesh, &mut 0, &HashMap::new(), false);
        assert!(missing.is_empty(), "有交错开孔的圆柱壁缺失");
        assert!(mesh.indices.len() > 600);
        for p in mesh.positions.chunks_exact(3) {
            assert!((p[0].hypot(p[1]) - 27.).abs() < 0.01);
        }
    }

    // 与滚轮和摇杆轴套相同，两条反向整圆围成一圈侧壁，未提供二维裁剪线。
    fn circular_band_ir(surface_geometry: SolvedSurfaceGeometry, radius: f64, heights: [f64; 2]) -> CadIr {
        let mut ir = CadIr::empty();
        let g = &mut ir.geometry;
        let face = FaceId::mint("test:ipt:face#band").unwrap();
        let surface = SurfaceId::mint("test:ipt:surface#spindle").unwrap();
        let axis = Vector3::new(0.0, 0.0, 1.0);
        let reference = Vector3::new(1.0, 0.0, 0.0);
        g.surfaces.push(Surface {
            id: surface.clone(),
            source_object: None,
            geometry: SurfaceGeometry::Solved(surface_geometry),
        });
        let mut loops = Vec::new();
        for (z, sense) in [(heights[0], Sense::Forward), (heights[1], Sense::Reversed)] {
            let label = format!("test:ipt:rim#{}", loops.len());
            let ring = LoopId::mint(&label).unwrap();
            let curve = CurveId::mint(&label).unwrap();
            let edge = EdgeId::mint(&label).unwrap();
            let coedge = CoedgeId::mint(&label).unwrap();
            let vertex = VertexId::mint(&label).unwrap();
            let point = PointId::mint(&label).unwrap();
            g.curves.push(Curve {
                id: curve.clone(), source_object: None, parameter_range: None,
                geometry: CurveGeometry::Solved(SolvedCurveGeometry::Circle(
                    CircleCurve::try_new(Point3::new(0.0, 0.0, z), axis, reference, radius).unwrap(),
                )),
            });
            g.points.push(Point::new(point.clone(),
                FinitePoint3::new(Point3::new(radius, 0.0, z)).unwrap(), None));
            g.vertices.push(Vertex { id: vertex.clone(), point, tolerance: None });
            g.edges.push(Edge {
                id: edge.clone(), tolerance: None,
                carrier: EdgeCarrier::new(Some(curve), Some([0.0, TAU])).unwrap(),
                ends: Some(EdgeEnds::new(vertex.clone(), vertex)),
            });
            g.coedges.push(Coedge {
                id: coedge.clone(), owner_loop: ring.clone(), edge, radial_next: coedge.clone(),
                sense, pcurves: vec![], use_curve: None,
            });
            g.loops.push(Loop {
                id: ring.clone(), face: face.clone(),
                boundary: LoopBoundary::Ring(LoopRing::new(vec![coedge], vec![]).unwrap()),
            });
            loops.push(ring);
        }
        g.faces.push(Face {
            id: face, shell: ShellId::mint("test:ipt:shell#body").unwrap(), surface,
            sense: Sense::Forward, loops: FaceLoops::unspecified(loops),
            name: None, color: None, tolerance: None,
        });
        ir
    }

    fn circular_band(surface_geometry: SolvedSurfaceGeometry, radius: f64, heights: [f64; 2]) -> PartMesh {
        let mut ir = circular_band_ir(surface_geometry, radius, heights);
        let arena = DecodeArena::new();
        let ctx = DecodeContext::new(&arena, &DecodePolicy::default(), DecodeDemand::at(DecodeDepth::Geometry));
        orient_spindles(&mut ir, &ctx).unwrap();
        mesh_faces(&mut ir, false)
    }

    #[test]
    fn opposed_semicircles_keep_both_sides_of_a_thin_wall() {
        use cadmpeg_ir::geometry::analytic::PlaneSurface;
        let o = Point3::new(0., 0., 0.);
        let x = Vector3::new(1., 0., 0.);
        let y = Vector3::new(0., 1., 0.);
        let z = x.cross(y);
        let (radius, offset) = (7.62_f64, 0.0194_f64);
        let h = (radius * radius - offset * offset).sqrt();
        let mut ir = circular_band_ir(
            SolvedSurfaceGeometry::Plane(PlaneSurface::try_new(o, z, x).unwrap()),
            radius,
            [0., 0.],
        );
        let g = &mut ir.geometry;
        let ring = g.loops[0].id.clone();
        g.loops.truncate(1);
        g.faces[0].loops = FaceLoops::unspecified(vec![ring.clone()]);
        for (i, s) in [1., -1.].into_iter().enumerate() {
            let p = o.translated(y, -s * h);
            let center = o.translated(x, s * offset);
            g.points[i] = Point::new(g.points[i].id.clone(), FinitePoint3::new(p).unwrap(), None);
            g.curves[i].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Circle(
                CircleCurve::try_new(
                    center,
                    z.scale(s),
                    p.vector_from(center).unit().unwrap(),
                    radius,
                )
                .unwrap(),
            ));
            let angle = std::f64::consts::PI + 2. * s * (offset / radius).asin();
            g.edges[i].carrier =
                EdgeCarrier::new(Some(g.curves[i].id.clone()), Some([0., angle])).unwrap();
            g.edges[i].ends = Some(EdgeEnds::new(
                g.vertices[i].id.clone(),
                g.vertices[1 - i].id.clone(),
            ));
            g.coedges[i].owner_loop = ring.clone();
            g.coedges[i].sense = Sense::Forward;
        }
        g.loops[0].boundary = LoopBoundary::Ring(
            LoopRing::new(g.coedges.iter().map(|c| c.id.clone()).collect(), vec![]).unwrap(),
        );
        check_thin_plane(ir);
    }

    #[test]
    fn tangent_arcs_keep_the_inner_edge_up_to_the_tip() {
        use cadmpeg_ir::geometry::analytic::{LineCurve, PlaneSurface};
        let o = Point3::new(0., 0., 0.);
        let x = Vector3::new(1., 0., 0.);
        let y = Vector3::new(0., 1., 0.);
        let z = x.cross(y);
        let mut ir = spherical_triangle(o, 1., [x, y, z]);
        let g = &mut ir.geometry;
        g.surfaces[0].geometry = SurfaceGeometry::Solved(SolvedSurfaceGeometry::Plane(
            PlaneSurface::try_new(o, z, x).unwrap(),
        ));
        g.faces[0].sense = Sense::Forward;
        let (outer, inner) = (9.74160265, 9.68125);
        let (a, b) = (1.0220336, 0.9500215);
        let radial = |u: f64| Vector3::new(u.cos(), u.sin(), 0.);
        let center = o.translated(x, outer - inner);
        let points = [
            o.translated(x, outer),
            o.translated(radial(a), outer),
            center.translated(radial(b), inner),
        ];
        for (i, p) in points.into_iter().enumerate() {
            g.points[i] = Point::new(g.points[i].id.clone(), FinitePoint3::new(p).unwrap(), None);
        }
        let line = points[2].vector_from(points[1]);
        let curves = [
            (
                SolvedCurveGeometry::Circle(CircleCurve::try_new(o, z, x, outer).unwrap()),
                a,
            ),
            (
                SolvedCurveGeometry::Line(
                    LineCurve::try_new(points[1], line.unit().unwrap()).unwrap(),
                ),
                line.norm(),
            ),
            (
                SolvedCurveGeometry::Circle(
                    CircleCurve::try_new(center, z.scale(-1.), radial(b), inner).unwrap(),
                ),
                b,
            ),
        ];
        for (i, (curve, span)) in curves.into_iter().enumerate() {
            g.curves[i].geometry = CurveGeometry::Solved(curve);
            g.edges[i].carrier =
                EdgeCarrier::new(Some(g.curves[i].id.clone()), Some([0., span])).unwrap();
        }
        check_thin_plane(ir);
    }

    fn check_thin_plane(mut ir: CadIr) {
        let mesh = mesh_faces(&mut ir, false);
        assert!(
            !mesh.indices.is_empty() && mesh.warning.is_empty(),
            "{}",
            mesh.warning
        );
        let mut open = open_mesh_edges(&mesh);
        let mut trial = Tessellator::new(&ir, crate::tolerance::sampling(&ir, Options::default()));
        let key = |p: Point3| [p.x, p.y, p.z].map(|v| (v as f32).to_bits());
        for edge in trial.face(&ir.geometry.faces[0].id).unwrap().coedges {
            for pair in edge.points.windows(2) {
                assert!(
                    open.remove(&(key(pair[0]), key(pair[1]))),
                    "丢失裁剪边 {pair:?}"
                );
            }
        }
        assert!(open.is_empty());
        for t in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|j| &mesh.positions[t[j] as usize * 3..]);
            assert!((b[0] - a[0]) * (c[1] - a[1]) > (c[0] - a[0]) * (b[1] - a[1]));
        }
    }

    #[test]
    fn spindle_cover_reserves_chord_for_the_fitted_outer_edge() {
        check_spindle_trim(
            include_bytes!("../../../tests/fixtures/pole-cover.ipt"),
            261,
            1.,
        );
    }

    #[test]
    fn spindle_inner_band_checks_the_inside_of_each_triangle() {
        check_spindle_trim(
            include_bytes!("../../../tests/fixtures/inner-tube.ipt"),
            181,
            -1.,
        );
    }

    #[test]
    fn spindle_inner_muffler_keeps_fine_hole_edges_on_the_complement() {
        check_spindle_trim(
            include_bytes!("../../../tests/fixtures/muffler-tip.ipt"),
            7,
            -1.,
        );
    }

    #[test]
    fn spindle_plate_holes_share_their_trim_without_folds() {
        check_spindle_trim(
            include_bytes!("../../../tests/fixtures/pierced-plate.ipt"),
            9,
            1.,
        );
    }

    #[test]
    fn spindle_rim_confirms_all_sixteen_loops() {
        check_spindle_trim(
            include_bytes!("../../../tests/fixtures/multi-hole-rim.ipt"),
            26,
            1.,
        );
    }

    fn check_spindle_trim(bytes: &[u8], i: usize, sheet: f64) {
        let (part, preview) = read(bytes).unwrap();
        let (mut ir, _, _) = part.into_parts();
        shared_chords(&mut ir, &preview.facets);
        let face = &ir.geometry.faces[i];
        let surface = ir
            .geometry
            .surfaces
            .iter()
            .find(|s| s.id == face.surface)
            .unwrap();
        let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Torus(t)) = &surface.geometry else {
            panic!("预期为纺锤环面")
        };
        let axis = *t.frame().axis().as_raw();
        let origin = t.center().get();
        let mut mesh = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(
            &ir,
            false,
            [i],
            &mut mesh,
            &mut uncertain,
            &preview.facets,
            false,
        );
        assert!(missing.is_empty() && !mesh.indices.is_empty());
        let point = |j: u32| {
            let j = j as usize * 3;
            Point3::new(
                mesh.positions[j].into(),
                mesh.positions[j + 1].into(),
                mesh.positions[j + 2].into(),
            )
            .vector_from(origin)
        };
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|k| point(tri[k]));
            let normal = (b - a).cross(c - a);
            let vertex_normal = |k: u32| {
                let j = k as usize * 3;
                Vector3::new(
                    mesh.normals[j].into(),
                    mesh.normals[j + 1].into(),
                    mesh.normals[j + 2].into(),
                )
            };
            for j in 0..3 {
                let n = vertex_normal(tri[j]);
                assert!(normal.dot(n) > 0., "{i} 号环面翻转或退化");
                let next = vertex_normal(tri[(j + 1) % 3]);
                assert!(n.dot(next) >= Options::default().angle.cos(), "{i} 号环面法线夹角超限");
            }
            // 最远点可能在三角形内部，边中点与重心均可达标。
            for p in (0..=16).flat_map(|j| (0..=16 - j).map(move |k| {
                let u = j as f64 / 16.;
                let v = k as f64 / 16.;
                a.scale(1. - u - v) + b.scale(u) + c.scale(v)
            })) {
                let gap = ((p.cross(axis).norm() - sheet * t.major_radius().get())
                    .hypot(p.dot(axis))
                    - t.minor_radius().get().abs())
                .abs();
                assert!(gap <= 0.01, "{i} 号环面超差 {gap} mm");
            }
        }
        assert_eq!(uncertain, 0, "{i} 号环面仍未确认");
        let mut open = open_mesh_edges(&mesh);
        let limits = Options::default();
        let model = cadmpeg_ir::index::ModelIndex::new_model_only(&ir);
        // 只重读原始裁剪线，避免为检查共边再次细分整个面。
        let mut builder = Tessellator::new(
            &ir,
            Options {
                max_vertices: 0,
                ..crate::tolerance::sampling(&ir, limits)
            },
        );
        crate::tolerance::sample_trim(&ir, &model, &mut builder, limits);
        let key = |p: Point3| [p.x, p.y, p.z].map(|x| (x as f32).to_bits());
        for edge in builder.face(&face.id).unwrap().coedges {
            for pair in edge.points.windows(2) {
                let (a, b) = (key(pair[0]), key(pair[1]));
                assert!(a == b || open.remove(&(a, b)), "{i} 号环面丢失共边");
            }
        }
        assert!(open.is_empty(), "{i} 号环面内部仍有开口");
    }

    #[test]
    fn spindle_inner_latitudes_join_across_the_seam() {
        check_spindle_trim(
            include_bytes!("../../../tests/fixtures/cup-rim.ipt"),
            17,
            -1.,
        );
    }

    #[test]
    fn spindle_inner_band_joins_unequal_rims_without_splitting_the_edges() {
        check_spindle_trim(
            include_bytes!("../../../tests/fixtures/muffler-tip.ipt"),
            2,
            -1.,
        );
    }

    #[test]
    fn spindle_checks_the_triangles_left_after_single_precision_conversion() {
        check_spindle_trim(
            include_bytes!("../../../tests/fixtures/pole-cover.ipt"),
            260,
            1.,
        );
    }

    #[test]
    fn horn_sector_keeps_the_bent_side_and_unequal_meridian_samples() {
        let body = include_bytes!("../../../tests/fixtures/spot-body.ipt");
        for i in [18, 36] {
            check_spindle_trim(body, i, 1.);
        }
    }

    #[test]
    fn spindle_sector_preserves_both_poles_and_meridians() {
        let plate = include_bytes!("../../../tests/fixtures/component-plate.ipt");
        for i in [51, 37, 45, 53] {
            check_spindle_trim(plate, i, -1.);
        }
    }

    #[test]
    fn spindle_sector_retains_the_equatorial_arc_at_a_single_pole() {
        let cap = include_bytes!("../../../tests/fixtures/polar-half.ipt");
        for i in [0, 3] {
            check_spindle_trim(cap, i, -1.);
        }
    }

    #[test]
    fn spindle_sector_uses_the_outer_sheet_of_the_elbow() {
        let elbow = include_bytes!("../../../tests/fixtures/polar-elbow.ipt");
        for i in [9, 7] {
            check_spindle_trim(elbow, i, 1.);
        }
    }

    #[test]
    fn spindle_sector_limits_normal_turn_at_the_mirrored_window_corners() {
        let window = include_bytes!("../../../tests/fixtures/window-crown.ipt");
        for i in [46, 41] {
            check_spindle_trim(window, i, 1.);
        }
    }

    #[test]
    fn tolerant_arc_does_not_double_back_across_the_sector_endpoint() {
        use cadmpeg_ir::geometry::analytic::{LineCurve, PlaneSurface};
        let origin = Point3::new(0., 0., 0.);
        let x = Vector3::new(1., 0., 0.);
        let y = Vector3::new(0., 1., 0.);
        let z = Vector3::new(0., 0., 1.);
        let mut ir = spherical_triangle(origin, 2.5, [x, y, z]);
        let g = &mut ir.geometry;
        g.surfaces[0].geometry = SurfaceGeometry::Solved(SolvedSurfaceGeometry::Plane(
            PlaneSurface::try_new(origin, z, x).unwrap(),
        ));
        g.faces[0].sense = Sense::Forward;
        // 顶点偏离支撑圆 0.007 mm，参数起点却越过顶点约 0.027 mm。
        for (i, p) in [(0, origin.translated(x, 2.507)), (2, origin)] {
            g.points[i] = Point::new(g.vertices[i].point.clone(), FinitePoint3::new(p).unwrap(), None);
        }
        g.vertices[0].tolerance = Some(PositiveLength::new(0.047).unwrap());
        g.edges[0].carrier = EdgeCarrier::new(
            Some(g.curves[0].id.clone()), Some([-0.011, TAU / 4.]),
        ).unwrap();
        for (i, start, dir) in [(1, origin.translated(y, 2.5), y.scale(-1.)), (2, origin, x)] {
            g.curves[i].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Line(
                LineCurve::try_new(start, dir).unwrap(),
            ));
            g.edges[i].carrier = EdgeCarrier::Curve(g.curves[i].id.clone());
        }
        let m = mesh_faces(&mut ir, false);
        assert!(!m.indices.is_empty());
        assert!(m.positions.chunks_exact(3).any(|p| p == [2.507, 0., 0.]));
        assert!(m.positions.chunks_exact(3).all(|p| p[1] >= 0.), "圆弧越过扇形底边");
        for t in m.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|j| &m.positions[3 * t[j] as usize..]);
            assert!((b[0]-a[0])*(c[1]-a[1]) > (b[1]-a[1])*(c[0]-a[0]));
        }
    }

    fn spherical_triangle(origin: Point3, radius: f64, corners: [Vector3; 3]) -> CadIr {
        let mut ir = CadIr::empty();
        let g = &mut ir.geometry;
        let surface = SurfaceId::mint("test:ipt:corner#sphere").unwrap();
        let face = FaceId::mint("test:ipt:corner#face").unwrap();
        let ring = LoopId::mint("test:ipt:corner#rim").unwrap();
        g.surfaces.push(Surface {
            id: surface.clone(), source_object: None,
            geometry: SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(
                SphereSurface::try_new(origin, Vector3::new(0.,0.,1.), Vector3::new(1.,0.,0.), radius).unwrap(),
            )),
        });
        let vertex = |i| VertexId::mint(&format!("test:ipt:corner#{i}")).unwrap();
        for (i, &a) in corners.iter().enumerate() {
            let next = (i+1)%3;
            let b = corners[next];
            let label = format!("test:ipt:corner#{i}");
            let curve = CurveId::mint(&label).unwrap();
            let edge = EdgeId::mint(&label).unwrap();
            let id = CoedgeId::mint(&label).unwrap();
            let point = PointId::mint(&label).unwrap();
            g.points.push(Point::new(point.clone(),
                FinitePoint3::new(origin.translated(a, radius)).unwrap(), None));
            g.vertices.push(Vertex { id: vertex(i), point, tolerance: None });
            g.curves.push(Curve {
                id: curve.clone(), source_object: None, parameter_range: None,
                geometry: CurveGeometry::Solved(SolvedCurveGeometry::Circle(
                    CircleCurve::try_new(origin, a.cross(b).unit().unwrap(), a, radius).unwrap(),
                )),
            });
            g.edges.push(Edge {
                id: edge.clone(), tolerance: None,
                carrier: EdgeCarrier::new(Some(curve), Some([0., a.dot(b).acos()])).unwrap(),
                ends: Some(EdgeEnds::new(vertex(i), vertex(next))),
            });
            g.coedges.push(Coedge {
                id: id.clone(), owner_loop: ring.clone(), edge, radial_next: id,
                sense: Sense::Forward, pcurves: vec![], use_curve: None,
            });
        }
        g.loops.push(Loop {
            id: ring.clone(), face: face.clone(),
            boundary: LoopBoundary::Ring(LoopRing::new(
                g.coedges.iter().map(|c| c.id.clone()).collect(), vec![],
            ).unwrap()),
        });
        g.faces.push(Face {
            id: face, shell: ShellId::mint("test:ipt:corner#body").unwrap(), surface,
            sense: Sense::Reversed, loops: FaceLoops::unspecified(vec![ring]),
            name: None, color: None, tolerance: None,
        });
        ir
    }

    #[test]
    fn hemisphere_has_no_internal_open_seams() {
        let radius = 2.;
        let center = Point3::new(0., 0., 0.);
        let sphere = SphereSurface::try_new(
            center, Vector3::new(0., 0., 1.), Vector3::new(0., 1., 0.), radius,
        ).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere), radius, [0., 0.]);
        ir.geometry.faces[0].loops = FaceLoops::unspecified(vec![ir.geometry.loops[0].id.clone()]);
        ir.geometry.faces[0].sense = Sense::Reversed;
        let mesh = mesh_faces(&mut ir, false);
        assert!(!mesh.indices.is_empty() && mesh.warning.is_empty(), "{}", mesh.warning);
        assert!(mesh.positions.chunks_exact(3).all(|p| p[2] <= 1e-6));
        let edges = open_mesh_edges(&mesh);
        assert!(!edges.is_empty());
        assert!(edges.iter().all(|(u, v)| f32::from_bits(u[2]) == 0. && f32::from_bits(v[2]) == 0.), "半球内部存在未配对的边");
    }

    #[test]
    fn spherical_cap_uses_the_pole_from_a_collapsed_loop() {
        use cadmpeg_tessellate::{CoedgeTrace, FaceMesh};
        let sphere = SphereSurface::try_new(
            Point3::new(0., 0., 0.), Vector3::new(0., 0., 1.), Vector3::new(1., 0., 0.), 1.25,
        ).unwrap();
        let pole = Point3::new(1e-16, 0., 1.25);
        let mut rim: Vec<_> = (0..32).map(|i| {
            let (s, c) = (TAU * i as f64 / 32.).sin_cos();
            Point3::new(c, s, -0.75)
        }).collect();
        rim.push(rim[0]);
        let coedges = [vec![pole, pole], rim].into_iter().enumerate().map(|(i, points)| CoedgeTrace {
            coedge: CoedgeId::mint(format!("test:ipt:cap#{i}")).unwrap(),
            uv: vec![], points, from_pcurve: false, derived: None,
        }).collect();
        let old = FaceMesh {
            positions: vec![], normals: vec![], triangles: vec![], coedges,
            deviation: 0., refinement_exhausted: false,
        };
        let mesh = crate::sphere::perforated(&sphere, Sense::Forward, &old, Options::default())
            .expect("退化环处的球冠必须可封闭");
        assert!(crate::sphere::matches_trim(&mesh));
        assert!(mesh.triangles.iter().flatten().any(|&i| mesh.positions[i] == pole));
        assert!(mesh.positions.iter().all(|p| p.z >= -0.750001));
    }

    #[test]
    fn cap_crossing_equator_keeps_the_long_side() {
        // 两个大于半球的球冠。一个未报告精度告警却发生翻转，
        // 另一个重复覆盖，表面积偏大约三分之一。
        for (radius,h) in [(0.55,-0.11), (2.,-0.2)] {
            let center=Point3::new(0.,0.,0.);
            let sphere=SphereSurface::try_new(center,Vector3::new(0.,1.,0.),
                Vector3::new(1.,0.,0.),radius).unwrap();
            let mut ir=circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere),
                (radius*radius-h*h).sqrt(), [h,-h]);
            ir.geometry.faces[0].loops=FaceLoops::unspecified(vec![ir.geometry.loops[0].id.clone()]);
            let mesh=mesh_faces(&mut ir,false);
            assert!(!mesh.indices.is_empty());
            let mut area=0.;
            for t in mesh.indices.chunks_exact(3) {
                let [a,b,c]=[t[0],t[1],t[2]].map(|i|{
                    let p=&mesh.positions[3*i as usize..];
                    Vector3::new(p[0].into(),p[1].into(),p[2].into())
                });
                let n=(b-a).cross(c-a);
                assert!(n.dot(a)>0., "球冠三角形翻转，半径 {radius}");
                assert!([a,b,c].iter().all(|v| v.z>=h-1e-5));
                area+=n.norm()/2.;
            }
            let ratio = area/(TAU*radius*(radius-h));
            assert!((ratio - 1.).abs() < 0.02, "球冠面积比 {ratio}");
            assert!(mesh.warning.is_empty(), "{}",mesh.warning);
        }
    }

    #[test]
    fn sphere_trim_includes_fitted_curve_offset_in_chord_budget() {
        let center = Point3::new(0.,0.,0.);
        let x = Vector3::new(1.,0.,0.);
        let y = Vector3::new(0.,1.,0.);
        let z = Vector3::new(0.,0.,1.);
        // 拟合边位于半径 5 mm 的球面以内 0.008 mm。
        // 直线段对曲线的弦高为 0.006 mm 时，两项叠加即超过 0.01 mm。
        let mut ir = spherical_triangle(center, 4.992, [x,z,y]);
        ir.geometry.surfaces[0].geometry = SurfaceGeometry::Solved(
            SolvedSurfaceGeometry::Sphere(SphereSurface::try_new(center, z, x, 5.).unwrap()));
        let mesh = mesh_faces(&mut ir, false);
        assert!(!mesh.indices.is_empty());
        let point = |i: u32| {
            let p = &mesh.positions[3*i as usize..];
            Vector3::new(p[0].into(),p[1].into(),p[2].into())
        };
        let mut rim = 0;
        for tri in mesh.indices.chunks_exact(3) {
            for j in 0..3 {
                let a = point(tri[j]);
                let b = point(tri[(j+1)%3]);
                if a.z.abs() < 1e-6 && b.z.abs() < 1e-6 {
                    rim += 1;
                    assert!((a.norm()-4.992).abs()<1e-5);
                    let sag = 5. - (a+b).norm()/2.;
                    assert!(sag.abs()<=0.01, "球面共享边偏差 {sag}");
                }
            }
        }
        assert!(rim>0);
        assert!(mesh.warning.is_empty(), "{}",mesh.warning);
    }

    #[test]
    fn sphere_interior_sag_can_exceed_both_edge_and_centroid_sag() {
        let origin = Point3::new(0., 0., 0.);
        let radius = 5.;
        // 三段大圆弧细分后有一片的边和重心均合格，但面内垂足处
        // 偏差为 0.0100284 mm，原网格未触发精度告警。
        let x = 1. - 0.04 / radius;
        let r = (1_f64 - x*x).sqrt();
        let corners = [0_f64, -140., -280.].map(|a| {
            let (s,c) = a.to_radians().sin_cos();
            Vector3::new(x, r*c, r*s)
        });
        let mut ir = spherical_triangle(origin, radius, corners);
        let mesh = mesh_faces(&mut ir, false);
        assert!(!mesh.indices.is_empty());
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        for t in mesh.indices.chunks_exact(3) {
            let [a,b,c] = [t[0],t[1],t[2]].map(|i| {
                let p = &mesh.positions[3*i as usize..];
                Vector3::new(p[0].into(), p[1].into(), p[2].into())
            });
            let n = (b-a).cross(c-a);
            assert!(n.dot(a) < 0.);
            let d = n.scale(n.dot(a)/n.dot(n));
            if [(a,b),(b,c),(c,a)].iter().all(|&(p,q)| (q-p).cross(d-p).dot(n)>=0.) {
                let sag = radius - d.norm();
                assert!(sag.abs() <= 0.01, "球面内偏差 {sag}");
            }
        }
    }

    #[test]
    fn concave_spherical_corner_near_pole_keeps_its_shared_arcs() {
        let origin = Point3::new(-31.75, -7.80529, 10.66946);
        let radius = 1.27;
        // 三段大圆弧围成凹球角，第一条弧接近北极，经度变化很快。
        let corners = [
            Vector3::new(2., -45_f64.sqrt(), 0.).unit().unwrap(),
            Vector3::new(-0.048, 0.222, 0.974).unit().unwrap(),
            Vector3::new(1., 0., 0.),
        ];
        let mut ir = spherical_triangle(origin, radius, corners);
        let sampling = crate::tolerance::sampling(&ir, Options::default());
        let raw = Tessellator::new(&ir, sampling).face(&ir.geometry.faces[0].id).unwrap();
        let xyz = |p: Point3| [p.x, p.y, p.z].map(|x| (x as f32).to_bits());
        let arcs: HashSet<_> = raw.coedges.iter().flat_map(|e| {
            e.points.windows(2).map(|p| (xyz(p[0]), xyz(p[1])))
        }).collect();
        let mesh = mesh_faces(&mut ir, false);
        assert!(!mesh.indices.is_empty());
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        let mut boundary = HashSet::new();
        for t in mesh.indices.chunks_exact(3) {
            let vertices = [t[0],t[1],t[2]].map(|i| {
                let p = &mesh.positions[3*i as usize..];
                Point3::new(p[0].into(), p[1].into(), p[2].into())
            });
            for i in 0..3 {
                let (u, v) = (xyz(vertices[i]), xyz(vertices[(i + 1) % 3]));
                if !boundary.remove(&(v, u)) {
                    assert!(boundary.insert((u, v)));
                }
            }
            let [a,b,c] = vertices.map(|p| p.vector_from(origin));
            assert!(a.cross(b).dot(c) < 0.);
            assert!(radius - (a+b+c).norm()/3. <= 0.01);
        }
        assert_eq!(boundary, arcs);
    }

    #[test]
    fn sphere_keeps_contact_arc_and_cutout_when_joint_layout_fails() {
        use cadmpeg_ir::index::ModelIndex;
        let center = Point3::new(0., 0., 0.);
        let sphere = SphereSurface::try_new(
            center,
            Vector3::new(0., 1., 0.),
            Vector3::new(1., 0., 0.),
            1.5,
        )
        .unwrap();
        let r = (2.25_f64 - 0.36).sqrt();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere), r, [-0.6, 0.6]);
        // 第一环沿接触弧折返，第二环切去上球冠。一起展开时，
        // 正反两向都会把接触弧误判为与孔口不相容的修剪环。
        let len = 1.2_f64;
        let g = &mut ir.geometry;
        let name = "test:ipt:return#0";
        let point = PointId::mint(name).unwrap();
        let vertex = VertexId::mint(name).unwrap();
        let (s, c) = len.sin_cos();
        g.points.push(Point::new(
            point.clone(),
            FinitePoint3::new(Point3::new(r * c, r * s, -0.6)).unwrap(),
            None,
        ));
        g.vertices.push(Vertex {
            id: vertex.clone(),
            point,
            tolerance: None,
        });
        g.edges[0].ends = Some(EdgeEnds::new(g.vertices[0].id.clone(), vertex));
        g.edges[0].carrier = EdgeCarrier::new(Some(g.curves[0].id.clone()), Some([0., len])).unwrap();
        let mut back = g.coedges[0].clone();
        back.id = CoedgeId::mint(name).unwrap();
        back.sense = Sense::Reversed;
        g.coedges[0].radial_next = back.id.clone();
        g.loops[0].boundary = LoopBoundary::Ring(
            LoopRing::new(vec![g.coedges[0].id.clone(), back.id.clone()], vec![]).unwrap(),
        );
        g.coedges.push(back);
        let model = ModelIndex::new_model_only(&ir);
        let mesh = crate::strips::repair(&ir, &model, &ir.geometry.faces[0], None, Options::default())
            .expect("往返接触弧不能使开孔球面丢失");
        assert_eq!(mesh.coedges.len(), 3);
        assert!(crate::sphere::matches_trim(&mesh));
        assert!(!mesh.refinement_exhausted);
        let mut area = 0.;
        for t in mesh.triangles {
            let [a, b, c] = t.map(|k| mesh.positions[k].vector_from(center));
            assert!(a.z <= 0.600001);
            let n = (b - a).cross(c - a);
            assert!(n.dot(a) > 0.);
            area += n.norm() / 2.;
        }
        assert!((area / (TAU * 1.5 * 2.1) - 1.).abs() < 0.02);
    }

    #[test]
    fn inside_sphere_preserves_rings_when_alternate_mesh_exhausts() {
        use cadmpeg_ir::index::ModelIndex;
        let radius = 1.175;
        let h = 0.25;
        let center = Point3::new(0., 0., 0.);
        let sphere = SphereSurface::try_new(center, Vector3::new(0.,1.,0.),
            Vector3::new(1.,0.,0.), radius).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere),
            (radius*radius-h*h).sqrt(), [h,-h]);
        ir.geometry.faces[0].sense = Sense::Reversed;
        let model = ModelIndex::new_model_only(&ir);
        // 正向展开无网格时走反向重建。反向网格的面内细分耗尽，
        // 但两条原始圆边可用，必须恢复圆边之间的内球带。
        let mesh = crate::strips::repair(&ir, &model, &ir.geometry.faces[0], None,
            Options::default()).expect("未恢复两环之间的球带");
        assert!(!mesh.refinement_exhausted);
        assert_eq!(mesh.coedges.len(), 2);
        let mut area = 0.;
        for t in mesh.triangles {
            let [a,b,c] = t.map(|k| mesh.positions[k].vector_from(center));
            assert!([a,b,c].iter().all(|p| p.z.abs() <= h+0.01));
            let normal = (b-a).cross(c-a);
            assert!(normal.dot(a) < 0.);
            area += normal.norm()/2.;
        }
        assert!((area/(2.*TAU*radius*h)-1.).abs() < 0.02, "球带面积 {area}");
    }

    #[test]
    fn stored_sphere_triangle_can_span_a_pole_without_sampling_it() {
        use cadmpeg_tessellate::FaceMesh;
        let z = 0.75_f64.sqrt() as f32;
        let positions = vec![[0.5, 0., z], [-0.25, z*0.5, z], [-0.25, -z*0.5, z]];
        let facets = cadmpeg_codec_inventor::Facets {
            normals: positions.clone(), positions, triangles: vec![[0,1,2]],
        };
        // 原件的三个采样点都在 z = 0.866，解析面内确实包含北极。
        // 跨到南极则属于错误补域，仍需保留原件网格。
        for pole in [-1., 1.] {
            let mut vertices: Vec<_> = facets.positions.iter()
                .map(|&[x,y,z]| Point3::new(x.into(), y.into(), z.into())).collect();
            vertices.push(Point3::new(0., 0., pole));
            let rim = cadmpeg_tessellate::CoedgeTrace {
                coedge: CoedgeId::mint("test:ipt:polar#rim").unwrap(),
                uv: vec![], points: vec![vertices[0],vertices[1],vertices[2],vertices[0]],
                from_pcurve: false, derived: None,
            };
            let mesh = FaceMesh {
                normals: vertices.iter().map(|p| Vector3::new(p.x,p.y,p.z)).collect(),
                positions: vertices, triangles: vec![[0,1,3],[1,2,3],[2,0,3]],
                coedges: vec![rim], deviation: 0., refinement_exhausted: false,
            };
            let sphere = SphereSurface::try_new(Point3::new(0.,0.,0.),
                Vector3::new(0.,0.,1.), Vector3::new(1.,0.,0.), 1.).unwrap();
            let stored = super::display_mesh(&facets, Some(&mesh), Some(&sphere), false, false);
            assert_eq!(stored.is_some(), pole < 0., "极点 z={pole}");
        }
    }

    #[test]
    fn perforated_sphere_keeps_the_open_wedge_when_all_rims_are_below_it() {
        use cadmpeg_tessellate::{CoedgeTrace, FaceMesh};
        let center = Point3::new(0., 0., 0.);
        let sphere = SphereSurface::try_new(
            center,
            Vector3::new(0., 0., 1.),
            Vector3::new(1., 0., 0.),
            1.,
        )
        .unwrap();
        // 沿 X 轴切去一个象限，再在 -Y、-Z 之间开孔。两环都没有 z > 0 的点。
        let mut wedge = vec![];
        for i in 0..32 {
            let (s, c) = (TAU * i as f64 / 64.).sin_cos();
            wedge.push(Point3::new(c, s, 0.));
        }
        for i in 0..32 {
            let (s, c) = (TAU * i as f64 / 64.).sin_cos();
            wedge.push(Point3::new(-c, 0., -s));
        }
        let mut hole = vec![];
        let h = 0.96_f64.sqrt();
        let k = std::f64::consts::FRAC_1_SQRT_2;
        for i in 0..12 {
            let (s, c) = (TAU * i as f64 / 12.).sin_cos();
            hole.push(Point3::new(0.2 * c, k * (-h + 0.2 * s), k * (-h - 0.2 * s)));
        }
        let old = FaceMesh {
            positions: vec![],
            normals: vec![],
            triangles: vec![],
            coedges: [wedge, hole]
                .into_iter()
                .enumerate()
                .map(|(i, mut points)| {
                    points.push(points[0]);
                    CoedgeTrace {
                        coedge: CoedgeId::mint(&format!("test:ipt:rim#{i}")).unwrap(),
                        uv: vec![],
                        points,
                        from_pcurve: false,
                        derived: None,
                    }
                })
                .collect(),
            deviation: 0.,
            refinement_exhausted: false,
        };
        let mesh = crate::sphere::perforated(&sphere, Sense::Forward, &old, Options::default())
            .expect("没有正半轴边界点时仍需覆盖上半球");
        assert!(crate::sphere::matches_trim(&mesh));
        let mut area = 0.;
        for t in mesh.triangles {
            let [a, b, c] = t.map(|i| mesh.positions[i].vector_from(center));
            let d = a + b + c;
            assert!(d.y <= 1e-9 || d.z >= -1e-9, "切除的象限被填平");
            let n = (b - a).cross(c - a);
            assert!(n.dot(a) > 0.);
            area += n.norm() * 0.5;
        }
        assert!((area / (TAU * (0.5 + h)) - 1.).abs() < 0.02);
    }

    #[test]
    fn concave_spherical_patch_does_not_fill_the_notch() {
        use cadmpeg_tessellate::{CoedgeTrace, FaceMesh};
        let center = Point3::new(0., 0., 0.);
        let sphere = SphereSurface::try_new(
            center,
            Vector3::new(0., 0., 1.),
            Vector3::new(1., 0., 0.),
            1.,
        )
        .unwrap();
        let points = [
            (-8., -8.),
            (8., -8.),
            (8., 8.),
            (4., 8.),
            (4., -4.),
            (-4., -4.),
            (-4., 8.),
            (-8., 8.),
            (-8., -8.),
        ]
        .map(|(x, y)| center.translated(Vector3::new(x, y, 100.).unit().unwrap(), 1.));
        let old = FaceMesh {
            positions: vec![],
            normals: vec![],
            triangles: vec![],
            coedges: vec![CoedgeTrace {
                coedge: CoedgeId::mint("test:ipt:rim#notch").unwrap(),
                uv: vec![],
                points: points.to_vec(),
                from_pcurve: false,
                derived: None,
            }],
            deviation: 0.,
            refinement_exhausted: true,
        };
        let mesh = crate::sphere::perforated(&sphere, Sense::Forward, &old, Options::default())
            .expect("面积向量落入缺口时仍应能重建球面");
        assert!(crate::sphere::matches_trim(&mesh));
        assert_eq!(mesh.triangles.len(), 6);
        for t in mesh.triangles {
            let [a, b, c] = t.map(|i| mesh.positions[i].vector_from(center));
            assert!((b - a).cross(c - a).dot(a) > 0.);
            let d = a + b + c;
            assert!(d.x.abs() > 0.04 * d.z || d.y < -0.04 * d.z);
        }
    }

    #[test]
    fn dense_rims_on_a_large_sphere_fit_the_vertex_budget() {
        use cadmpeg_tessellate::{CoedgeTrace, FaceMesh};
        let radius = 20.;
        let center = Point3::new(0., 0., 0.);
        let sphere = SphereSurface::try_new(
            center,
            Vector3::new(0., 0., 1.),
            Vector3::new(1., 0., 0.),
            radius,
        )
        .unwrap();
        let mut old = FaceMesh {
            positions: vec![],
            normals: vec![],
            triangles: vec![],
            coedges: vec![],
            deviation: 0.,
            refinement_exhausted: true,
        };
        for (k, side) in [-1., 1.].into_iter().enumerate() {
            let mut points: Vec<_> = (0..256)
                .map(|i| {
                    let (y, x) = (-side * TAU * i as f64 / 256.).sin_cos();
                    center.translated(
                        Vector3::new(x * 0.91_f64.sqrt(), y * 0.91_f64.sqrt(), side * 0.3),
                        radius,
                    )
                })
                .collect();
            points.push(points[0]);
            old.coedges.push(CoedgeTrace {
                coedge: CoedgeId::mint(&format!("test:ipt:rim#{k}")).unwrap(),
                uv: vec![],
                points,
                from_pcurve: false,
                derived: None,
            });
        }
        let options = Options {
            max_vertices: 20000,
            ..Options::default()
        };
        let mesh = crate::sphere::perforated(&sphere, Sense::Forward, &old, options)
            .expect("长弧之间应先补点，避免在每一对边界点之间重复二分");
        assert!(crate::sphere::matches_trim(&mesh));
        assert!(mesh.positions.len() <= options.max_vertices);
        assert!(!mesh.refinement_exhausted);
        for t in mesh.triangles {
            let [a, b, c] = t.map(|i| mesh.positions[i].vector_from(center));
            assert!((b - a).cross(c - a).dot(a) > 0.);
            assert!(((a + b + c).scale(1. / 3.).norm() - radius).abs() <= options.chord);
        }
    }

    #[test]
    fn tangent_sphere_rims_retain_the_hole_and_the_hemisphere() {
        use cadmpeg_ir::index::ModelIndex;
        use cadmpeg_tessellate::{CoedgeTrace, FaceMesh};
        let center = Point3::new(0., 0., 0.);
        let sphere = SphereSurface::try_new(
            center,
            Vector3::new(0., 0., 1.),
            Vector3::new(1., 0., 0.),
            1.175,
        )
        .unwrap();
        let ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere), 1.175, [0., 0.]);
        // 两个环共用南极，外环保留 +X 半球，小圆环挖去相切的孔。
        let (s, c) = 0.022_f64.sin_cos();
        let mut old = FaceMesh {
            positions: vec![],
            normals: vec![],
            triangles: vec![],
            coedges: vec![],
            deviation: 0.,
            refinement_exhausted: true,
        };
        for (edge, count) in ir.geometry.coedges.iter().zip([40, 32]) {
            let mut points: Vec<_> = (0..count)
                .map(|i| {
                    let (y, z) = (TAU * i as f64 / count as f64).sin_cos();
                    let d = if count == 40 {
                        Vector3::new(0., y, -z)
                    } else {
                        Vector3::new(s * c * (1. - z), -s * y, -c * c - s * s * z)
                    };
                    center.translated(d, 1.175)
                })
                .collect();
            points.push(points[0]);
            old.coedges.push(CoedgeTrace {
                coedge: edge.id.clone(),
                uv: vec![],
                points,
                from_pcurve: false,
                derived: None,
            });
        }
        let index = ModelIndex::new_model_only(&ir);
        let mesh = crate::strips::repair(
            &ir,
            &index,
            &ir.geometry.faces[0],
            Some(&old),
            Options::default(),
        )
        .expect("相切点必须能同时连接两个裁剪环");
        assert!(!mesh.refinement_exhausted);
        assert!(crate::sphere::matches_trim(&mesh));
        let mut area = 0.;
        for t in mesh.triangles {
            let [a, b, d] = t.map(|i| mesh.positions[i].vector_from(center));
            let n = (b - a).cross(d - a);
            assert!(n.dot(a) > 0.);
            assert!(a.x >= 0. && b.x >= 0. && d.x >= 0.);
            area += n.norm() * 0.5;
        }
        assert!((0.98..1.).contains(&(area / (TAU * 1.175_f64.powi(2)))));
    }

    #[test]
    fn bearing_sphere_with_two_contact_slots_preserves_both_holes() {
        use cadmpeg_ir::index::ModelIndex;
        use cadmpeg_tessellate::{FaceMesh, CoedgeTrace};
        let center = Point3::new(21.2132, -21.2132, 9.);
        let sphere = SphereSurface::try_new(center, Vector3::new(0., 0., 1.),
            Vector3::new(1., 0., 0.), 6.).unwrap();
        let ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere), 6., [0., 0.]);
        let mut old = FaceMesh {
            positions: vec![], normals: vec![], triangles: vec![], coedges: vec![],
            deviation: 0., refinement_exhausted: true,
        };
        // 两条接触槽各约 0.05 mm 宽，沿球面跨过赤道，位于相反的经度。
        for (edge, side) in ir.geometry.coedges.iter().zip([1., -1.]) {
            let arc = |i: usize, phi: f64| {
                let (z, r) = ((i as f64 - 10.) * 0.09).sin_cos();
                center.translated(Vector3::new(side*r*phi.cos(), side*r*phi.sin(), z), 6.)
            };
            let mut points: Vec<_> = (0..=20).map(|i| arc(i, -0.004))
                .chain((0..=20).rev().map(|i| arc(i, 0.004))).collect();
            points.push(points[0]);
            old.coedges.push(CoedgeTrace {
                coedge: edge.id.clone(), uv: vec![], points, from_pcurve: false, derived: None,
            });
        }
        let index = ModelIndex::new_model_only(&ir);
        let mut mesh = crate::strips::repair(&ir, &index, &ir.geometry.faces[0], Some(&old),
            Options::default()).expect("接触槽周围的球面必须可重建");
        // 原网格器可能在所有弦高合格时仍跨过槽口或漏掉一片。
        // 无精度告警的破洞同样需要重建，下面的边界检查验证没有新裂缝。
        mesh.triangles.pop().unwrap();
        assert!(!mesh.refinement_exhausted);
        let mesh = crate::strips::repair(&ir, &index, &ir.geometry.faces[0], Some(&mesh),
            Options::default()).expect("未报告超差的球面仍须闭合到槽边");
        let key = |p: Point3| [p.x, p.y, p.z].map(|x| (x as f32).to_bits());
        let expected: HashSet<_> = old.coedges.iter().flat_map(|e| {
            e.points.windows(2).map(|w| (key(w[0]), key(w[1])))
        }).collect();
        let mut boundary = HashSet::new();
        let mut area = 0.;
        for tri in mesh.triangles {
            let vertices = tri.map(|i| key(mesh.positions[i]));
            for i in 0..3 {
                let (a, b) = (vertices[i], vertices[(i+1)%3]);
                if !boundary.remove(&(b,a)) { assert!(boundary.insert((a,b))); }
            }
            let [a,b,c] = vertices.map(|v| {
                let [x,y,z] = v.map(|x| f64::from(f32::from_bits(x)));
                Point3::new(x,y,z).vector_from(center)
            });
            assert!((b-a).cross(c-a).dot(a) > 0.);
            assert!(6. - (a+b+c).norm()/3. <= 0.01);
            area += (b-a).cross(c-a).norm()/2.;
        }
        assert_eq!(boundary, expected);
        assert!((0.99..1.).contains(&(area / (2.*TAU*36.))), "球面面积 {area}");
    }

    #[test]
    fn large_spherical_band_does_not_bridge_the_opening() {
        let radius = 1981.2_f64;
        let bore = 127_f64;
        let z = -(radius * radius - bore * bore).sqrt();
        let center = Point3::new(0., 0., 0.);
        let axis = Vector3::new(0., 0., 1.);
        let reference = Vector3::new(1., 0., 0.);
        let s = SphereSurface::try_new(center, axis, reference, radius).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(s), radius, [z, 0.]);
        ir.geometry.curves[0].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Circle(
            CircleCurve::try_new(Point3::new(0., 0., z), axis, reference, bore).unwrap(),
        ));
        ir.geometry.points[0] = Point::new(PointId::mint("test:ipt:rim#0").unwrap(),
            FinitePoint3::new(Point3::new(bore, 0., z)).unwrap(), None);
        let limits = crate::tolerance::sampling(&ir, Options::default());
        let trace = Tessellator::new(&ir, Options { max_vertices: 1, ..limits })
            .face(&ir.geometry.faces[0].id).unwrap();
        let xyz = |p: Point3| [p.x, p.y, p.z].map(|v| (v as f32).to_bits());
        let mut rims: HashSet<_> = trace.coedges.iter().flat_map(|e| {
            e.points.windows(2).map(|p| (xyz(p[0]), xyz(p[1])))
        }).collect();
        assert!(!rims.is_empty());
        let mesh = mesh_faces(&mut ir, false);
        assert!(!mesh.indices.is_empty());
        let mut worst = 0_f64;
        let mut area = 0.;
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [tri[0], tri[1], tri[2]].map(|i| {
                let p = &mesh.positions[i as usize * 3..];
                let v = Vector3::new(p[0].into(), p[1].into(), p[2].into());
                assert!(v.z >= z - 0.01 && v.z <= 0.01);
                v
            });
            let normal = (b - a).cross(c - a);
            assert!(normal.dot(a) > 0.);
            area += normal.norm() / 2.;
            for (u, v) in [(a, b), (b, c), (c, a)] {
                if u.z == v.z && (u.z == 0. || (u.z - z).abs() < 0.01) {
                    assert!(rims.remove(&(xyz(center.translated(u, 1.)), xyz(center.translated(v, 1.)))));
                }
            }
            for p in [(a+b+c).scale(1./3.), (a+b).scale(0.5), (a+c).scale(0.5), (b+c).scale(0.5)] {
                worst = worst.max((radius - p.norm()).abs());
            }
        }
        assert!(worst <= 0.01, "球带偏差 {worst} mm");
        assert!(rims.is_empty(), "原始圆边缺少 {} 段", rims.len());
        assert!((area / (-TAU * radius * z) - 1.).abs() < 0.0001);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
    }

    #[test]
    fn distant_ball_keeps_chord_tolerance_after_position_rounding() {
        let origin = Point3::new(211486.21143810515, 35522.32359332868, 0.);
        let radius = 250.;
        let sphere = SphereSurface::try_new(
            origin, Vector3::new(-1., 0., 0.), Vector3::new(0., 1., 0.), radius,
        ).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere), radius, [0., 0.]);
        ir.geometry.faces[0].loops = FaceLoops::unspecified(vec![]);
        let mesh = mesh_faces(&mut ir, false);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        assert!(!mesh.indices.is_empty());
        let mut worst = 0_f64;
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [tri[0], tri[1], tri[2]].map(|i| {
                let p = &mesh.positions[i as usize * 3..];
                Point3::new(p[0].into(), p[1].into(), p[2].into()).vector_from(origin)
            });
            assert!(a.cross(b).dot(c) > 0.);
            worst = worst.max(((a + b + c).norm() / 3. - radius).abs());
        }
        assert!(worst <= 0.01, "远坐标球面形心偏差 {worst} mm");
    }

    #[test]
    fn bearing_ball_meets_chord_tolerance_inside_every_triangle() {
        let radius = 5.816891336894283;
        let origin = Point3::new(0., 38.74975, 0.);
        let sphere = SphereSurface::try_new(
            origin, Vector3::new(-1., 0., 0.), Vector3::new(0., 1., 0.), radius,
        ).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere), radius, [0., 0.]);
        ir.geometry.faces[0].loops = FaceLoops::unspecified(vec![]);
        let mesh = mesh_faces(&mut ir, false);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        assert!(!mesh.indices.is_empty());
        let mut worst = 0_f64;
        let mut edges = HashSet::new();
        for tri in mesh.indices.chunks_exact(3) {
            for i in 0..3 {
                let (a, b) = (tri[i], tri[(i + 1) % 3]);
                assert!(edges.insert((a, b)));
            }
            let [a,b,c] = [tri[0],tri[1],tri[2]].map(|i| {
                let p = &mesh.positions[i as usize * 3..];
                Point3::new(p[0].into(), p[1].into(), p[2].into()).vector_from(origin)
            });
            assert!(a.cross(b).dot(c) > 0.);
            for u in 0..=12 {
                for v in 0..=12-u {
                    let p = a.scale((12-u-v) as f64) + b.scale(u as f64) + c.scale(v as f64);
                    worst = worst.max((p.norm() / 12. - radius).abs());
                }
            }
        }
        assert!(worst <= 0.01, "滚珠面内弦高 {worst} mm");
        assert!(edges.iter().all(|&(a,b)| edges.contains(&(b,a))));
    }

    #[test]
    fn sphere_with_retraced_contact_arcs_keeps_the_whole_ball() {
        let sphere = SphereSurface::try_new(
            Point3::new(0., 0., 0.), Vector3::new(1., 0., 0.), Vector3::new(0., 0., 1.), 1.,
        ).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Sphere(sphere), 0.8, [-0.6, 0.6]);
        let g = &mut ir.geometry;
        // 滚珠与滚道的接触弧在同一个环中原路返回，两个环都没有裁掉球面。
        for (i, z) in [-0.6, 0.6].into_iter().enumerate() {
            let name = format!("test:ipt:return#{i}");
            let point = PointId::mint(&name).unwrap();
            let vertex = VertexId::mint(&name).unwrap();
            g.points.push(Point::new(point.clone(),
                FinitePoint3::new(Point3::new(0., 0.8, z)).unwrap(), None));
            g.vertices.push(Vertex { id: vertex.clone(), point, tolerance: None });
            g.edges[i].ends = Some(EdgeEnds::new(g.vertices[i].id.clone(), vertex));
            g.edges[i].carrier = EdgeCarrier::new(Some(g.curves[i].id.clone()), Some([0., TAU / 4.])).unwrap();
            let mut back = g.coedges[i].clone();
            back.id = CoedgeId::mint(&name).unwrap();
            back.sense = if i == 0 { Sense::Reversed } else { Sense::Forward };
            g.coedges[i].radial_next = back.id.clone();
            g.loops[i].boundary = LoopBoundary::Ring(LoopRing::new(
                vec![g.coedges[i].id.clone(), back.id.clone()], vec![],
            ).unwrap());
            g.coedges.push(back);
        }
        normalize_spheres(&mut ir);
        let m = mesh_faces(&mut ir, false);
        assert!(m.warning.is_empty(), "{}", m.warning);
        let point = |i: u32| {
            let k = 3 * i as usize;
            Point3::new(m.positions[k].into(), m.positions[k+1].into(), m.positions[k+2].into())
        };
        let area: f64 = m.indices.chunks_exact(3).map(|t| {
            let [a,b,c] = [t[0],t[1],t[2]].map(point);
            let n = b.vector_from(a).cross(c.vector_from(a));
            assert!(n.dot(a.vector_from(Point3::new(0.,0.,0.))) > 0.);
            n.norm() * 0.5
        }).sum();
        assert!((area / (2. * TAU) - 1.).abs() < 0.01, "单位球表面积 {area}");
    }

    #[test]
    fn narrow_cylinder_keeps_both_lines_between_shared_vertices() {
        use cadmpeg_ir::geometry::analytic::LineCurve;
        let axis = Vector3::new(0., 0., 1.);
        let wall = CylinderSurface::try_new(
            Point3::new(0., 0., 0.), axis, Vector3::new(1., 0., 0.), 1.,
        ).unwrap();
        // 两条平行母线只相距 0.008 mm，拓扑将上下端点各合并为一个点。
        let x = (1.0_f64 - 0.004_f64.powi(2)).sqrt();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Cylinder(wall), x, [0., 1.]);
        let g = &mut ir.geometry;
        g.loops.truncate(1);
        let ring = g.loops[0].id.clone();
        g.faces[0].loops = FaceLoops::unspecified(vec![ring.clone()]);
        for (i, y) in [0.004, -0.004].into_iter().enumerate() {
            g.curves[i].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Line(
                LineCurve::try_new(Point3::new(x, y, 0.), axis).unwrap(),
            ));
            g.edges[i].carrier = EdgeCarrier::new(Some(g.curves[i].id.clone()), Some([0., 1.])).unwrap();
            g.edges[i].ends = Some(EdgeEnds::new(g.vertices[0].id.clone(), g.vertices[1].id.clone()));
            g.coedges[i].owner_loop = ring.clone();
        }
        g.loops[0].boundary = LoopBoundary::Ring(LoopRing::new(
            g.coedges.iter().map(|c| c.id.clone()).collect(), vec![],
        ).unwrap());
        let mesh = mesh_faces(&mut ir, false);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        assert!(mesh.indices.len() >= 6);
        for y in [0.004, -0.004] {
            assert!(mesh.positions.chunks_exact(3).any(|p| (p[1] - y).abs() < 1e-6));
        }
        assert!(mesh.normals.chunks_exact(3).all(|n| n[0] > 0.999));

        // 一条母线只保留参数端点时，解析网格可能成功返回空三角形集。
        // 这时必须保留与面双向关联的显示三角形，并提示精度未确认。
        ir.geometry.edges[1].carrier = EdgeCarrier::new(None, Some([0., 1.])).unwrap();
        let x = x as f32;
        let facets = cadmpeg_codec_inventor::Facets {
            positions: vec![[x, -0.004, 0.], [x, 0.004, 0.], [x, 0.004, 1.], [x, -0.004, 1.]],
            normals: vec![[1., 0., 0.]; 4],
            triangles: vec![[0, 1, 2], [0, 2, 3]],
        };
        let display = std::collections::HashMap::from([(ir.geometry.faces[0].id.clone(), facets)]);
        let mesh = crate::mesh_with_display(&mut ir, false, &display);
        assert_eq!(mesh.indices.len(), 6, "{}", mesh.warning);
        assert!(mesh.warning.contains("精度未确认"), "{}", mesh.warning);
        assert!(!mesh.warning.contains("无法显示"), "{}", mesh.warning);
    }

    #[test]
    fn small_cone_keeps_its_base_circle_distinct_from_the_tip() {
        use cadmpeg_ir::geometry::analytic::{ConeSurface, DegenerateCurve};
        let tip = Point3::new(0., 0., 0.);
        let cone = ConeSurface::try_new(
            Point3::new(0., 0., 0.5), Vector3::new(0., 0., 1.), Vector3::new(1., 0., 0.),
            0.002, 1., 0.004_f64.atan(),
        ).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Cone(cone), 0.004, [0., 1.]);
        let g = &mut ir.geometry;
        g.points[0] = Point::new(g.vertices[0].point.clone(), FinitePoint3::new(tip).unwrap(), None);
        g.curves[0].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Degenerate(
            DegenerateCurve::try_new(tip).unwrap(),
        ));
        g.edges[0].carrier = EdgeCarrier::new(Some(g.curves[0].id.clone()), None).unwrap();
        let mesh = mesh_faces(&mut ir, false);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        assert!(mesh.indices.len() >= 3 * 24);
        for t in mesh.indices.chunks_exact(3) {
            let mut tips = 0;
            for &i in t {
                let k = 3 * i as usize;
                let p = &mesh.positions[k..k+3];
                if p[2].abs() < 1e-6 {
                    tips += 1;
                } else {
                    assert!((p[2] - 1.).abs() < 1e-6 && (p[0].hypot(p[1]) - 0.004).abs() < 1e-6);
                }
            }
            assert_eq!(tips, 1);
        }
    }

    #[test]
    fn cylinder_retraces_a_broken_parameter_loop_from_the_closed_space_curve() {
        use cadmpeg_ir::geometry::pcurve::{LinePcurve, Pcurve, PcurveGeometry};
        use cadmpeg_ir::ids::PcurveId;
        use cadmpeg_ir::math::Point2;
        use cadmpeg_ir::topology::PcurveUse;
        let wall = CylinderSurface::try_new(
            Point3::new(0., 0., 0.), Vector3::new(0., 0., 1.), Vector3::new(1., 0., 0.), 100.,
        ).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Cylinder(wall), 100., [0., 0.2]);
        let id = PcurveId::mint("test:ipt:pcurve#unclosed").unwrap();
        ir.geometry.pcurves.push(Pcurve {
            id: id.clone(), metadata: Default::default(),
            geometry: PcurveGeometry::Line(LinePcurve::try_new(
                Point2::new(0., 0.), Point2::new(1., 0.07 / TAU),
            ).unwrap()),
        });
        ir.geometry.coedges[0].pcurves.push(PcurveUse {
            pcurve: id, isoparametric: None, parameter_range: None,
        });
        // 开关的窄圆柱还带有低分辨率显示网格，不能因此跳过三维边界重建。
        let mut facets = cadmpeg_codec_inventor::Facets {
            positions: Vec::new(), normals: Vec::new(), triangles: Vec::new(),
        };
        for i in 0..8 {
            let (s, c) = (i as f32 * std::f32::consts::TAU / 8.).sin_cos();
            for z in [0., 0.2] {
                facets.positions.push([100. * c, 100. * s, z]);
                facets.normals.push([c, s, 0.]);
            }
            let (a, b) = (2 * i, (2 * i + 2) % 16);
            facets.triangles.extend([[a, b, a+1], [b, b+1, a+1]]);
        }
        let display = HashMap::from([(ir.geometry.faces[0].id.clone(), facets)]);
        let mesh = crate::mesh_with_display(&mut ir, false, &display);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        for t in mesh.indices.chunks_exact(3) {
            let [a,b,c] = [t[0],t[1],t[2]].map(|i| &mesh.positions[3 * i as usize..]);
            let x = (a[0]+b[0]+c[0])/3.;
            let y = (a[1]+b[1]+c[1])/3.;
            assert!(100. - x.hypot(y) <= 0.01);
        }
        assert!(!mesh.indices.is_empty());
        for p in mesh.positions.chunks_exact(3) {
            assert!((p[0].hypot(p[1]) - 100.).abs() <= 0.01);
            assert!(p[2].abs() < 1e-6 || (p[2] - 0.2).abs() < 1e-6);
        }
    }

    #[test]
    fn cylinder_with_aligned_rims_has_a_complete_wall() {
        let c = CylinderSurface::try_new(
            Point3::new(0.0, 0.0, 0.0), Vector3::new(0.0, 0.0, 1.0),
            Vector3::new(1.0, 0.0, 0.0), 9.4,
        ).unwrap();
        let mesh = circular_band(SolvedSurfaceGeometry::Cylinder(c), 9.4, [0.0, 1.845048964534]);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        assert_eq!(mesh.indices.len() / 3, 256);
        assert!(mesh.positions.chunks_exact(3).all(|p| (p[0].hypot(p[1]) - 9.4).abs() < 1e-5));
    }

    #[test]
    fn large_rim_meets_chord_tolerance_after_float_conversion() {
        // 1024 段整圆在双精度下弦高约 0.009977 mm，输出 f32 后部分弦会超限。
        let radius = 2120.0;
        let c = CylinderSurface::try_new(
            Point3::new(0.0, 0.0, 0.0), Vector3::new(0.0, 0.0, 1.0),
            Vector3::new(1.0, 0.0, 0.0), radius,
        ).unwrap();
        let mesh = circular_band(SolvedSurfaceGeometry::Cylinder(c), radius, [0.0, 5.0]);
        assert!(!mesh.indices.is_empty());
        let mut worst = 0.0_f64;
        for tri in mesh.indices.chunks_exact(3) {
            for j in 0..3 {
                let a = tri[j] as usize * 3;
                let b = tri[(j + 1) % 3] as usize * 3;
                let mid = |k: usize| f64::midpoint(mesh.positions[a+k].into(), mesh.positions[b+k].into());
                worst = worst.max((radius - mid(0).hypot(mid(1))).abs());
            }
        }
        assert!(worst <= 0.01, "大圆柱网格弦高 {worst} mm");
    }

    #[test]
    fn spindle_with_both_poles_keeps_the_side_around_the_opening() {
        use cadmpeg_ir::index::ModelIndex;
        use cadmpeg_tessellate::{CoedgeTrace, FaceMesh};
        let center = Point3::new(0., 0., 0.);
        let (major, minor) = (0.072, 1.175);
        let torus = TorusSurface::try_new(
            center,
            Vector3::new(0., 0., 1.),
            Vector3::new(1., 0., 0.),
            major,
            minor,
        )
        .unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Torus(torus), 1., [0., 0.]);
        let third = LoopId::mint("test:ipt:rim#2").unwrap();
        ir.geometry.faces[0].loops = FaceLoops::unspecified(vec![
            ir.geometry.loops[0].id.clone(),
            ir.geometry.loops[1].id.clone(),
            third,
        ]);
        let h = (minor * minor - major * major).sqrt();
        let tip = |z| Point3::new(0., 0., z);
        let mut rim: Vec<_> = (0..40)
            .map(|i| {
                let (s, c) = (TAU * i as f64 / 40.).sin_cos();
                let v = Vector3::new(-0.5, 0.75_f64.sqrt() * c, -0.75_f64.sqrt() * s);
                let k = major * v.x.hypot(v.y);
                center.translated(v, (h * h + k * k).sqrt() - k)
            })
            .collect();
        rim.push(rim[0]);
        // 原网格只生成 -X 一侧的封口，遗漏另外两个退化环所标记的极点。
        let mut positions = rim[..40].to_vec();
        positions.push(Point3::new(major - minor, 0., 0.));
        let old = FaceMesh {
            normals: positions
                .iter()
                .map(|p| p.vector_from(center).unit().unwrap())
                .collect(),
            positions,
            triangles: (0..40).map(|i| [i, (i + 1) % 40, 40]).collect(),
            coedges: [rim, vec![tip(h); 2], vec![tip(-h); 2]]
                .into_iter()
                .enumerate()
                .map(|(i, points)| CoedgeTrace {
                    coedge: CoedgeId::mint(&format!("test:ipt:rim#{i}")).unwrap(),
                    points,
                    uv: vec![],
                    from_pcurve: false,
                    derived: None,
                })
                .collect(),
            deviation: 0.,
            refinement_exhausted: false,
        };
        let model = ModelIndex::new_model_only(&ir);
        let mesh = crate::strips::repair(
            &ir,
            &model,
            &ir.geometry.faces[0],
            Some(&old),
            Options::default(),
        )
        .expect("不能把两个轴上极点都留在裁剪区外");
        assert!(!mesh.refinement_exhausted);
        assert!(crate::sphere::matches_trim(&mesh));
        let mut poles = [false; 2];
        for t in mesh.triangles {
            let [a, b, c] = t.map(|i| {
                let p = mesh.positions[i].vector_from(center);
                assert!(p.x > -0.60, "环面封闭了侧孔 {p:?}");
                assert!(mesh.normals[i].dot(p) < 0.);
                if p.z.abs() >= h - 1e-6 {
                    poles[usize::from(p.z > 0.)] = true;
                }
                p
            });
            assert!((b - a).cross(c - a).dot(a) < 0.);
            let p = (a + b + c).scale(1. / 3.);
            assert!(((p.x.hypot(p.y) + major).hypot(p.z) - minor).abs() <= 0.01);
        }
        assert_eq!(poles, [true, true]);
    }

    #[test]
    fn fitted_torus_rim_keeps_the_chord_within_preview_tolerance() {
        let axis = Vector3::new(0., 0., 1.);
        let torus = TorusSurface::try_new(
            Point3::new(0., 0., 0.),
            axis,
            Vector3::new(1., 0., 0.),
            20.,
            2.,
        )
        .unwrap();
        // 修剪圆在支撑面内侧约 0.008 mm。单独按圆弧弦高采点时，
        // 两种误差会在外圆弦的中点叠加。
        let r = 20. + (4_f64 - 0.25).sqrt() - 0.008;
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Torus(torus), r, [-0.5, 0.5]);
        let m = mesh_faces(&mut ir, false);
        assert!(!m.indices.is_empty());
        let mut edges = 0;
        for t in m.indices.chunks_exact(3) {
            for i in 0..3 {
                let p = |k: usize| {
                    let j = 3 * t[k] as usize;
                    Vector3::new(
                        m.positions[j].into(),
                        m.positions[j + 1].into(),
                        m.positions[j + 2].into(),
                    )
                };
                let (a, b) = (p(i), p((i + 1) % 3));
                if a.z == b.z && a.z.abs() == 0.5 {
                    edges += 1;
                    let mid = (a + b).scale(0.5);
                    let d = (mid.x.hypot(mid.y) - 20.).hypot(mid.z) - 2.;
                    assert!(d.abs() <= 0.01, "环面共享边偏差 {d}");
                }
            }
        }
        assert!(edges > 0);
    }

    #[test]
    fn half_torus_preserves_point_contact_without_folded_triangles() {
        let origin = Point3::new(0., 0., 0.);
        let x = Vector3::new(1., 0., 0.);
        let z = Vector3::new(0., 0., 1.);
        let t = TorusSurface::try_new(origin, z, x, 7.5, 2.5).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Torus(t), 2.5, [0., 0.]);
        let g = &mut ir.geometry;
        for i in 0..2 {
            let radial = x.scale(if i == 0 { -1. } else { 1. });
            let center = origin.translated(radial, 7.5);
            g.curves[i].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Circle(
                CircleCurve::try_new(center, radial.cross(z), z, 2.5).unwrap(),
            ));
            g.points[i] = Point::new(
                g.points[i].id.clone(),
                FinitePoint3::new(center.translated(z, 2.5)).unwrap(),
                None,
            );
        }
        // 内侧与另一链环点接触，第三条环退化为一个点。
        let label = "test:ipt:contact#0";
        let ring = LoopId::mint(label).unwrap();
        let edge = EdgeId::mint(label).unwrap();
        let coedge = CoedgeId::mint(label).unwrap();
        let vertex = VertexId::mint(label).unwrap();
        let point = PointId::mint(label).unwrap();
        g.points.push(Point::new(
            point.clone(),
            FinitePoint3::new(Point3::new(0., 5., 0.)).unwrap(),
            None,
        ));
        g.vertices.push(Vertex {
            id: vertex.clone(),
            point,
            tolerance: None,
        });
        g.edges.push(Edge {
            id: edge.clone(),
            tolerance: None,
            carrier: EdgeCarrier::Free,
            ends: Some(EdgeEnds::new(vertex.clone(), vertex)),
        });
        g.coedges.push(Coedge {
            id: coedge.clone(),
            owner_loop: ring.clone(),
            edge,
            radial_next: coedge.clone(),
            sense: Sense::Forward,
            pcurves: vec![],
            use_curve: None,
        });
        g.loops.push(Loop {
            id: ring.clone(),
            face: g.faces[0].id.clone(),
            boundary: LoopBoundary::Ring(LoopRing::new(vec![coedge], vec![]).unwrap()),
        });
        g.faces[0].loops = FaceLoops::unspecified(g.loops.iter().map(|l| l.id.clone()).collect());
        let m = mesh_faces(&mut ir, false);
        assert!(!m.indices.is_empty(), "{}", m.warning);
        let point = |i: u32| {
            let k = i as usize * 3;
            Vector3::new(
                m.positions[k].into(),
                m.positions[k + 1].into(),
                m.positions[k + 2].into(),
            )
        };
        let mut area = 0.;
        let mut touches = false;
        for t in m.indices.chunks_exact(3) {
            let [a, b, c] = [t[0], t[1], t[2]].map(point);
            let u = (b - a).cross(c - a);
            area += u.norm() / 2.;
            for p in [a, b, c] {
                touches |= (p - Vector3::new(0., 5., 0.)).norm() < 1e-6;
                assert!(p.y >= -1e-6);
                let radial = Vector3::new(p.x, p.y, 0.).unit().unwrap();
                assert!(u.dot(p - radial.scale(7.5)) > 0., "折返 {p:?}");
            }
        }
        assert!(touches);
        assert!((area / (TAU * TAU * 7.5 * 2.5 / 2.) - 1.).abs() < 0.005);
    }

    #[test]
    fn thin_torus_with_staggered_rims_has_no_long_bridge() {
        let origin = Point3::new(0., 0., 0.);
        let x = Vector3::new(1., 0., 0.);
        let z = Vector3::new(0., 0., 1.);
        let t = TorusSurface::try_new(origin, z, x, 7.5, 2.5).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Torus(t), 10., [0., 0.]);
        // 两个整圆的起点相差 0.123 弧度，并不按同一条经线对齐。
        let radius = 7.5 + 2.5 * 0.035_f64.cos();
        let center = origin.translated(z, 2.5 * 0.035_f64.sin());
        let radial = Vector3::new(0.123_f64.cos(), 0.123_f64.sin(), 0.);
        let g = &mut ir.geometry;
        g.curves[1].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Circle(
            CircleCurve::try_new(center, z, radial, radius).unwrap(),
        ));
        g.points[1] = Point::new(
            g.points[1].id.clone(),
            FinitePoint3::new(center.translated(radial, radius)).unwrap(),
            None,
        );
        let m = mesh_faces(&mut ir, false);
        assert!(!m.indices.is_empty());
        let point = |i: u32| {
            let k = i as usize * 3;
            Vector3::new(
                m.positions[k].into(),
                m.positions[k + 1].into(),
                m.positions[k + 2].into(),
            )
        };
        let mut peak = 0_f64;
        for tri in m.indices.chunks_exact(3) {
            for k in 0..3 {
                let p = (point(tri[k]) + point(tri[(k + 1) % 3])).scale(0.5);
                peak = peak.max(((p.x.hypot(p.y) - 7.5).hypot(p.z) - 2.5).abs());
            }
        }
        assert!(peak <= 0.01, "环面跨接偏差 {peak} mm");
        assert!(m.warning.is_empty(), "{}", m.warning);
    }

    #[test]
    fn distant_quarter_bend_keeps_its_rims_after_vertex_rounding() {
        let o = Point3::new(-304.8, 381., 431.8);
        let axis = Vector3::new(-1., 0., 0.);
        let reference = Vector3::new(0., 0., 1.);
        let torus = TorusSurface::try_new(o, axis, reference, 76.2, 15.875).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Torus(torus), 15.875, [0., 0.]);
        let g = &mut ir.geometry;
        let start = axis.scale(-1.);
        for (i, radial) in [axis.cross(reference), reference].into_iter().enumerate() {
            let center = o.translated(radial, 76.2);
            g.curves[i].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Circle(
                CircleCurve::try_new(center, radial.cross(axis), start, 15.875).unwrap(),
            ));
            g.points[i] = Point::new(
                g.points[i].id.clone(),
                FinitePoint3::new(center.translated(start, 15.875)).unwrap(),
                None,
            );
        }
        let m = mesh_faces(&mut ir, false);
        assert!(!m.indices.is_empty());
        assert!(m.warning.is_empty(), "{}", m.warning);
        let point = |i: u32| {
            let k = i as usize * 3;
            Point3::new(
                m.positions[k].into(),
                m.positions[k + 1].into(),
                m.positions[k + 2].into(),
            )
            .vector_from(o)
        };
        for t in m.indices.chunks_exact(3) {
            let [a, b, c] = [t[0], t[1], t[2]].map(point);
            let n = (b - a).cross(c - a);
            for p in [a, b, c] {
                let radial = Vector3::new(0., p.y, p.z).unit().unwrap();
                assert!(n.dot(p - radial.scale(76.2)) > 0., "弯管折返 {p:?}");
            }
            for p in [(a + b).scale(0.5), (b + c).scale(0.5), (a + c).scale(0.5)] {
                assert!(((p.y.hypot(p.z) - 76.2).hypot(p.x) - 15.875).abs() <= 0.01);
            }
        }
    }

    fn open_mesh_edges(m: &PartMesh) -> std::collections::HashSet<([u32; 3], [u32; 3])> {
        let mut edges = std::collections::HashSet::new();
        for tri in m.indices.chunks_exact(3) {
            let p = [tri[0], tri[1], tri[2]].map(|i| {
                let j = i as usize * 3;
                [m.positions[j], m.positions[j + 1], m.positions[j + 2]].map(f32::to_bits)
            });
            for j in 0..3 {
                let (a, b) = (p[j], p[(j + 1) % 3]);
                if !edges.remove(&(b, a)) {
                    assert!(edges.insert((a, b)));
                }
            }
        }
        edges
    }

    #[test]
    fn torus_seam_has_two_incident_triangles_on_every_interior_edge() {
        let origin = Point3::new(0., 0., 0.);
        let axis = Vector3::new(0., 0., 1.);
        let x = Vector3::new(1., 0., 0.);
        let t = TorusSurface::try_new(origin, axis, x, 40., 20.).unwrap();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Torus(t), 60., [0., 0.]);
        let g = &mut ir.geometry;
        let radial = Vector3::new(0.123_f64.cos(), 0.123_f64.sin(), 0.);
        let r = 40. + 20. * 0.5_f64.cos();
        let center = origin.translated(axis, 20. * 0.5_f64.sin());
        g.curves[1].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Circle(
            CircleCurve::try_new(center, axis, radial, r).unwrap(),
        ));
        g.points[1] = Point::new(
            g.points[1].id.clone(),
            FinitePoint3::new(center.translated(radial, r)).unwrap(),
            None,
        );
        let m = mesh_faces(&mut ir, false);
        assert!(!m.indices.is_empty());
        let edges = open_mesh_edges(&m);
        let h = center.z as f32;
        assert!(
            edges
                .iter()
                .all(|(a, b)| a[2] == b[2] && [0., h].contains(&f32::from_bits(a[2]))),
            "接缝未封闭"
        );
        assert!(edges.iter().any(|(a, _)| f32::from_bits(a[2]) == h));
        assert!(edges.iter().any(|(a, _)| f32::from_bits(a[2]) == 0.));
    }

    #[test]
    fn torus_seam_avoids_the_step_in_a_trimmed_rim() {
        check_stepped_rim(36., 4., 0.72, 0.025);
    }

    #[test]
    fn spindle_seam_meets_the_pole_without_cracks() {
        check_stepped_rim(0.2, 2.5, 0.1, 5.38);
    }

    #[test]
    fn spindle_cap_meets_chord_inside_the_face_without_a_warning() {
        check_spindle_cap(0.2, 2.5, -0.008);
    }

    #[test]
    fn spindle_inner_cap_keeps_the_pole_and_the_smaller_equator() {
        check_spindle_cap(-65.5425225, 85.5425225, 0.);
    }

    fn check_spindle_cap(major: f64, minor: f64, z: f64) {
        let t = TorusSurface::try_new(
            Point3::new(0., 0., 0.),
            Vector3::new(0., 0., 1.),
            Vector3::new(1., 0., 0.),
            major.abs(),
            minor,
        )
        .unwrap();
        let radius = major + (minor * minor - z * z).sqrt();
        let mut ir = circular_band_ir(SolvedSurfaceGeometry::Torus(t), radius, [z, 0.]);
        let pole = Point3::new(0., 0., (minor * minor - major * major).sqrt());
        let g = &mut ir.geometry;
        g.points[1] = Point::new(
            g.points[1].id.clone(),
            FinitePoint3::new(pole).unwrap(),
            None,
        );
        g.edges[1].carrier = EdgeCarrier::Free;
        if major < 0. {
            g.faces[0].sense = Sense::Reversed;
        }
        check_trimmed_torus(ir, major, minor);
    }

    fn check_stepped_rim(major: f64, minor: f64, step: f64, width: f64) {
        let o = Point3::new(0., 0., 0.);
        let axis = Vector3::new(0., 0., 1.);
        let x = Vector3::new(1., 0., 0.);
        let t = TorusSurface::try_new(o, axis, x, major, minor).unwrap();
        let upper = 1.1864_f64;
        let mut ir = circular_band_ir(
            SolvedSurfaceGeometry::Torus(t),
            major + minor * upper.cos(),
            [0., minor * upper.sin()],
        );
        let g = &mut ir.geometry;
        g.coedges.remove(0);
        g.edges.remove(0);
        g.curves.remove(0);
        g.vertices.remove(0);
        g.points.remove(0);
        if major < minor {
            let pole = Point3::new(0., 0., (minor * minor - major * major).sqrt());
            g.points[0] = Point::new(
                g.points[0].id.clone(),
                FinitePoint3::new(pole).unwrap(),
                None,
            );
            g.edges[0].carrier = EdgeCarrier::Free;
        }
        let angle = std::f64::consts::PI - 0.01;
        let radial = |u: f64| Vector3::new(u.cos(), u.sin(), 0.);
        let a = radial(angle);
        let b = radial(angle + width);
        let section = |v: f64| major + minor * v.cos();
        let height = minor * step.sin();
        let corners = [
            o.translated(a, major + minor),
            o.translated(a, section(step)).translated(axis, height),
            o.translated(b, section(step)).translated(axis, height),
            o.translated(b, major + minor),
        ];
        let arcs = [
            (o.translated(a, major), a.cross(axis), a, minor, step),
            (o.translated(axis, height), axis, a, section(step), width),
            (
                o.translated(b, major),
                axis.cross(b),
                b.scale(step.cos()) + axis.scale(step.sin()),
                minor,
                step,
            ),
            (o, axis, b, major + minor, TAU - width),
        ];
        let vertex = |i| VertexId::mint(&format!("test:ipt:step#{i}")).unwrap();
        let mut edges = Vec::new();
        let ring = g.loops[0].id.clone();
        for (i, (p, n, ref_dir, r, len)) in arcs.into_iter().enumerate() {
            let name = format!("test:ipt:step#{i}");
            let point = PointId::mint(&name).unwrap();
            let curve = CurveId::mint(&name).unwrap();
            let edge = EdgeId::mint(&name).unwrap();
            let id = CoedgeId::mint(&name).unwrap();
            g.points.push(Point::new(
                point.clone(),
                FinitePoint3::new(corners[i]).unwrap(),
                None,
            ));
            g.vertices.push(Vertex {
                id: vertex(i),
                point,
                tolerance: None,
            });
            g.curves.push(Curve {
                id: curve.clone(),
                source_object: None,
                parameter_range: None,
                geometry: CurveGeometry::Solved(SolvedCurveGeometry::Circle(
                    CircleCurve::try_new(p, n, ref_dir, r).unwrap(),
                )),
            });
            g.edges.push(Edge {
                id: edge.clone(),
                tolerance: None,
                carrier: EdgeCarrier::new(Some(curve), Some([0., len])).unwrap(),
                ends: Some(EdgeEnds::new(vertex(i), vertex((i + 1) % 4))),
            });
            g.coedges.push(Coedge {
                id: id.clone(),
                owner_loop: ring.clone(),
                edge,
                radial_next: id.clone(),
                sense: Sense::Forward,
                pcurves: vec![],
                use_curve: None,
            });
            edges.push(id);
        }
        g.loops[0].boundary = LoopBoundary::Ring(LoopRing::new(edges, vec![]).unwrap());
        check_trimmed_torus(ir, major, minor);
    }

    fn check_trimmed_torus(mut ir: CadIr, major: f64, minor: f64) {
        let m = mesh_faces(&mut ir, false);
        assert!(!m.indices.is_empty());
        let mut peak = 0_f64;
        for tri in m.indices.chunks_exact(3) {
            let [a, b, c] = [tri[0], tri[1], tri[2]].map(|i| {
                let k = i as usize * 3;
                Vector3::new(
                    m.positions[k].into(),
                    m.positions[k + 1].into(),
                    m.positions[k + 2].into(),
                )
            });
            for p in [
                a,
                (a + b).scale(0.5),
                (b + c).scale(0.5),
                (c + a).scale(0.5),
                (a + b + c).scale(1. / 3.),
            ] {
                peak = peak.max(((p.x.hypot(p.y) - major).hypot(p.z) - minor).abs());
            }
        }
        assert!(peak <= 0.01, "缺口处偏差 {peak}");
        assert!(m.warning.is_empty(), "{}", m.warning);
        let face = &ir.geometry.faces[0];
        let limits = crate::tolerance::sampling(&ir, Options::default());
        let mut builder = cadmpeg_tessellate::Tessellator::new(&ir, limits);
        let boundary = builder.face(&face.id).unwrap().coedges;
        let mut edges = open_mesh_edges(&m);
        let key = |p: Point3| [p.x, p.y, p.z].map(|x| (x as f32).to_bits());
        for edge in boundary {
            for pair in edge.points.windows(2) {
                if pair[0] == pair[1] {
                    assert!(
                        m.positions
                            .chunks_exact(3)
                            .any(|p| [p[0], p[1], p[2]].map(f32::to_bits) == key(pair[0]))
                    );
                } else {
                    assert!(edges.remove(&(key(pair[0]), key(pair[1]))));
                }
            }
        }
        assert!(edges.is_empty(), "多余的接缝边 {}", edges.len());
    }

    #[test]
    fn spindle_with_two_collapsed_rings_keeps_the_closed_inner_sheet() {
        let (part, preview) =
            read(include_bytes!("../../../tests/fixtures/closed-spindle.ipt")).unwrap();
        let (ir, _, _) = part.into_parts();
        let mut m = PartMesh::default();
        let mut uncertain = 0;
        let missing = append_faces(
            &ir,
            false,
            [0],
            &mut m,
            &mut uncertain,
            &preview.facets,
            false,
        );
        assert!(missing.is_empty() && !m.indices.is_empty());
        assert!(open_mesh_edges(&m).is_empty());
        let mut peak = 0_f64;
        for tri in m.indices.chunks_exact(3) {
            let p = |j: usize| {
                let k = tri[j] as usize * 3;
                let v = Vector3::new(
                    m.positions[k] as f64 - 0.02020742109292,
                    m.positions[k + 1].into(),
                    m.positions[k + 2].into(),
                );
                let n = Vector3::new(
                    m.normals[k].into(),
                    m.normals[k + 1].into(),
                    m.normals[k + 2].into(),
                );
                assert!(n.dot(v) > 0.);
                v
            };
            let [a, b, c] = [0, 1, 2].map(p);
            for q in [
                a,
                (a + b).scale(0.5),
                (b + c).scale(0.5),
                (c + a).scale(0.5),
                (a + b + c).scale(1. / 3.),
            ] {
                let gap = (q.y.hypot(q.z) + 0.32331884068388).hypot(q.x) - 4.01411151159162;
                peak = peak.max(gap.abs());
            }
        }
        assert!(peak <= 0.01, "内叶弦高 {peak}");
        assert_eq!(uncertain, 0);
    }

    #[test]
    fn narrow_torus_bands_keep_both_rims_and_the_minor_arc() {
        let origin = Point3::new(0., 0., 0.);
        let axis = Vector3::new(0., 0., 1.);
        let x = Vector3::new(1., 0., 0.);
        for along_pipe in [true, false] {
            let (major, minor) = if along_pipe { (60., 9.25) } else { (17.5, 0.5) };
            let t = TorusSurface::try_new(origin, axis, x, major, minor).unwrap();
            // 管道弯头的两条截面圆，或轴肩圆角的两条同轴圆。
            let mut ir = circular_band_ir(SolvedSurfaceGeometry::Torus(t), minor, [0., 0.]);
            let g = &mut ir.geometry;
            for i in 0..2 {
                let (o, n, b, r) = if along_pipe {
                    let (s, c) = (0.1_f64.to_radians() * (1 - i) as f64).sin_cos();
                    let radial = Vector3::new(c, s, 0.);
                    (
                        origin.translated(radial, major),
                        Vector3::new(s, -c, 0.),
                        radial,
                        minor,
                    )
                } else {
                    let (s, c) = (-0.067_f64 * (1 - i) as f64).sin_cos();
                    (
                        origin.translated(axis, minor * s),
                        axis,
                        x,
                        major + minor * c,
                    )
                };
                g.curves[i].geometry = CurveGeometry::Solved(SolvedCurveGeometry::Circle(
                    CircleCurve::try_new(o, n, b, r).unwrap(),
                ));
                g.points[i] = Point::new(
                    g.points[i].id.clone(),
                    FinitePoint3::new(o.translated(b, r)).unwrap(),
                    None,
                );
            }
            let m = mesh_faces(&mut ir, false);
            assert!(m.warning.is_empty(), "弯头 {along_pipe} {}", m.warning);
            let point = |i: u32| {
                let k = i as usize * 3;
                Vector3::new(
                    m.positions[k].into(),
                    m.positions[k + 1].into(),
                    m.positions[k + 2].into(),
                )
            };
            let mut area = 0.;
            for t in m.indices.chunks_exact(3) {
                let [a, b, c] = [t[0], t[1], t[2]].map(point);
                let u = (b - a).cross(c - a);
                area += u.norm() / 2.;
                let radial = Vector3::new(a.x, a.y, 0.).unit().unwrap();
                assert!(u.dot(a - radial.scale(major)) > 0.);
                for p in [
                    (a + b).scale(0.5),
                    (b + c).scale(0.5),
                    (a + c).scale(0.5),
                    (a + b + c).scale(1. / 3.),
                ] {
                    let gap = (p.x.hypot(p.y) - major).hypot(p.z) - minor;
                    assert!(gap.abs() <= 0.01, "弯头 {along_pipe} 偏差 {gap}");
                }
            }
            let expected = if along_pipe {
                TAU * minor * major * 0.1_f64.to_radians()
            } else {
                TAU * minor * (major * 0.067 + minor * 0.067_f64.sin())
            };
            assert!(
                (area / expected - 1.).abs() < 0.01,
                "面积 {area}/{expected}"
            );
        }
    }

    #[test]
    fn spindle_keeps_the_trimmed_band_and_outward_normals() {
        for (minor, radius) in [(5.0, 2.0), (-5.0, 2.0), (5.0, 8.0)] {
            let torus = TorusSurface::try_new(
                Point3::new(0.0, 0.0, 0.0), Vector3::new(0.0, 0.0, 1.0),
                Vector3::new(1.0, 0.0, 0.0), 3.0, minor,
            ).unwrap();
            // 截面半径 5，距中面 1.4 处的径向分量为 4.8。
            let mesh = circular_band(SolvedSurfaceGeometry::Torus(torus), f64::from(radius) - 0.2, [-1.4, 1.4]);
            assert!(!mesh.indices.is_empty());
            let mut max_radius = 0.0_f32;
            for (p, n) in mesh.positions.chunks_exact(3).zip(mesh.normals.chunks_exact(3)) {
                let rho = p[0].hypot(p[1]);
                assert!(p[2].abs() <= 1.401 && (radius - 0.201..=radius + 0.001).contains(&rho),
                    "环面越过裁剪圆，顶点 {p:?}，目标半径 {radius}");
                assert!(p[0] * n[0] + p[1] * n[1] > 0.95 * rho, "侧壁法线反向 {p:?} {n:?}");
                max_radius = max_radius.max(rho);
            }
            assert!((max_radius - radius).abs() < 0.02);
        }
    }
}

// 原件显示网格较粗，仅用总面积排除参数环误选补域或遗漏大片裁剪。
// 是否达到预览精度由重建时的曲面采样单独判定。
pub(super) fn similar_area(mesh: &cadmpeg_tessellate::FaceMesh, data: &cadmpeg_codec_inventor::Facets) -> bool {
    let area: f64 = mesh.triangles.iter().map(|tri| {
        let [a, b, c] = tri.map(|i| mesh.positions[i]);
        b.vector_from(a).cross(c.vector_from(a)).norm()
    }).sum();
    let reference: f64 = data.triangles.iter().map(|tri| {
        let [a, b, c] = tri.map(|i| {
            let [x, y, z] = data.positions[i as usize].map(f64::from);
            cadmpeg_ir::math::Point3::new(x, y, z)
        });
        b.vector_from(a).cross(c.vector_from(a)).norm()
    }).sum();
    (0.8..=1.25).contains(&(area / reference))
}
