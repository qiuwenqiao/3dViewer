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

// 沿原始有向环累计经度后，不同圈的螺牙不会在周期缝上重叠。
// 仅在两侧经度都单调时按弧中点归并，并拒绝跨越半圈的连接。
#[cfg(feature = "inventor")]
fn helical_strip(rim: &[(usize, f64)]) -> Option<Vec<[usize; 3]>> {
    let n = rim.len();
    let start = (0..n).min_by(|&i, &j| rim[i].1.total_cmp(&rim[j].1))?;
    let at = |i: usize| rim[(start + i) % n];
    let u = |i| at(i).1;
    let end = (1..n).max_by(|&i, &j| u(i).total_cmp(&u(j)))?;
    // 母线两端经度相等，累计多圈后可能相差一个浮点间距。
    // 只在判断单调性时计入舍入误差，后续仍按实际坐标验证每个三角形。
    let span = u(end) - u(0);
    let slack = span * f64::EPSILON;
    if span <= std::f64::consts::TAU
        || (0..end).any(|i| u(i) - u(i + 1) > slack)
        || (end..n).any(|i| u(i + 1) - u(i) > slack)
    {
        return None;
    }
    let mut triangles = Vec::with_capacity(n - 2);
    let mut push = |indices: [usize; 3]| {
        let [a, b, c] = indices.map(u);
        if a.max(b).max(c) - a.min(b).min(c) >= std::f64::consts::PI {
            return None;
        }
        triangles.push(indices.map(|i| at(i).0));
        Some(())
    };
    let (mut i, mut j) = (1, n - 1);
    push([0, i, j])?;
    while j > i + 1 {
        // 两侧共享最末点。提前连到它会把较短端弧的剩余采样
        // 单独扇接成端盖，展开到圆柱上面积为零。
        if j == end
            || (i < end
                && (j - 1 == end
                    || (i + 1 < end && u(i) + u(i + 1) <= u(j) + u(j - 1))))
        {
            push([i, i + 1, j])?;
            i += 1;
        } else {
            push([i, j - 1, j])?;
            j -= 1;
        }
    }
    Some(triangles)
}

// 牙底延伸到整圆端面时有两个环。沿螺旋折返点和端环的相邻经度切开，
// 让同一条缝在展开带两端方向相反，仍用原来的顶点闭合。
#[cfg(feature = "inventor")]
fn helical_rims(
    mut paths: [Vec<usize>; 2],
    angle: impl Fn(usize, usize) -> f64,
) -> Option<Vec<[usize; 3]>> {
    use std::f64::consts::TAU;
    // paths 按正、负绕向排列。只有回折超过整圈的环才是螺纹。
    for (side, sign) in [(0, 1.), (1, -1.)] {
        let thread = &paths[1 - side];
        let n = thread.len();
        let step = |k: usize| sign * angle(thread[k], thread[(k + 1) % n]);
        if (0..n).map(step).filter(|&d| d > 0.).sum::<f64>() <= TAU {
            continue;
        }
        let k = (0..n).find(|&k| step((k + n - 1) % n) < 0. && step(k) > 0.)?;
        let seam = |v| (sign * angle(v, thread[k])).rem_euclid(TAU);
        let m = paths[side].iter().enumerate()
            .min_by(|(_, a), (_, b)| seam(**a).total_cmp(&seam(**b)))?.0;
        paths[side].rotate_left(m);
        paths[1 - side].rotate_left(k);
        let mut rim = Vec::new();
        let mut prev = paths[side][0];
        let mut u = 0.;
        for path in [&paths[side], &paths[1 - side]] {
            for &v in path.iter().chain(path.first()) {
                u += sign * angle(prev, v);
                rim.push((v, u));
                prev = v;
            }
        }
        return helical_strip(&rim);
    }
    None
}

#[cfg(all(test, feature = "inventor"))]
#[test]
fn helical_strip_keeps_the_last_arc_on_the_cylinder_wall() {
    // 螺距 1 mm，末端圆弧分成两段，合计仍短于长边的最后一步。
    let mut wall = Vec::new();
    for i in 0..=48 {
        wall.push((0.153 * i as f64, i as f64 / 48.));
    }
    wall.push((0.153 * 48. - 0.038, 1.));
    for i in (0..=48).rev() {
        wall.push((0.153 * i as f64 - 0.076, i as f64 / 48.));
    }
    let rim: Vec<_> = wall.iter().enumerate().map(|(i, &(u, _))| (i, u)).collect();
    let triangles = helical_strip(&rim).unwrap();
    assert_eq!(triangles.len(), wall.len() - 2);
    for t in triangles {
        let [(a, x), (b, y), (c, z)] = t.map(|i| wall[i]);
        assert!((b - a) * (z - x) > (c - a) * (y - x), "圆柱展开后翻折或退化 {t:?}");
    }
}

#[cfg(feature = "inventor")]
// 锥尖有时独占一个零长裁剪环，没有能与底边逐段配对的圆环。
// 在垂直轴线的平面检查有向轮廓，先切下回折的角，再沿母线连接锥尖。
fn pointed_cone(
    cone: &cadmpeg_ir::geometry::analytic::ConeSurface,
    sense: Sense,
    rings: usize,
    mesh: &mut FaceMesh,
    options: Options,
) -> Option<()> {
    use cadmpeg_ir::math::Vector3;
    let origin = cone.origin().get();
    let axis = *cone.frame().axis().as_raw();
    let h = cone.half_angle().get();
    let slope = h.tan();
    if slope == 0. || h.cos() <= 0. {
        return None;
    }
    let apex = origin.translated(axis, -cone.radius().get() / slope);
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    let winding = -sign * slope.signum();
    // 将椭圆截面缩放到单位圆。法线从圆截面映回时使用同一对称矩阵。
    let ratio = cone.ratio().get();
    let minor = axis.cross(*cone.frame().reference().as_raw());
    let stretch = |p: Vector3| p + minor.scale(minor.dot(p) * (1. / ratio - 1.));
    let radial = |p: Vector3| stretch(p - axis.scale(p.dot(axis)));
    let normal = |d: Vector3| (stretch(d) - axis.scale(slope)).unit().map(|v| v.scale(sign));
    // 单环扇区的两条母线在尖点相接，双环整锥的尖点单列为退化边。
    if !mesh
        .coedges
        .iter()
        .any(|e| e.points.first().is_some_and(|p| p.distance(apex) < 1e-8))
    {
        return None;
    }
    let mut positions = Vec::new();
    let mut tip = None;
    let mut prev = None;
    for e in &mesh.coedges {
        if let [a, b] = &e.points[..]
            && a == b
            && a.distance(apex) < 1e-8
            && tip.is_none()
        {
            tip = Some(*a);
            continue;
        }
        let (&last, points) = e.points.split_last()?;
        if prev.is_some_and(|p| Some(&p) != points.first()) {
            return None;
        }
        positions.extend_from_slice(points);
        prev = Some(last);
    }
    if prev? != *positions.first()? {
        return None;
    }
    let open = rings == 1;
    if open && tip.is_none() {
        let j = positions.iter().position(|p| p.distance(apex) < 1e-8)?;
        positions.rotate_left(j);
        tip = Some(positions.remove(0));
    } else if rings != 2 {
        return None;
    }
    let tip = tip?;
    let n = positions.len();
    if n < 3 || n * 2 > options.max_vertices {
        return None;
    }
    let xyz: Vec<_> = positions
        .iter()
        .map(|&p| crate::sphere::rounded(p, apex))
        .collect();
    let mut normals = xyz
        .iter()
        .map(|&p| normal(radial(p).unit()?))
        .collect::<Option<Vec<_>>>()?;
    let cross = |p: Vector3, q: Vector3| p.cross(q).dot(axis) * winding;
    let area = |i: usize, j: usize, k: usize| cross(xyz[j] - xyz[i], xyz[k] - xyz[i]);
    let mut rim: Vec<_> = (0..n).collect();
    let mut triangles = Vec::new();
    // 仅从回折段的端点切耳，优先角跨度最小的对角线，保留扇区两端的母线。
    loop {
        let m = rim.len();
        let mut back = (0..m - usize::from(open))
            .filter(|&k| cross(xyz[rim[k]], xyz[rim[(k + 1) % m]]) <= 0.)
            .peekable();
        if back.peek().is_none() {
            break;
        }
        if m == 3 {
            return None;
        }
        let j = back
            .flat_map(|k| [k, (k + 1) % m])
            .filter(|&j| {
                if open && (j == 0 || j + 1 == m) {
                    return false;
                }
                let [a, b, c] = [rim[(j + m - 1) % m], rim[j], rim[(j + 1) % m]];
                area(a, b, c) > 0.
                    && rim.iter().all(|&k| {
                        [a, b, c].contains(&k)
                            || area(a, b, k) < 0.
                            || area(b, c, k) < 0.
                            || area(c, a, k) < 0.
                    })
            })
            .max_by(|&u, &v| {
                let cos = |j: usize| {
                    let p = radial(xyz[rim[(j + m - 1) % m]]);
                    let q = radial(xyz[rim[(j + 1) % m]]);
                    p.dot(q) / (p.norm() * q.norm())
                };
                cos(u).total_cmp(&cos(v))
            })?;
        triangles.push([rim[(j + m - 1) % m], rim[j], rim[(j + 1) % m]]);
        rim.remove(j);
    }
    // 每个扇形独立取尖点法线，避免跨越尖点插值。
    let mut turn = 0.;
    for i in 0..rim.len() - usize::from(open) {
        let (a, b) = (rim[i], rim[(i + 1) % rim.len()]);
        let (u, v) = (radial(xyz[a]).unit()?, radial(xyz[b]).unit()?);
        if cross(u, v) <= 0. {
            return None;
        }
        turn += cross(u, v).atan2(u.dot(v));
        triangles.push([a, b, positions.len()]);
        positions.push(tip);
        normals.push(normal((u + v).unit()?)?);
    }
    if turn > std::f64::consts::TAU + 1e-8 || rings == 2 && (turn - std::f64::consts::TAU).abs() > 1e-8 {
        return None;
    }
    let mut deviation = mesh.deviation;
    for &t in &triangles {
        let [a, b, c] = t.map(|i| crate::sphere::rounded(positions[i], apex));
        let [x, y, z] = t.map(|i| normals[i]);
        if (b - a).cross(c - a).dot(x + y + z) <= 0.
            || x.dot(y).min(y.dot(z)).min(z.dot(x)) < options.angle.cos()
        {
            return None;
        }
        // 半径在三角形内不超过顶点半径的线性插值，下界由共同径向投影给出。
        let mut ends = (a, b);
        if t[2] < n {
            let cosine =
                |(u, v): (Vector3, Vector3)| radial(u).dot(radial(v)) / (radial(u).norm() * radial(v).norm());
            for pair in [(b, c), (c, a)] {
                if cosine(pair) < cosine(ends) {
                    ends = pair;
                }
            }
        }
        let mid = (radial(ends.0).unit()? + radial(ends.1).unit()?).unit()?;
        for p in [a, b, c] {
            let r = p.dot(axis) * slope;
            // 舍入后的尖点若落到另一侧，只能用到尖点本身的距离作界。
            let outside = if r < 0. {
                p.norm()
            } else {
                (radial(p).norm() - r) * h.cos() * ratio.max(1.)
            };
            // 在世界坐标中按切平面法线长度换算距离。
            let inside = (r - mid.dot(radial(p))) / stretch(mid).norm().hypot(slope);
            deviation = deviation.max(outside).max(inside);
        }
        if deviation > options.chord {
            return None;
        }
    }
    let fixed = FaceMesh {
        positions,
        normals,
        triangles,
        coedges: mesh.coedges.clone(),
        deviation,
        refinement_exhausted: mesh.refinement_exhausted,
    };
    if !crate::sphere::matches_trim(&fixed) {
        return None;
    }
    *mesh = fixed;
    Some(())
}

#[cfg(feature = "inventor")]
pub(super) fn trimmed_band(
    surface: &SurfaceGeometry,
    sense: Sense,
    rings: usize,
    mesh: &mut FaceMesh,
    options: Options,
) -> Option<()> {
    if let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cone(c)) = surface
        && pointed_cone(c, sense, rings, mesh, options).is_some()
    {
        return Some(());
    }
    // 双环先保留已通过全部校验的连接。只有原连接失败才沿螺旋折返点切开；
    // 单靠两侧经度单调不能保证斜切端展开后的三角形方向正确。
    connect_band(surface, sense, rings, mesh, options, false).or_else(|| {
        if rings != 2 {
            return None;
        }
        connect_band(surface, sense, rings, mesh, options, true)
    })
}

#[cfg(feature = "inventor")]
fn connect_band(
    surface: &SurfaceGeometry,
    sense: Sense,
    rings: usize,
    mesh: &mut FaceMesh,
    options: Options,
    unfold: bool,
) -> Option<()> {
    use cadmpeg_ir::math::Vector3;
    use std::collections::{HashSet, VecDeque};
    let (origin, axis, radius, h) = match surface {
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cone(c))
            if c.ratio().get() == 1. && c.half_angle().get().cos() > 0. =>
        {
            (c.origin().get(), *c.frame().axis().as_raw(), c.radius().get(), c.half_angle().get())
        }
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(c)) => {
            (c.origin().get(), *c.frame().axis().as_raw(), c.radius().get(), 0.)
        }
        _ => return None,
    };
    let slope = h.tan();
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    let mut positions = Vec::new();
    let mut ids = HashMap::new();
    let mut queue = VecDeque::new();
    let mut next = HashMap::new();
    let mut min = f64::INFINITY;
    let mut max = f64::NEG_INFINITY;
    let radial = |d: Vector3| d - axis.scale(d.dot(axis));
    for e in &mesh.coedges {
        let mut last = None;
        for &p in &e.points {
            let key = [p.x, p.y, p.z].map(|v| (v as f32).to_bits());
            let i = *ids.entry(key).or_insert(positions.len());
            if i == positions.len() {
                let v = p.vector_from(origin).dot(axis);
                min = min.min(v);
                max = max.max(v);
                positions.push(p);
            }
            if let Some(j) = last
                && i != j
            {
                let pair = if sign > 0. { (j, i) } else { (i, j) };
                if next.insert(pair.0, pair.1).is_some() {
                    return None;
                }
                queue.push_back(pair);
            }
            last = Some(i);
        }
    }
    // 单环螺纹可跨越多周，但首尾总转角为零。双环必须各绕轴一周且方向相反。
    if next.len() != positions.len()
        || positions.len() < 6
        || positions.len() > options.max_vertices
    {
        return None;
    }
    let mut total = 0.;
    let mut rim = Vec::new();
    let mut paths = [Vec::new(), Vec::new()];
    let angle = |i: usize, j: usize| {
        let a = radial(positions[i].vector_from(origin));
        let b = radial(positions[j].vector_from(origin));
        a.cross(b).dot(axis).atan2(a.dot(b))
    };
    for _ in 0..rings {
        let mut path = Vec::new();
        let mut i = if rings == 1 { 0 } else { *next.keys().next()? };
        let start = i;
        let mut turn = 0.;
        loop {
            if rings == 1 {
                rim.push((i, turn));
            } else if unfold {
                path.push(i);
            }
            let j = next.remove(&i)?;
            turn += angle(i, j);
            i = j;
            if i == start {
                break;
            }
        }
        if rings == 2 && (turn.abs() - std::f64::consts::TAU).abs() > 1e-8 {
            return None;
        }
        if unfold {
            paths[usize::from(turn < 0.)] = path;
        }
        total += turn;
    }
    if total.abs() > 1e-8 || !next.is_empty() {
        return None;
    }
    // 单环普通圆柱仍由原来的圆柱修剪流程处理。锥面回折或有两环时，
    // 可保留经度并将高度单调映射到球面纬度，借用球面三角化连接裁剪边。
    let helical = if unfold {
        Some(helical_rims(paths, angle)?)
    } else {
        helical_strip(&rim)
    };
    if rings == 1 && helical.is_none()
        && matches!(surface, SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(_)))
    {
        return None;
    }
    let mid = (min + max) * 0.5;
    let scale = (radius + mid * slope) * h.cos();
    if scale <= 0. {
        return None;
    }
    let mut dirs = Vec::new();
    let mut normals = Vec::new();
    for &p in &positions {
        let d = p.vector_from(origin);
        let r = radial(d).unit()?;
        if helical.is_none() {
            dirs.push((r + axis.scale((axis.dot(d) - mid) / scale)).unit()?);
        }
        normals.push((r - axis.scale(slope)).unit()?.scale(sign));
    }
    let mut todo = if let Some(triangles) = helical {
        triangles
    } else {
        let edges = queue.iter().copied().collect::<HashSet<_>>();
        crate::sphere::triangulate(&dirs, rings, queue, edges)?
    };
    let mut tris = Vec::new();
    let mut mids = HashMap::new();
    // 各顶点在径向的投影最多可偏离理论半径 chord / cos(h)。
    // 允许方向限制在各自经度的 ±45° 内，三个角区间两两相交即有公共方向。
    // 该方向的投影给出三角形内径向长度下界，顶点半径的线性插值给出上界。
    let slack = |p: Vector3| {
        let r = radius + p.dot(axis) * slope;
        let actual = radial(p).norm();
        if r <= 0. || actual <= 0. || (actual - r).abs() * h.cos() > options.chord {
            return None;
        }
        Some(
            ((r - options.chord / h.cos()) / actual)
                .clamp(std::f64::consts::FRAC_1_SQRT_2, 1.)
                .acos(),
        )
    };
    while let Some([x, y, z]) = todo.pop() {
        let [a, b, d] = [x, y, z].map(|i| crate::sphere::rounded(positions[i], origin));
        let [sa, sb, sd] = [slack(a)?, slack(b)?, slack(d)?];
        let split = [
            (x, y, z, a, b, sa + sb),
            (y, z, x, b, d, sb + sd),
            (z, x, y, d, a, sd + sa),
        ]
        .into_iter()
        .map(|(i, j, k, p, q, alpha)| {
            (
                i,
                j,
                k,
                radial(p).dot(radial(q)) / (radial(p).norm() * radial(q).norm()),
                alpha,
            )
        })
        .filter(|&(i, j, _, cos, alpha)| {
            cos < alpha.cos() || normals[i].dot(normals[j]) < options.angle.cos()
        })
        .min_by(|a, b| a.3.total_cmp(&b.3));
        // 每个超差段只分一次，两侧必须取到同一个中点，禁止单边细分。
        if let Some((i, j, k, _, _)) = split {
            let m = if let Some(m) = mids.remove(&(j, i)) {
                m
            } else {
                let m = positions.len();
                if m >= options.max_vertices || mids.insert((i, j), m).is_some() {
                    return None;
                }
                let u = positions[i].vector_from(origin);
                let v = positions[j].vector_from(origin);
                let w = (u + v).dot(axis) * 0.5;
                let n = (radial(u).unit()? + radial(v).unit()?).unit()?;
                positions.push(origin.translated(axis, w).translated(n, radius + w * slope));
                normals.push((n - axis.scale(slope)).unit()?.scale(sign));
                m
            };
            todo.extend([[i, m, k], [m, j, k]]);
        } else {
            let meridian = |p: Vector3| {
                radial(a)
                    .cross(radial(p))
                    .dot(axis)
                    .atan2(radial(a).dot(radial(p)))
            };
            if meridian(b) * (d - a).dot(axis) <= meridian(d) * (b - a).dot(axis)
                || (b - a)
                    .cross(d - a)
                    .dot(normals[x] + normals[y] + normals[z])
                    * sign
                    <= 0.
            {
                return None;
            }
            tris.push(if sign > 0. { [x, y, z] } else { [y, x, z] });
        }
    }
    if !mids.is_empty() {
        return None;
    }
    mesh.positions = positions;
    mesh.normals = normals;
    mesh.triangles = tris;
    mesh.refinement_exhausted = false;
    Some(())
}
