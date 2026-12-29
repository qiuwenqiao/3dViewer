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
