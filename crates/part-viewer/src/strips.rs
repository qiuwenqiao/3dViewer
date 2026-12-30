//! 有单一外环的张量积曲面。按参数列连接相邻截面，防止跨过周期缝或多圈扫掠的内孔。
use cadmpeg_ir::eval::{
    admission::EvaluationAdmission::Standard, nurbs_surface_partials, pcurve_point_and_tangent,
};
use cadmpeg_ir::geometry::{SolvedSurfaceGeometry, SurfaceGeometry, pcurve::PcurveGeometry};
use cadmpeg_ir::index::{ModelIndex, StandardIndex};
use cadmpeg_ir::math::Point3;
use cadmpeg_ir::topology::{Face, LoopBoundary, Sense};
use cadmpeg_tessellate::{FaceMesh, Options};

const EPS: f64 = 1e-7;

// 两端的裁剪曲线在展开的 u 轴上必须单值、连续且刚好覆盖一次。
// 柱面缝可以在周期内任意起始位置，不能把两条缝都折回同一列。
fn profile(mut spans: Vec<Vec<[f64; 2]>>, lo: f64, hi: f64) -> Option<Vec<[f64; 2]>> {
    spans.sort_by(|a, b| a[0][0].total_cmp(&b[0][0]));
    let mut line = Vec::<[f64; 2]>::new();
    let mut u = lo;
    for span in spans {
        if (span[0][0] - u).abs() > EPS || span.windows(2).any(|p| p[1][0] <= p[0][0]) {
            return None;
        }
        if let Some([_, v]) = line.pop() {
            if f64::abs(span[0][1] - v) > EPS {
                return None;
            }
        }
        u = span.last()?[0];
        line.extend(span);
    }
    ((u - hi).abs() < EPS && line.len() >= 2).then_some(line)
}

fn at(line: &[[f64; 2]], u: f64) -> f64 {
    let i = line.partition_point(|p| p[0] < u).clamp(1, line.len() - 1);
    let [a, x] = line[i - 1];
    let [b, y] = line[i];
    x + (y - x) * ((u - a) / (b - a)).clamp(0., 1.)
}

// 在每个非空节点区间检查弦高，细分时保留全部节点，避免整圈的端点和中点重合。
fn refine(
    mut axis: Vec<f64>,
    limit: f64,
    point: impl Fn(f64, f64) -> Option<Point3>,
) -> Option<Vec<f64>> {
    axis.sort_by(f64::total_cmp);
    axis.dedup_by(|x, y| (*x - *y).abs() < 1e-12);
    for _ in 0..14 {
        if axis.len() > 8192 {
            return None;
        }
        let mut next = vec![axis[0]];
        for pair in axis.windows(2) {
            let (a, b) = (pair[0], pair[1]);
            let mid = (a + b) * 0.5;
            for k in 0..=8 {
                let t = k as f64 / 8.;
                let m = point(mid, t)?;
                if (point(a, t)?.vector_from(m) + point(b, t)?.vector_from(m)).norm() > limit {
                    next.push(mid);
                    break;
                }
            }
            next.push(b);
        }
        if next.len() == axis.len() {
            return Some(axis);
        }
        axis = next;
    }
    None
}

pub(super) fn mesh(index: &ModelIndex, face: &Face, options: Options) -> Option<FaceMesh> {
    let mut loops = face.loops.boundary()?.into_iter();
    let id = loops.next()?;
    if loops.next().is_some() {
        return None;
    }
    let SurfaceGeometry::Procedural {
        cache: Some(SolvedSurfaceGeometry::Nurbs(s)),
        construction,
    } = &index
        .surfaces(face.surface.as_str(), StandardIndex)?
        .geometry
    else {
        return None;
    };
    let LoopBoundary::Ring(ring) = &index.loops(id.as_str(), StandardIndex)?.boundary else {
        return None;
    };
    let uk = &s.u_knots().as_slice()[s.u_degree() as usize..=s.u_count()];
    let vk = &s.v_knots().as_slice()[s.v_degree() as usize..=s.v_count()];
    let (u0, u1, v0, v1) = (uk[0], *uk.last()?, vk[0], *vk.last()?);
    let period = u1 - u0;
    if period <= EPS || v1 - v0 <= EPS || ring.coedges().len() > 32 {
        return None;
    }
    let mut sides = Vec::new();
    let mut spans = Vec::new();
    for cid in ring.coedges() {
        let coedge = index.coedges(cid.as_str(), StandardIndex)?;
        let [p] = coedge.pcurves.as_slice() else {
            return None;
        };
        let geom = &index.pcurves(p.pcurve.as_str(), StandardIndex)?.geometry;
        let PcurveGeometry::Nurbs { nurbs, .. } = geom else {
            return None;
        };
        let [a, b] = p.parameter_range?.endpoints();
        let n = if nurbs.degree() == 1 && nurbs.knots().as_slice().len() == 4 {
            1
        } else {
            512
        };
        let mut span = Vec::new();
        for k in 0..=n {
            let t = if k == n {
                b
            } else {
                a + (b - a) * (k as f64 / n as f64)
            };
            // 周期参数曲线在末节点会折回首节点。展开后的直线应保留
            // 两个不同的端点，否则整圈截面会收缩为一个点。
            let knots = nurbs.knots().as_slice();
            let uv = if n == 1 && (t - knots[3]).abs() < EPS {
                nurbs.control_points().last()?.get()
            } else {
                pcurve_point_and_tangent(Standard, geom, t)
                    .point
                    .ok()?
                    .get()
            };
            span.push([uv.u, uv.v]);
        }
        let [x, y] = span[0];
        let [z, w] = span[n];
        if (x - z).abs() < EPS && span.iter().all(|p| (p[0] - x).abs() < EPS) {
            if !span
                .windows(2)
                .all(|pair| (pair[1][1] - pair[0][1]) * (w - y) > 0.)
            {
                return None;
            }
            sides.push((x, y.min(w), y.max(w)));
        } else {
            if x > z {
                span.reverse();
            }
            spans.push(span);
        }
    }
    let (mut origin, mut end, mut low, mut high) = (u0, u1, v0, v1);
    if let [a, b] = sides.as_slice() {
        origin = a.0.min(b.0);
        end = a.0.max(b.0);
        low = a.1.min(b.1);
        high = a.2.max(b.2);
        if low < v0 - EPS
            || high > v1 + EPS
            || end - origin > period + EPS
            || (!s.u_periodic() && (origin < u0 - EPS || end > u1 + EPS))
        {
            return None;
        }
    }
    if high - low < EPS || end - origin < EPS {
        return None;
    }
    let mut ends = [Vec::new(), Vec::new()];
    for span in spans {
        let middle = (low + high) * 0.5;
        let k = usize::from(span[0][1] > middle);
        if span
            .iter()
            .any(|p| p[1] < v0 - EPS || p[1] > v1 + EPS || usize::from(p[1] > middle) != k)
        {
            return None;
        }
        ends[k].push(span);
    }
    let [bottom, top] = ends.map(|e| profile(e, origin, end));
    let (bottom, top) = (bottom?, top?);
    for &(u, a, b) in &sides {
        if (at(&bottom, u) - a).abs() > EPS || (at(&top, u) - b).abs() > EPS {
            return None;
        }
    }
    let sample = |u: f64, v: f64| {
        let u = if s.u_periodic() {
            u0 + (u - u0).rem_euclid(period)
        } else {
            u.clamp(u0, u1)
        };
        Some(
            nurbs_surface_partials(Standard, s, u, v.clamp(v0, v1))
                .ok()?
                .into_raw(),
        )
    };
    let mut poles = Vec::new();
    // 缺少的侧边必须收敛到一点，例如半椭球的南北极。
    for u in [origin, end] {
        if let Some(i) = sides.iter().position(|x| (x.0 - u).abs() < EPS) {
            sides.remove(i);
        } else {
            let pole = sample(u, v0)?.point;
            poles.push((u, pole));
            for k in 1..=8 {
                if sample(u, v0 + (v1 - v0) * k as f64 / 8.)?
                    .point
                    .vector_from(pole)
                    .norm()
                    > EPS
                {
                    return None;
                }
            }
        }
    }
    if !sides.is_empty() {
        return None;
    }
    let mut us = vec![origin, end];
    for &u in uk {
        us.push(
            (if s.u_periodic() {
                origin + (u - origin).rem_euclid(period)
            } else {
                u
            })
            .clamp(origin, end),
        );
    }
    // 端口截线的采样点用于求各列起止位置，不必将每个采样点沿整条管线延拓。
    for span in bottom.windows(2).chain(top.windows(2)) {
        if span[1][0] - span[0][0] > period / 16. {
            // profile 已把容差内的端点认作同一侧边，避免再次插入极薄的一列。
            us.extend(span.iter().map(|p| p[0]).filter(|&u| u > origin + EPS && u < end - EPS));
        }
    }
    let mut initial_columns = Some(us.clone());
    let mut us = refine(us, options.chord, |u, t| {
        let (a, b) = (at(&bottom, u), at(&top, u));
        Some(sample(u, a + (b - a) * t)?.point)
    })?;
    let mut vs = refine(vk.to_vec(), options.chord * 1.6, |v, t| {
        Some(sample(origin + (end - origin) * t, v)?.point)
    })?;
    // 每列的 V 取值被两条裁剪曲线重新映射，原节点区间的弦高不能
    // 代表裁剪后的边。检查实际行、列及连接对角线，在整行或整列插点。
    let mapped = |u, v| {
        let (a, b) = (at(&bottom, u), at(&top, u));
        if a < v0 - EPS || b > v1 + EPS || a >= b {
            return None;
        }
        Some(a + (b - a) * (v - v0) / (v1 - v0))
    };
    let section = |u, v| sample(u, mapped(u, v)?);
    let reverse = s.normal_reversed() ^ (face.sense == Sense::Reversed);
    let cosine = options.angle.cos();
    // 定半径圆角在接触端的两条偏导可能近乎平行，拟合面的叉积
    // 会偏离原生滚动球法线。用裁剪后的 V 参数定位球心。
    let radial = (|| {
        use cadmpeg_ir::geometry::{
            CurveGeometry, SolvedCurveGeometry,
            blends::{BlendCrossSection, BlendRadiusLaw},
            procedural_surfaces::ProceduralSurfaceDefinition,
        };
        let definition = index.procedural_surfaces(construction.as_str(), StandardIndex)?.definition();
        let ProceduralSurfaceDefinition::Blend(blend) = definition else { return None };
        let (BlendRadiusLaw::Constant { signed_radius }, BlendCrossSection::Circular) =
            (blend.radius(), blend.cross_section()) else { return None };
        let curve = index.curves(blend.spine().as_ref()?.as_str(), StandardIndex)?;
        let CurveGeometry::Solved(SolvedCurveGeometry::Nurbs(g)) = &curve.geometry else { return None };
        let radius = signed_radius.get().abs();
        let knots = g.knots().as_slice();
        let (lo, hi) = (knots[0], *knots.last()?);
        let center = move |u, v| {
            let t = mapped(u, v)?;
            let t = if g.periodic() { lo + (t - lo).rem_euclid(hi - lo) } else { t };
            cadmpeg_ir::eval::decode::nurbs_curve_point_at(Standard, g, t).ok().map(|p| p.get())
        };
        let direction = move |u, v, p: Point3| {
            let d = p.vector_from(center(u, v)?);
            if (d.norm() - radius).abs() > options.chord {
                return None;
            }
            d.unit()
        };
        let (um, vm) = ((origin + end) * 0.5, (v0 + v1) * 0.5);
        let q = section(um, vm)?;
        let dot = direction(um, vm, q.point)?.dot(q.du.cross(q.dv).unit()?);
        if dot.abs() < cosine {
            return None;
        }
        let normal = move |u, v, p| Some(direction(u, v, p)?.scale(dot.signum()));
        let mut inconsistent = false;
        for u in [origin, end] {
            for v in [v0, v1] {
                let q = section(u, v)?;
                let n = normal(u, v, q.point)?;
                inconsistent |= q.du.cross(q.dv).unit().is_none_or(|a| a.dot(n) < cosine);
            }
        }
        inconsistent.then_some(normal)
    })();
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut deviation;
    let mut rounds = 0;
    let mut alternate = Vec::new();
    loop {
        if us.len() * vs.len() > options.max_vertices {
            // 长扫掠面在少数对角线上超差时，预分配的细列可能挤占预算。
            // 从原节点重新分配列，保留所有行并再次逐边检查。
            us = initial_columns.take()?;
            us.sort_by(f64::total_cmp);
            us.dedup_by(|a, b| (*a - *b).abs() < 1e-12);
            rounds = 0;
            continue;
        }
        if rounds > 14 {
            return None;
        }
        alternate.clear();
        alternate.resize(us.len() * vs.len(), false);
        positions.clear();
        normals.clear();
        for &u in &us {
            for &v in &vs {
                let q = section(u, v)?;
                let n = if let Some(direction) = &radial {
                    direction(u, v, q.point)?
                } else {
                    let mut normal = q.du.cross(q.dv);
                    if normal.norm() < 1e-10 {
                        let q = section(u + (origin + period * 0.5 - u) * 1e-6, v)?;
                        normal = q.du.cross(q.dv);
                    }
                    normal.unit()?
                };
                // 极点只取一个位置，避免各列舍入后在轴线两侧形成反向碎片。
                positions.push(poles.iter().find(|p| p.0 == u).map_or(q.point, |p| p.1));
                normals.push(if reverse { n.scale(-1.) } else { n });
            }
        }
        let mut split_u = vec![false; us.len()];
        let mut split_v = vec![false; vs.len()];
        deviation = 0.0_f64;
        let fits = |a: usize, b: usize, m: Point3, deviation: &mut f64| {
            let chord = (positions[a].vector_from(m) + positions[b].vector_from(m)).norm() * 0.5;
            let shown = (crate::sphere::rounded(positions[a], m)
                + crate::sphere::rounded(positions[b], m)).norm() * 0.5;
            let d = chord.max(shown);
            if d > options.chord || normals[a].dot(normals[b]) < cosine {
                return false;
            }
            *deviation = deviation.max(d);
            true
        };
        let forward = |a: usize, b: usize, c: usize| {
            let [x, y, z] = [a, b, c].map(|i| crate::sphere::rounded(positions[i], positions[a]));
            let n = (y - x).cross(z - x);
            // 极点处两个顶点重合，零面积片由 append_faces 统一剔除。
            let dot = n.dot(normals[a] + normals[b] + normals[c]);
            if reverse { dot <= 0. } else { dot >= 0. }
        };
        let stride = vs.len();
        for (i, &u) in us.iter().enumerate() {
            for (j, &v) in vs.iter().enumerate() {
                let d = i * stride + j;
                let um = (u + us[i.saturating_sub(1)]) * 0.5;
                let vm = (v + vs[j.saturating_sub(1)]) * 0.5;
                if i > 0 && !split_u[i] {
                    split_u[i] = !fits(d - stride, d, section(um, v)?.point, &mut deviation);
                }
                if j > 0 && !split_v[j] {
                    split_v[j] = !fits(d - 1, d, section(u, vm)?.point, &mut deviation);
                }
                if i == 0 || j == 0 || split_u[i] || split_v[j] {
                    continue;
                }
                let (a, b, c) = (d - stride - 1, d - 1, d - stride);
                let m = section(um, vm)?.point;
                // 螺旋带的两条参数线在三维中可能接近平行。长对角线即使
                // 弦高合格也可能翻折，需在实际输出精度下检查两片的朝向。
                if forward(a, b, d) && forward(a, d, c) && fits(a, d, m, &mut deviation) {
                    continue;
                }
                if forward(a, b, c) && forward(c, b, d) && fits(b, c, m, &mut deviation) {
                    alternate[d] = true;
                    continue;
                }
                if normals[d].dot(normals[c]) < normals[d].dot(normals[b]) {
                    split_u[i] = true;
                } else {
                    split_v[j] = true;
                }
            }
        }
        if !split_u.contains(&true) && !split_v.contains(&true) {
            break;
        }
        let split = |axis: &[f64], marks: &[bool]| {
            let mut next = vec![axis[0]];
            for i in 1..axis.len() {
                if marks[i] {
                    next.push((axis[i - 1] + axis[i]) * 0.5);
                }
                next.push(axis[i]);
            }
            next
        };
        us = split(&us, &split_u);
        vs = split(&vs, &split_v);
        rounds += 1;
    }
    let mut triangles = Vec::new();
    for i in 1..us.len() {
        for j in 1..vs.len() {
            let d = i * vs.len() + j;
            let c = d - vs.len();
            let pair = if alternate[d] {
                [[c - 1, d - 1, c], [c, d - 1, d]]
            } else {
                [[c - 1, d - 1, d], [c - 1, d, c]]
            };
            for mut tri in pair {
                if reverse {
                    tri.swap(1, 2);
                }
                triangles.push(tri);
            }
        }
    }
    Some(FaceMesh {
        positions,
        normals,
        triangles,
        coedges: Vec::new(),
        deviation,
        refinement_exhausted: false,
    })
}

// 极窄的平面带两侧可能相距不足一个弦高，独立离散后发生自交。
// 用有向边界面积与三角形总面积守恒检查，失败时在独立的边缓存内加密。
pub(super) fn finer_planes(options: Options) -> impl Iterator<Item = Options> {
    [0.1, 0.01].into_iter().map(move |scale| Options { chord: options.chord * scale, ..options })
}

fn area_matches(mesh: &FaceMesh) -> bool {
    let Some(&origin) = mesh.positions.first() else {
        return false;
    };
    let area = |a: Point3, b: Point3, c: Point3| b.vector_from(a).cross(c.vector_from(a));
    let mut boundary = cadmpeg_ir::math::Vector3::new(0., 0., 0.);
    for edge in &mesh.coedges {
        for pair in edge.points.windows(2) {
            boundary = boundary + area(origin, pair[0], pair[1]);
        }
    }
    let total: f64 = mesh
        .triangles
        .iter()
        .map(|t| {
            let [a, b, c] = t.map(|k| mesh.positions[k]);
            area(a, b, c).norm()
        })
        .sum();
    (total - boundary.norm()).abs() <= total * 1e-6
}

// 两端保留原采样。优先选择法线夹角更小的对角线连接不同密度的相邻列。
fn stitch_sections(
    prev: &[usize],
    col: &[usize],
    normals: &[cadmpeg_ir::math::Vector3],
    triangles: &mut Vec<[usize; 3]>,
) {
    let (mut j, mut k) = (0, 0);
    while j + 1 < prev.len() || k + 1 < col.len() {
        let a = prev[j];
        let b = col[k];
        if k + 1 == col.len()
            || j + 1 < prev.len()
                && normals[prev[j + 1]].dot(normals[b]) >= normals[a].dot(normals[col[k + 1]])
        {
            j += 1;
            if a != b && prev[j] != b {
                triangles.push([a, b, prev[j]]);
            }
        } else {
            k += 1;
            if a != b && col[k] != a {
                triangles.push([a, b, col[k]]);
            }
        }
    }
}

fn fillet_grid(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    sense: Sense,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    use cadmpeg_ir::math::Vector3;
    let origin = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    if major <= minor || old.coedges.len() != 4 {
        return None;
    }
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    let radial = |v: Vector3| (v - axis.scale(v.dot(axis))).unit();
    let theta = |p: Point3| {
        let v = p.vector_from(origin);
        v.dot(axis).atan2(v.cross(axis).norm() - major)
    };
    let wrap = |x: f64| x.sin().atan2(x.cos());
    // 从恒定纬度的一侧展开，另一侧的拟合边允许有角度偏移。
    let edge = |k: usize| &old.coedges[k % 4].points;
    let start = (0..4).find(|&i| {
        let a = edge(i);
        a.len() > 1 && a.iter().all(|&p| wrap(theta(p) - theta(a[0])).abs() < EPS)
    })?;
    let (a, b, c, d) = (edge(start), edge(start + 1), edge(start + 2), edge(start + 3));
    if a.len().min(c.len()) < 3 || b.len() < 2 || d.len() < 2 {
        return None;
    }
    // 两条纬边段数不同时，插入半步内列，给端部斜对角线预留弦高。
    // 相邻列可收束于同一原边界点，不能把共边再分段。
    let n = if a.len() == c.len() {
        a.len()
    } else {
        2 * (a.len().max(c.len()) - 1) + 1
    };
    let v0 = theta(a[0]);
    let span = wrap(theta(c[0]) - v0);
    if span.abs() <= EPS {
        return None;
    }
    let rows = ((2. * span.abs() / options.angle).ceil() as usize).max((d.len().max(b.len()) - 1) * 2);
    if rows
        .checked_add(1)?
        .checked_mul(n - 2)?
        .checked_add(b.len() + d.len())?
        > options.max_vertices
    {
        return None;
    }
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut triangles = Vec::new();
    let mut prev = Vec::<usize>::new();
    for i in 0..n {
        let index = |len: usize| (i as f64 * (len - 1) as f64 / (n - 1) as f64).round() as usize;
        let bottom = a[index(a.len())];
        let dir = |line: &[Point3], k: usize| {
            let x = k as f64 * (line.len() - 1) as f64 / (n - 1) as f64;
            let l = (x.floor() as usize).min(line.len() - 2);
            let f = x - l as f64;
            radial(line[l].vector_from(origin).scale(1. - f) + line[l + 1].vector_from(origin).scale(f))
        };
        let r = dir(a, i)?;
        let top = c[c.len() - 1 - index(c.len())];
        let end = dir(c, n - 1 - i)?;
        let turn = wrap(theta(top) - v0);
        if turn * span <= 0. || r.dot(end) <= 0. {
            return None;
        }
        let mut col = Vec::new();
        let mut last = f64::NEG_INFINITY;
        let m = if i == 0 {
            d.len() - 1
        } else if i + 1 == n {
            b.len() - 1
        } else {
            rows
        };
        for j in 0..=m {
            let p = if i == 0 {
                d[m - j]
            } else if i + 1 == n {
                b[j]
            } else if j == 0 {
                bottom
            } else if j == m {
                top
            } else {
                let s = j as f64 / m as f64;
                let v = v0 + turn * s;
                let u = (r.scale(1. - s) + end.scale(s)).unit()?;
                origin
                    .translated(u, major + minor * v.cos())
                    .translated(axis, minor * v.sin())
            };
            let v = p.vector_from(origin);
            let u = radial(v)?;

            let f = wrap(theta(p) - v0) / turn;
            if f <= last {
                return None;
            }
            last = f;
            if i > 0 && (j == 0 || j == m) {
                let last = if j == 0 { prev[0] } else { *prev.last()? };
                if positions[last] == p {
                    col.push(last);
                    continue;
                }
            }
            col.push(positions.len());
            positions.push(p);
            normals.push((v - u.scale(major)).unit()?.scale(sign));
        }
        if i > 0 {
            stitch_sections(&prev, &col, &normals, &mut triangles);
        }
        prev = col;
    }
    let mesh = FaceMesh {
        positions,
        normals,
        triangles,
        coedges: old.coedges.clone(),
        deviation: old.deviation,
        refinement_exhausted: false,
    };
    verified_torus(t, sense, &mesh, options).then_some(mesh)
}

// 护圈弯管两端的截面圆可能分为多段，两个接缝也未必对齐。
// 各自沿有向边闭合一周，固定端点，沿主轴旋转生成中间截面。
fn torus_bend(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    sense: Sense,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    use cadmpeg_ir::math::Vector3;
    use std::f64::consts::TAU;
    let origin = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    if major <= minor {
        return None;
    }
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    let radial = |v: Vector3| (v - axis.scale(v.dot(axis))).unit();
    let mut edges = old.coedges.iter();
    let mut ring = || {
        let mut line = edges.next()?.points.clone();
        while line.first() != line.last() {
            let (p, rest) = edges.next()?.points.split_first()?;
            if Some(p) != line.last() {
                return None;
            }
            line.extend_from_slice(rest);
        }
        line.pop()?;
        (line.len() >= 4).then_some(line)
    };
    let a = ring()?;
    let mut b = ring()?;
    if edges.next().is_some() {
        return None;
    }
    let section = |points: &[Point3]| {
        let r = radial(points[0].vector_from(origin))?;
        let mut angles = Vec::new();
        for p in points {
            let v = p.vector_from(origin);
            angles.push(v.dot(axis).atan2(v.cross(axis).norm() - major));
        }
        let mut turn = 0.;
        for i in 0..angles.len() {
            let x = angles[(i + 1) % angles.len()] - angles[i];
            let delta = x.sin().atan2(x.cos());
            if delta.abs() > options.angle || delta * turn < 0. {
                return None;
            }
            turn += delta;
        }
        ((turn.abs() - TAU).abs() < EPS).then_some((r, angles[0], turn.signum()))
    };
    let (r, v, dir) = section(&a)?;
    let (s, _, other) = section(&b)?;
    if dir == other {
        return None;
    }
    let mut arc = r.cross(s).dot(axis).atan2(r.dot(s));
    if (arc.abs() - TAU * 0.5).abs() < EPS {
        arc = arc.abs().copysign(-sign * dir);
    }
    if arc * sign * dir >= 0. {
        return None;
    }
    let step =
        |radius: f64| (2. * (1. - (options.chord * 0.5 / radius).min(1.)).acos()).min(options.angle * 0.5);
    let rows = (arc.abs() / step(major + minor)).ceil() as usize;
    // 护圈和支撑杆相交形成斜切口，截面经度随纬度变化。沿同一纬度
    // 插值两侧经度，避免任一条跨列连线穿出切口。
    let wrap = |d: f64| d.sin().atan2(d.cos());
    let profile = |points: &[Point3], base: Vector3| {
        let mut line = Vec::new();
        for p in points {
            let w = p.vector_from(origin);
            let theta = w.dot(axis).atan2(w.cross(axis).norm() - major);
            let u = w.dot(axis.cross(base)).atan2(w.dot(base));
            line.push(((dir * (theta - v)).rem_euclid(TAU), u));
        }
        line.sort_by(|a, b| a.0.total_cmp(&b.0));
        let (x, y) = line[0];
        line.push((x + TAU, y));
        line
    };
    let a0 = profile(&a, r);
    let b0 = profile(&b, s);
    let lookup = |line: &[(f64, f64)], x: f64| {
        let x = if x < line[0].0 { x + TAU } else { x };
        let i = line.partition_point(|p| p.0 <= x).clamp(1, line.len() - 1);
        let (p, l) = line[i - 1];
        let (q, h) = line[i];
        l + wrap(h - l) * (x - p) / (q - p)
    };
    let n = (TAU / step(minor)).ceil() as usize;
    if rows
        .checked_sub(1)?
        .checked_mul(n)?
        .checked_add(a.len() + b.len())?
        > options.max_vertices
    {
        return None;
    }
    let target = origin
        .translated(s, major + minor * v.cos())
        .translated(axis, minor * v.sin());
    b.reverse();
    let offset = (0..b.len()).min_by(|&j, &k| b[j].distance(target).total_cmp(&b[k].distance(target)))?;
    b.rotate_left(offset);
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut triangles = Vec::new();
    let mut prev = Vec::new();
    for i in 0..=rows {
        let start = positions.len();
        if i == 0 {
            positions.extend_from_slice(&a);
        } else if i == rows {
            positions.extend_from_slice(&b);
        } else {
            for j in 0..n {
                let x = TAU * j as f64 / n as f64;
                let w = v + dir * x;
                let left = lookup(&a0, x);
                let right = arc + lookup(&b0, x);
                if (right - left) * arc <= 0. {
                    return None;
                }
                let (sin, cos) = (left + (right - left) * i as f64 / rows as f64).sin_cos();
                let u = r.scale(cos) + axis.cross(r).scale(sin);
                positions.push(
                    origin
                        .translated(u, major + minor * w.cos())
                        .translated(axis, minor * w.sin()),
                );
            }
        }
        for p in &positions[start..] {
            let d = p.vector_from(origin);
            normals.push((d - radial(d)?.scale(major)).unit()?.scale(sign));
        }
        let mut col: Vec<_> = (start..positions.len()).collect();
        col.push(start);
        if i > 0 {
            stitch_sections(&col, &prev, &normals, &mut triangles);
        }
        prev = col;
    }
    let mesh = FaceMesh {
        positions,
        normals,
        triangles,
        coedges: old.coedges.clone(),
        deviation: old.deviation,
        refinement_exhausted: false,
    };
    verified_torus(t, sense, &mesh, options).then_some(mesh)
}

fn perforated_torus(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    sense: Sense,
    rings: usize,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    use cadmpeg_ir::math::Vector3;
    use std::collections::{HashMap, HashSet, VecDeque};
    if rings < 3 || old.deviation > options.chord || t.major_radius().get() <= t.minor_radius().get().abs() {
        return None;
    }
    let origin = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    let mut ids = HashMap::new();
    let mut queue = VecDeque::new();
    let mut positions = Vec::new();
    for e in &old.coedges {
        let mut prev = None;
        for &p in &e.points {
            let key = crate::sphere::vertex_key(p);
            let i = *ids.entry(key).or_insert(positions.len());
            if i == positions.len() {
                positions.push(p);
            }
            if let Some(j) = prev
                && j != i
            {
                queue.push_back(if sign > 0. { (j, i) } else { (i, j) });
            }
            prev = Some(i);
        }
    }
    if queue.len() != positions.len() || positions.len() < 3 * rings || positions.len() > options.max_vertices
    {
        return None;
    }
    let mut normals = Vec::new();
    let mut dirs = Vec::new();
    let radial = |v: Vector3| (v - axis.scale(v.dot(axis))).unit();
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for &p in &positions {
        let v = p.vector_from(origin);
        let r = radial(v)?;
        let n = (v - r.scale(major)).unit()?;
        let a = n.dot(axis).atan2(n.dot(r));
        lo = lo.min(a);
        hi = hi.max(a);
        normals.push(n.scale(sign));
    }
    if hi - lo > std::f64::consts::PI {
        return None;
    }
    // 环面经度不切缝，纬度单调展开。反正弦在两条外缘拉开极窄的孔边，
    // 避免相邻圆边的连线在球面三角化时越过孔口。实际坐标始终取自原环面。
    let mid = (lo + hi) * 0.5;
    let half = (hi - lo) * 0.5;
    if half < EPS {
        return None;
    }
    for (&p, &n) in positions.iter().zip(&normals) {
        let r = radial(p.vector_from(origin))?;
        let a = (n.dot(axis) * sign).atan2(n.dot(r) * sign);
        dirs.push((r + axis.scale(half * ((a - mid) / half).clamp(-1., 1.).asin())).unit()?);
    }
    let edges = queue.iter().copied().collect::<HashSet<_>>();

    let mut todo = crate::sphere::triangulate(&dirs, rings, queue, edges.clone())?;
    let mut triangles = Vec::new();
    let mut mids = HashMap::new();
    // 两侧沿同一内部边取同一个参数中点，原始边界不拆分。
    // 内边预留一半弦高供三角形内部使用，最后逐片核对导出精度。
    while let Some(t) = todo.pop() {
        let p = t.map(|i| crate::sphere::rounded(positions[i], origin));
        let mut pick = None;
        let mut worst = 0.;
        for k in 0..3 {
            let l = (k + 1) % 3;
            let (i, j) = (t[k], t[l]);
            let d = (p[k] - p[l]).norm();
            if edges.contains(&(i, j)) || edges.contains(&(j, i)) {
                continue;
            }
            // 管截面靠近顶点时，经向弦虽贴近环面，却可能越过邻近孔边。
            // 另限绕主轴的径向收缩，避免窄唇三角形在投影后翻转。
            let u = radial(p[k])?;
            let v = radial(p[l])?;
            let loss = (major + minor) * (1. - (u + v).norm() * 0.5);
            if loss > options.chord
                || normals[i].dot(normals[j]) < options.angle.cos()
                || !torus_within([p[k], p[l], p[k]], axis, major, minor, options.chord * 0.5, 5)
            {
                if d > worst {
                    pick = Some(k);
                    worst = d;
                }
            }
        }
        if let Some(k) = pick {
            let (i, j, w) = (t[k], t[(k + 1) % 3], t[(k + 2) % 3]);
            let len = positions.len();
            let m = *mids.entry((i.min(j), i.max(j))).or_insert(len);
            if m == len {
                if len >= options.max_vertices {
                    return None;
                }
                let a = radial(positions[i].vector_from(origin))?;
                let b = radial(positions[j].vector_from(origin))?;
                let r = (a + b).unit()?;
                let n = (r.scale(normals[i].dot(a) + normals[j].dot(b))
                    + axis.scale((normals[i] + normals[j]).dot(axis)))
                .unit()?;
                normals.push(n);
                positions.push(origin.translated(r, major).translated(n, sign * minor));
            }
            todo.extend([[i, m, w], [m, j, w]]);
        } else {
            triangles.push(if sign > 0. { t } else { [t[1], t[0], t[2]] });
        }
    }
    let mesh = FaceMesh {
        positions,
        normals,
        triangles,
        coedges: old.coedges.clone(),
        deviation: old.deviation,
        refinement_exhausted: false,
    };
    verified_torus(t, sense, &mesh, options).then_some(mesh)
}

// 一个环退化为轴上极点，另一环绕轴一周。沿裁剪顶点所在的子午线
// 收拢到原极点，每个扇区独立取极限法线，不在参数缝处重复细分。
fn spindle_cap(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    let mut rim = Vec::new();
    let mut pole = None;
    for e in &old.coedges {
        if let [a, b] = e.points.as_slice()
            && a == b
        {
            if pole.replace(*a).is_some() {
                return None;
            }
        } else {
            if e.points.len() < 2
                || rim
                    .last()
                    .is_some_and(|p: &Point3| p.distance(e.points[0]) > EPS)
            {
                return None;
            }
            rim.extend_from_slice(&e.points[usize::from(!rim.is_empty())..]);
        }
    }
    if rim.len() < 4 || rim.pop()?.distance(rim[0]) > EPS {
        return None;
    }
    let mut m = polar_patch(t, pole?, rim, options)?;
    m.coedges = old.coedges.clone();
    m.deviation = old.deviation;
    crate::sphere::matches_trim(&m).then_some(m)
}

// 两个环都退化为极点时，没有非退化裁剪边能区分内外叶。
// 只在原存网格明确给出内叶、两极和朝向时采用解析重建。
pub(super) fn closed_spindle(
    index: &ModelIndex,
    face: &Face,
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    stored: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry};
    use std::f64::consts::TAU;
    let o = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    if major >= minor || face.loops.stated().count() != 2 {
        return None;
    }
    let mut poles = [None; 2];
    for id in face.loops.stated() {
        let LoopBoundary::Ring(ring) = &index.loops(id.as_str(), StandardIndex)?.boundary else {
            return None;
        };
        let [co] = ring.coedges() else { return None };
        let edge = index.edges(
            index.coedges(co.as_str(), StandardIndex)?.edge.as_str(),
            StandardIndex,
        )?;
        let curve = &index
            .curves(edge.curve()?.as_str(), StandardIndex)?
            .geometry;
        let CurveGeometry::Solved(SolvedCurveGeometry::Degenerate(_)) = curve else {
            return None;
        };
        let [p, q] = crate::rolling::ends(index, edge)?;
        if p != q {
            return None;
        }
        poles[usize::from(p.vector_from(o).dot(axis) > 0.)] = Some(p);
    }
    let [Some(south), Some(north)] = poles else {
        return None;
    };
    let mut sign = None;
    let mut outer_error = 0f64;
    for (&p, n) in stored.positions.iter().zip(&stored.normals) {
        let v = p.vector_from(o);
        let rho = v.cross(axis).norm();
        let h = v.dot(axis);
        if ((rho + major).hypot(h) - minor).abs() > options.chord {
            return None;
        }
        outer_error = outer_error.max(((rho - major).hypot(h) - minor).abs());
        let outward = n.dot(v) > 0.;
        if sign.replace(outward).is_some_and(|old| old != outward) {
            return None;
        }
    }
    if outer_error <= options.chord
        || [south, north].iter().any(|p| {
            !stored
                .positions
                .iter()
                .any(|q| p.distance(*q) <= options.chord)
        })
    {
        return None;
    }
    let radius = minor - major;
    let step = (2. * (1. - options.chord * 0.5 / radius).max(-1.).acos()).min(options.angle * 0.5);
    let count = (TAU / step).ceil() as usize;
    if count > options.max_vertices / 2 {
        return None;
    }
    let x = *t.frame().reference().as_raw();
    let y = axis.cross(x);
    let mut equator: Vec<_> = (0..count)
        .map(|j| {
            let (s, c) = (TAU * j as f64 / count as f64).sin_cos();
            o.translated(x.scale(c) + y.scale(s), radius)
        })
        .collect();
    if !sign? {
        equator.reverse()
    }
    let mut mesh = polar_patch(t, north, equator.clone(), options)?;
    equator.reverse();
    let other = polar_patch(t, south, equator, options)?;
    let base = mesh.positions.len();
    if base + other.positions.len() > options.max_vertices {
        return None;
    }
    mesh.positions.extend(other.positions);
    mesh.normals.extend(other.normals);
    mesh.triangles
        .extend(other.triangles.into_iter().map(|t| t.map(|i| i + base)));
    crate::sphere::matches_trim(&mesh).then_some(mesh)
}

fn polar_patch(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    pole: Point3,
    rim: Vec<Point3>,
    options: Options,
) -> Option<FaceMesh> {
    let o = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    if major >= minor {
        return None;
    }

    let z = pole.vector_from(o);
    if z.cross(axis).norm() > EPS || (z.dot(axis).hypot(major) - minor).abs() > EPS {
        return None;
    }
    // 内叶的管圆心位于实际径向的反面。
    let distance = |r: f64| {
        rim.iter()
            .map(|p| {
                let v = p.vector_from(o);
                ((v.cross(axis).norm() - r).hypot(v.dot(axis)) - minor).abs()
            })
            .fold(0., f64::max)
    };
    let r = if distance(-major) < distance(major) {
        -major
    } else {
        major
    };
    let tip = z.dot(axis).atan2(-r);
    let mut radial = Vec::new();
    let mut lat = Vec::new();
    let mut error = 0f64;
    for &p in &rim {
        let v = p.vector_from(o);
        let h = v.dot(axis);
        let u = (v - axis.scale(h)).unit()?;
        let theta = h.atan2(v.cross(axis).norm() - r);
        if theta.abs() >= tip.abs() {
            return None;
        }
        let ideal = u.scale(r + minor * theta.cos()) + axis.scale(minor * theta.sin());
        error = error.max((crate::sphere::rounded(p, o) - ideal).norm());
        radial.push(u);
        lat.push(theta);
    }
    let turn = |a: usize, b: usize| {
        radial[a]
            .cross(radial[b])
            .dot(axis)
            .atan2(radial[a].dot(radial[b]))
    };
    let n = rim.len();
    let total = (0..n).map(|j| turn(j, (j + 1) % n)).sum::<f64>();
    if (total.abs() - std::f64::consts::TAU).abs() > EPS {
        return None;
    }
    // 有向边界先沿纬圈走，再向极点收拢。绕向与极点所在半轴共同确定法线。
    let sign = (total * tip).signum();
    let mut active: Vec<_> = (0..n).collect();
    let mut triangles = Vec::new();
    // 短折返边在极点方向重叠。先切去一个边界耳，不移动共边。
    let mut j = 0;
    while j < active.len() {
        let m = active.len();
        let [a, b] = [0, 1].map(|k| active[(j + k) % m]);
        if turn(a, b) * total > EPS {
            j += 1;
            continue;
        }
        if m <= 3 {
            return None;
        }
        let k = if (lat[b] - lat[a]) * tip > 0. {
            j
        } else {
            (j + 1) % m
        };
        let ear = [active[(k + m - 1) % m], active[k], active[(k + 1) % m]];
        if turn(ear[0], ear[2]) * total <= EPS {
            j += 1;
            continue;
        }
        triangles.push(ear);
        active.remove(k);
        j = 0;
    }
    let m = active.len();
    // 在最靠近赤道处估算环向弦高所占的法向误差，剩余额度给子午线。
    // 最后对单精度三角形逐片验证，估算本身不作为通过依据。
    let mut rows = 1usize;
    for (j, &a) in active.iter().enumerate() {
        let b = active[(j + 1) % m];
        let span = turn(a, b) * total.signum();
        if span <= 0. {
            return None;
        }
        let closest = if lat[a] * tip < 0. || lat[b] * tip < 0. {
            0.
        } else {
            lat[a].abs().min(lat[b].abs())
        };
        let allowance = options.chord
            - error
            - (r + minor * closest.cos()) * closest.cos() * (1. - (0.5 * span).cos());
        if allowance <= 0. || span >= options.angle {
            return None;
        }
        let limit = (2. * (1. - allowance / minor).max(-1.).acos()).min(options.angle - span);
        rows = rows.max(((tip - lat[a]).abs().max((tip - lat[b]).abs()) / limit).ceil() as usize);
    }
    if rows.checked_mul(m)?.checked_add(n)? > options.max_vertices {
        return None;
    }
    let mut positions = rim;
    let mut normals: Vec<_> = (0..n)
        .map(|i| (radial[i].scale(lat[i].cos()) + axis.scale(lat[i].sin())).scale(sign))
        .collect();
    for row in 1..=rows {
        let base = positions.len();
        for (j, &a) in active.iter().enumerate() {
            let next = (j + 1) % m;
            let b = active[next];
            let theta = lat[a] + (tip - lat[a]) * row as f64 / rows as f64;
            let u = if row == rows {
                (radial[a] + radial[b]).unit()?
            } else {
                radial[a]
            };
            let normal = u.scale(theta.cos()) + axis.scale(theta.sin());
            positions.push(if row == rows {
                pole
            } else {
                o.translated(u.scale(r) + normal.scale(minor), 1.)
            });
            normals.push(normal.scale(sign));
            let (p, q) = if row == 1 {
                (a, b)
            } else {
                (base - m + j, base - m + next)
            };
            let (x, y) = (base + j, base + next);
            if row == rows {
                triangles.push([p, q, x]);
            } else if (tip - lat[a]).abs() > (tip - lat[b]).abs() {
                triangles.extend([[p, q, x], [q, y, x]]);
            } else {
                triangles.extend([[p, q, y], [p, y, x]]);
            }
        }
    }
    for tri in &triangles {
        let p = tri.map(|i| crate::sphere::rounded(positions[i], o));
        let normal = (p[1] - p[0]).cross(p[2] - p[0]);
        if (0..3).any(|k| {
            normal.dot(normals[tri[k]]) <= 0.
                || normals[tri[k]].dot(normals[tri[(k + 1) % 3]]) < options.angle.cos()
        }) || !torus_within(p, axis, r, minor, options.chord, 9)
        {
            return None;
        }
    }
    Some(FaceMesh {
        positions,
        normals,
        triangles,
        coedges: Vec::new(),
        deviation: 0.,
        refinement_exhausted: false,
    })
}

// 对光滑环面上两条平行的整圆逐点配对。两圆相距很近时，展开后的
// 长对角线可能横跨半圈，沿边二分又会使紧贴裁剪边的三角形翻转。
fn torus_band(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    sense: Sense,
    rings: usize,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    use std::f64::consts::TAU;
    if old.coedges.len() != rings {
        return match rings {
            1 => fillet_grid(t, sense, old, options),
            2 => torus_bend(t, sense, old, options),
            _ => perforated_torus(t, sense, rings, old, options),
        };
    }
    // 链环相切时，除两条整圆外还有一个退化到接触点的环。
    // 它约束网格顶点，但不分割环面。
    let mut rims = old.coedges.iter().filter(|e| {
        !matches!(e.points.as_slice(), [p, q] if p == q)
    });
    let (a, b) = (rims.next()?, rims.next()?);
    if rims.next().is_some() {
        return None;
    }
    let contacts = old.coedges.iter().filter_map(|e| match e.points.as_slice() {
        [p, q] if p == q => Some(*p),
        _ => None,
    }).collect::<Vec<_>>();
    let (a, b) = if a.points.len() < b.points.len() { (b, a) } else { (a, b) };
    let n = a.points.len().checked_sub(1)?;
    let last_count = b.points.len().checked_sub(1)?;
    let origin = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    if last_count < 4 || (n != last_count && !(major < minor && n == 2 * last_count)) || major == minor {
        return None;
    }
    // 纺锤环面内叶的管圆心位于实际径向的反侧，截面满足 (ρ + R)² + z² = r²。
    // 此时最大纬圈半径是 r - R。原边界仍须逐点吻合，并且不能越过轴上极点。
    let inner = major < minor;
    let major = if inner { -major } else { major };
    let x = *t.frame().reference().as_raw();
    let y = axis.cross(x);
    let angles = |p: Point3| {
        let v = p.vector_from(origin);
        [
            v.dot(y).atan2(v.dot(x)),
            v.dot(axis).atan2(v.cross(axis).norm() - major),
        ]
    };
    let wrap = |a: f64| a.sin().atan2(a.cos());
    let start = angles(a.points[0]);
    let next = angles(a.points[1]);
    let end = angles(b.points[0]);
    // 纬圈绕主轴，截面圆绕管轴。两个方向均按第一圈的有向边排序。
    let along = usize::from(wrap(next[1] - start[1]).abs() > wrap(next[0] - start[0]).abs());
    let across = 1 - along;
    if inner && (along != 0 || !contacts.is_empty() || [start, end].iter().any(|uv| {
        major + minor * uv[1].cos() <= EPS
    })) {
        return None;
    }
    let step = TAU / n as f64 * wrap(next[along] - start[along]).signum();
    let shift = (wrap(end[along] - start[along]) / step).round() as isize;
    let mut span = wrap(end[across] - start[across]);
    // 内叶的有符号纬圈半径为负，原参数法线与这里按实际径向计算的法线相反。
    let sign = if (sense == Sense::Forward) != inner { 1. } else { -1. };
    let direction = step * sign * if along == 0 { 1. } else { -1. };
    // 对径截面相差半圈，atan2 在 ±π 两侧的舍入不能决定保留哪一半。
    if (span.abs() - TAU / 2.).abs() < 1e-12 {
        span = span.copysign(direction);
    }
    if span * direction <= 0. {
        return None;
    }
    // 三角形内任一点在轴截面中的误差由两项组成。经线方向为管截面
    // 的弦高，绕主轴投影导致的径向收缩至多为最大纬圈的弦高。
    let radii = [major + minor, minor];
    let sag = |radius: f64, arc: f64| radius * (1. - (arc / 2.).cos());
    let budget = options.chord - sag(radii[along], step);
    if budget <= 0. || step.abs() >= options.angle {
        return None;
    }
    // 远离原点的弯管，分段后的剩余弦高可能小于坐标转 f32 的误差。
    // 先按包围盒各分量的半个间距预留，再沿用下方逐点实际误差检查。
    let rounding = [origin.x, origin.y, origin.z].map(|v| {
        let extent = (v.abs() + major.abs() + minor) as f32;
        f64::from(extent.next_up() - extent) * 0.5
    });
    let reserve = rounding[0].hypot(rounding[1]).hypot(rounding[2]);
    let available = if reserve < budget { budget - reserve } else { budget };
    let limit =
        (2. * (1. - (available / radii[across]).min(1.)).acos()).min(options.angle - step.abs());
    let mut rows = (span.abs() / limit).ceil() as usize;
    if !contacts.is_empty() && rows % 2 != 0 {
        rows = rows.checked_add(1)?;
    }
    if rows == 0 || rows.checked_add(1)?.checked_mul(n)? > options.max_vertices {
        return None;
    }
    let margin = budget - sag(radii[across], span / rows as f64);
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut triangles = Vec::new();
    for j in 0..=rows {
        let coarse = j == rows && last_count != n;
        let count = if coarse { last_count } else { n };
        for col in 0..count {
            let i = if coarse {
                (shift + 2 * col as isize).rem_euclid(n as isize) as usize
            } else {
                col
            };
            let mut uv = start;
            uv[along] += step * i as f64;
            uv[across] += span * j as f64 / rows as f64;
            let (su, cu) = uv[0].sin_cos();
            let (sv, cv) = uv[1].sin_cos();
            let radial = x.scale(cu) + y.scale(su);
            let normal = radial.scale(cv) + axis.scale(sv);
            let ideal = radial.scale(major) + normal.scale(minor);
            let p = if j == 0 {
                a.points[i]
            } else if coarse {
                b.points[(last_count - col) % last_count]
            } else if j == rows {
                b.points[(shift - i as isize).rem_euclid(n as isize) as usize]
            } else {
                origin.translated(ideal, 1.)
            };
            if (p.vector_from(origin) - ideal).norm() > 1e-7
                || (crate::sphere::rounded(p, origin) - ideal).norm() > margin
            {
                return None;
            }
            positions.push(p);
            normals.push(normal.scale(sign));
            if coarse {
                // 末圈少一级二分。两段密边与一段稀边组成三个三角形，
                // 在共边上保留邻面的原始采样，首尾使用同一顶点。
                let [u, v, w] = [0, 1, 2].map(|d| (j - 1) * n + (i + d) % n);
                let (a, b) = (j * n + col, j * n + (col + 1) % last_count);
                triangles.extend([[u, v, a], [v, b, a], [v, w, b]]);
            } else if j > 0 {
                let a = (j - 1) * n + i;
                let b = (j - 1) * n + (i + 1) % n;
                triangles.extend([[a, b, b + n], [a, b + n, a + n]]);
            }
        }
    }
    for contact in contacts {
        let p = positions.iter_mut().find(|p| p.vector_from(contact).norm() <= 1e-10)?;
        if (crate::sphere::rounded(contact, origin) - p.vector_from(origin)).norm() > margin {
            return None;
        }
        *p = contact;
    }
    for tri in &triangles {
        let [a, b, c] = tri.map(|k| crate::sphere::rounded(positions[k], origin));
        if tri
            .iter()
            .any(|&k| (b - a).cross(c - a).dot(normals[k]) <= 0.)
        {
            return None;
        }
    }
    let m = FaceMesh {
        positions,
        normals,
        triangles,
        coedges: old.coedges.clone(),
        deviation: old.deviation,
        refinement_exhausted: false,
    };
    if n != last_count {
        let inner_sense = if sense == Sense::Forward { Sense::Reversed } else { Sense::Forward };
        return verified_torus(t, inner_sense, &m, options).then_some(m);
    }
    crate::sphere::matches_trim(&m).then_some(m)
}

// 圆柱展开缝在裁剪边端点处折返时，两侧可能只差一个三角形。
// 只处理两条裸边和一条缺失裁剪边形成的闭环，保留原始坐标及法线。
fn close_slot(
    c: &cadmpeg_ir::geometry::analytic::CylinderSurface,
    sense: Sense,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    let (missing, exposed) = crate::sphere::boundary_diff(old)?;
    if missing.len() != 1 || exposed.len() != 2 {
        return None;
    }
    let &(start, end) = missing.iter().next()?;
    let &(_, mid) = exposed.iter().find(|&&(a, _)| a == start)?;
    if !exposed.contains(&(mid, end)) {
        return None;
    }
    let key = |i: usize| crate::sphere::vertex_key(old.positions[i]);
    for (j, tri) in old.triangles.iter().enumerate() {
        for k in 0..3 {
            let [a, b, d] = [0, 1, 2].map(|i| tri[(k + i) % 3]);
            if !exposed.contains(&(key(a), key(b))) {
                continue;
            }
            let tip = if key(a) == start { end } else { start };
            let p = old.triangles.iter().flatten().copied().find(|&i| key(i) == tip)?;
            let mut mesh = old.clone();
            mesh.triangles[j] = [a, p, d];
            mesh.triangles.push([p, b, d]);
            if verified_cylinder(c, sense, &mesh, options) {
                mesh.refinement_exhausted = false;
                return Some(mesh);
            }
        }
    }
    None
}


// 孔边加密后圆柱展开可能在窄三角形上提前停止。沿轴投影到圆盘，
// 半径最大值在顶点，最小值在边上（各径向向量两两成锐角，排除轴心）。
// 对输出精度和全部有向裁剪边独立验证，避免改用不共边的分条网格。
fn verified_cylinder(
    c: &cadmpeg_ir::geometry::analytic::CylinderSurface,
    sense: Sense,
    mesh: &FaceMesh,
    options: Options,
) -> bool {
    cylinder_triangles(c, sense, mesh, options) && crate::sphere::matches_trim(mesh)
}

fn cylinder_triangles(
    c: &cadmpeg_ir::geometry::analytic::CylinderSurface,
    sense: Sense,
    mesh: &FaceMesh,
    options: Options,
) -> bool {
    use crate::sphere::{edge_ok, rounded};
    let origin = c.origin().get();
    let axis = *c.frame().axis().as_raw();
    let radius = c.radius().get();
    let cos = options.angle.cos().max(0.);
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    !mesh.triangles.is_empty()
        && mesh.triangles.iter().all(|t| {
            let p = t.map(|i| rounded(mesh.positions[i], origin));
            let radial = p.map(|v| axis.cross(v.cross(axis)));
            let n = (p[1] - p[0]).cross(p[2] - p[0]);
            (0..3).all(|i| {
                let j = (i + 1) % 3;
                let a = radial[i];
                n.dot(a) * sign > 0.
                    && n.dot(mesh.normals[t[i]]) > 0.
                    && mesh.normals[t[i]].dot(mesh.normals[t[j]]) >= cos
                    && a.norm() <= radius + options.chord
                    && if a == radial[j] {
                        a.norm() >= radius - options.chord
                    } else {
                        edge_ok(a, radial[j], radius, options.chord, cos)
                    }
            })
        })
}

// 圆环面到母圆的距离为 hypot(ρ-R,h)，其中 ρ 为到轴线的距离。
// 任意重心组合的 ρ 介于各顶点在同一径向上的投影组合和半径组合之间。
// 先界定截面向量 (ρ-R,h) 线性组合的长度，再加上最大径向收缩。
// 只对界不够紧的三角形递归四分，无法证明时保留原告警。
fn torus_within(
    v: [cadmpeg_ir::math::Vector3; 3],
    axis: cadmpeg_ir::math::Vector3,
    major: f64,
    minor: f64,
    chord: f64,
    depth: usize,
) -> bool {
    use cadmpeg_ir::math::Vector3;
    let plane = v.map(|p| p.cross(axis));
    let m = std::array::from_fn::<_, 3, _>(|i| {
        Vector3::new(plane[i].norm() - major, v[i].dot(axis), 0.)
    });
    if m.iter().any(|p| (p.norm() - minor).abs() > chord) {
        return false;
    }
    let Some(radial) = (plane[0] + plane[1] + plane[2]).unit() else {
        return false;
    };
    let Some(normal) = (m[0] + m[1] + m[2]).unit() else {
        return false;
    };
    let loss = plane
        .iter()
        .map(|p| p.norm() - p.dot(radial))
        .fold(0., f64::max);
    if m.iter()
        .all(|p| p.norm() + loss <= minor + chord && p.dot(normal) - loss >= minor - chord)
    {
        return true;
    }
    if depth == 0 {
        return false;
    }
    let [a, b, c] = v;
    let (x, y, z) = ((a + b).scale(0.5), (b + c).scale(0.5), (c + a).scale(0.5));
    [[a, x, z], [b, y, x], [c, z, y], [x, y, z]]
        .into_iter()
        .all(|t| torus_within(t, axis, major, minor, chord, depth - 1))
}

// 两侧圆弧可能采用不同分段，切口还会沿子午方向偏转。
// 在各自的原始边上计算经度变化，内部列沿纬线分摊偏角。
fn bent_sector(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    sense: Sense,
    old: &FaceMesh,
    options: Options,
    left: &[Point3],
    right: &[Point3],
    arc: &[Point3],
) -> Option<FaceMesh> {
    use std::f64::consts::FRAC_PI_2;
    let o = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let r = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    let eps = options.chord * 1e-4;
    if (r - minor).abs() > eps
        || arc.len() < 3
        || left.len() < 3
        || right.len() < 3
        || left[0].distance(o) > eps
        || right.last() != left.first()
        || left.last() != arc.first()
        || right.first() != arc.last()
    {
        return None;
    }
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    let z = axis.scale(left.last()?.vector_from(o).dot(axis).signum());
    let dir = |p: Point3| axis.cross(p.vector_from(o).cross(axis)).unit();
    let rail = |edge: &[Point3]| {
        let end = dir(*edge.last()?)?;
        let mut path = Vec::new();
        for &p in &edge[1..] {
            let d = p.vector_from(o);
            let u = dir(p)?;
            let v = d.dot(z).atan2(r - d.cross(axis).norm());
            if v <= path.last().map_or(0., |q: &[f64; 2]| q[0]) || v > FRAC_PI_2 + eps {
                return None;
            }
            path.push([v, end.cross(u).dot(axis).atan2(end.dot(u))]);
        }
        Some(path)
    };
    let right = right.iter().rev().copied().collect::<Vec<_>>();
    let (a, b) = (rail(left)?, rail(&right)?);
    // 列内加密一级，为两侧分段错开的斜边预留弦高和转角。
    let n = 2 * (left.len().max(right.len()) - 1);
    if (n + 1).checked_mul(arc.len())? > options.max_vertices {
        return None;
    }
    let mut mesh = FaceMesh {
        positions: vec![],
        normals: vec![],
        triangles: vec![],
        coedges: old.coedges.clone(),
        refinement_exhausted: false,
        deviation: old.deviation,
    };
    let mut prev = Vec::new();
    for (j, &p) in arc.iter().enumerate() {
        let d = p.vector_from(o);
        if (d.dot(z) - minor).abs() > eps || (d.cross(axis).norm() - r).abs() > eps {
            return None;
        }
        let u = dir(p)?;
        let f = j as f64 / (arc.len() - 1) as f64;
        let edge = if j == 0 {
            Some(left)
        } else if j + 1 == arc.len() {
            Some(right.as_slice())
        } else {
            None
        };
        let steps = edge.map_or(n, |e| e.len() - 1);
        let mut col = Vec::new();
        for i in 1..=steps {
            let v = FRAC_PI_2 * i as f64 / steps as f64;
            let q = if let Some(e) = edge {
                e[i]
            } else if i == steps {
                p
            } else {
                let angle = at(&a, v) * (1. - f) + at(&b, v) * f;
                let w = u.scale(angle.cos()) + axis.cross(u).scale(angle.sin());
                o.translated(w, r - minor * v.cos())
                    .translated(z, minor * v.sin())
            };
            let normal = (q.vector_from(o) - dir(q)?.scale(r)).unit()?.scale(sign);
            col.push(mesh.positions.len());
            mesh.positions.push(q);
            mesh.normals.push(normal);
        }
        if let Some(&first) = prev.first() {
            let i = mesh.positions.len();
            mesh.positions.push(left[0]);
            mesh.normals.push(
                (dir(mesh.positions[first])? + dir(mesh.positions[col[0]])?)
                    .unit()?
                    .scale(-sign),
            );
            mesh.triangles.push([i, first, col[0]]);
            stitch_sections(&col, &prev, &mesh.normals, &mut mesh.triangles);
        }
        prev = col;
    }
    checked_sector(t, r, options, mesh)
}

// 两条子午线在轴上相接时，经度没有唯一值。以外圆弧划分扇区，
// 每个三角形保留同一个顶点位置，按所属扇区给出极限法线。
fn polar_sector(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    sense: Sense,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    let center = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    let eps = options.chord * 1e-4;
    if major > minor + eps || !(2..=3).contains(&old.coedges.len()) || old.deviation > options.chord {
        return None;
    }
    let count = old.coedges.len();
    let points = |i: usize| old.coedges[i % count].points.as_slice();
    let k = (0..count).find(|&i| points(i).first().is_some_and(|p| {
        p.vector_from(center).cross(axis).norm() <= eps
    }))?;
    let (left, right) = (points(k), points(k + count - 1));
    let h = left.len().checked_sub(1)?;
    if count == 3 && left.len() != right.len() {
        return bent_sector(t, sense, old, options, left, right, points(k + 1));
    }
    if h < 2 || right.len() != left.len() || left[0] != right[h] {
        return None;
    }
    // 纺锤面的两极分离。用离轴的子午线采样辨认内外叶；
    // 内叶的圆心位于径向反侧，解析法线也要反向。
    let height = |p: Point3| p.vector_from(center).dot(axis);
    let middle = left[h / 2].vector_from(center);
    let inner = major < minor - eps
        && ((middle.cross(axis).norm() + major).hypot(middle.dot(axis)) - minor).abs() <= eps;
    let major = if inner { -major } else { major };
    let sign = if (sense == Sense::Forward) != inner { 1. } else { -1. };
    let direction = |p: cadmpeg_ir::math::Point3| {
        let d = p.vector_from(center);
        axis.cross(d.cross(axis)).unit()
    };
    // 三条边时沿原纬线分列。两条子午线在两端相接时，由最大回转半径限定列宽。
    let arc = points(k + 1);
    let directions = if count == 3 {
        if arc.len() < 2 || left[h] != arc[0] || right[0] != *arc.last()? {
            return None;
        }
        arc.iter()
            .map(|&p| {
                let d = p.vector_from(center);
                let end = left[h].vector_from(center);
                if (d.dot(axis) - end.dot(axis)).abs() > eps
                    || (d.cross(axis).norm() - end.cross(axis).norm()).abs() > eps
                {
                    return None;
                }
                direction(p)
            })
            .collect::<Option<Vec<_>>>()?
    } else {
        if left[h] != right[0] || left[h].vector_from(center).cross(axis).norm() > eps
            || (height(left[h]) + height(left[0])).abs() > eps
        {
            return None;
        }
        let u = direction(left[h / 2])?;
        let v = direction(right[h - h / 2])?;
        let angle = u.cross(v).dot(axis).atan2(u.dot(v));
        let limit = (2. * (1. - options.chord / (major + minor)).clamp(-1., 1.).acos()).min(options.angle);
        let n = (angle.abs() / limit).ceil() as usize;
        if n == 0 || n >= options.max_vertices {
            return None;
        }
        (0..=n)
            .map(|i| {
                let (sin, cos) = (angle * i as f64 / n as f64).sin_cos();
                u.scale(cos) + axis.cross(u).scale(sin)
            })
            .collect()
    };
    let w = directions.len();
    let rows = if count == 3 { h } else { h - 1 };
    if w.checked_mul(h)?.checked_mul(2)? > options.max_vertices {
        return None;
    }
    let mut mesh = FaceMesh {
        positions: Vec::new(),
        normals: Vec::new(),
        triangles: Vec::new(),
        coedges: old.coedges.clone(),
        deviation: old.deviation,
        refinement_exhausted: false,
    };
    let cos = options.angle.cos();
    for row in 1..=rows {
        let d = left[row].vector_from(center);
        let height = axis.dot(d);
        let radius = axis.cross(d).norm();
        for (col, &dir) in directions.iter().enumerate() {
            let p = center.translated(axis, height).translated(dir, radius);
            let edge = if col == 0 {
                left[row]
            } else if col == w - 1 {
                right[h - row]
            } else if row == h {
                arc[col]
            } else {
                p
            };
            if p.distance(edge) > eps {
                return None;
            }
            mesh.positions.push(edge);
            mesh.normals.push(
                (dir.scale(radius - major) + axis.scale(height))
                    .unit()?
                    .scale(sign),
            );
        }
    }
    let within = |mesh: &FaceMesh, tri: [usize; 3]| {
        let p = tri.map(|i| crate::sphere::rounded(mesh.positions[i], center));
        torus_within(p, axis, major, minor, options.chord, 5)
    };
    for col in 0..w - 1 {
        let dir = (directions[col] + directions[col + 1]).unit()?;
        let mut pole = |p: Point3| {
            let normal = (axis.scale(height(p)) - dir.scale(major)).unit()?;
            mesh.positions.push(p);
            mesh.normals.push(normal.scale(sign));
            Some(mesh.positions.len() - 1)
        };
        let first = pole(left[0])?;
        mesh.triangles.push([first, col, col + 1]);
        if count == 2 {
            let last = (rows - 1) * w + col;
            let end = if left[h] == left[0] { first } else { pole(left[h])? };
            mesh.triangles.push([last, end, last + 1]);
        }
        for row in 1..rows {
            let a = (row - 1) * w + col;
            let (b, c, d) = (a + w, a + w + 1, a + 1);
            // 对角线超限时，把新点放在环面上，保留单元四条公共边。
            if mesh.normals[a].dot(mesh.normals[c]) >= cos
                && [[a, b, c], [a, c, d]].iter().all(|t| within(&mesh, *t))
            {
                mesh.triangles.extend([[a, b, c], [a, c, d]]);
            } else {
                let dir = (directions[col] + directions[col + 1]).unit()?;
                let normal =
                    (mesh.normals[a] + mesh.normals[b] + mesh.normals[c] + mesh.normals[d]).unit()?;
                let mid = mesh.positions.len();
                mesh.positions
                    .push(center.translated(dir, major).translated(normal, minor * sign));
                mesh.normals.push(normal);
                mesh.triangles
                    .extend([[a, b, mid], [b, c, mid], [c, d, mid], [d, a, mid]]);
            }
        }
    }
    checked_sector(t, major, options, mesh)
}

fn checked_sector(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    major: f64,
    options: Options,
    mesh: FaceMesh,
) -> Option<FaceMesh> {
    let center = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let minor = t.minor_radius().get().abs();
    let cos = options.angle.cos();
    for tri in &mesh.triangles {
        let p = tri.map(|i| crate::sphere::rounded(mesh.positions[i], center));
        let n = (p[1] - p[0]).cross(p[2] - p[0]);
        if (0..3).any(|j| {
            let u = mesh.normals[tri[j]];
            n.dot(u) <= 0. || u.dot(mesh.normals[tri[(j + 1) % 3]]) < cos
        }) || !torus_within(p, axis, major, minor, options.chord, 5)
        {
            return None;
        }
    }
    crate::sphere::matches_trim(&mesh).then_some(mesh)
}

fn verified_torus(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    sense: Sense,
    mesh: &FaceMesh,
    options: Options,
) -> bool {
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    let cos = options.angle.cos();
    let origin = t.center().get();
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    // 对纺锤面先排除另一叶，再用带符号的主半径逐片验证。
    // 极点同时属于两叶，只能由专门的极冠网格处理。
    let major = if major < minor {
        let separate = |a: f64| mesh.positions.iter().all(|&p| {
            let v = crate::sphere::rounded(p, origin);
            ((v.cross(axis).norm() + a).hypot(v.dot(axis)) - minor).abs() > options.chord
        });
        if separate(major) {
            major
        } else if separate(-major) {
            -major
        } else {
            return false;
        }
    } else if major == minor {
        return false;
    } else {
        major
    };
    let mut visible = false;
    !mesh.coedges.is_empty()
        && mesh.deviation <= options.chord
        && mesh.triangles.iter().all(|tri| {
            let p = tri.map(|i| crate::sphere::rounded(mesh.positions[i], origin));
            let n = (p[1] - p[0]).cross(p[2] - p[0]);
            // 仅排除输出时两点完全重合的片。三点共线仍须拒绝，
            // 以免漏掉长边与两条短边不匹配的开口。
            if n.norm() == 0. {
                let [a, b, c] = tri.map(|i| crate::sphere::vertex_key(mesh.positions[i]));
                return a == b || b == c || c == a;
            }
            visible = true;
            (0..3).all(|i| {
                let a = p[i];
                let Some(u) = axis.cross(a.cross(axis)).unit() else {
                    return false;
                };
                let v = mesh.normals[tri[i]];
                n.dot(a - u.scale(major)) * sign > 0.
                    && n.dot(v) > 0.
                    && v.dot(mesh.normals[tri[(i + 1) % 3]]) >= cos
            }) && torus_within(p, axis, major, minor, options.chord, 5)
        })
        && visible
        && crate::sphere::matches_trim(mesh)
}

// 周期缝两侧独立细分，一侧的整段可能与另一侧的两个半段相邻。
// 仅在修剪边全部存在，且第三点确为环面参数中点时拆开长边。
// 不跨越开口补三角形，也不移动已有边界。
fn split_seam(t: &cadmpeg_ir::geometry::analytic::TorusSurface, mesh: &mut FaceMesh) -> Option<()> {
    use std::collections::HashMap;
    let edges = crate::sphere::unpaired(mesh)?;
    if edges.is_empty() {
        return Some(());
    }
    let key = |i: usize| crate::sphere::vertex_key(mesh.positions[i]);
    let mut next = HashMap::new();
    for (j, tri) in mesh.triangles.iter().enumerate() {
        for i in 0..3 {
            let [a, b, c] = [tri[i], tri[(i + 1) % 3], tri[(i + 2) % 3]];
            if edges.contains(&(key(a), key(b))) && next.insert(key(a), (j, a, b, c)).is_some() {
                return None;
            }
        }
    }
    let o = t.center().get();
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    let coords = |i: usize| {
        let p = mesh.positions[i].vector_from(o);
        let h = p.dot(axis);
        let r = p - axis.scale(h);
        (r, cadmpeg_ir::math::Vector3::new(r.norm() - major, h, 0.))
    };
    let mut splits = Vec::new();
    for &(j, a, b, c) in next.values() {
        let &(_, _, k, _) = next.get(&key(b))?;
        if !edges.contains(&(key(k), key(a))) {
            continue;
        }
        let (u, v) = coords(a);
        let (w, z) = coords(b);
        let Some(radial) = (u.unit()? + w.unit()?).unit() else {
            continue;
        };
        let Some(section) = (v.unit()? + z.unit()?).unit() else {
            continue;
        };
        let middle = radial.scale(major + minor * section.x) + axis.scale(minor * section.y);
        if (mesh.positions[k].vector_from(o) - middle).norm() <= 1e-9 {
            splits.push((j, a, b, c, k));
        }
    }
    if splits.len() * 3 != edges.len() {
        return None;
    }
    splits.sort_unstable();
    for (j, a, b, c, k) in splits {
        mesh.triangles[j] = [a, k, c];
        mesh.triangles.push([k, b, c]);
    }
    Some(())
}

// 周期展开从第一条边的起点向另一圈连缝。若第一条边沿管截面上行
// 或反向折回，这条缝可能穿过槽口。把起点移到顺着环向的第一条边，
// 原来的边、方向和三维采样必须全部保留。
fn move_seam(
    ir: &cadmpeg_ir::CadIr,
    index: &ModelIndex,
    face: &Face,
    mesh: &FaceMesh,
    sampling: Options,
) -> Option<FaceMesh> {
    use cadmpeg_tessellate::Tessellator;
    use std::collections::HashMap;
    let traces: HashMap<_, _> = mesh.coedges.iter().map(|e| (&e.coedge, e)).collect();
    let cylinder = matches!(
        &index.surfaces(face.surface.as_str(), StandardIndex)?.geometry,
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(_))
    );
    for id in face.loops.stated() {
        let lp = index.loops(id.as_str(), StandardIndex)?;
        let LoopBoundary::Ring(ring) = &lp.boundary else {
            continue;
        };
        if ring.coedges().len() < 2 {
            continue;
        }
        let mut spans = Vec::new();
        for edge in ring.coedges() {
            let uv = &traces.get(edge)?.uv;
            spans.push(uv.last()?[0] - uv.first()?[0]);
        }
        let angle = spans.iter().sum::<f64>();
        let start = if cylinder {
            // 长孔的接缝从折返点出发时可能覆盖两次同一段壁面。
            // 只处理绕轴一周的环，排除往复多周的螺旋槽。
            let tau = std::f64::consts::TAU;
            if (angle.abs() - tau).abs() > 1e-8 || spans.iter().map(|s| s.abs()).sum::<f64>() > 2. * tau {
                continue;
            }
            // 优先选择两侧同向前进的接点，轴向折返槽选取槽底。
            let start = (1..spans.len())
                .find(|&i| spans[i - 1] * angle > 1e-10 && spans[i] * angle > 1e-10)
                .or_else(|| (1..spans.len()).find(|&i| spans[i - 1].abs() < 1e-10 && spans[i].abs() < 1e-10));
            let Some(start) = start else { continue };
            start
        } else {
            if angle.abs() < std::f64::consts::PI || spans[0] * angle > 0. {
                continue;
            }
            spans.iter().position(|d| *d * angle > 0.)?
        };
        let mut edges = ring.coedges().to_vec();
        edges.rotate_left(start);
        let mut part = ir.clone();
        let target = part.geometry.loops.iter_mut().find(|l| l.id == *id)?;
        target.boundary = LoopBoundary::Ring(
            cadmpeg_ir::topology::LoopRing::new(edges, ring.vertex_uses().to_vec()).ok()?,
        );
        let mut builder = Tessellator::new(
            &part,
            Options {
                max_vertices: 0,
                ..sampling
            },
        );
        let _ = builder.face(&face.id);
        builder.set_options(Options {
            chord: sampling.chord * 0.75,
            ..sampling
        });
        let alt = builder.face(&face.id).ok()?;
        if alt.coedges.len() == traces.len()
            && alt.coedges.iter().all(|e| {
                traces
                    .get(&e.coedge)
                    .is_some_and(|old| old.points == e.points)
            })
        {
            return Some(alt);
        }
    }
    None
}

// 内叶截面的三角形即使边中点和重心达标，片内仍可能超差。
// 保留整圈共边，在相同展开方向内重分，只有整片界和边界都验证后才替换。
fn refine_inner(
    t: &cadmpeg_ir::geometry::analytic::TorusSurface,
    face: &Face,
    mesh: &mut FaceMesh,
    builder: &mut cadmpeg_tessellate::Tessellator<'_>,
    options: Options,
) {
    let axis = *t.frame().axis().as_raw();
    let major = t.major_radius().get();
    let minor = t.minor_radius().get().abs();
    if major >= minor || mesh.refinement_exhausted || mesh.coedges.is_empty()
        || !mesh.positions.iter().all(|&p| {
            let v = crate::sphere::rounded(p, t.center().get());
            ((v.cross(axis).norm() + major).hypot(v.dot(axis)) - minor).abs() <= options.chord
        })
        || verified_torus(t, face.sense, mesh, options)
    {
        return;
    }
    if mesh.coedges.len() == 2 && face.loops.stated().count() == 2 {
        // 两条整纬圈之间的内叶沿负半径展开，实际径向与参数径向相反。
        // 周期缝两侧独立细分时可能留下悬点，改用首尾共顶点的环带。
        let sense = if face.sense == Sense::Forward { Sense::Reversed } else { Sense::Forward };
        if !verified_torus(t, sense, mesh, options)
            && let Some(band) = torus_band(t, face.sense, 2, mesh, options)
        {
            *mesh = band;
        }
        return;
    }
    let saved = builder.options();
    builder.set_options(Options { chord: saved.chord * 0.75, ..saved });
    let next = builder.face(&face.id);
    builder.set_options(saved);
    if let Ok(mut m) = next && m.coedges == mesh.coedges
        && verified_torus(t, face.sense, &m, options)
    {
        m.refinement_exhausted = false;
        *mesh = m;
    }
}

// 裁剪边已固定时，跨窄缺口的长边可能无法继续二分。沿用共享边，
// 以三角形重心弦高相对边弦高的 4/3 比例收紧面内采样，并对最终
// 网格独立检查。
pub(super) fn refine_torus(
    ir: &cadmpeg_ir::CadIr,
    index: &ModelIndex,
    face: &Face,
    mesh: &mut FaceMesh,
    builder: &mut cadmpeg_tessellate::Tessellator<'_>,
    options: Options,
) {
    if mesh.deviation > options.chord || mesh.coedges.is_empty() {
        return;
    }
    let Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Torus(t))) = index
        .surfaces(face.surface.as_str(), StandardIndex)
        .map(|s| &s.geometry)
    else {
        return;
    };
    if t.major_radius().get() <= t.minor_radius().get().abs() {
        if mesh.refinement_exhausted && verified_torus(t, face.sense, mesh, options) {
            mesh.refinement_exhausted = false;
            return;
        }
        if face.loops.stated().count() == 2
            && let Some(cap) = spindle_cap(t, mesh, options)
        {
            *mesh = cap;
        } else {
            refine_inner(t, face, mesh, builder, options);
        }
        return;
    }
    if !mesh.refinement_exhausted {
        if face.loops.stated().count() != 2 || crate::sphere::matches_trim(mesh) {
            return;
        }
    } else if verified_torus(t, face.sense, mesh, options) {
        mesh.refinement_exhausted = false;
        return;
    }
    let saved = builder.options();
    // 窄三角形提前停止与分裂顺序有关，收紧面内弦高并不保证
    // 剩余长边更短。再试原值与收紧值的中点，仍逐片验证全部限值。
    for scale in [0.75, 0.875] {
        builder.set_options(Options {
            chord: saved.chord * scale,
            ..saved
        });
        let retry = builder.face(&face.id);
        builder.set_options(saved);
        if let Ok(mut refined) = retry
            && refined.coedges == mesh.coedges
            && split_seam(t, &mut refined).is_some()
            && verified_torus(t, face.sense, &refined, options)
        {
            refined.refinement_exhausted = false;
            *mesh = refined;
            return;
        }
    }
    if face.loops.stated().count() == 2 && !crate::sphere::matches_trim(mesh)
        && let Some(mut alt) = move_seam(ir, index, face, mesh, saved)
        && verified_torus(t, face.sense, &alt, options)
    {
        alt.refinement_exhausted = false;
        *mesh = alt;
    }
}

pub(super) fn repair(
    ir: &cadmpeg_ir::CadIr,
    index: &ModelIndex,
    face: &Face,
    original: Option<&FaceMesh>,
    options: Options,
) -> Option<FaceMesh> {
    use cadmpeg_tessellate::Tessellator;
    let surface = &index
        .surfaces(face.surface.as_str(), StandardIndex)?
        .geometry;
    if matches!(
        surface,
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Plane(_))
    ) {
        if let Some(old) = original
            && let Some(m) = touching_hole(index, face, old, options)
        {
            return Some(m);
        }
        if original.is_some_and(area_matches) {
            return None;
        }
        for fine in finer_planes(options) {
            if let Ok(mesh) = Tessellator::new(ir, crate::tolerance::sampling(ir, fine)).face(&face.id)
                && area_matches(&mesh)
            {
                return Some(mesh);
            }
        }
        return None;
    }
    if let Some(old) = original.filter(|m| m.deviation > options.chord)
        && let Some(mesh) = crate::trimmed::orthogonal(index, face, old, options)
    {
        return Some(mesh);
    }
    if let Some(old) = original.filter(|m| m.deviation <= options.chord) {
        if let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Torus(t)) = surface
            && face.loops.stated().count() == 1
            && let Some(mesh) = polar_sector(t, face.sense, old, options)
        {
            return Some(mesh);
        }
        match surface {
            SurfaceGeometry::Procedural { cache: Some(SolvedSurfaceGeometry::Nurbs(s)), construction }
                if face.loops.stated().count() == 1 =>
            {
                let def = index.procedural_surfaces(construction.as_str(), StandardIndex);
                return crate::trimmed::repair_strip(s, def.map(|d| d.definition()), face.sense, old, options);
            }
            SurfaceGeometry::Solved(SolvedSurfaceGeometry::Torus(t))
                if old.coedges.len() >= 2 && !face.loops.boundary()?.is_empty()
                    && (old.refinement_exhausted || old.triangles.iter().any(|tri| {
                        let [a, b, c] = tri.map(|i| crate::sphere::rounded(old.positions[i], t.center().get()));
                        (b - a).cross(c - a).dot(old.normals[tri[0]]) < 0.
                    })) =>
            {
                if let Some(band) = torus_band(t, face.sense, face.loops.boundary()?.len(), old, options) {
                    return Some(band);
                }
            }
            SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s))
                if face.loops.boundary()?.len() == 1 =>
            {
                // 单环球面在极点或周期缝两侧也可能细分不一致。
                // 弦高和朝向都合格时，仍需确认内部边已全部配对。
                if !old.refinement_exhausted && crate::sphere::matches_trim(old)
                    && old.triangles.iter().all(|t| {
                        let [a,b,c] = t.map(|i| crate::sphere::rounded(old.positions[i],s.center().get()));
                        (b-a).cross(c-a).dot(old.normals[t[0]]) >= 0.
                    })
                {
                    return None;
                }
                return spherical_cap(s, face.sense, old, crate::tolerance::sampling(ir, options))
                    .or_else(|| crate::sphere::perforated(s, face.sense, old, options));
            }
            SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s))
                if face.loops.boundary()?.len() > 1
                    && (old.refinement_exhausted || !crate::sphere::matches_trim(old)) =>
            {
                return crate::sphere::perforated(s, face.sense, old, options);
            }
            SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(c))
                if old.coedges.len() > 2 && (old.refinement_exhausted
                    || (face.loops.stated().count() == 2 && !crate::sphere::matches_trim(old))) =>
            {
                if verified_cylinder(c, face.sense, old, options) {
                    return Some(FaceMesh {
                        refinement_exhausted: false,
                        ..old.clone()
                    });
                }
                // 双环展开缝也可能斜穿槽口。保留原有向裁剪段重新连接，
                // 即使面内细分没有耗尽，也必须核对完整边界。
                let rings = face.loops.stated().count();
                if (1..=2).contains(&rings) {
                    let mut mesh = FaceMesh {
                        positions: Vec::new(), normals: Vec::new(), triangles: Vec::new(),
                        coedges: old.coedges.clone(), deviation: old.deviation, refinement_exhausted: true,
                    };
                    if crate::rims::trimmed_band(surface, face.sense, rings, &mut mesh, options).is_some()
                        && verified_cylinder(c, face.sense, &mesh, options)
                    {
                        return Some(mesh);
                    }
                }
                if rings == 2 {
                    if let Some(mesh) = close_slot(c, face.sense, old, options) {
                        return Some(mesh);
                    }
                    if let Some(mut alt) = move_seam(ir, index, face, old, crate::tolerance::sampling(ir, options))
                        && verified_cylinder(c, face.sense, &alt, options)
                    {
                        alt.refinement_exhausted = false;
                        return Some(alt);
                    }
                }
                return old.refinement_exhausted
                    .then(|| perforated_cylinder(index, face, c, options, Some(old)))
                    .flatten();
            }
            _ => {}
        }
    }
    if face.loops.boundary()?.len() < 2 {
        return None;
    }
    if let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(c)) = surface {
        if original.is_none_or(|m| {
            m.refinement_exhausted
                && m.deviation <= options.chord
                && face.loops.stated().count() > 2
        }) {
            return perforated_cylinder(index, face, c, options, original);
        }
        return None;
    }
    if let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Torus(t)) = surface
        && face.loops.boundary()?.len() == 3
        && let Some(old) = original
        && let Some(m) = spindle(t, old, options)
    {
        return Some(m);
    }
    let torus = match surface {
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Torus(t))
            if t.major_radius().get() < t.minor_radius().get().abs()
                && original.is_some_and(|m| m.refinement_exhausted) =>
        {
            Some(t)
        }
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(_)) if original.is_none() => None,
        _ => return None,
    };
    // 自交环面多环裁剪有时选中了跨两极的补域。另一侧必须细分收敛，
    // 且网格的所有点都在内叶，不能仅根据三角形数量或包围盒选面。
    let mut alternate = ir.clone();
    let slot = alternate.geometry.faces.iter().position(|f| f.id == face.id)?;
    let f = &mut alternate.geometry.faces[slot];
    f.sense = if f.sense == Sense::Forward {
        Sense::Reversed
    } else {
        Sense::Forward
    };
    let sampling = crate::tolerance::sampling(ir, options);
    let mut trial = Tessellator::new(&alternate, sampling);
    if torus.is_some() {
        // 反向展开用的是独立缓存，也必须沿用原面与邻面的共边精度。
        let model = ModelIndex::new_model_only(&alternate);
        crate::tolerance::sample_trim(&alternate, &model, &mut trial, options);
    }
    let mut mesh = match trial.face(&face.id) {
        Ok(mesh) => mesh,
        Err(_) => {
            let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s)) = surface else {
                return None;
            };
            // 往返接触弧与孔口在两种展开方向下都可能无法组成平面域。
            // 分环提取原始三维边，所有环必须成功，再一起约束球面网格。
            let probe = Options { max_vertices: 0, ..sampling };
            alternate.geometry.faces[slot].sense = face.sense;
            let mut rings = face.loops.stated().map(|id| {
                alternate.geometry.faces[slot].loops =
                    cadmpeg_ir::topology::FaceLoops::unspecified(vec![id.clone()]);
                let m = Tessellator::new(&alternate, probe).face(&face.id).ok()?;
                (m.deviation <= options.chord).then_some(m)
            });
            let mut boundary = rings.next()??;
            for ring in rings {
                boundary.coedges.extend(ring?.coedges);
            }
            return crate::sphere::perforated(s, face.sense, &boundary, options);
        }
    };
    if mesh.deviation > options.chord {
        return None;
    }
    // 球面在经度缝处可能仅反向展开时才能连通内外环。沿用其原始三维
    // 边界，重新按原面的朝向求解。补域的内部细分耗尽不影响共享边，
    // 新网格仍需独立通过边界配对和面内精度校验。
    if let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s)) = surface
        && let Some(m) = crate::sphere::perforated(s, face.sense, &mesh, options)
    {
        return Some(m);
    }
    if mesh.refinement_exhausted || mesh.triangles.is_empty() {
        return None;
    }
    if let Some(t) = torus {
        let axis = *t.frame().axis().as_raw();
        let inner = |p: &Point3| {
            let d = p.vector_from(t.center().get());
            ((axis.cross(d).norm() + t.major_radius().get()).hypot(axis.dot(d))
                - t.minor_radius().get().abs())
            .abs()
                <= options.chord
        };
        if !mesh.positions.iter().all(inner) || original?.positions.iter().all(inner) {
            return None;
        }
        refine_inner(t, face, &mut mesh, &mut trial, options);
    }
    (!mesh.triangles.is_empty()).then_some(mesh)
}

// 自交环面的内叶由两极和绕轴的弧面组成。若侧孔是唯一非退化环，
// 生成的网格却不包含任何一个极点，说明网格器把孔口当成了保留区。
fn spindle(
    torus: &cadmpeg_ir::geometry::analytic::TorusSurface,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    use cadmpeg_ir::math::Vector3;
    use std::collections::{HashSet, VecDeque};
    let origin = torus.center().get();
    let axis = *torus.frame().axis().as_raw();
    let major = torus.major_radius().get();
    let minor = torus.minor_radius().get().abs();
    let h2 = minor * minor - major * major;
    if h2 <= 0. || old.coedges.len() != 3 || old.deviation > options.chord {
        return None;
    }
    let mut tips = [None; 2];
    let mut rim = None;
    for e in &old.coedges {
        let p = *e.points.first()?;
        if p.distance(*e.points.last()?) > EPS {
            return None;
        }
        if e.points.iter().all(|q| p.distance(*q) <= EPS) {
            let v = p.vector_from(origin);
            let z = axis.dot(v);
            if axis.cross(v).norm() > EPS || (z.abs() - h2.sqrt()).abs() > EPS {
                return None;
            }
            tips[usize::from(z > 0.)] = Some(p);
        } else if rim.replace(e).is_some() {
            return None;
        }
    }
    let [Some(south), Some(north)] = tips else {
        return None;
    };
    if old.triangles.iter().flatten().any(|&i| {
        let v = old.positions[i].vector_from(origin);
        axis.cross(v).norm() <= EPS
    }) {
        return None;
    }
    let mut positions = rim?.points.clone();
    positions.pop()?;
    let count = positions.len();
    if count < 3 {
        return None;
    }
    // 侧孔与保留区域使用同一条有向边，两侧三角形的径向朝向相反。
    let i = old.triangles.first()?[0];
    let inward = old.normals[i].dot(old.positions[i].vector_from(origin)) > 0.;
    let queue: VecDeque<_> = (0..count)
        .map(|i| {
            let j = (i + 1) % count;
            if inward { (j, i) } else { (i, j) }
        })
        .collect();
    let edges: HashSet<_> = queue.iter().copied().collect();
    positions.extend([north, south]);
    let mut dirs: Vec<_> = positions
        .iter()
        .map(|p| p.vector_from(origin).unit())
        .collect::<Option<_>>()?;
    let pole = queue
        .iter()
        .map(|&(i, j)| dirs[i].cross(dirs[j]))
        .reduce(|a, b| a + b)?
        .unit()?;
    // 沿球心射线解内叶方程 (rho + R)^2 + z^2 = r^2。
    let project = |d: Vector3| {
        let k = major * axis.cross(d).norm();
        origin.translated(d, (h2 + k * k).sqrt() - k)
    };
    dirs.push(pole);
    positions.push(project(pole));
    let normal = |v: Vector3| {
        let u = v - axis.scale(v.dot(axis));
        if u.norm() < EPS {
            v.unit()
        } else {
            (v + u.unit()?.scale(major)).unit()
        }
    };
    let distance = |v: Vector3| (axis.cross(v).norm() + major).hypot(v.dot(axis));
    // 内叶方程左侧开根号是凸函数，最大值在顶点。
    // 对任一单位方向 n，n·p + R |轴×n| 是其线性下界。
    let support = |n: Vector3, p: Vector3| n.dot(p) + major * axis.cross(n).norm();
    let cos = options.angle.cos();
    while positions.len() <= options.max_vertices {
        let xyz: Vec<_> = positions
            .iter()
            .map(|&p| crate::sphere::rounded(p, origin))
            .collect();
        if xyz
            .iter()
            .any(|&v| (distance(v) - minor).abs() > options.chord)
        {
            return None;
        }
        let mut normals: Vec<_> = positions
            .iter()
            .map(|p| normal(p.vector_from(origin)))
            .collect::<Option<_>>()?;
        let mut triangles = crate::sphere::triangulate(&dirs, 1, queue.clone(), edges.clone())?;
        let mut split = HashSet::new();
        let mut added = Vec::new();
        for &[a, b, c] in &triangles {
            let mut ready = true;
            for (i, j) in [(a, b), (b, c), (c, a)] {
                let n = (normals[i] + normals[j]).unit()?;
                if normals[i].dot(normals[j]) < cos
                    || support(n, xyz[i]).min(support(n, xyz[j])) < minor - options.chord
                {
                    if edges.contains(&(i, j)) || edges.contains(&(j, i)) {
                        return None;
                    }
                    if split.insert((i.min(j), i.max(j))) {
                        added.push((xyz[i] + xyz[j]).unit()?);
                    }
                    ready = false;
                }
            }
            if !ready {
                continue;
            }
            let (p, q, v) = (xyz[a], xyz[b], xyz[c]);
            let n = (q - p).cross(v - p).unit()?;
            if n.dot(p) <= 0. || [a, b, c].iter().any(|&i| n.dot(normals[i]) <= 0.) {
                return None;
            }
            let mid = (normals[a] + normals[b] + normals[c]).unit()?;
            if ![n, mid, normals[a], normals[b], normals[c]]
                .iter()
                .any(|&d| {
                    [p, q, v]
                        .iter()
                        .all(|&x| support(d, x) >= minor - options.chord)
                })
            {
                added.push((p + q + v).unit()?);
            }
        }
        if added.is_empty() {
            if inward {
                for n in &mut normals {
                    *n = n.scale(-1.);
                }
                for t in &mut triangles {
                    t.swap(0, 1);
                }
            }
            let m = FaceMesh {
                positions,
                normals,
                triangles,
                coedges: old.coedges.clone(),
                deviation: old.deviation,
                refinement_exhausted: false,
            };
            return crate::sphere::matches_trim(&m).then_some(m);
        }
        positions.extend(added.iter().copied().map(project));
        dirs.extend(added);
    }
    None
}

// 圆柱的每一条母线都可能穿孔。沿圆周分段，在相邻角度之间按奇偶规则
// 连接有材料的高度区间。两条整圆之外，孔口须沿有向共边独立闭合。
pub(super) fn perforated_cylinder(
    index: &ModelIndex,
    face: &Face,
    c: &cadmpeg_ir::geometry::analytic::CylinderSurface,
    options: Options,
    original: Option<&FaceMesh>,
) -> Option<FaceMesh> {
    use cadmpeg_ir::eval::model_curve_point_by_id;
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry};
    use cadmpeg_ir::topology::EdgeCarrier;
    use std::f64::consts::{PI, TAU};
    let origin = c.origin().get();
    let axis = *c.frame().axis().as_raw();
    let x = *c.frame().reference().as_raw();
    let y = axis.cross(x);
    let radius = c.radius().get();
    let mut levels = Vec::new();
    let mut multiple = false;
    let mut segments = Vec::new();
    let mut cuts = Vec::new();
    let count = (TAU
        / options
            .angle
            .min(2. * (1. - options.chord.min(radius) / radius).acos()))
    .ceil() as usize;
    if count > options.max_vertices / 4 {
        return None;
    }
    cuts.extend((0..=count).map(|k| TAU * k as f64 / count as f64));
    if let Some(old) = original {
        for trace in &old.coedges {
            let project = |p: Point3| {
                let d = p.vector_from(origin);
                if (axis.cross(d).norm() - radius).abs() > options.chord {
                    return None;
                }
                Some([d.dot(y).atan2(d.dot(x)).rem_euclid(TAU), d.dot(axis)])
            };
            for edge in trace.points.windows(2) {
                let [u, h] = project(edge[0])?;
                let [v, k] = project(edge[1])?;
                cuts.extend([u, v]);
                if cuts.len() > 16384 {
                    return None;
                }
                let delta = (v - u + PI).rem_euclid(TAU) - PI;
                if delta.abs() > 1e-12 {
                    segments.push((u, h, delta, k - h));
                }
            }
        }
    } else {
        'rings: for id in face.loops.boundary()? {
            let LoopBoundary::Ring(ring) = &index.loops(id.as_str(), StandardIndex)?.boundary
            else {
                return None;
            };
            multiple |= ring.coedges().len() > 1;
            let mut samples = Vec::new();
            let mut first = None;
            let mut last = None;
            for cid in ring.coedges() {
                let coedge = index.coedges(cid.as_str(), StandardIndex)?;
                let edge = index.edges(coedge.edge.as_str(), StandardIndex)?;
                let EdgeCarrier::Bounded(id, range) = &edge.carrier else {
                    return None;
                };
                let [mut a, mut b]: [f64; 2] = (*range).into();
                let curve = &index.curves(id.as_str(), StandardIndex)?.geometry;
                if ring.coedges().len() == 1
                    && let CurveGeometry::Solved(SolvedCurveGeometry::Circle(circle)) = curve
                    && (b - a - TAU).abs() < EPS
                    && (circle.radius().get() - radius).abs() < EPS
                    && axis.cross(*circle.frame().axis().as_raw()).norm() < EPS
                {
                    let delta = circle.center().get().vector_from(origin);
                    if axis.cross(delta).norm() > EPS {
                        return None;
                    }
                    levels.push(axis.dot(delta));
                    continue 'rings;
                }
                if ring.coedges().len() > 1 && coedge.use_curve.is_some() {
                    return None;
                }
                if ring.coedges().len() > 1 && coedge.sense == Sense::Reversed {
                    std::mem::swap(&mut a, &mut b);
                }
                let point = |t| Some(model_curve_point_by_id(Standard, index, id, t).ok()?.get());
                let mut prev = point(a)?;
                if last.is_some_and(|p: Point3| p.distance(prev) > options.chord) {
                    return None;
                }
                first.get_or_insert(prev);
                let mut stack = Vec::new();
                for k in 0..16 {
                    let mut left = a + (b - a) * k as f64 / 16.;
                    let end = if k == 15 {
                        b
                    } else {
                        a + (b - a) * (k + 1) as f64 / 16.
                    };
                    stack.push((end, point(end)?));
                    while let Some((right, p)) = stack.pop() {
                        let mid = (left + right) * 0.5;
                        let m = point(mid)?;
                        if (prev.vector_from(m) + p.vector_from(m)).norm() > options.chord {
                            if stack.len() > 16 {
                                return None;
                            }
                            stack.extend([(right, p), (mid, m)]);
                            continue;
                        }
                        let d = prev.vector_from(origin);
                        if (d.cross(axis).norm() - radius).abs() > options.chord {
                            return None;
                        }
                        let u = d.dot(y).atan2(d.dot(x)).rem_euclid(TAU);
                        cuts.push(u);
                        samples.push([u, axis.dot(d)]);
                        if cuts.len() > 8192 {
                            return None;
                        }
                        left = right;
                        prev = p;
                    }
                }
                last = Some(prev);
            }
            if last?.distance(first?) > options.chord {
                return None;
            }
            samples.push(samples[0]);
            let mut turn = 0.;
            for pair in samples.windows(2) {
                let [u, h] = pair[0];
                let delta = (pair[1][0] - u + PI).rem_euclid(TAU) - PI;
                turn += delta;
                if delta.abs() > 1e-12 {
                    segments.push((u, h, delta, pair[1][1] - h));
                }
            }
            if turn.abs() > EPS {
                return None;
            }
        }
    }
    let (lo, hi) = match levels.as_slice() {
        [a, b] => (a.min(*b), a.max(*b)),
        [] if original.is_some() => (f64::NEG_INFINITY, f64::INFINITY),
        _ => return None,
    };
    if segments.is_empty() {
        return None;
    }
    cuts.sort_by(f64::total_cmp);
    // 多段孔口的不同共边会在几乎相同的角度取样，导出 f32 后两列可能重合。
    let step = if multiple { (f32::EPSILON as f64).min(options.chord / radius) } else { 1e-10 };
    cuts.dedup_by(|a, b| (*a - *b).abs() < step);
    let mut mesh = FaceMesh {
        positions: Vec::new(),
        normals: Vec::new(),
        triangles: Vec::new(),
        coedges: Vec::new(),
        deviation: 0.,
        refinement_exhausted: false,
    };
    for pair in cuts.windows(2) {
        let (left, right) = (pair[0], pair[1]);
        let mid = (left + right) * 0.5;
        let mut hits = if original.is_some() {
            Vec::new()
        } else {
            vec![[lo, lo], [hi, hi]]
        };
        for &(u, h, du, dh) in &segments {
            let t = ((mid - u + PI).rem_euclid(TAU) - PI) / du;
            if !(0.0..1.0).contains(&t) {
                continue;
            }
            let value = |s: f64| h + dh * (t + (s - mid) / du).clamp(0., 1.);
            let ends = [value(left), value(right)];
            if ends.iter().any(|h| *h <= lo || *h >= hi) {
                return None;
            }
            hits.push(ends);
        }
        if hits.len() % 2 != 0 {
            return None;
        }
        hits.sort_by(|a, b| (a[0] + a[1]).total_cmp(&(b[0] + b[1])));
        if hits
            .windows(2)
            .any(|w| w[0][0] > w[1][0] + EPS || w[0][1] > w[1][1] + EPS)
        {
            return None;
        }
        for bounds in hits.chunks_exact(2) {
            let base = mesh.positions.len();
            if base + 4 > options.max_vertices {
                return None;
            }
            for (k, &u) in pair.iter().enumerate() {
                let n = x.scale(u.cos()) + y.scale(u.sin());
                for span in bounds {
                    let d = n.scale(radius) + axis.scale(span[k]);
                    mesh.positions.push(Point3::new(
                        origin.x + d.x,
                        origin.y + d.y,
                        origin.z + d.z,
                    ));
                    mesh.normals.push(if face.sense == Sense::Forward {
                        n
                    } else {
                        n.scale(-1.)
                    });
                }
            }
            for mut t in [[base, base + 2, base + 1], [base + 1, base + 2, base + 3]] {
                if face.sense == Sense::Reversed {
                    t.swap(1, 2);
                }
                mesh.triangles.push(t);
            }
        }
    }
    if multiple && !cylinder_triangles(c, face.sense, &mesh, options) {
        return None;
    }
    Some(mesh)
}

// 螺纹端面有时把内孔整圆接在外轮廓的同一顶点上。只有外缘
// 单调绕轴一整圈、内圆反向且没有其它孔，才按半径逐段连接两圈。
fn touching_hole(
    index: &ModelIndex,
    face: &Face,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    use cadmpeg_ir::geometry::{CurveGeometry, SolvedCurveGeometry};
    use cadmpeg_ir::topology::EdgeCarrier;
    use std::f64::consts::TAU;
    if face.loops.boundary()?.len() != 1 || old.coedges.len() < 3 {
        return None;
    }
    for trace in &old.coedges {
        let e = index.coedges(trace.coedge.as_str(), StandardIndex)?;
        let edge = index.edges(e.edge.as_str(), StandardIndex)?;
        if !edge.ends.as_ref().is_some_and(|p| p.start == p.end) {
            continue;
        }
        let EdgeCarrier::Bounded(curve, t) = &edge.carrier else {
            continue;
        };
        let [a, b]: [f64; 2] = (*t).into();
        if (b - a - TAU).abs() > EPS {
            continue;
        }
        let CurveGeometry::Solved(SolvedCurveGeometry::Circle(circle)) =
            &index.curves(curve.as_str(), StandardIndex)?.geometry
        else {
            continue;
        };
        let center = circle.center().get();
        let radius = circle.radius().get();
        let axis = *circle.frame().axis().as_raw();
        let normal = *old.normals.first()?;
        let mut mesh = FaceMesh {
            positions: Vec::new(),
            normals: Vec::new(),
            triangles: Vec::new(),
            coedges: Vec::new(),
            deviation: old.deviation,
            refinement_exhausted: old.refinement_exhausted,
        };
        let mut turn = 0.;
        for outer in &old.coedges {
            if outer.coedge == trace.coedge {
                continue;
            }
            for pair in outer.points.windows(2) {
                let mut rays = Vec::new();
                let base = mesh.positions.len();
                for &point in pair {
                    let d = point.vector_from(center);
                    if d.norm() < radius - options.chord || d.dot(axis).abs() > options.chord {
                        return None;
                    }
                    let ray = d.unit()?;
                    rays.push(ray);
                    let p = ray.scale(radius);
                    mesh.positions.extend([
                        point,
                        Point3::new(center.x + p.x, center.y + p.y, center.z + p.z),
                    ]);
                    mesh.normals.extend([normal; 2]);
                }
                let angle = normal
                    .dot(rays[0].cross(rays[1]))
                    .atan2(rays[0].dot(rays[1]));
                if angle < -EPS || radius * (1. - (angle * 0.5).cos()) > options.chord {
                    return None;
                }
                turn += angle;
                mesh.triangles
                    .extend([[base, base + 2, base + 1], [base + 1, base + 2, base + 3]]);
            }
        }
        if (turn - TAU).abs() < EPS && mesh.positions.len() <= options.max_vertices {
            return Some(mesh);
        }
    }
    None
}

// 参数条带独立采样会在圆角与平面交界处留下透光缝。先找出平面真正使用的拓扑边。
pub(super) fn planar_edges(
    ir: &cadmpeg_ir::CadIr,
    index: &ModelIndex,
) -> std::collections::HashSet<cadmpeg_ir::ids::EdgeId> {
    let mut edges = std::collections::HashSet::new();
    for face in &ir.geometry.faces {
        let Some(surface) = index.surfaces(face.surface.as_str(), StandardIndex) else { continue };
        if !matches!(surface.geometry, SurfaceGeometry::Solved(SolvedSurfaceGeometry::Plane(_))) {
            continue;
        }
        for id in face.loops.stated() {
            let Some(boundary) = index.loops(id.as_str(), StandardIndex) else { continue };
            if let LoopBoundary::Ring(ring) = &boundary.boundary {
                for cid in ring.coedges() {
                    if let Some(coedge) = index.coedges(cid.as_str(), StandardIndex) {
                        edges.insert(coedge.edge.clone());
                    }
                }
            }
        }
    }
    edges
}

// 对开口的非周期圆角使用同一个三角化器的共边缓存。独立条带作为裁剪域校验，
// 避免把跨周期缝、边界不闭合或未收敛的普通三角化结果引回模型。
pub(super) fn shared_rim(
    index: &ModelIndex,
    face: &Face,
    planar: &std::collections::HashSet<cadmpeg_ir::ids::EdgeId>,
    strip: &FaceMesh,
    builder: &mut cadmpeg_tessellate::Tessellator,
) -> Option<FaceMesh> {
    use cadmpeg_ir::geometry::procedural_surfaces::ProceduralSurfaceDefinition as Definition;
    let SurfaceGeometry::Procedural { construction, cache: Some(SolvedSurfaceGeometry::Nurbs(s)), .. } =
        &index.surfaces(face.surface.as_str(), StandardIndex)?.geometry else { return None };
    let definition = index.procedural_surfaces(construction.as_str(), StandardIndex)?.definition();
    // 精确曲面和扫掠面继续使用原有条带，避免在长曲面上沿整条路径加密。
    if !matches!(definition, Definition::Blend(_) | Definition::Unknown { .. })
        || s.u_periodic() || s.v_periodic() {
        return None;
    }
    let id = face.loops.stated().next()?;
    let LoopBoundary::Ring(ring) = &index.loops(id.as_str(), StandardIndex)?.boundary else { return None };
    if !ring.coedges().iter().any(|cid| index.coedges(cid.as_str(), StandardIndex)
        .is_some_and(|c| planar.contains(&c.edge))) {
        return None;
    }
    // 对贴近平面的窄圆角加密弦高，防止单一粗弦代替整段边界。
    let options = builder.options();
    builder.set_options(Options { chord: options.chord * 0.25, angle: options.angle * 0.5, ..options });
    let built = builder.face(&face.id);
    builder.set_options(options);
    let mesh = built.ok()?;
    if mesh.refinement_exhausted || mesh.deviation > builder.options().chord
        || mesh.coedges.len() != ring.coedges().len() {
        return None;
    }
    let area = |m: &FaceMesh| m.triangles.iter().map(|t| {
        let [a,b,c] = t.map(|k| m.positions[k]);
        b.vector_from(a).cross(c.vector_from(a)).norm()
    }).sum::<f64>();
    // 贴近平面的细分网格可能只在狭长的短端翻面，面积比不足以检出。
    if mesh.triangles.iter().any(|tri| {
        let [a, b, c] = tri.map(|i| crate::sphere::rounded(mesh.positions[i], Point3::new(0., 0., 0.)));
        let [x, y, z] = tri.map(|i| mesh.normals[i]);
        (b - a).cross(c - a).dot(x + y + z) <= 0.
    }) {
        return None;
    }
    ((area(&mesh) / area(strip) - 1.).abs() <= 0.01).then_some(mesh)
}

// 球极附近经度急变，参数域细分可能在共享弧旁反复生成退化三角形。
// 在球面上从原边界向面内一点收拢，要求各扇区同向、恰好环绕一周。
fn spherical_cap(
    sphere: &cadmpeg_ir::geometry::analytic::SphereSurface,
    sense: Sense,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    let origin = sphere.center().get();
    let radius = sphere.radius().get();
    let mut ring = Vec::new();
    for (i, edge) in old.coedges.iter().enumerate() {
        let next = &old.coedges[(i + 1) % old.coedges.len()];
        if edge.points.len() < 2 || edge.points.last()?.distance(*next.points.first()?) > EPS {
            return None;
        }
        ring.extend_from_slice(&edge.points[..edge.points.len() - 1]);
    }
    let count = ring.len();
    if radius <= EPS || count < 3 {
        return None;
    }
    let sign = if sense == Sense::Forward { 1. } else { -1. };
    // 原始边界可能略偏离球面。保留这些点，先从弦高预算扣除其最大径向偏差。
    let mut offset = 0f64;
    let mut radial = Vec::with_capacity(count);
    for p in &ring {
        let v = p.vector_from(origin);
        offset = offset.max((v.norm() - radius).abs());
        radial.push(v.unit()?);
    }
    if offset >= options.chord {
        return None;
    }
    // 有向面积向量在边界恰好是大圆时也能区分两个半球。
    let pole = (0..count)
        .map(|i| radial[i].cross(radial[(i + 1) % count]))
        .reduce(|a, b| a + b)?
        .unit()?
        .scale(sign);
    let mut total = 0.;
    let mut edge_dot = 1f64;
    let mut span = 0f64;
    let mut rays = Vec::with_capacity(count);
    for i in 0..count {
        let (a, b) = (radial[i], radial[(i + 1) % count]);
        let z = a.dot(pole);
        let turn = a.cross(b).dot(pole) * sign;
        if z < -EPS || turn <= 0. {
            return None;
        }
        total += turn.atan2(a.dot(b) - z * b.dot(pole));
        edge_dot = edge_dot.min(a.dot(b));
        let tangent = a + pole.scale(-z);
        let theta = tangent.norm().atan2(z);
        span = span.max(theta);
        rays.push((tangent.unit()?, theta));
    }
    if (total - std::f64::consts::TAU).abs() > EPS {
        return None;
    }
    // 球面三角形内的重心组合满足 1-|p|² ≤ max(|a-b|²)/3。
    let min_dot = options
        .angle
        .cos()
        .max(1. - 1.5 * (1. - (1. - ((options.chord - offset) / radius).min(1.)).powi(2)));
    if edge_dot <= min_dot {
        return None;
    }
    // 向内收拢时同圈的弧距只会减小。对角线从较近的外点连向较远射线
    // 的内点，其方向点积至少为 edge_dot * cos(最大径向步长)。
    let rows = (span / (min_dot / edge_dot).acos()).ceil() as usize;
    if rows.checked_mul(count)? >= options.max_vertices {
        return None;
    }
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut triangles = Vec::new();
    for j in 0..rows {
        for (i, &(tangent, theta)) in rays.iter().enumerate() {
            let (r, z) = (theta * (rows - j) as f64 / rows as f64).sin_cos();
            let n = tangent.scale(r) + pole.scale(z);
            positions.push(if j == 0 {
                ring[i]
            } else {
                origin.translated(n, radius)
            });
            normals.push(n.scale(sign));
        }
    }
    positions.push(origin.translated(pole, radius));
    normals.push(pole.scale(sign));
    let cell = |j: usize, u: usize, v: usize| {
        let a = j * count + u;
        let b = j * count + v;
        let (first, second) = if j + 1 == rows {
            ([a, b, rows * count], None)
        } else if rays[u].1 < rays[v].1 {
            ([a, b, b + count], Some([a, b + count, a + count]))
        } else {
            ([a, b, a + count], Some([b, b + count, a + count]))
        };
        std::iter::once(first).chain(second)
    };
    // 极短边向球冠中心收拢后，单精度坐标可能重合甚至反向。
    // 在外圈切下凸耳，保留原边界，只取消这条向内传播的射线。
    let point = |i: usize| crate::sphere::rounded(positions[i], origin);
    let forward = |[a, b, c]: [usize; 3]| {
        let (a, b, c) = (point(a), point(b), point(c));
        (b + a.scale(-1.)).cross(c + a.scale(-1.)).dot(a) * sign > 0.
    };
    let ear = |a: usize, b, c| {
        radial[a].dot(radial[c]) >= edge_dot
            && radial[a].cross(radial[c]).dot(pole) * sign > 0.
            && forward([a, b, c])
    };
    let mut active: Vec<_> = (0..count)
        .filter(|&i| point(i) != point((i + count - 1) % count)).collect();
    let mut i = 0;
    while i < active.len() {
        let n = active.len();
        let [a, b, c, d] = [n - 1, 0, 1, 2].map(|k| active[(i + k) % n]);
        if (0..rows).all(|j| cell(j, b, c).all(forward)) {
            i += 1;
        } else if n > 3 && ear(a, b, c) {
            triangles.push([a, b, c]);
            active.remove(i);
            i = i.saturating_sub(1);
        } else if n > 3 && ear(b, c, d) {
            triangles.push([b, c, d]);
            active.remove((i + 1) % n);
            i = i.min(active.len() - 1);
        } else if (0..rows).all(|j| cell(j, b, c).all(|t| {
            let [u, v, w] = t.map(point);
            u == v || v == w || w == u || forward(t)
        })) {
            // 原边界在单精度下共线，不能切耳。两射线仅在内圈合为一点时，
            // 公共输出会剔除重复顶点构成的零面积片，其余三角形仍须同向。
            i += 1;
        } else {
            return None;
        }
    }
    if active.len() < 3 { return None; }
    for j in 0..rows {
        for (i, &a) in active.iter().enumerate() {
            triangles.extend(cell(j, a, active[(i + 1) % active.len()]));
        }
    }
    // 射线在内圈合并时，先剔除舍入后顶点重合的片。
    // 使后续弦高复核与最终输出检查同一份网格。
    triangles.retain(|t| {
        let [a, b, c] = t.map(point);
        a != b && b != c && c != a
    });
    let mesh = FaceMesh {
        positions,
        normals,
        triangles,
        coedges: old.coedges.clone(),
        deviation: old.deviation,
        refinement_exhausted: false,
    };
    crate::sphere::matches_trim(&mesh).then_some(mesh)
}

#[test]
fn inner_spindle_band_keeps_the_wheel_rims_and_inward_normals() {
    use cadmpeg_ir::geometry::analytic::TorusSurface;
    use cadmpeg_ir::ids::CoedgeId;
    use cadmpeg_ir::math::Vector3;
    use cadmpeg_tessellate::CoedgeTrace;
    let center = Point3::new(0., 0., 0.);
    let torus = TorusSurface::try_new(
        center, Vector3::new(0., 0., 1.), Vector3::new(1., 0., 0.), 271.5, 296.,
    ).unwrap();
    let rim = |id: &str, v: f64, direction: f64| {
        let mut points: Vec<_> = (0..128).map(|i| {
            let u = direction * std::f64::consts::TAU * i as f64 / 128.;
            let r = 296. * v.cos() - 271.5;
            Point3::new(r * u.cos(), r * u.sin(), 296. * v.sin())
        }).collect();
        points.push(points[0]);
        CoedgeTrace {
            coedge: CoedgeId::mint(id).unwrap(), points, uv: vec![], from_pcurve: false, derived: None,
        }
    };
    let old = FaceMesh {
        positions: vec![], normals: vec![], triangles: vec![], deviation: 0.,
        refinement_exhausted: true,
        coedges: vec![rim("test:ipt:wheel#a", -0.035, 1.), rim("test:ipt:wheel#b", -0.046, -1.)],
    };
    let mesh = torus_band(&torus, Sense::Forward, 2, &old, Options::default()).unwrap();
    assert!(!mesh.refinement_exhausted && !mesh.triangles.is_empty());
    assert!(crate::sphere::matches_trim(&mesh));
    for t in &mesh.triangles {
        let [a, b, c] = t.map(|i| crate::sphere::rounded(mesh.positions[i], center));
        let n = (b - a).cross(c - a);
        assert!(n.dot(a) < 0. && n.dot(mesh.normals[t[0]]) > 0.);
        for p in [a, (a + b).scale(0.5), (b + c).scale(0.5), (a + c).scale(0.5)] {
            let gap = ((p.x.hypot(p.y) + 271.5).hypot(p.z) - 296.).abs();
            assert!(gap <= 0.01, "纺锤环面内叶弦高 {gap} mm");
        }
    }
}

#[test]
fn short_spherical_rim_segment_does_not_fold_towards_the_pole() {
    use cadmpeg_ir::geometry::analytic::SphereSurface;
    use cadmpeg_ir::ids::CoedgeId;
    use cadmpeg_ir::math::Vector3;
    use cadmpeg_tessellate::CoedgeTrace;
    use std::collections::HashSet;
    let center = Point3::new(14., 35., 16.);
    let sphere = SphereSurface::try_new(
        center, Vector3::new(0., 0., 1.), Vector3::new(1., 0., 0.), 0.1,
    ).unwrap();
    let point = |angle: f64| center.translated(
        Vector3::new(angle.cos(), angle.sin(), 1.), 0.1 / 2_f64.sqrt(),
    );
    let mut rim: Vec<_> = (0..24).map(|i| point(i as f64 * std::f64::consts::TAU / 24.)).collect();
    rim.insert(1, point(0.00006));
    rim.push(rim[0]);
    let xyz = |p: Point3| [p.x, p.y, p.z].map(|v| (v as f32).to_bits());
    let edges: HashSet<_> = rim.windows(2).map(|p| (xyz(p[0]), xyz(p[1]))).collect();
    let old = FaceMesh {
        positions: vec![], normals: vec![], triangles: vec![], deviation: 0.,
        refinement_exhausted: true,
        coedges: vec![CoedgeTrace {
            coedge: CoedgeId::mint("test:ipt:cap#rim").unwrap(), points: rim,
            uv: vec![], from_pcurve: false, derived: None,
        }],
    };
    let cap = spherical_cap(&sphere, Sense::Forward, &old, Options::default()).unwrap();
    let mut boundary = HashSet::new();
    for t in cap.triangles {
        let vertices = t.map(|i| xyz(cap.positions[i]));
        let [a, b, c] = vertices.map(|bits| {
            let [x, y, z] = bits.map(|v| f64::from(f32::from_bits(v)));
            Point3::new(x, y, z).vector_from(center)
        });
        assert!(a.cross(b).dot(c) > 0., "球冠出现退化或反向三角形 {t:?}");
        for j in 0..3 {
            let (u, v) = (vertices[j], vertices[(j + 1) % 3]);
            if !boundary.remove(&(v, u)) { assert!(boundary.insert((u, v))); }
        }
    }
    assert_eq!(boundary, edges);
}

#[cfg(test)]
fn check_torus(major: f64, minor: f64, sense: Sense, rings: usize, edges: Vec<Vec<Point3>>) -> FaceMesh {
    use cadmpeg_ir::geometry::analytic::TorusSurface;
    use cadmpeg_ir::ids::CoedgeId;
    use cadmpeg_ir::math::Vector3;
    use cadmpeg_tessellate::CoedgeTrace;
    let torus = TorusSurface::try_new(
        Point3::new(0., 0., 0.),
        Vector3::new(0., 0., 1.),
        Vector3::new(1., 0., 0.),
        major,
        minor,
    )
    .unwrap();

    let edges = edges
        .into_iter()
        .enumerate()
        .map(|(i, points)| CoedgeTrace {
            coedge: CoedgeId::mint(&format!("test:ipt:torus#{i}")).unwrap(),
            points,
            uv: vec![],
            from_pcurve: false,
            derived: None,
        })
        .collect();
    let old = FaceMesh {
        positions: vec![],
        normals: vec![],
        triangles: vec![],
        coedges: edges,
        deviation: 0.,
        refinement_exhausted: true,
    };
    let mesh = torus_band(&torus, sense, rings, &old, Options::default()).unwrap();
    assert!(!mesh.triangles.is_empty() && !mesh.refinement_exhausted && crate::sphere::matches_trim(&mesh));
    for tri in &mesh.triangles {
        let [a, b, c] = tri.map(|i| crate::sphere::rounded(mesh.positions[i], torus.center().get()));
        assert!(
            tri.iter()
                .all(|&i| (b - a).cross(c - a).dot(mesh.normals[i]) > 0.)
        );
        let q = (a + b + c).scale(1. / 3.);
        assert!(((q.x.hypot(q.y) - major).hypot(q.z) - minor).abs() <= 0.01);
        let [x, y, z] = tri.map(|i| mesh.normals[i]);
        assert!(x.dot(y).min(y.dot(z)).min(z.dot(x)) >= Options::default().angle.cos());
    }
    mesh
}

#[cfg(test)]
fn torus_points(major: f64, minor: f64) -> impl Fn(f64, f64) -> Point3 {
    move |u, v| {
        let r = major + minor * v.cos();
        Point3::new(r * u.cos(), r * u.sin(), minor * v.sin())
    }
}

#[test]
fn torus_slot_at_the_seam_keeps_both_lips_and_the_opening() {
    let p = torus_points(10., 2.);
    let mut edges = Vec::new();
    for (sign, v) in [(1., -1.55), (-1., -1.04)] {
        let mut ring: Vec<_> = (0..128)
            .map(|i| p(sign * std::f64::consts::TAU * i as f64 / 128., v))
            .collect();
        ring.push(ring[0]);
        edges.push(ring);
    }
    // 孔跨过周期缝，离第一道圆边仅 0.004 mm。
    let (lo, hi) = (-1.548, -1.06);
    let side = |i: usize| lo + (hi - lo) * i as f64 / 6.;
    edges.push(vec![p(0.06, lo), p(0., lo), p(-0.06, lo)]);
    edges.push((0..=6).map(|i| p(-0.06, side(i))).collect());
    edges.push(vec![p(-0.06, hi), p(0., hi), p(0.06, hi)]);
    edges.push((0..=6).rev().map(|i| p(0.06, side(i))).collect());

    let mesh = check_torus(10., 2., Sense::Forward, 3, edges);
    for tri in &mesh.triangles {
        let [a, b, c] = tri.map(|i| crate::sphere::rounded(mesh.positions[i], Point3::new(0., 0., 0.)));
        let q = (a + b + c).scale(1. / 3.);
        let r = q.x.hypot(q.y) - 10.;
        assert!(q.y.atan2(q.x).abs() >= 0.06 || !(lo..hi).contains(&q.z.atan2(r)));
    }
}
#[test]
fn torus_fillet_keeps_both_ends_and_inward_normals() {
    use std::f64::consts::FRAC_PI_2;
    let p = torus_points(0.59535533905925, 0.01);
    let mut edges = Vec::new();
    let angle = |i: usize| 0.71185313481247 + (FRAC_PI_2 - 0.71185313481247) * i as f64 / 4.;
    let side = |i: usize| FRAC_PI_2 * (1. + i as f64 / 8.);
    edges.push((0..=8).map(|i| p(angle(0), side(i))).collect());
    edges.push((0..=4).map(|i| p(angle(i), side(8))).collect());
    edges.push((0..=8).rev().map(|i| p(angle(4), side(i))).collect());
    edges.push((0..=4).rev().map(|i| p(angle(i), side(0))).collect());

    let mesh = check_torus(0.59535533905925, 0.01, Sense::Reversed, 1, edges);
    assert!(mesh.normals.iter().all(|n| n.z <= 1e-8));
}

#[test]
fn torus_bend_keeps_the_split_ends_on_opposite_seams() {
    use std::f64::consts::FRAC_PI_2;
    let p = torus_points(47., 0.55);
    let mut edges = Vec::new();
    for (u, dir) in [(0., -1.), (FRAC_PI_2, 1.)] {
        // 斜切两端的起点相差半圈，每半圈又有不同数量的采样段。
        let section = |v: f64| {
            let phi = dir * FRAC_PI_2 * (1. + v);
            p(u + dir * 0.012 * phi.cos(), phi)
        };
        edges.push((0..=22).map(|i| section(i as f64 / 11.)).collect());
        let mut second: Vec<_> = (0..24).map(|i| section(2. + i as f64 / 12.)).collect();
        second.push(section(0.));
        edges.push(second);
    }

    let mesh = check_torus(47., 0.55, Sense::Forward, 2, edges);
    for tri in &mesh.triangles {
        let [a, b, c] = tri.map(|i| crate::sphere::rounded(mesh.positions[i], Point3::new(0., 0., 0.)));
        let q = (a + b + c).scale(1. / 3.);
        assert!((-0.01201..=FRAC_PI_2 + 0.01201).contains(&q.y.atan2(q.x)));
    }
}

#[test]
fn torus_cover_keeps_unequal_rims_and_the_curved_end() {
    use std::f64::consts::FRAC_PI_2;
    let p = torus_points(123., 2.);
    let angle = |v: f64| -2.2653 - 0.0059 * (1. - v.cos());
    // 两侧在 u = 0 相接，负经度乘零得到 -0.0，子午线直接给出 +0.0。
    let bottom = angle(0.);
    let top = angle(FRAC_PI_2);
    let edges = vec![
        (0..=96).map(|i| p(bottom * (1. - i as f64 / 96.), 0.)).collect(),
        (0..=8).map(|i| p(0., FRAC_PI_2 * i as f64 / 8.)).collect(),
        (0..=104).map(|i| p(top * (i as f64 / 104.), FRAC_PI_2)).collect(),
        (0..=12)
            .rev()
            .map(|i| {
                let v = FRAC_PI_2 * (i as f64 / 12.);
                p(angle(v), v)
            })
            .collect(),
    ];
    let mesh = check_torus(123., 2., Sense::Forward, 1, edges);
    assert!(mesh.positions.iter().all(|p| (0.0..=2.).contains(&p.z)));
}
