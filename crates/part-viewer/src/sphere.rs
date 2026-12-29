use cadmpeg_ir::geometry::{SolvedSurfaceGeometry, SurfaceGeometry};
use cadmpeg_ir::index::{ModelIndex, StandardIndex};
use cadmpeg_ir::math::{Point3, Vector3};
use cadmpeg_ir::topology::{Face, Sense};
use cadmpeg_tessellate::{FaceMesh, Options};
use std::collections::HashMap;
#[cfg(feature = "inventor")]
use std::collections::{HashSet, VecDeque};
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

// 拟合曲线本身可能已偏离球面，按曲线弦高采出的共享边不一定满足
// 球面弦高。先在独立缓存检查三维弦段，只对超差的边所在面预采。
#[cfg(feature = "inventor")]
pub(super) fn sample_trim(
    ir: &cadmpeg_ir::CadIr,
    model: &ModelIndex,
    builder: &mut cadmpeg_tessellate::Tessellator<'_>,
    limits: Options,
) {
    let saved = builder.options();
    let probe = Options {
        max_vertices: 0,
        ..saved
    };
    let mut trial = cadmpeg_tessellate::Tessellator::new(ir, probe);
    let mut pending = Vec::new();
    for face in &ir.geometry.faces {
        let Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s))) = model
            .surfaces(face.surface.as_str(), StandardIndex)
            .map(|s| &s.geometry)
        else {
            continue;
        };
        if face.loops.stated().next().is_none() {
            continue;
        }
        let Ok(m) = trial.face(&face.id) else {
            continue;
        };
        let origin = s.center().get();
        let radius = s.radius().get();
        let mut offset = 0_f64;
        let mut over = false;
        for e in &m.coedges {
            for pair in e.points.windows(2) {
                let p = rounded(pair[0], origin);
                let q = rounded(pair[1], origin);
                offset = offset
                    .max((radius - p.norm()).abs())
                    .max((radius - q.norm()).abs());
                if p != q && !edge_ok(p, q, radius, limits.chord, limits.angle.cos()) {
                    over = true;
                }
            }
        }
        if over && offset < saved.chord {
            // 球冠三角形的最长边平方至多为 3 倍容许的半径平方差，
            // 对应弦段的 4 倍上界。按 3/4 给面内插值保留余量。
            pending.push(((saved.chord - offset) * 0.75, &face.id));
        }
    }
    // 缓存以拓扑边为键，两侧球面需要不同密度时先生成较密的一侧。
    pending.sort_by(|a, b| a.0.total_cmp(&b.0));
    for (chord, id) in pending {
        builder.set_options(Options { chord, ..probe });
        let _ = builder.face(id);
    }
    builder.set_options(saved);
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

// 从有向边 ab 向左找空外接圆。比较第四点在圆平面哪一侧，
// 四点的有向体积换边后只变符号，不受起始弦长和圆平面倾角影响。
#[cfg(feature = "inventor")]
fn neighbor(dirs: &[Vector3], i: usize, j: usize) -> Option<usize> {
    let (a, b) = (dirs[i], dirs[j]);
    let pole = a.cross(b);
    let edge = b - a;
    let mut normal = Vector3::new(0., 0., 0.);
    let mut secondary = f64::INFINITY;
    let mut found: Option<usize> = None;
    for (k, &c) in dirs.iter().enumerate() {
        let d = pole.dot(c);
        if k == i || k == j || d <= 1e-14 {
            continue;
        }
        let volume = normal.dot(c - a);
        let eps = if volume.abs() <= 256. * f64::EPSILON && let Some(l) = found {
            // 方向舍入误差乘以三角形面积才是体积误差。以四个面的最大值
            // 为尺度，避免密集小三角形被绝对容差误判成共圆。
            let x = dirs[l];
            let scale = normal.norm().max(edge.cross(c - a).norm())
                .max((x - a).cross(c - a).norm())
                .max((x - b).cross(c - b).norm());
            64. * f64::EPSILON * scale
        } else {
            0.
        };
        if volume < -eps {
            continue;
        }
        // 共圆时按采样序号作符号扰动，同一四边形从各边得到一致的对角线。
        let u = (c - a).dot(edge) / edge.dot(edge);
        let tie = (k as f64 - i as f64 + (i as f64 - j as f64) * u) / d;
        if volume > eps || tie < secondary {
            normal = edge.cross(c - a);
            secondary = tie;
            found = Some(k);
        }
    }
    found
}

#[cfg(feature = "inventor")]
pub(super) fn triangulate(
    dirs: &[Vector3],
    rings: usize,
    mut queue: VecDeque<(usize, usize)>,
    mut pending: HashSet<(usize, usize)>,
) -> Option<Vec<[usize; 3]>> {
    // 欧拉示性数为 2 - 孔数，额外的孤立接触点也是网格顶点。
    let expected = 2 * dirs.len() + 2 * rings - 4 - pending.len();
    let mut todo = Vec::new();
    let mut used = HashSet::new();
    let mut area = 0.;
    while let Some((a, b)) = queue.pop_front() {
        if !pending.remove(&(a, b)) {
            continue;
        }
        let c = neighbor(dirs, a, b)?;
        if todo.len() >= expected {
            return None;
        }
        for pair in [(a, b), (b, c), (c, a)] {
            if !used.insert(pair) {
                return None;
            }
        }
        let (u, v, w) = (dirs[a], dirs[b], dirs[c]);
        area += 2. * u.cross(v).dot(w).atan2(1. + u.dot(v) + v.dot(w) + w.dot(u));
        todo.push([a, b, c]);
        for (x, y) in [(a, c), (c, b)] {
            if !pending.remove(&(y, x)) {
                if !pending.insert((x, y)) {
                    return None;
                }
                queue.push_back((x, y));
            }
        }
    }
    if todo.len() != expected || area > 2. * TAU || !pending.is_empty() {
        return None;
    }
    Some(todo)
}

#[cfg(all(test, feature = "inventor"))]
#[test]
fn near_circular_slot_keeps_the_same_diagonal_from_every_rim_edge() {
    // 轴承槽口的四个单位方向，第四点距前三点的圆平面不足 1e-12。
    let dirs = [
        Vector3::new(0.4584641800189599, -0.6496357220903306, -0.6064519966359395),
        Vector3::new(0.517104896980644, -0.730585515695994, -0.44592300879620034),
        Vector3::new(0.5171048969807048, -0.7305855156959513, 0.4459230087961998),
        Vector3::new(0.4584641800189509, -0.6496357220903383, 0.6064519966359382),
    ];
    // 大半径球面上的一小段弧，点距很近但不共圆。
    let arc = [
        Vector3::new(0.1407561936786499, 0.17912485902140599, 0.9737052833489503),
        Vector3::new(0.13997234429700292, 0.1793050855564808, 0.9737851041814021),
        Vector3::new(0.1391772379782936, 0.1794462276205279, 0.9738730655591082),
        Vector3::new(0.1383742451713087, 0.1795466244489132, 0.9739689820124003),
        Vector3::new(0.13756673718353815, 0.17960461754457976, 0.9740726739711676),
        Vector3::new(0.1367581066035314, 0.17961933659686885, 0.9741838195118608),
    ];
    for points in [dirs.as_slice(), arc.as_slice()] {
        let count = points.len();
        let mut rim: VecDeque<_> = (0..count).map(|i| (i, (i + 1) % count)).collect();
        let edges: HashSet<_> = rim.iter().copied().collect();
        for _ in 0..count {
            let triangles = triangulate(points, 1, rim.clone(), edges.clone())
                .expect("从任一条边开始都应能覆盖裁剪区域");
            assert_eq!(triangles.len(), count - 2);
            let mut boundary = HashSet::new();
            for [a, b, c] in triangles {
                assert!(points[a].cross(points[b]).dot(points[c]) > 0.);
                for (i, j) in [(a, b), (b, c), (c, a)] {
                    assert!(boundary.remove(&(j, i)) || boundary.insert((i, j)));
                }
            }
            assert_eq!(boundary, edges);
            rim.rotate_left(1);
        }
    }
}

// 先匹配原始修剪边，再抵消内部共享边，避免把往返接触弧提前抵消。
// 跨经度缝时同一个三维点可能对应不同索引，因此使用最终顶点坐标。
#[cfg(feature = "inventor")]
pub(super) fn matches_trim(mesh: &FaceMesh) -> bool {
    let key = |p: Point3| [p.x, p.y, p.z].map(|v| (v as f32).to_bits());
    let mut trim = HashSet::new();
    for e in &mesh.coedges {
        for pair in e.points.windows(2) {
            let (a, b) = (key(pair[0]), key(pair[1]));
            if a != b && !trim.insert((a, b)) {
                return false;
            }
        }
    }
    let mut edges = HashSet::new();
    for t in &mesh.triangles {
        let [a, b, c] = t.map(|i| key(mesh.positions[i]));
        if a == b || b == c || c == a {
            continue;
        }
        for (u, v) in [(a, b), (b, c), (c, a)] {
            if !trim.remove(&(u, v)) && !edges.remove(&(v, u)) && !edges.insert((u, v)) {
                return false;
            }
        }
    }
    trim.is_empty() && edges.is_empty()
}

// 只有原始弦段能构成球面三角网边时才重建。每条内部边必须
// 反向抵消，接触点可以是退化环，但不能将接触槽封口。
#[cfg(feature = "inventor")]
pub(super) fn perforated(
    sphere: &cadmpeg_ir::geometry::analytic::SphereSurface,
    sense: Sense,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    let origin = sphere.center().get();
    let radius = sphere.radius().get();
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    let cos = options.angle.cos();
    let mut positions = Vec::new();
    let mut dirs = Vec::new();
    let mut ids = HashMap::new();
    let mut queue = VecDeque::new();
    let mut pending = HashSet::new();
    let mut next = HashMap::<usize, (usize, Vec<usize>)>::new();
    for trace in &old.coedges {
        let mut last = None;
        for &p in &trace.points {
            let key = [p.x, p.y, p.z].map(|x| (x as f32).to_bits());
            let i = *ids.entry(key).or_insert(positions.len());
            if i == positions.len() {
                if (rounded(p, origin).norm() - radius).abs() > options.chord {
                    return None;
                }
                positions.push(p);
                dirs.push(p.vector_from(origin).unit()?);
            }
            if let Some(j) = last
                && i != j
            {
                let (a, b) = if sign > 0. { (j, i) } else { (i, j) };
                if !edge_ok(
                    rounded(positions[a], origin),
                    rounded(positions[b], origin),
                    radius,
                    options.chord,
                    cos,
                ) || !pending.insert((a, b))
                {
                    return None;
                }
                next.entry(a).or_default().1.push(b);
                next.entry(b).or_default().0 += 1;
                queue.push_back((a, b));
            }
            last = Some(i);
        }
    }
    // 内孔可以和外环相切。同一点允许多条出边，但每个顶点都须入出平衡。
    // 独立环数为边数减顶点数加连通分量数，孤立的接触点不计入边界。
    if next.values().any(|(incoming, out)| *incoming != out.len()) {
        return None;
    }
    let mut rings = pending.len() - next.len();
    while let Some(&first) = next.keys().next() {
        let mut stack = vec![first];
        while let Some(v) = stack.pop() {
            if let Some((_, neighbors)) = next.remove(&v) {
                stack.extend(neighbors);
            }
        }
        rings += 1;
    }
    if rings == 1 {
        // 大于半球的球冠无法从边界点单独构成向外的凸包。
        // 有向面积向量指向保留侧，以它为极点，仍需验证所有原始边。
        let pole = queue
            .iter()
            .map(|&(a, b)| dirs[a].cross(dirs[b]))
            .reduce(|a, b| a + b)?
            .unit()?;
        // 轮廓全在同一半球时，凹口可能把面积向量指向的点留在面外。
        // 投影到垂直于极点的平面，只有环绕一周才加入这个内部点。
        if dirs.iter().any(|d| d.dot(pole) <= 0.)
            || queue.iter().map(|&(i, j)| {
                let (a, b) = (dirs[i], dirs[j]);
                a.cross(b).dot(pole).atan2(a.dot(b) - a.dot(pole) * b.dot(pole))
            }).sum::<f64>() > PI
        {
            positions.push(origin.translated(pole, radius));
            dirs.push(pole);
        }
    }
    if rings > 1 {
        // 多环都可能落在同一半球，而另一半球仍是保留区。若一条有向
        // 边的左半球完全没有边界点，直接在该半球中心补一个内部点。
        // 与 neighbor 使用同一朝向判据，原始裁剪边仍须全部参与三角化。
        for &(i, j) in &queue {
            let pole = dirs[i].cross(dirs[j]);
            if dirs.iter().all(|&v| pole.dot(v) <= 1e-14) {
                let d = pole.unit()?;
                positions.push(origin.translated(d, radius));
                dirs.push(d);
                break;
            }
        }
    }
    if rings == 0 || positions.len() > options.max_vertices {
        return None;
    }
    let mut todo = triangulate(&dirs, rings, queue.clone(), pending.clone())?;
    // 先分开跨越近对径点的长弧。密集修剪边之间即便不足 90°，也可能
    // 因大量平行的长边反复二分而耗尽预算。此时按弦高和法线转角推算
    // 单段允许的圆心角，在跨度超过八段的长边中间布点，重新连接邻域。
    let step = (2. * (1. - (options.chord / radius).min(1.)).acos()).min(options.angle);
    let spacing = 4. * step;
    let mut retry = false;
    loop {
        let count = dirs.len();
        let limit = if retry { (2. * spacing).cos() } else { 0. };
        let near = if retry { spacing.cos() } else { std::f64::consts::FRAC_1_SQRT_2 };
        for &[a, b, c] in &todo {
            for (i, j) in [(a, b), (b, c), (c, a)] {
                if dirs[i].dot(dirs[j]) >= limit {
                    continue;
                }
                let mid = (dirs[i] + dirs[j]).unit()?;
                if dirs.iter().all(|d| d.dot(mid) < near) {
                    if dirs.len() >= options.max_vertices {
                        return None;
                    }
                    positions.push(origin.translated(mid, radius));
                    dirs.push(mid);
                }
            }
        }
        if dirs.len() != count {
            todo = triangulate(&dirs, rings, queue.clone(), pending.clone())?;
        } else if retry {
            return None;
        }
        if retry || spacing >= PI / 4. {
            return refine(sphere, sense, old, options, positions, todo);
        }
        if let Some(mesh) = refine(sphere, sense, old, options, positions.clone(), todo.clone()) {
            return Some(mesh);
        }
        retry = true;
    }
}

// 原网格器检查边中点和参数重心，漏掉三角形内部的最大弦高。
// 只重分不合格的解析球面，不改变修剪边和原有精度告警。
pub(super) fn check_trimmed(
    sphere: &cadmpeg_ir::geometry::analytic::SphereSurface,
    sense: Sense,
    mesh: &mut FaceMesh,
    options: Options,
) {
    let center = sphere.center().get();
    let radius = sphere.radius().get();
    let cos = options.angle.cos();
    if mesh.triangles.iter().all(|t| {
        within(
            t.map(|i| rounded(mesh.positions[i], center)),
            radius,
            options.chord,
            cos,
        )
    }) {
        return;
    }
    let mut todo = mesh.triangles.clone();
    if sense == Sense::Reversed {
        for t in &mut todo {
            t.swap(0, 1);
        }
    }
    match refine(sphere, sense, mesh, options, mesh.positions.clone(), todo) {
        Some(m) => *mesh = m,
        None => mesh.refinement_exhausted = true,
    }
}

fn refine(
    sphere: &cadmpeg_ir::geometry::analytic::SphereSurface,
    sense: Sense,
    old: &FaceMesh,
    options: Options,
    mut positions: Vec<Point3>,
    mut todo: Vec<[usize; 3]>,
) -> Option<FaceMesh> {
    let origin = sphere.center().get();
    let radius = sphere.radius().get();
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    let cos = options.angle.cos();
    let mut triangles = Vec::new();
    let mut mids = HashMap::new();
    while let Some([a, b, c]) = todo.pop() {
        let [p, q, r] = [a, b, c].map(|i| rounded(positions[i], origin));
        if [p, q, r]
            .iter()
            .any(|v| (v.norm() - radius).abs() > options.chord)
        {
            return None;
        }
        let normal = (q - p).cross(r - p);
        if normal.dot(p) <= 0. {
            return None;
        }
        if within([p, q, r], radius, options.chord, cos) {
            triangles.push(if sign > 0. { [a, b, c] } else { [b, a, c] });
            continue;
        }
        if positions.len() >= options.max_vertices {
            return None;
        }
        // 先二分最长的超差内部边，相邻的两个三角形共享同一中点。
        let split = [(a, b, c, p, q), (b, c, a, q, r), (c, a, b, r, p)]
            .into_iter()
            .filter(|&(_, _, _, x, y)| !edge_ok(x, y, radius, options.chord, cos))
            .max_by(|x, y| (x.3 - x.4).norm().total_cmp(&(y.3 - y.4).norm()));
        if let Some((i, j, k, x, y)) = split {
            let m = if let Some(m) = mids.remove(&(j, i)) {
                m
            } else {
                let m = positions.len();
                if mids.insert((i, j), m).is_some() {
                    return None;
                }
                let n = (x + y).unit()?;
                positions.push(origin.translated(n, radius));
                m
            };
            todo.extend([[i, m, k], [m, j, k]]);
        } else {
            // 三边都合格而球心到面内垂足的距离仍不足时，只在面内补点。
            let m = positions.len();
            let n = normal.unit()?;
            positions.push(origin.translated(n, radius));
            todo.extend([[a, b, m], [b, c, m], [c, a, m]]);
        }
    }
    // 每条二分边必须在反向三角形上使用同一中点。单侧分裂会与邻面开缝。
    if !mids.is_empty() {
        return None;
    }
    let normals = positions
        .iter()
        .map(|p| Some(p.vector_from(origin).unit()?.scale(sign)))
        .collect::<Option<Vec<_>>>()?;
    Some(FaceMesh {
        positions,
        normals,
        triangles,
        coedges: old.coedges.clone(),
        deviation: old.deviation,
        refinement_exhausted: false,
    })
}

fn edge_ok(p: Vector3, q: Vector3, radius: f64, chord: f64, min_cos: f64) -> bool {
    let d = q - p;
    let t = (-p.dot(d) / d.dot(d)).clamp(0., 1.);
    p.dot(q) >= min_cos * p.norm() * q.norm() && (p + d.scale(t)).norm() >= radius - chord
}

// 凸三角形最远点必在顶点，最近点可能在边上或球心向面内的垂足。
fn within([a, b, c]: [Vector3; 3], radius: f64, chord: f64, min_cos: f64) -> bool {
    let inner = (radius - chord).max(0.);
    for (p, q) in [(a, b), (b, c), (c, a)] {
        if p.norm() > radius + chord || !edge_ok(p, q, radius, chord, min_cos) {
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
