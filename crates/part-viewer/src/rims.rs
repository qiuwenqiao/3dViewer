use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry, SolvedSurfaceGeometry, SurfaceGeometry};
use cadmpeg_ir::index::{ModelIndex, StandardIndex};
use cadmpeg_ir::topology::Sense;
use cadmpeg_tessellate::{FaceMesh, Options};
use std::collections::HashMap;

//////////////////////////////////////////////////////////////////////////
//Desc:  对同轴圆柱或圆锥的上下圆边按母线配对，直接生成梯形带。
//Params: [IN] index 零件几何索引
//        [IN] geometry 侧壁的支撑曲面
//        [IN] sense 面朝向
//        [IN/OUT] mesh 待核对的边界，全部配对成功后替换侧壁三角形
//        [IN] options 预览弦高、转角和顶点上限
//Result: 满足精度时返回 Some，非同轴圆边或无法完整配对时返回 None。
pub(super) fn mesh_rims(
    index: &ModelIndex,
    geometry: &SurfaceGeometry,
    sense: Sense,
    mesh: &mut FaceMesh,
    options: Options,
) -> Option<()> {
    let (origin, axis, radius, slope) = match geometry {
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(c)) => (
            c.origin().get(),
            *c.frame().axis().as_raw(),
            c.radius().get(),
            0.0,
        ),
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cone(c)) if c.ratio().get() == 1.0 => (
            c.origin().get(),
            *c.frame().axis().as_raw(),
            c.radius().get(),
            c.half_angle().get().tan(),
        ),
        _ => return None,
    };
    // 将同一母线在 ±π 两侧或不同周次的经度配对。只接受两个纬度，
    // 优先连接两侧经度相同的分段。
    const EPS: f64 = 1e-8;
    let meridian = |u: f64| {
        (
            (u.sin() / EPS).round() as i64,
            (u.cos() / EPS).round() as i64,
        )
    };
    let mut levels = Vec::<f64>::new();
    let mut vertices = HashMap::new();
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut triangles = Vec::new();
    let mut pending = HashMap::new();
    let mut fitted = false;
    for edge in &mesh.coedges {
        let [u, v] = *edge.uv.first()?;
        // 仅连接固定纬度的边界。斜切和开孔必须保留原来的修剪域。
        let coedge = index.coedges(edge.coedge.as_str(), StandardIndex)?;
        let rim = index.edges(coedge.edge.as_str(), StandardIndex)?;
        let curve = index.curves(rim.curve()?.as_str(), StandardIndex)?;
        let mut fit = EPS;
        match &curve.geometry {
            CurveGeometry::Solved(SolvedCurveGeometry::Line(_))
                if edge.uv.len() == 2 && (edge.uv[1][0] - u).abs() < EPS =>
            {
                continue;
            }
            CurveGeometry::Solved(SolvedCurveGeometry::Circle(c))
                if axis.cross(*c.frame().axis().as_raw()).norm() < EPS
                    && axis.cross(c.center().get().vector_from(origin)).norm() < EPS => {}
            // 拟合圆弧必须整圈验证，不能只凭曲线类型或首尾顶点配对。
            CurveGeometry::Procedural { cache: Some(SolvedCurveGeometry::Nurbs(_)), .. }
                if slope != 0. =>
            {
                fitted = true;
                fit = options.chord;
            }
            _ => return None,
        }
        let level = match levels.iter().position(|h| (*h - v).abs() < EPS) {
            Some(i) => i,
            None if levels.len() < 2 => {
                levels.push(v);
                levels.len() - 1
            }
            _ => return None,
        };
        let mut previous = None;
        for (&[angle, height], &p) in edge.uv.iter().zip(&edge.points) {
            let axial = p.vector_from(origin).dot(axis);
            let radial = p.vector_from(origin.translated(axis, axial));
            let r = radial.norm();
            if (height - v).abs() > EPS || (r - radius - axial * slope).abs() > fit {
                return None;
            }
            let key = meridian(angle);
            let i = *vertices.entry((level, key)).or_insert(positions.len());
            if i == positions.len() {
                let normal = (radial.unit()? - axis.scale(slope)).unit()?;
                normals.push(if sense == Sense::Forward {
                    normal
                } else {
                    normal.scale(-1.0)
                });
                positions.push(p);
            } else if positions[i].distance(p) > EPS {
                return None;
            }
            if let Some((prev, a)) = previous {
                // 母线是直线，梯形片与曲面的最大误差在较大圆弧的弦中点。
                let turn: f64 = angle - prev;
                if a == i
                    || turn.abs() > options.angle
                    || r * (1.0 - (turn * 0.5).cos()) + EPS > options.chord
                {
                    return None;
                }
                let start = meridian(prev);
                if let Some((other, c, d)) = pending.remove(&(key, start)) {
                    if other == level {
                        return None;
                    }
                    let mut pair = [[a, i, c], [a, c, d]];
                    for tri in &mut pair {
                        let [x, y, z] = *tri;
                        let n = positions[y]
                            .vector_from(positions[x])
                            .cross(positions[z].vector_from(positions[x]));
                        if n.dot(normals[x]) < 0.0 {
                            tri.swap(1, 2);
                        }
                    }
                    triangles.extend(pair);
                } else if pending.insert((start, key), (level, a, i)).is_some() {
                    return None;
                }
            }
            previous = Some((angle, i));
        }
    }
    if fitted || !pending.is_empty() {
        // 半径不同的两条整圆有时按不同步长采样。按每段弧的中间经度
        // 归并两圈，使每条弦连接到对侧最接近弧中点的原始顶点。
        use std::f64::consts::TAU;
        let mut arcs = Vec::new();
        let mut turns = [0.; 2];
        for edge in &mesh.coedges {
            let [angle, v] = *edge.uv.first()?;
            let delta = edge.uv.last()?[0] - angle;
            let level = levels.iter().position(|h| (*h - v).abs() < EPS)?;
            if turns[level] * delta < 0. || edge.uv.len() != edge.points.len() {
                return None;
            }
            turns[level] += delta;
            for pair in edge.uv.windows(2) {
                let (u, v) = (pair[0][0], pair[1][0]);
                if (v - u) * delta <= 0. {
                    return None;
                }
                let x = *vertices.get(&(level, meridian(u)))?;
                let y = *vertices.get(&(level, meridian(v)))?;
                arcs.push((((u + v) * 0.5).rem_euclid(TAU), level, x, y, delta > 0.));
            }
        }
        if turns[0] * turns[1] >= 0. || turns.iter().any(|t| (t.abs() - TAU).abs() > EPS) {
            return None;
        }
        arcs.sort_by(|a, b| a.0.total_cmp(&b.0));
        let first = |side| {
            let &(_, _, x, y, forward) = arcs.iter().find(|t| t.1 == side)?;
            Some(if forward { x } else { y })
        };
        let start = [first(0)?, first(1)?];
        let mut current = start;
        triangles.clear();
        for (_, level, x, y, forward) in arcs {
            let (from, to) = if forward { (x, y) } else { (y, x) };
            if current[level] != from {
                return None;
            }
            let z = current[1 - level];
            let tri = [x, y, z];
            let [a, b, c] = tri.map(|i| crate::sphere::rounded(positions[i], origin));
            if (b - a).cross(c - a).dot(normals[x]) <= 0.
                || normals[z].dot(normals[x]).min(normals[z].dot(normals[y])) < options.angle.cos()
            {
                return None;
            }
            // 母线半径随轴向高度线性变化。径向长度介于弧中方向投影和
            // 三个顶点径向长度的线性插值之间，故可界定整个三角形的弦高。
            let radial = |p: cadmpeg_ir::math::Vector3| p - axis.scale(p.dot(axis));
            let mid = (radial(a).unit()? + radial(b).unit()?).unit()?;
            for p in [a, b, c] {
                let r = radius + p.dot(axis) * slope;
                if r - mid.dot(p) > options.chord || radial(p).norm() - r > options.chord {
                    return None;
                }
            }
            triangles.push(tri);
            current[level] = to;
        }
        if current != start {
            return None;
        }
    }
    if triangles.is_empty() || positions.len() > options.max_vertices {
        return None;
    }
    mesh.positions = positions;
    mesh.normals = normals;
    mesh.triangles = triangles;
    mesh.refinement_exhausted = false;
    Some(())
}
