use cadmpeg_ir::geometry::{SolvedSurfaceGeometry, SurfaceGeometry};
use cadmpeg_ir::index::{ModelIndex, StandardIndex};
use cadmpeg_ir::math::{Point3, Vector3};
use cadmpeg_ir::topology::{Face, Sense};
use cadmpeg_tessellate::{FaceMesh, Options};
use std::f64::consts::{PI, TAU};

// 无裁剪的整球在经度缝两侧共用同一列，每极只放一个顶点。
// 避免在参数矩形的极边反复细分，产生折返和未配对的边。
pub(super) fn whole(index: &ModelIndex, face: &Face, options: Options) -> Option<FaceMesh> {
    let surface = index.surfaces(face.surface.as_str(), StandardIndex)?;
    let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s)) = &surface.geometry else {
        return None;
    };
    let radius = s.radius().get();
    if radius <= 0. {
        return None;
    }
    // 同一格的经纬差都不超过 step，对角点积至少为 cos²(step)。
    // 三角形内任意重心组合的 1-|p|² 不超过最长单位弦长的平方除以 3。
    let h = (options.chord / radius).min(1.);
    let min_dot = options.angle.cos().max(1. - 1.5 * h * (2. - h));
    let step = min_dot.sqrt().acos();
    let quarter = ((PI * 0.5 / step).ceil() as usize).max(1);
    let rows = quarter.checked_mul(2)?;
    let cols = quarter.checked_mul(4)?;
    let count = (rows - 1).checked_mul(cols)?.checked_add(2)?;
    if count > options.max_vertices {
        return None;
    }
    let mut normals = Vec::with_capacity(count);
    let mut triangles = Vec::with_capacity(2 * (count - 2));
    // 最远的分量舍入误差最大，用它作极轴。先取该轴实际可表示的坐标，
    // 再从球方程求纬圈半径，避免舍入误差与弦高直接叠加。
    let center = s.center().get();
    let axis = [center.x, center.y, center.z].map(f64::abs);
    let (offset, pole) = if axis[0] >= axis[1].max(axis[2]) {
        (center.x, 0)
    } else if axis[1] >= axis[2] {
        (center.y, 1)
    } else {
        (center.z, 2)
    };
    let orient = |x, y, z| match pole {
        0 => Vector3::new(z, x, y),
        1 => Vector3::new(y, z, x),
        _ => Vector3::new(x, y, z),
    };
    normals.push(orient(0., 0., -1.));
    for j in 1..rows {
        let height = offset - radius * (PI * j as f64 / rows as f64).cos();
        let z = (f64::from(height as f32) - offset) / radius;
        if z.abs() >= 1. {
            return None;
        }
        let r = (1. - z * z).sqrt();
        for i in 0..cols {
            let (y, x) = (TAU * i as f64 / cols as f64).sin_cos();
            normals.push(orient(r * x, r * y, z));
            let start = 1 + (j - 1) * cols;
            let a = start + i;
            let b = start + (i + 1) % cols;
            if j == 1 {
                triangles.push([0, b, a]);
            }
            if j + 1 == rows {
                triangles.push([a, b, count - 1]);
            } else {
                triangles.extend([[a, b, a + cols], [b, b + cols, a + cols]]);
            }
        }
    }
    normals.push(orient(0., 0., 1.));
    let positions: Vec<_> = normals
        .iter()
        .map(|&n| center.translated(n, radius))
        .collect();
    let min_cos = options.angle.cos();
    let mut exhausted = false;
    for t in &triangles {
        let [a, b, c] = t.map(|i| rounded(positions[i], center));
        if a.cross(b).dot(c) <= 0. {
            return None;
        }
        exhausted |= !within([a, b, c], radius, options.chord, min_cos);
    }
    if face.sense == Sense::Reversed {
        for n in &mut normals {
            *n = n.scale(-1.);
        }
        for t in &mut triangles {
            t.swap(1, 2);
        }
    }
    Some(FaceMesh {
        positions,
        normals,
        triangles,
        coedges: Vec::new(),
        deviation: 0.,
        refinement_exhausted: exhausted,
    })
}

pub(super) fn rounded(p: Point3, center: Point3) -> Vector3 {
    Point3::new(p.x as f32 as f64, p.y as f32 as f64, p.z as f32 as f64).vector_from(center)
}

// 大球带在缝附近反复二分会先耗尽单面预算，另一侧仍横跨几百毫米。
// 只处理两条同轴整圆，保留原来的共享边，沿经线分成四个独立网格。
pub(super) fn band(
    index: &ModelIndex,
    face: &Face,
    builder: &mut cadmpeg_tessellate::Tessellator<'_>,
    options: Options,
) -> Option<super::PartMesh> {
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry};
    let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s)) = &index
        .surfaces(face.surface.as_str(), StandardIndex)?
        .geometry
    else {
        return None;
    };
    let center = s.center().get();
    let radius = s.radius().get();
    if radius <= 0. {
        return None;
    }
    let saved = builder.options();
    builder.set_options(Options {
        max_vertices: 1,
        ..saved
    });
    let trace = builder.face(&face.id);
    builder.set_options(saved);
    let trace = trace.ok()?;
    if trace.deviation > options.chord {
        return None;
    }
    let [lo, hi] = trace.coedges.as_slice() else {
        return None;
    };
    let circle = |t: &cadmpeg_tessellate::CoedgeTrace| {
        let coedge = index.coedges(t.coedge.as_str(), StandardIndex)?;
        let edge = index.edges(coedge.edge.as_str(), StandardIndex)?;
        let ends = edge.ends.as_ref()?;
        if ends.start != ends.end || t.points.len() < 5 || (t.points.len() - 1) % 4 != 0 {
            return None;
        }
        let curve = index.curves(edge.curve()?.as_str(), StandardIndex)?;
        let CurveGeometry::Solved(SolvedCurveGeometry::Circle(c)) = &curve.geometry else {
            return None;
        };
        Some(c.center().get())
    };
    let (a, b) = (circle(lo)?, circle(hi)?);
    let axis = b.vector_from(a).unit()?;
    let x = lo.points[0].vector_from(a).unit()?;
    let y = axis.cross(x).unit()?;
    let angle = |p: Point3| (p.vector_from(center).dot(axis) / radius).asin();
    let (start, end) = (angle(a), angle(b));
    let sign = if face.sense == Sense::Reversed {
        -1.
    } else {
        1.
    };
    let radial = |i: usize, n: usize| {
        let (sin, cos) = (TAU * (i % n) as f64 / n as f64).sin_cos();
        x.scale(cos) + y.scale(sin)
    };
    // 两条边必须等角采样、反向绕轴，且四条分区经线在两边均有原始采样点。
    let rim = |points: &[Point3], theta: f64, direction: f64| {
        let n = points.len() - 1;
        let (z, r) = theta.sin_cos();
        let first = points[0].vector_from(center);
        let shift =
            (first.dot(y).atan2(first.dot(x)).rem_euclid(TAU) * n as f64 / TAU).round() as usize;
        let mut ring = vec![center; n];
        for (k, &p) in points.iter().enumerate() {
            let i = (shift + if direction > 0. { k } else { n - k }) % n;
            let expected = center.translated(radial(i, n).scale(r) + axis.scale(z), radius);
            if p.distance(expected) > 1e-7 {
                return None;
            }
            ring[i] = p;
        }
        Some(ring)
    };
    let lower = rim(&lo.points, start, sign)?;
    let upper = rim(&hi.points, end, -sign)?;
    // 内圈经纬步长相近。靠边第一层取半步，给较粗的原始圆弦留出余量。
    let step = (3.5 * saved.chord / radius)
        .sqrt()
        .min(saved.angle / 2_f64.sqrt());
    let rows = ((end - start) / step).ceil() as usize;
    if rows == 0 || rows > options.max_vertices {
        return None;
    }
    let min_cos = options.angle.cos();
    let mut out = super::PartMesh::default();
    for quarter in 0..4 {
        let base = out.positions.len() / 3;
        let mut prev = 0;
        for j in 0..=rows + 1 {
            let t = ((j as f64 - 0.5) / rows as f64).clamp(0., 1.);
            let (z, r) = (start + t * (end - start)).sin_cos();
            let edge = if j == 0 {
                Some(&lower)
            } else if j > rows {
                Some(&upper)
            } else {
                None
            };
            let n = edge.map_or_else(|| (PI * 0.5 * r / step).ceil() as usize, |v| v.len() / 4);
            let now = out.positions.len() / 3;
            if n == 0 || n >= options.max_vertices - (now - base) {
                return None;
            }
            for k in 0..=n {
                let i = (quarter * n + k) % (4 * n);
                let normal = radial(i, 4 * n).scale(r) + axis.scale(z);
                let p = edge.map_or_else(|| center.translated(normal, radius), |v| v[i]);
                out.positions.extend([p.x as f32, p.y as f32, p.z as f32]);
                out.normals
                    .extend([normal.x, normal.y, normal.z].map(|c| (c * sign) as f32));
            }
            if j > 0 {
                // 按两圈各段中点的经度归并，相邻圈的段数不必相等。
                let last = now - prev - 1;
                let (mut u, mut v) = (0, 0);
                while u < prev || v < n {
                    let (a, b) = (last + u, now + v);
                    let mut tri =
                        if (2 * u + 1) as u64 * (n as u64) < (2 * v + 1) as u64 * (prev as u64) {
                            u += 1;
                            [a, a + 1, b]
                        } else {
                            v += 1;
                            [a, b + 1, b]
                        };
                    let q = tri.map(|i| {
                        let p = &out.positions[3 * i..];
                        Point3::new(p[0].into(), p[1].into(), p[2].into()).vector_from(center)
                    });
                    if q[0].cross(q[1]).dot(q[2]) <= 0.
                        || !within(q, radius, options.chord, min_cos)
                    {
                        return None;
                    }
                    if sign < 0. {
                        tri.swap(1, 2);
                    }
                    out.indices.extend(tri.map(|i| i as u32));
                }
            }
            prev = n;
        }
    }
    Some(out)
}

// 凸三角形最远点必在顶点，最近点可能在边上或球心向面内的垂足。
fn within([a, b, c]: [Vector3; 3], radius: f64, chord: f64, min_cos: f64) -> bool {
    let inner = (radius - chord).max(0.);
    for (p, q) in [(a, b), (b, c), (c, a)] {
        if p.norm() > radius + chord || p.dot(q) < min_cos * p.norm() * q.norm() {
            return false;
        }
        let edge = q + p.scale(-1.);
        let t = (-p.dot(edge) / edge.dot(edge)).clamp(0., 1.);
        if (p + edge.scale(t)).norm() < inner {
            return false;
        }
    }
    let u = b + a.scale(-1.);
    let v = c + a.scale(-1.);
    let n = u.cross(v);
    let x = v.cross(a).dot(n);
    let y = a.cross(u).dot(n);
    x < 0. || y < 0. || x + y > n.dot(n) || n.dot(a).abs() >= inner * n.norm()
}
