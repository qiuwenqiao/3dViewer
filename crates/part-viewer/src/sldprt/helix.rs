//////////////////////////////////////////////////////////////////////////
//Desc:  沿圆柱多圈螺旋通槽两端的母线分区，分别生成带孔的端部和中间螺旋带。

use cadmpeg_ir::{
    CadIr,
    geometry::{
        Curve, CurveGeometry, SolvedCurveGeometry,
        analytic::{CylinderSurface, LineCurve},
    },
    ids::{CoedgeId, CurveId, EdgeId},
    index::{ModelIndex, StandardIndex},
    topology::{Coedge, Edge, EdgeCarrier, EdgeEnds, Face, FaceLoops, Sense},
};
use cadmpeg_tessellate::{CoedgeTrace, FaceMesh, Options, Tessellator};
use std::f64::consts::TAU;

//////////////////////////////////////////////////////////////////////////
//Desc:  将跨越多个周期的封闭槽从圆柱参数域中分离。
//Params: [IN] ir 原始拓扑，分区仅用于当前面的三角化
//        [IN] index 零件的几何和拓扑索引
//        [IN] face 螺旋槽所在面
//        [IN] cylinder 圆柱参数系
//        [IN/OUT] mesh 原面及邻面共用的边界采样，成功时替换三角网格
//        [IN] options 预览精度和顶点上限
//Result: 分区完整且各区达到预览精度时返回 Some，否则保留原网格和告警。
pub(super) fn mesh_slot(
    ir: &CadIr,
    index: &ModelIndex,
    face: &Face,
    cylinder: &CylinderSurface,
    mesh: &mut FaceMesh,
    options: Options,
) -> Option<()> {
    // 普通孔能平移到一个周期内。多圈槽会穿过任意轴向接缝，直接平移会重复覆盖圆柱。
    let mut traces = mesh.coedges.as_slice();
    let mut slot = None;
    let mut ends = [Vec::new(), Vec::new()];
    let mut other = Vec::new();
    for id in face.loops.boundary()? {
        let ring = index.loops(id.as_str(), StandardIndex)?;
        let (edges, rest) = traces.split_at_checked(ring.coedges().len())?;
        traces = rest;
        let mut u = [f64::INFINITY, f64::NEG_INFINITY];
        let mut v = u;
        for &[x, y] in edges.iter().flat_map(|e| &e.uv) {
            u = [u[0].min(x), u[1].max(x)];
            v = [v[0].min(y), v[1].max(y)];
        }
        if u[1] - u[0] > 2.0 * TAU {
            if slot.is_some() {
                return None;
            }
            slot = Some((id, edges, u, v));
        } else {
            other.push((id, v));
        }
    }
    let (ring, edges, u, v) = slot?;
    for (id, range) in other {
        if range[1] < v[0] {
            ends[0].push(id.clone());
        } else if range[0] > v[1] {
            ends[1].push(id.clone());
        } else {
            return None;
        }
    }
    // 槽的两端须沿母线封口，且距两端一整圈的位置各有拓扑顶点。
    // 用已有顶点分割，不在邻面边界中间插点。
    let aligned = |edge: &CoedgeTrace, angle: f64| {
        edge.uv
            .first()
            .is_some_and(|uv| (uv[0] - angle).abs() < 1e-8)
    };
    let mut chain: Vec<_> = edges.iter().collect();
    let start = chain
        .iter()
        .position(|e| aligned(e, u[0]) && (e.uv.last().unwrap()[0] - u[0]).abs() < 1e-8)?;
    chain.rotate_left(start);
    let opposite = chain.iter().position(|e| aligned(e, u[1]))?;
    let (low, high) = chain.split_at(opposite);
    let (&bottom, up) = low.split_first()?;
    let (&top, down) = high.split_first()?;
    if !top.uv.iter().all(|p| (p[0] - u[1]).abs() < 1e-8)
        || !bottom.uv.iter().all(|p| (p[0] - u[0]).abs() < 1e-8)
    {
        return None;
    }
    let a = up.iter().position(|e| aligned(e, u[1] - TAU))?;
    let b = down.iter().position(|e| aligned(e, u[0] + TAU))?;
    let mut result = spiral_strip(cylinder, &up[..a], &down[..b], options)?;
    let vertex = |trace: &CoedgeTrace| {
        let c = index.coedges(trace.coedge.as_str(), StandardIndex)?;
        let e = index.edges(c.edge.as_str(), StandardIndex)?.ends.as_ref()?;
        Some(if c.sense == Sense::Forward {
            e.start.clone()
        } else {
            e.end.clone()
        })
    };
    let mut part = ir.clone();
    let seam = EdgeId::mint("swz:slot:edge#cut").ok()?;
    let use_id = CoedgeId::mint("swz:slot:coedge#cut").ok()?;
    let curve = CurveId::mint("swz:slot:curve#cut").ok()?;
    // 首尾各一圈接入端部环路。保留原孔环和有向共边，交回网格器处理孔与端面。
    for (tail, cap, from, mut loops) in [
        (&down[b..], bottom, up[0], ends[0].clone()),
        (&up[a..], top, down[0], ends[1].clone()),
    ] {
        let to = tail[0];
        let p = from.points[0];
        let dir = to.points[0].vector_from(p);
        let unit = dir.unit()?;
        // 同一经度的拓扑点仍可能有径向拟合误差，按横向距离校验。
        // 连接原始点，避免把接缝投到理想圆柱后与螺旋带错开。
        if dir.cross(*cylinder.frame().axis().as_raw()).norm() > options.chord {
            return None;
        }
        let g = &mut part.geometry;
        g.curves.push(Curve {
            id: curve.clone(),
            source_object: None,
            parameter_range: None,
            geometry: CurveGeometry::Solved(SolvedCurveGeometry::Line(
                LineCurve::try_new(p, unit).ok()?,
            )),
        });
        g.edges.push(Edge {
            id: seam.clone(),
            ends: Some(EdgeEnds::new(vertex(from)?, vertex(to)?)),
            carrier: EdgeCarrier::new(Some(curve.clone()), Some([0., dir.norm()])).ok()?,
            tolerance: None,
        });
        g.coedges.push(Coedge {
            id: use_id.clone(),
            owner_loop: ring.clone(),
            edge: seam.clone(),
            radial_next: use_id.clone(),
            sense: Sense::Forward,
            pcurves: vec![],
            use_curve: None,
        });
        let mut ids: Vec<_> = tail.iter().map(|e| e.coedge.clone()).collect();
        ids.extend([cap.coedge.clone(), use_id.clone()]);
        g.loops
            .iter_mut()
            .find(|l| l.id == *ring)?
            .replace_ring(ids, vec![])
            .ok()?;
        loops.push(ring.clone());
        g.faces.iter_mut().find(|f| f.id == face.id)?.loops = FaceLoops::Unspecified { loops };
        let wall = Tessellator::new(&part, options).face(&face.id).ok()?;
        if wall.refinement_exhausted || wall.deviation > options.chord || wall.triangles.is_empty()
        {
            return None;
        }
        let base = result.positions.len();
        if base + wall.positions.len() > options.max_vertices {
            return None;
        }
        result.positions.extend(wall.positions);
        result.normals.extend(wall.normals);
        result
            .triangles
            .extend(wall.triangles.into_iter().map(|tri| tri.map(|i| base + i)));
        part.geometry.curves.pop();
        part.geometry.edges.pop();
        part.geometry.coedges.pop();
    }
    result.coedges = std::mem::take(&mut mesh.coedges);
    result.deviation = mesh.deviation;
    *mesh = result;
    Some(())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按连续展开的极角依次连接螺旋带两侧的采样点。
//Params: [IN] cylinder 圆柱轴和半径
//        [IN] up 沿经度递增的下边界
//        [IN] down 沿经度递减的上边界，比下边界多绕一圈
//        [IN] options 允许的弦高和法向转角
//Result: 返回法向朝外且达到预览精度的条带，边界回折或精度不足返回 None。
fn spiral_strip(
    cylinder: &CylinderSurface,
    up: &[&CoedgeTrace],
    down: &[&CoedgeTrace],
    options: Options,
) -> Option<FaceMesh> {
    let samples = |edges: &[&CoedgeTrace]| {
        let mut row = Vec::new();
        for e in edges {
            if !row.is_empty() {
                row.pop();
            }
            row.extend(e.uv.iter().copied().zip(e.points.iter().copied()));
        }
        row
    };
    let lower = samples(up);
    let mut upper = samples(down);
    upper.reverse();
    for (uv, _) in &mut upper {
        uv[0] -= TAU;
    }
    for row in [&lower, &upper] {
        if row.len() < 2 || row.windows(2).any(|p| p[0].0[0] >= p[1].0[0]) {
            return None;
        }
    }
    let axis = *cylinder.frame().axis().as_raw();
    let origin = cylinder.origin().get();
    let r = cylinder.radius().get();
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut triangles = Vec::new();
    let mut deviation = 0.0f64;
    for &(_, p) in lower.iter().chain(&upper) {
        let radial = p.vector_from(origin.translated(axis, axis.dot(p.vector_from(origin))));
        deviation = deviation.max((radial.norm() - r).abs());
        positions.push(p);
        normals.push(radial.unit()?);
    }
    let n = lower.len();
    let (mut a, mut b) = (0, 0);
    // 下一采样点极角较小的一侧先前进，使两侧分段数不同时也不会跨圈连边。
    while a + 1 < n || b + 1 < upper.len() {
        let tri = if b + 1 == upper.len() || a + 1 < n && lower[a + 1].0[0] <= upper[b + 1].0[0] {
            a += 1;
            [a - 1, a, n + b]
        } else {
            b += 1;
            [a, n + b, n + b - 1]
        };
        let [x, y, z] = tri;
        let normal = positions[y]
            .vector_from(positions[x])
            .cross(positions[z].vector_from(positions[x]));
        if normal.dot(normals[x]) <= 0.0 {
            return None;
        }
        for (i, j) in [(x, y), (y, z), (z, x)] {
            let cosine = normals[i].dot(normals[j]);
            if cosine < options.angle.cos()
                || deviation + r * (1.0 - ((1.0 + cosine) * 0.5).sqrt()) > options.chord
            {
                return None;
            }
        }
        triangles.push(tri);
    }
    Some(FaceMesh {
        positions,
        normals,
        triangles,
        coedges: vec![],
        deviation,
        refinement_exhausted: false,
    })
}
