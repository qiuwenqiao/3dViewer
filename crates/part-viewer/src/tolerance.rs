use cadmpeg_ir::CadIr;
use cadmpeg_tessellate::Options;

// cadmpeg 0.7.10 的边界、面内细分均允许超过给定限值 0.1% 才分裂。
// FaceMesh.deviation 只检查修剪边，不能用它代替面内弦高检查。
pub(crate) fn sampling(ir: &CadIr, limits: Options) -> Options {
    const SPLIT_FACTOR: f64 = 1.001;
    // 按零件坐标最大的分量估计 f32 舍入的半个间距。拓扑点未必覆盖
    // 曲面极值，至少留 0.2% 余量。极远坐标下仍给细分保留一半预算。
    let extent = ir.geometry.points.iter().fold(0.0_f32, |max, point| {
        let p = point.position().get();
        max.max(p.x.abs().max(p.y.abs()).max(p.z.abs()) as f32)
    });
    let rounding = f64::from(extent.next_up() - extent) * 0.5;
    let reserve = rounding.clamp(limits.chord * 0.002, limits.chord * 0.5);
    Options {
        chord: (limits.chord - reserve) / SPLIT_FACTOR,
        angle: limits.angle / SPLIT_FACTOR,
        ..limits
    }
}

// 两条不同的柱面母线可在零件公差内共用两端的拓扑点。若仅采端点，
// 整个环会坍缩成直线。以小于半宽的弦高预采两侧中点，所有邻面复用这些点。
pub(super) fn sample_narrow_walls(
    ir: &CadIr, index: &cadmpeg_ir::index::ModelIndex, builder: &mut cadmpeg_tessellate::Tessellator<'_>,
) {
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry, SolvedSurfaceGeometry, SurfaceGeometry};
    use cadmpeg_ir::index::StandardIndex;
    use cadmpeg_ir::topology::{EdgeCarrier, LoopBoundary};
    let options = builder.options();
    for ring in &ir.geometry.loops {
        let LoopBoundary::Ring(path) = &ring.boundary else { continue };
        let [a, b] = path.coedges() else { continue };
        let Some(face) = index.faces(ring.face.as_str(), StandardIndex) else { continue };
        if !face.loops.boundary().is_some_and(|loops| loops.len() == 1)
            || face.loops.stated().next() != Some(&ring.id) { continue; }
        if !matches!(index.surfaces(face.surface.as_str(), StandardIndex).map(|s| &s.geometry),
            Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(_)))) { continue; }
        let line = |id: &cadmpeg_ir::ids::CoedgeId| {
            let coedge = index.coedges(id.as_str(), StandardIndex)?;
            let edge = index.edges(coedge.edge.as_str(), StandardIndex)?;
            let EdgeCarrier::Bounded(curve, range) = &edge.carrier else { return None };
            let CurveGeometry::Solved(SolvedCurveGeometry::Line(line)) =
                &index.curves(curve.as_str(), StandardIndex)?.geometry else { return None };
            let [lo, hi]: [f64; 2] = (*range).into();
            Some((edge.ends.as_ref()?, line.origin().get().translated(line.direction().into(), lo.midpoint(hi))))
        };
        let (Some((u, p)), Some((v, q))) = (line(a), line(b)) else { continue };
        if !((u.start == v.start && u.end == v.end) || (u.start == v.end && u.end == v.start)) { continue; }
        let width = p.distance(q);
        // 合并端点位于两线之间，整段中点偏差约为半宽，二分后约为四分之一宽。
        // 预采只使用边缓存，随后按原精度和顶点预算生成面。
        if width > 0. && width < 2. * options.chord {
            builder.set_options(Options { chord: width * 0.375, max_vertices: 0, ..options });
            let _ = builder.face(&face.id);
        }
    }
    builder.set_options(options);
}
