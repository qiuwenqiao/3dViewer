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

// 曲线本身可能偏离支撑面，单独按曲线弦高采样会把两种误差叠加。
// 先在独立缓存检查共享边，给面内插值保留剩余弦高的四分之一。
#[cfg(feature = "inventor")]
pub(super) fn sample_trim(
    ir: &CadIr,
    model: &cadmpeg_ir::index::ModelIndex,
    builder: &mut cadmpeg_tessellate::Tessellator<'_>,
    limits: Options,
) {
    use crate::sphere::{edge_ok, rounded};
    use cadmpeg_ir::geometry::{SolvedSurfaceGeometry as Surface, SurfaceGeometry};
    use cadmpeg_ir::index::StandardIndex;
    let saved = builder.options();
    let probe = Options {
        max_vertices: 0,
        ..saved
    };
    let mut trial = cadmpeg_tessellate::Tessellator::new(ir, probe);
    // 先逐级收紧弦高。过早收紧切向转角会在偏离曲线的拓扑端点
    // 耗尽二分深度，连带破坏邻面。各级分别缓存并实测支撑面法线。
    let mut finer = [(0.5, 0.5), (0.25, 0.5), (0.125, 0.5), (0.125, 0.125)]
        .map(|(scale, turn)| {
            let options = Options {
                chord: probe.chord * scale * scale,
                angle: probe.angle * turn,
                ..probe
            };
            (options, None)
        });
    let mut pending = Vec::new();
    for face in &ir.geometry.faces {
        let Some(SurfaceGeometry::Solved(surface)) = model
            .surfaces(face.surface.as_str(), StandardIndex)
            .map(|s| &s.geometry)
        else {
            continue;
        };
        let (origin, radius, tube) = match surface {
            Surface::Sphere(s) => (s.center().get(), s.radius().get(), None),
            Surface::Cone(c) if c.ratio().get() == 1. => (c.origin().get(), c.radius().get(), None),
            Surface::Torus(t) if t.major_radius().get() != t.minor_radius().get().abs() => (
                t.center().get(),
                t.major_radius().get(),
                Some((*t.frame().axis().as_raw(), t.minor_radius().get().abs())),
            ),
            _ => continue,
        };
        if face.loops.stated().next().is_none() {
            continue;
        }
        let Ok(m) = trial.face(&face.id) else {
            continue;
        };
        // 纺锤环面的两叶分别满足 (ρ − R)² + h² = r² 和 (ρ + R)² + h² = r²。
        // 用整圈空间边确认所属叶，内叶沿用同一距离公式，主半径取反。
        let spindle = tube.is_some_and(|(_, r)| radius < r);
        let mut radius = radius;
        if let Some((axis, r)) = tube && spindle {
            let deviation = |a: f64| m.coedges.iter().flat_map(|e| &e.points).map(|&p| {
                let v = rounded(p, origin);
                ((v.cross(axis).norm() - a).hypot(v.dot(axis)) - r).abs()
            }).fold(0., f64::max);
            if deviation(-radius) < deviation(radius) {
                radius = -radius;
            }
        }
        let mut offset = 0_f64;
        let mut over = false;
        for e in &m.coedges {
            for pair in e.points.windows(2) {
                let p = rounded(pair[0], origin);
                let q = rounded(pair[1], origin);
                if let Surface::Cone(c) = surface {
                    let axis = *c.frame().axis().as_raw();
                    let (sin, cos) = c.half_angle().get().sin_cos();
                    let gap = |v: cadmpeg_ir::math::Vector3| {
                        ((v.cross(axis).norm() - radius) * cos - v.dot(axis) * sin).abs()
                    };
                    offset = offset.max(gap(p)).max(gap(q));
                    over |= gap((p + q).scale(0.5)) > limits.chord;
                } else if let Some((axis, r)) = tube {
                    let gap = |v: cadmpeg_ir::math::Vector3| {
                        ((v.cross(axis).norm() - radius).hypot(v.dot(axis)) - r).abs()
                    };
                    offset = offset.max(gap(p)).max(gap(q));
                    over |= gap((p + q).scale(0.5)) > limits.chord;
                } else {
                    offset = offset
                        .max((radius - p.norm()).abs())
                        .max((radius - q.norm()).abs());
                    over |= p != q && !edge_ok(p, q, radius, limits.chord, limits.angle.cos());
                }
            }
        }
        let mut chord = if over && offset < saved.chord {
            let remaining = (saved.chord - offset) * 0.75;
            // 纺锤面在轴附近会跨越周期缝。将边界步长至少减半，
            // 避免两侧细分到不同层级后留下无法配对的长边。
            if spindle { remaining.min(saved.chord * 0.25) } else { remaining }
        } else {
            saved.chord
        };
        let mut angle = saved.angle;
        // 近直线的环面截线也可能沿小半径方向快速扭转。按支撑面法线
        // 检查实际采样，边界固定后面内细分无法再拆这些边。
        if let Some((axis, _)) = tube && !spindle {
            let normal = |p| {
                let d = rounded(p, origin);
                (d - axis.cross(d.cross(axis)).unit()?.scale(radius)).unit()
            };
            let exceeds = |mesh: &cadmpeg_tessellate::FaceMesh| {
                mesh.coedges.iter().any(|edge| edge.points.windows(2).any(|pair| {
                    matches!((normal(pair[0]), normal(pair[1])),
                        (Some(a), Some(b)) if a.dot(b) < limits.angle.cos())
                }))
            };
            if exceeds(&m) {
                for (options, cache) in &mut finer {
                    let test = cache.get_or_insert_with(|| cadmpeg_tessellate::Tessellator::new(ir, *options));
                    if let Ok(next) = test.face(&face.id)
                        && !exceeds(&next)
                    {
                        chord = chord.min(options.chord);
                        angle = options.angle;
                        break;
                    }
                }
            }
        }
        if chord < saved.chord {
            pending.push((chord, angle, &face.id));
        }
    }
    // 缓存以拓扑边为键，两侧需要不同密度时先生成较密的一侧。
    pending.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
    for (chord, angle, id) in pending {
        builder.set_options(Options { chord, angle, ..probe });
        let _ = builder.face(id);
    }
    builder.set_options(saved);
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
