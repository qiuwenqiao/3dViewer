//! 在参数域按 U 切开裁剪面。先恢复裁剪线，再检查每片的弦高与法线。
use cadmpeg_ir::eval::{
    admission::EvaluationAdmission::Standard, decode::nurbs_curve_point_at, nurbs_surface_partials,
    pcurve_point_and_tangent, surface_partials_solved,
};
use cadmpeg_ir::geometry::{
    CurveGeometry, SolvedCurveGeometry, SolvedSurfaceGeometry, SurfaceGeometry,
    nurbs::{NurbsCurve, NurbsSurface}, pcurve::PcurveGeometry,
    procedural_surfaces::{ProceduralSurfaceDefinition, TaperSurfaceKind},
};
use cadmpeg_ir::index::{ModelIndex, StandardIndex};
use cadmpeg_ir::math::{Point3, Vector3};
use cadmpeg_ir::topology::{Face, LoopBoundary, LoopRing, Sense};
use cadmpeg_tessellate::{CoedgeTrace, FaceMesh, Options};

type Uv = [f64; 2];
const EPS: f64 = 1e-10;
const SIMPLE_RING: usize = 32;
const MAX_CUTS: usize = 4096;

// 正交拔模沿支承面的法线展开。缓存曲面只提供参数范围、母线的
// 方向与尺度，其低阶拟合可能已偏离原三维边。
struct OrthogonalTaper<'a> {
    support: &'a SolvedSurfaceGeometry,
    reference: &'a NurbsCurve,
    path: &'a PcurveGeometry,
    scale: f64,
}

impl OrthogonalTaper<'_> {
    fn generator(&self, u: f64) -> Option<(Point3, Vector3)> {
        let p = pcurve_point_and_tangent(Standard, self.path, u).point.ok()?.get();
        let q = surface_partials_solved(Standard, self.support, p.u, p.v).ok()?.into_raw();
        let r = nurbs_curve_point_at(Standard, self.reference, u).ok()?.get();
        Some((r, q.du.cross(q.dv).unit()?.scale(self.scale)))
    }

    fn point(&self, [u, v]: Uv) -> Option<Point3> {
        let (p, n) = self.generator(u)?;
        Some(p.translated(n, v))
    }
}

fn orthogonal_patch<'a>(
    index: &ModelIndex<'a>,
    face: &Face,
    options: Options,
) -> Option<Patch<'a>> {
    if face.loops.stated().count() != 1 {
        return None;
    }
    let SurfaceGeometry::Procedural { cache: Some(SolvedSurfaceGeometry::Nurbs(s)), construction } =
        &index.surfaces(face.surface.as_str(), StandardIndex)?.geometry else { return None };
    let ProceduralSurfaceDefinition::Taper(spec) =
        index.procedural_surfaces(construction.as_str(), StandardIndex)?.definition() else { return None };
    if profile_axis(s) != Some(0) || !matches!(spec.taper(), TaperSurfaceKind::Orthogonal { .. }) {
        return None;
    }
    let SurfaceGeometry::Solved(support) =
        &index.surfaces(spec.support().as_str(), StandardIndex)?.geometry else { return None };
    let CurveGeometry::Solved(SolvedCurveGeometry::Nurbs(reference)) =
        &index.curves(spec.reference().as_str(), StandardIndex)?.geometry else { return None };
    let mut patch = Patch::new(s, face.sense, options);
    let mut taper = OrthogonalTaper { support, reference, path: spec.pcurve().as_ref()?, scale: 1. };
    let u = patch.u[0];
    let dv = nurbs_surface_partials(Standard, s, u, patch.v[0]).ok()?.into_raw().dv;
    let (_, dir) = taper.generator(u)?;
    let alignment = dv.dot(dir);
    if alignment == 0. {
        return None;
    }
    taper.scale = dv.norm().copysign(alignment);
    patch.taper = Some(taper);
    Some(patch)
}

pub(super) fn orthogonal(
    index: &ModelIndex,
    face: &Face,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    if old.coedges.len() < 4 {
        return None;
    }
    taper_grid(&orthogonal_patch(index, face, options)?, old)
}

fn project_boundary(patch: &Patch, mesh: &mut FaceMesh) -> Option<()> {
    let (lines, deviation) = projected_ring(patch, &mesh.coedges)?;
    mesh.deviation = deviation;
    for (edge, mut line) in mesh.coedges.iter_mut().zip(lines) {
        line.pop(); // projected_ring 追加了下一段的起点
        edge.uv = line;
    }
    Some(())
}

fn taper_grid(patch: &Patch, old: &FaceMesh) -> Option<FaceMesh> {
    let mut boundary = FaceMesh {
        coedges: old.coedges.clone(), deviation: old.deviation,
        positions: Vec::new(), normals: Vec::new(), triangles: Vec::new(),
        refinement_exhausted: false,
    };
    project_boundary(patch, &mut boundary)?;
    // 母线可能被切成多段。反求后的短端若有折返，先分出折返段，
    // 与主带一起校验原有向边界和拔模面的弦高。
    grid(patch, &boundary)
        .or_else(|| monotone_strip(patch, &boundary, 0, StripOrder::Normal))
        .or_else(|| monotone_strip(patch, &boundary, 0, StripOrder::FoldedTip))
}

struct Patch<'a> {
    taper: Option<OrthogonalTaper<'a>>,
    helix: Option<&'a cadmpeg_ir::geometry::helix::HelixSurfaceConstruction>,
    s: &'a NurbsSurface,
    u: [f64; 2],
    v: [f64; 2],
    sign: f64,
    wrap_u: bool,
    options: Options,
}

fn mix(a: Uv, b: Uv, t: f64) -> Uv {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
}

impl Patch<'_> {
    fn partials(&self, u: f64, v: f64) -> Option<(Point3, Vector3, Vector3)> {
        if let Some(helix) = self.helix {
            // 拟合误差与三角形弦高会叠加。等径直线截面直接按原构造求值，
            // 超差的内部边仍由两侧共用中点，不能单独加密裁剪边。
            use cadmpeg_ir::geometry::helix::HelixSurfaceProfile;
            let HelixSurfaceProfile::Line(line) = helix.profile() else { return None };
            let path = helix.path();
            let (sin, cos) = v.sin_cos();
            let major = path.major().get();
            let minor = path.minor().get();
            let r = major.scale(cos) + minor.scale(sin);
            let t = minor.scale(cos) - major.scale(sin);
            let advance = path.pitch().get().scale(1. / std::f64::consts::TAU);
            let d = line.direction().get();
            let du = r.scale(d.x) + t.scale(d.y) + path.axis().get().unit()?.scale(d.z);
            let dv = t + advance + (t.scale(d.x) - r.scale(d.y)).scale(u);
            let p = path.center().get().translated(r, 1.).translated(advance, v).translated(du, u);
            return Some((p, du, dv));
        }
        if let Some(taper) = &self.taper {
            // 对含支承面法线的轮廓做中心差分，端点处限制到参数域内。
            let h = (self.u[1] - self.u[0]) * 1e-6;
            let a = self.u[0].max(u - h);
            let b = self.u[1].min(u + h);
            let du = taper.point([b, v])?.vector_from(taper.point([a, v])?).scale(1. / (b - a));
            let (r, dv) = taper.generator(u)?;
            Some((r.translated(dv, v), du, dv))
        } else {
            let q = nurbs_surface_partials(Standard, self.s, u, v).ok()?.into_raw();
            Some((q.point, q.du, q.dv))
        }
    }

    fn finish_grid(&self, mut mesh: FaceMesh, uv: &[Uv]) -> Option<FaceMesh> {
        if !crate::sphere::matches_trim(&mesh) {
            return None;
        }
        // 拔模母线随支承面法线变化，最大的偏差可能不在弦中点。
        if let Some(taper) = &self.taper {
            for tri in &mesh.triangles {
                let [u, v, w] = tri.map(|i| uv[i]);
                for i in 0..=8 {
                    for j in 0..=8 - i {
                        let b = i as f64 / 8.;
                        let c = j as f64 / 8.;
                        let a = 1. - b - c;
                        let p = taper.point(std::array::from_fn(|k| a * u[k] + b * v[k] + c * w[k]))?;
                        let [x, y, z] = tri.map(|k| crate::sphere::rounded(mesh.positions[k], p));
                        let gap = (x.scale(a) + y.scale(b) + z.scale(c)).norm();
                        if gap > self.options.chord {
                            return None;
                        }
                        mesh.deviation = mesh.deviation.max(gap);
                    }
                }
            }
        }
        Some(mesh)
    }

    fn sample(&self, [u, v]: Uv) -> Option<(Point3, Vector3)> {
        let [a, b] = self.u;
        let [c, d] = self.v;
        let u = if self.wrap_u {
            a + (u - a).rem_euclid(b - a)
        } else {
            u
        };
        if u < a - EPS || u > b + EPS || v < c - EPS || v > d + EPS {
            return None;
        }
        let (point, du, dv) = self.partials(u.clamp(a, b), v.clamp(c, d))?;
        Some((point, du.cross(dv)))
    }

    // 参数曲线的端点有时落在周期缝的另一侧。保留展开坐标，沿 U
    // 平移整周期再从实际侧边处分段，避免把末段接回穿过叶片的弦。
    fn ring(&self, index: &ModelIndex, ring: &LoopRing, early: bool) -> Option<(Vec<Vec<Uv>>, f64)> {
        if early && ring.coedges().len() != 4 {
            return None;
        }
        if ring.coedges().len() < 3 {
            return None;
        }
        let mut curves = Vec::new();
        let mut segments = 0;
        for cid in ring.coedges() {
            let edge = index.coedges(cid.as_str(), StandardIndex)?;
            let [p] = edge.pcurves.as_slice() else {
                return None;
            };
            let g = &index.pcurves(p.pcurve.as_str(), StandardIndex)?.geometry;
            let PcurveGeometry::Nurbs { nurbs, .. } = g else {
                return None;
            };
            let [a, b] = p.parameter_range?.endpoints();
            let knots = nurbs.knots().as_slice();
            let eval = |t: f64| {
                let uv = if (t - knots[knots.len() - 1]).abs() < EPS
                    && knots[knots.len() - 1 - nurbs.degree() as usize] == knots[knots.len() - 1]
                {
                    nurbs.control_points().last()?.get()
                } else {
                    pcurve_point_and_tangent(Standard, g, t).point.ok()?.get()
                };
                Some([uv.u, uv.v])
            };
            let mut line = vec![eval(a)?];
            let mut ticks = vec![a, b];
            ticks.extend(
                knots
                    .iter()
                    .copied()
                    .filter(|t| *t > a.min(b) && *t < a.max(b)),
            );
            ticks.sort_by(f64::total_cmp);
            ticks.dedup();
            if a > b {
                ticks.reverse()
            }
            for pair in ticks.windows(2) {
                let mut stack = vec![(pair[0], pair[1], 0)];
                while let Some((left, right, depth)) = stack.pop() {
                    let x = *line.last()?;
                    let y = eval(right)?;
                    let from = self.sample(x)?.0;
                    let to = self.sample(y)?.0;
                    let mut split = false;
                    for t in [0.25, 0.5, 0.75] {
                        let m = self.sample(eval(left + (right - left) * t)?)?.0;
                        let chord = from.translated(to.vector_from(from), t);
                        if m.distance(chord) > self.options.chord * 0.45
                            || m.distance(self.sample(mix(x, y, t))?.0) > self.options.chord * 0.45
                        {
                            split = true;
                            break;
                        }
                    }
                    if split {
                        if depth >= 18 {
                            return None;
                        }
                        let mid = (left + right) * 0.5;
                        stack.extend([(mid, right, depth + 1), (left, mid, depth + 1)]);
                    } else {
                        line.push(y);
                    }
                    if line.len() > MAX_CUTS {
                        return None;
                    }
                }
            }
            segments += line.len() - 1;
            if ring.coedges().len() > SIMPLE_RING && segments > MAX_CUTS {
                return None;
            }
            curves.push(line);
        }
        if self.s.u_periodic()
            && curves.len() == 4
            && curves
                .iter()
                .any(|c| (c[0][0] - c.last().unwrap()[0]).abs() >= self.u[1] - self.u[0] - EPS)
        {
            let period = self.u[1] - self.u[0];
            let sides: Vec<_> = curves
                .iter()
                .filter(|s| s.iter().all(|x| (x[0] - s[0][0]).abs() < EPS))
                .map(|s| s[0][0])
                .collect();
            let [x, y] = sides.as_slice() else {
                return None;
            };
            if ((x - y).abs() - period).abs() > EPS {
                return None;
            }
            let start = x.min(*y);
            for line in &mut curves {
                if (line[0][0] - line.last()?[0]).abs() < EPS {
                    continue;
                }
                if line[0][0] > line.last()?[0] {
                    line.reverse()
                }
                if ((line.last()?[0] - line[0][0]) - period).abs() > EPS
                    || line.windows(2).any(|w| w[0][0] >= w[1][0])
                {
                    return None;
                }
                let seam = line[0][0] + (start - line[0][0]).rem_euclid(period);
                let j = line
                    .partition_point(|p| p[0] < seam)
                    .clamp(1, line.len() - 1);
                let v = mix(
                    line[j - 1],
                    line[j],
                    (seam - line[j - 1][0]) / (line[j][0] - line[j - 1][0]),
                )[1];
                let mut rotated = vec![[start, v]];
                for &[u, h] in line.iter().skip(j).chain(line[1..j].iter()) {
                    let t = (u - seam).rem_euclid(period);
                    if t > EPS && t < period - EPS {
                        rotated.push([start + t, h]);
                    }
                }
                rotated.push([start + period, v]);
                *line = rotated;
            }
        } else if early {
            return None;
        }
        // 完整周期的曲线须先按侧边展开，原参数起点可能在环上任意位置。
        let mut gap = 0.0_f64;
        for (cid, line) in ring.coedges().iter().zip(&curves) {
            // 同一环的参数曲线可能整体偏移，彼此闭合仍会与相邻面分离。
            // 参数方向可以反转，两个端点必须同时对应同一条三维边。
            let edge = index.coedges(cid.as_str(), StandardIndex)?;
            let topology = index.edges(edge.edge.as_str(), StandardIndex)?;
            if let Some([a, b]) = crate::rolling::ends(index, topology) {
                let x = self.sample(line[0])?.0;
                let y = self.sample(*line.last()?)?.0;
                let forward = x.distance(a).max(y.distance(b));
                let reverse = x.distance(b).max(y.distance(a));
                gap = gap.max(forward.min(reverse));
            }
        }
        // 每条曲线的末端与下条曲线的起点必须在弦高内重合。
        let mut spans = Vec::new();
        for k in 0..curves.len() {
            let line = &curves[k];
            let next = &curves[(k + 1) % curves.len()];
            let mut best = (f64::INFINITY, [0., 0.], [0., 0.]);
            for a in [line[0], *line.last()?] {
                for b in [next[0], *next.last()?] {
                    let dist = (a[0] - b[0]).hypot(a[1] - b[1]);
                    if dist < best.0 {
                        best = (dist, a, b)
                    }
                }
            }
            if self.sample(best.1)?.0.distance(self.sample(best.2)?.0) > self.options.chord {
                return None;
            }
            spans.push(vec![best.1, best.2]);
        }
        for (k, line) in curves.iter().enumerate() {
            let start = spans[(k + curves.len() - 1) % curves.len()][1];
            let end = spans[k][0];
            if start == end && line[0] != *line.last()? {
                return None;
            }
        }
        curves.extend(spans);
        Some((curves, gap))
    }
}

impl Patch<'_> {
    fn build(&self, curves: &[Vec<Uv>], shared_columns: bool) -> Option<FaceMesh> {
        let mut cuts: Vec<_> = curves.iter().flatten().map(|p| p[0]).collect();
        cuts.sort_by(f64::total_cmp);
        let (a, b) = (*cuts.first()?, *cuts.last()?);
        let period = self.u[1] - self.u[0];
        for &k in self.s.u_knots().as_slice() {
            let u = if self.s.u_periodic() {
                a + (k - a).rem_euclid(period)
            } else {
                k
            };
            if a < u && u < b {
                cuts.push(u)
            }
        }
        cuts.sort_by(f64::total_cmp);
        cuts.dedup_by(|x, y| (*x - *y).abs() < EPS);
        if cuts.len() > MAX_CUTS {
            return None;
        }
        let mut strips = Vec::new();
        for w in cuts.windows(2) {
            let mid = (w[0] + w[1]) * 0.5;
            let mut hits = Vec::new();
            for line in curves {
                for seg in line.windows(2) {
                    let (l, r) = (seg[0][0], seg[1][0]);
                    if (l > mid) == (r > mid) {
                        continue;
                    }
                    hits.push(
                        [w[0], w[1]]
                            .map(|x| mix(seg[0], seg[1], ((x - l) / (r - l)).clamp(0., 1.))[1]),
                    );
                }
            }
            if hits.is_empty() || hits.len() % 2 != 0 {
                return None;
            }
            hits.sort_by(|l, r| (l[0] + l[1]).total_cmp(&(r[0] + r[1])));
            // 相邻参数曲线的拟合误差会让同一个接点轻微交错。只允许
            // 合并空间距离远小于弦高的端点，真实交叉不能按纵坐标交换。
            for i in 1..hits.len() {
                for k in 0..2 {
                    let (a, b) = (hits[i - 1][k], hits[i][k]);
                    if a > b {
                        if self
                            .sample([w[k], a])?
                            .0
                            .distance(self.sample([w[k], b])?.0)
                            > self.options.chord * 0.1
                        {
                            return None;
                        }
                        hits[i][k] = a;
                    }
                }
            }
            for pair in hits.chunks_exact(2) {
                strips.push([
                    [w[0], pair[0][0], pair[1][0]],
                    [w[1], pair[0][1], pair[1][1]],
                ]);
            }
        }
        let mut mesh = FaceMesh {
            positions: vec![],
            normals: vec![],
            triangles: vec![],
            coedges: vec![],
            deviation: 0.,
            refinement_exhausted: false,
        };
        if shared_columns {
            return self.pierced(&cuts, &strips, mesh);
        }
        let mut rows = 1;
        let mut budget = self.options.max_vertices.saturating_mul(4);
        'refine: while rows <= 256 {
            mesh.positions.clear();
            mesh.normals.clear();
            mesh.triangles.clear();
            let mut stack: Vec<_> = strips.iter().map(|&s| (s, 0)).collect();
            'strip: while let Some(([left, right], depth)) = stack.pop() {
                let base = mesh.positions.len();
                let start = mesh.triangles.len();
                let size = (rows + 1) * 2;
                if base + size > self.options.max_vertices {
                    return None;
                }
                budget = budget.checked_sub(size)?;
                let mut params = Vec::with_capacity(size);
                for k in 0..=rows {
                    for [u, l, h] in [left, right] {
                        let v = l + (h - l) * (k as f64 / rows as f64);
                        let (p, _) = self.sample([u, v])?;
                        // 重节点两侧法线可能不连续，取本片内侧的单边导数。
                        let inner = mix([u, v], [(left[0] + right[0]) * 0.5, (l + h) * 0.5], 1e-7);
                        let mut normal = self.sample(inner)?.1;
                        let step = (self.u[1] - self.u[0]) * 1e-6;
                        let last = self.u[1];
                        if last - u < step
                            && self
                                .sample([last, self.v[0]])?
                                .0
                                .distance(self.sample([last, self.v[1]])?.0)
                                < self.options.chord * 1e-4
                            && self
                                .sample([last, v])?
                                .0
                                .distance(self.sample([last, self.v[0]])?.0)
                                < self.options.chord * 1e-4
                        {
                            normal = self.sample([last - step, v])?.1;
                        }
                        let n = normal.unit()?.scale(self.sign);
                        mesh.positions.push(p);
                        mesh.normals.push(n);
                        params.push([u, v]);
                    }
                    if k == 0 {
                        continue;
                    }
                    let i = base + 2 * (k - 1);
                    let within = |a: usize, b: usize| -> Option<bool> {
                        if mesh.normals[a].dot(mesh.normals[b]) < self.options.angle.cos() {
                            return Some(false);
                        }
                        let m = self.sample(mix(params[a - base], params[b - base], 0.5))?.0;
                        Some(
                            (mesh.positions[a].vector_from(m) + mesh.positions[b].vector_from(m))
                                .norm()
                                <= 2. * self.options.chord,
                        )
                    };
                    if !within(i, i + 2)? || !within(i + 1, i + 3)? {
                        rows *= 2;
                        continue 'refine;
                    }
                    let pair = if within(i + 1, i + 2)? {
                        [[i, i + 1, i + 2], [i + 1, i + 3, i + 2]]
                    } else {
                        [[i, i + 1, i + 3], [i, i + 3, i + 2]]
                    };
                    let mut ok = within(i, i + 1)?
                        && within(i + 2, i + 3)?
                        && within(pair[0][0], pair[0][2])?;
                    for mut tri in pair {
                        let [x, y, z] = tri.map(|a| params[a - base]);
                        let m = self.sample(mix(mix(x, y, 0.5), z, 1. / 3.))?.0;
                        let [x, y, z] = tri.map(|a| mesh.positions[a].vector_from(m));
                        ok &= (x + y + z).norm() <= 3. * self.options.chord;
                        // 细长片可能因边界曲率使弦的方向翻转，按导数法线统一绕序。
                        let normal = (y - x).cross(z - x);
                        if tri
                            .iter()
                            .map(|&i| normal.dot(mesh.normals[i]))
                            .sum::<f64>()
                            < 0.
                        {
                            tri.swap(1, 2)
                        }
                        mesh.triangles.push(tri);
                    }
                    if !ok {
                        if depth >= 14 {
                            return None;
                        }
                        mesh.positions.truncate(base);
                        mesh.normals.truncate(base);
                        mesh.triangles.truncate(start);
                        let m = [0, 1, 2].map(|j| (left[j] + right[j]) * 0.5);
                        stack.extend([([m, right], depth + 1), ([left, m], depth + 1)]);
                        continue 'strip;
                    }
                }
            }
            return (!mesh.triangles.is_empty()).then_some(mesh);
        }
        None
    }

    // 孔口开始或结束时，一条截线会分成多段。两侧用相同的 V 网格，
    // 再插入共边上所有裁剪端点，避免一侧的长弦与另一侧的折线间留下缝隙。
    fn pierced(
        &self,
        cuts: &[f64],
        strips: &[[[f64; 3]; 2]],
        mut mesh: FaceMesh,
    ) -> Option<FaceMesh> {
        let mut corners = vec![Vec::new(); cuts.len()];
        let column = |u: f64| cuts.binary_search_by(|v| v.total_cmp(&u)).ok();
        for pair in strips {
            for &[u, lo, hi] in pair {
                corners[column(u)?].extend([lo, hi]);
            }
        }
        let mut budget = self.options.max_vertices.saturating_mul(4);
        'refine: for power in 0..=8 {
            let rows = 1 << power;
            mesh.positions.clear();
            mesh.normals.clear();
            mesh.triangles.clear();
            let mut stack: Vec<_> = strips.iter().map(|&s| (s, 0)).collect();
            let mut uv = Vec::new();
            let mut vertices = std::collections::HashMap::new();
            'strip: while let Some(([left, right], depth)) = stack.pop() {
                let base = mesh.positions.len();
                let start = mesh.triangles.len();
                let mut ids = Vec::new();
                let mut mid = 0;
                for [u, lo, hi] in [left, right] {
                    mid = ids.len();
                    let mut ticks = vec![lo, hi];
                    for k in 1..rows {
                        let v = self.v[0] + (self.v[1] - self.v[0]) * k as f64 / rows as f64;
                        if lo < v && v < hi {
                            ticks.push(v);
                        }
                    }
                    if let Some(i) = column(u) {
                        ticks.extend(corners[i].iter().copied().filter(|&v| lo < v && v < hi));
                    }
                    ticks.sort_by(f64::total_cmp);
                    ticks.dedup_by(|a, b| (*a - *b).abs() < EPS);
                    budget = budget.checked_sub(ticks.len())?;
                    for v in ticks {
                        // 同一截线的两个相邻条带共用顶点，避免重复消耗单面预算。
                        let key = [u, v].map(f64::to_bits);
                        if let Some(&i) = vertices.get(&key) {
                            ids.push(i);
                            continue;
                        }
                        if uv.len() >= self.options.max_vertices {
                            return None;
                        }
                        vertices.insert(key, uv.len());
                        ids.push(uv.len());
                        let (p, n) = self.sample([u, v])?;
                        uv.push([u, v]);
                        mesh.positions.push(p);
                        // 整列收束到极点时切向量为零。保留极点坐标，用同一 V
                        // 沿 U 从面内逼近，避免把不同扇区的极限法线平均掉。
                        let normal = n.unit().or_else(|| {
                            let [a, b] = self.u;
                            if (u - a).abs().min((u - b).abs()) > EPS {
                                return None;
                            }
                            for t in self.v {
                                if self.sample([u, t])?.0.distance(p) > self.options.chord {
                                    return None;
                                }
                            }
                            self.sample([u + (a + b - 2. * u) * 1e-6, v])?.1.unit()
                        })?;
                        mesh.normals.push(normal.scale(self.sign));
                    }
                }
                // 每次接到 V 跨度较小的下一点，左右两列的点数可以不同。
                let (mut i, mut j) = (0, mid);
                let end = ids.len();
                let param = |i: usize| uv[ids[i]];
                while i + 1 < mid || j + 1 < end {
                    let advance_left = j + 1 == end || (i + 1 < mid
                        && (param(i + 1)[1] - param(j)[1]).abs()
                            < (param(j + 1)[1] - param(i)[1]).abs());
                    let mut tri = [ids[i], ids[j], ids[if advance_left { i + 1 } else { j + 1 }]];
                    if advance_left { i += 1 } else { j += 1 }
                    let [a, b, c] = tri.map(|k| uv[k]);
                    let m = self.sample(mix(mix(a, b, 0.5), c, 1. / 3.))?.0;
                    let [x, y, z] = tri.map(|k| crate::sphere::rounded(mesh.positions[k], m));
                    let mut ok = (x + y + z).norm() <= 3. * self.options.chord;
                    for k in 0..3 {
                        let (a, b) = (tri[k], tri[(k + 1) % 3]);
                        if mesh.normals[a].dot(mesh.normals[b]) < self.options.angle.cos()
                            || grid_gap(self, &mesh.positions, &uv, a, b)?
                                > self.options.chord
                        {
                            if uv[a][0] == uv[b][0] {
                                continue 'refine;
                            }
                            ok = false;
                        }
                    }
                    if !ok {
                        if depth >= 16 {
                            continue 'refine;
                        }
                        mesh.positions.truncate(base);
                        mesh.normals.truncate(base);
                        mesh.triangles.truncate(start);
                        for p in uv.drain(base..) {
                            vertices.remove(&p.map(f64::to_bits));
                        }
                        let center = [0, 1, 2].map(|k| (left[k] + right[k]) * 0.5);
                        stack.extend([([center, right], depth + 1), ([left, center], depth + 1)]);
                        continue 'strip;
                    }
                    // 极近的两条裁剪线可能在浏览器坐标精度下合并。
                    let n = (y - x).cross(z - x);
                    if n.norm() == 0. {
                        continue;
                    }
                    let [u, v, w] = tri.map(|k| mesh.normals[k]);
                    if n.dot(u + v + w) < 0. {
                        tri.swap(1, 2);
                    }
                    mesh.triangles.push(tri);
                }
            }
            return (!mesh.triangles.is_empty()).then_some(mesh);
        }
        None
    }
}

// 圆弧牙侧的法线可比端面截线的切向转得更快。先让端面预采共边，
// 螺旋长边仍用正常弦高，避免沿整条螺纹成倍增加采样。
pub(super) fn round_threads(
    ir: &cadmpeg_ir::CadIr,
    index: &ModelIndex,
    builder: &mut cadmpeg_tessellate::Tessellator,
    options: Options,
    retried: bool,
) -> std::collections::HashMap<cadmpeg_ir::ids::FaceId, FaceMesh> {
    use cadmpeg_ir::geometry::{
        helix::HelixSurfaceProfile, procedural_surfaces::ProceduralSurfaceDefinition as Def,
    };
    use std::collections::{HashMap, HashSet};
    let mut result = HashMap::new();
    let saved = builder.options();
    let mut planes = HashSet::new();
    let mut threads = Vec::new();
    for face in &ir.geometry.faces {
        let Some(SurfaceGeometry::Procedural {
            construction,
            cache,
        }) = index
            .surfaces(face.surface.as_str(), StandardIndex)
            .map(|s| &s.geometry)
        else {
            continue;
        };
        let Some(Def::Helix {
            construction: helix,
        }) = index
            .procedural_surfaces(construction.as_str(), StandardIndex)
            .map(|s| s.definition())
        else {
            continue;
        };
        if matches!(helix.profile(), HelixSurfaceProfile::Line(_)) {
            if retried && helix.path().apex_factor().get() == 0.
                && face.loops.stated().count() == 1
                && let Some(SolvedSurfaceGeometry::Nurbs(s)) = cache
                && profile_axis(s) == Some(1)
            {
                threads.push((face, s, Some(helix)));
            }
            continue;
        }
        if !matches!(helix.profile(), HelixSurfaceProfile::Circle(_)) {
            continue;
        }
        let mut loops = face.loops.stated();
        let Some(LoopBoundary::Ring(ring)) = loops
            .next()
            .and_then(|id| index.loops(id.as_str(), StandardIndex))
            .map(|l| &l.boundary)
        else {
            continue;
        };
        if loops.next().is_some() || ring.coedges().len() != 4 {
            continue;
        }
        for id in ring.coedges() {
            let Some(end) = index
                .coedges(id.as_str(), StandardIndex)
                .and_then(|e| index.coedges(e.radial_next.as_str(), StandardIndex))
                .and_then(|e| index.loops(e.owner_loop.as_str(), StandardIndex))
                .and_then(|l| index.faces(l.face.as_str(), StandardIndex))
            else {
                continue;
            };
            if matches!(
                index
                    .surfaces(end.surface.as_str(), StandardIndex)
                    .map(|s| &s.geometry),
                Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Plane(_)))
            ) && planes.insert(&end.id)
            {
                builder.set_options(Options {
                    angle: saved.angle * 0.5,
                    chord: saved.chord * 0.25,
                    max_vertices: 0,
                    ..saved
                });
                let _ = builder.face(&end.id);
            }
        }
        if retried && let Some(SolvedSurfaceGeometry::Nurbs(s)) = cache {
            threads.push((face, s, None));
        }
    }
    builder.set_options(Options {
        max_vertices: 0,
        ..saved
    });
    // 直线截面只需试算边界。提前写入共享缓存会阻止后续的共边加密，
    // 即使该面根本没有跨圈，也会改变原本正常的螺纹和邻面。
    let mut probe = None;
    for (face, s, line) in threads {
        if let Some(helix) = line {
            let sampler = probe.get_or_insert_with(||
                cadmpeg_tessellate::Tessellator::new(ir, builder.options())
            );
            let mut patch = Patch::new(s, face.sense, options);
            patch.helix = Some(helix);
            let boundary = match sampler.face(&face.id) {
                Ok(m) if m.deviation <= options.chord => continue,
                Ok(m) => Some(m),
                Err(_) => thread_boundary(&patch, index, face, helix, sampler),
            };
            if let Some(m) = boundary
                && let Some(mesh) = line_thread(&patch, m, helix.path().pitch().get())
            {
                result.insert(face.id.clone(), mesh);
            }
            continue;
        }
        let Ok(mut trace) = builder.face(&face.id) else { continue };
        let [a, b, c, d] = trace.coedges.as_slice() else {
            continue;
        };
        if a.points.len() != c.points.len()
            || b.points.len() != d.points.len()
            || a.points.len().saturating_mul(b.points.len()) > options.max_vertices
            || trace
                .coedges
                .iter()
                .any(|e| e.from_pcurve || e.derived.is_some())
        {
            continue;
        }
        // 恢复的圆截面由四段圆弧拼成。只在求值时回绕，插值保留展开的 U。
        let mut patch = Patch::new(s, face.sense, options);
        patch.wrap_u = true;
        if patch.reproject(&mut trace).is_some()
            && let Some(mesh) = grid(&patch, &trace)
        {
            result.insert(face.id.clone(), mesh);
        }
    }
    builder.set_options(saved);
    result
}

// 反求跨圈可能使参数环无法闭合，网格器在返回边界之前就会拒绝该面。
// 从邻面取同一条三维共边。径向直线截面由半径确定 U，极角与轴向高度确定 V。
fn thread_boundary(
    patch: &Patch,
    index: &ModelIndex,
    face: &Face,
    helix: &cadmpeg_ir::geometry::helix::HelixSurfaceConstruction,
    builder: &mut cadmpeg_tessellate::Tessellator,
) -> Option<FaceMesh> {
    use cadmpeg_ir::geometry::helix::HelixSurfaceProfile;
    use std::f64::consts::TAU;
    let HelixSurfaceProfile::Line(line) = helix.profile() else { return None };
    let d = line.direction().get();
    let path = helix.path();
    let pitch = path.pitch().get();
    let axis = path.axis().get().unit()?;
    let major = path.major().get();
    let minor = path.minor().get();
    let radius = major.norm();
    if d.y != 0. || d.x == 0. || pitch.dot(pitch) == 0. || radius == 0. {
        return None;
    }
    let id = face.loops.stated().next()?;
    let LoopBoundary::Ring(ring) = &index.loops(id.as_str(), StandardIndex)?.boundary else {
        return None;
    };
    let mut coedges = Vec::new();
    for id in ring.coedges() {
        let edge = index.coedges(id.as_str(), StandardIndex)?;
        let next = index.coedges(edge.radial_next.as_str(), StandardIndex)?;
        if edge.sense == next.sense || edge.use_curve.is_some() || next.use_curve.is_some() {
            return None;
        }
        let other = index.loops(next.owner_loop.as_str(), StandardIndex)?;
        let neighbor = builder.face(&other.face).ok()?;
        let mut points = neighbor.coedges.into_iter().find(|e| e.coedge == next.id)?.points;
        points.reverse();
        let uv = points.iter().map(|p| {
            let a = p.vector_from(path.center().get());
            let r = (a - axis.scale(a.dot(axis))).norm();
            let u = ((r / radius - 1.) / d.x).clamp(patch.u[0], patch.u[1]);
            let angle = a.dot(minor).atan2(a.dot(major));
            let turns = (a - axis.scale(u * d.z)).dot(pitch) / pitch.dot(pitch);
            let v = angle + (turns - angle / TAU).round() * TAU;
            [u, v.clamp(patch.v[0], patch.v[1])]
        }).collect();
        coedges.push(CoedgeTrace {
            coedge: id.clone(), points, uv, from_pcurve: false, derived: None,
        });
    }
    Some(FaceMesh {
        coedges, positions: Vec::new(), normals: Vec::new(), triangles: Vec::new(),
        deviation: 0., refinement_exhausted: false,
    })
}

// 等径直线截面螺旋面每转一圈恰好平移一个导程。最近点反求若落在邻圈，
// 先按轴向偏差找回圈数，再沿切平面反求，保留原始三维共边。
fn line_thread(patch: &Patch, mut trace: FaceMesh, pitch: Vector3) -> Option<FaceMesh> {
    let length2 = pitch.dot(pitch);
    if length2 == 0. {
        return None;
    }
    for edge in &mut trace.coedges {
        for (uv, p) in edge.uv.iter_mut().zip(&edge.points) {
            let delta = p.vector_from(patch.sample(*uv)?.0);
            if delta.norm() > patch.options.chord {
                let turns = (delta.dot(pitch) / length2).round();
                uv[1] += turns * std::f64::consts::TAU;
            }
        }
    }
    project_boundary(patch, &mut trace)?;
    monotone_strip(patch, &trace, 1, StripOrder::Normal)
        .or_else(|| monotone_strip(patch, &trace, 1, StripOrder::FoldedTip))
        .or_else(|| monotone_strip(patch, &trace, 1, StripOrder::Helix))
}

impl<'a> Patch<'a> {
    // 当最邻近投影选中相邻圈，用两端短边给出的参数作为长边起止，
    // 沿局部切平面迭代。保留三维采样点，逐点重新检查距支撑面的偏差。
    fn reproject(&self, mesh: &mut FaceMesh) -> Option<()> {
        let options = self.options;
        let [lo, hi] = self.u;
        let mut peak = 0f64;
        for i in 0..4 {
            let prev = &mesh.coedges[(i + 3) % 4];
            let next = &mesh.coedges[(i + 1) % 4];
            let a = *prev.uv.last()?;
            let b = *next.uv.first()?;
            let e = &mut mesh.coedges[i];
            let len = e.uv.len();
            if len < 2 || len != e.points.len() {
                return None;
            }
            let long = (a[1] - b[1]).abs() > std::f64::consts::TAU;
            for (k, (p, uv)) in e.points.iter().zip(&mut e.uv).enumerate() {
                let pass = |v: Uv| self.sample(v).map(|q| q.0.distance(*p));
                if long && pass(*uv).is_none_or(|g| g > options.chord) {
                    let mut seed = mix(a, b, k as f64 / (len - 1) as f64);
                    for _ in 0..8 {
                        let u = lo + (seed[0] - lo).rem_euclid(hi - lo);
                        let q = nurbs_surface_partials(Standard, self.s, u, seed[1])
                            .ok()?
                            .into_raw();
                        let d = p.vector_from(q.point);
                        if d.norm() <= options.chord * 0.02 {
                            break;
                        }
                        let n = q.du.cross(q.dv);
                        let det = n.dot(n);
                        if det <= 0. {
                            return None;
                        }
                        seed[0] += d.cross(q.dv).dot(n) / det;
                        seed[1] =
                            (seed[1] + q.du.cross(d).dot(n) / det).clamp(self.v[0], self.v[1]);
                    }
                    *uv = seed;
                }
                peak = peak.max(pass(*uv)?);
            }
        }
        mesh.deviation = peak;
        (peak <= options.chord).then_some(())
    }

    fn new(s: &'a NurbsSurface, sense: Sense, options: Options) -> Self {
        let uk = s.u_knots().as_slice();
        let vk = s.v_knots().as_slice();
        Self {
            s,
            u: [uk[s.u_degree() as usize], uk[s.u_count()]],
            v: [vk[s.v_degree() as usize], vk[s.v_count()]],
            options,
            wrap_u: s.u_periodic(),
            taper: None,
            helix: None,
            sign: if s.normal_reversed() ^ (sense == Sense::Reversed) {
                -1.
            } else {
                1.
            },
        }
    }
}

// 直纹面沿一维线性插值，另一维是轮廓的推进方向。
fn profile_axis(s: &NurbsSurface) -> Option<usize> {
    if s.u_periodic() || s.v_periodic() {
        return None;
    }
    match (s.u_count(), s.v_count()) {
        (2, 3..) => Some(1),
        (3.., 2) => Some(0),
        _ => None,
    }
}

pub(super) fn strip_candidate(s: &NurbsSurface) -> bool {
    profile_axis(s).is_some() || curved_axis(s).is_some() || has_pole(s)
}

// 斜切端可能沿着近似直线，曲线本身满足弦高，两个参数
// 的中点却已偏离曲面。先检查原共边，再把确实超差的边界加密。
pub(super) fn sample_strips(
    ir: &cadmpeg_ir::CadIr,
    index: &ModelIndex,
    builder: &mut cadmpeg_tessellate::Tessellator,
    options: Options,
) {
    let saved = builder.options();
    let probe = Options { max_vertices: 0, ..saved };
    let mut trial = cadmpeg_tessellate::Tessellator::new(ir, probe);
    let half = Options { chord: saved.chord * 0.5, ..probe };
    let mut finer = cadmpeg_tessellate::Tessellator::new(ir, half);
    let quarter = Options { chord: half.chord * 0.5, ..probe };
    let mut finest = None;
    let finer_angle = Options { angle: saved.angle * 0.5, chord: quarter.chord, ..probe };
    let mut angular = None;
    for face in &ir.geometry.faces {
        let Some(SurfaceGeometry::Procedural {
            cache: Some(SolvedSurfaceGeometry::Nurbs(s)), construction
        }) = index.surfaces(face.surface.as_str(), StandardIndex).map(|s| &s.geometry) else {
            continue;
        };
        if !strip_candidate(s) || face.loops.stated().count() != 1 {
            continue;
        }
        let curved = profile_axis(s).is_none();
        // 构造面的缓存可能偏离实际曲面，不能据此改变共边的采样。
        let definition = index.procedural_surfaces(construction.as_str(), StandardIndex).map(|p| p.definition());
        // SolvedCache 过渡面由求值器直接使用这张 NURBS。仅对收束到极点的网格
        // 试算加密，保留构造参数求值的滚动球面仍不能用缓存代替。
        let blend = matches!(definition, Some(ProceduralSurfaceDefinition::Blend(b))
            if b.native().is_some_and(|n| matches!(n.cache,
                cadmpeg_ir::geometry::revision_forms::RevisionCacheForm::SolvedCache { .. })))
            && has_pole(s);
        if curved && !blend && !matches!(definition, Some(ProceduralSurfaceDefinition::Exact(_))) {
            continue;
        }
        let Ok(mesh) = trial.face(&face.id) else { continue };
        if curved && has_pole(s) && mesh.deviation <= options.chord {
            let patch = Patch::new(s, face.sense, options);
            if pole_grid(&patch, &mesh).is_none()
                && angular.get_or_insert_with(|| cadmpeg_tessellate::Tessellator::new(ir, finer_angle))
                    .face(&face.id).is_ok_and(|m| m.deviation <= options.chord
                        && pole_grid(&patch, &m).is_some())
            {
                trial.set_options(saved);
                let folded = trial.face(&face.id).is_ok_and(|m| has_fold(&m));
                trial.set_options(probe);
                if folded {
                    builder.set_options(finer_angle);
                    let _ = builder.face(&face.id);
                    continue;
                }
            }
        }
        if (curved && blend) || mesh.coedges.len() < 4 {
            continue;
        }
        if mesh.deviation > options.chord {
            if let Some(patch) = orthogonal_patch(index, face, options)
                && taper_grid(&patch, &mesh).is_none()
                && finer.face(&face.id).is_ok_and(|m| taper_grid(&patch, &m).is_some())
            {
                builder.set_options(half);
                let _ = builder.face(&face.id);
            }
            continue;
        }
        let patch = Patch::new(s, face.sense, options);
        let within = |m: &FaceMesh| {
            let mut complete = m.coedges.len() == mesh.coedges.len();
            for e in &m.coedges {
                if e.uv.len() < 2 || e.uv.len() != e.points.len() {
                    complete = false;
                    continue;
                }
                for i in 1..e.uv.len() {
                    match grid_gap(&patch, &e.points, &e.uv, i - 1, i) {
                        Some(g) if g > options.chord => return Some(false),
                        None => complete = false,
                        _ => {}
                    }
                }
            }
            complete.then_some(true)
        };
        if within(&mesh) == Some(false) {
            // 双向弯曲时，只有加密后确实能沿两侧共边拼成完整窄带才改变共享采样。
            if curved {
                if finer.face(&face.id).is_ok_and(|m| m.deviation <= options.chord
                    && curved_strip(&patch, &m).is_some())
                {
                    // 参数中点偏离不等于网格折叠。复现原始翻面后才改动相邻面的共边。
                    trial.set_options(saved);
                    let folded = trial.face(&face.id).is_ok_and(|m| has_fold(&m));
                    trial.set_options(probe);
                    if !folded {
                        continue;
                    }
                    builder.set_options(half);
                    let _ = builder.face(&face.id);
                }
                continue;
            }
            // 继续加密若仍不能让共边贴合曲面，只会改变后续三角化的
            // 分段位置，可能在斜切端引入翻面。复测达标才采用第二次加密。
            let sampling = if finer.face(&face.id).is_ok_and(|m| within(&m) == Some(false))
                && finest.get_or_insert_with(|| cadmpeg_tessellate::Tessellator::new(ir, quarter))
                    .face(&face.id).is_ok_and(|m| m.deviation <= options.chord && within(&m) == Some(true))
            {
                quarter
            } else {
                half
            };
            builder.set_options(sampling);
            let _ = builder.face(&face.id);
        }
    }
    builder.set_options(saved);
}

// 多圈螺纹的参数域狭长，跨越多个螺距的初始三角形在细分后仍可能翻面。
pub(super) fn repair_strip(
    s: &NurbsSurface,
    definition: Option<&ProceduralSurfaceDefinition>,
    sense: Sense,
    old: &FaceMesh,
    options: Options,
) -> Option<FaceMesh> {
    use cadmpeg_ir::geometry::helix::HelixSurfaceProfile;
    let mut patch = Patch::new(s, sense, options);
    // 参数环已闭合的螺纹也可能在斜切端翻面。所有修复路径均按原构造复核弦高。
    if let Some(ProceduralSurfaceDefinition::Helix { construction: helix }) = definition
        && matches!(helix.profile(), HelixSurfaceProfile::Line(_))
        && helix.path().apex_factor().get() == 0.
        && profile_axis(s) == Some(1)
    {
        patch.helix = Some(helix);
    }
    if old.refinement_exhausted && (s.u_count() == 2 || s.v_count() == 2) {
        // 对边采样一一对应时，用四条原始共边做双向插值，只重新计算内部点。
        if let Some(mesh) = grid(&patch, old) {
            return Some(mesh);
        }
        let along = profile_axis(s)?;
        if let Some(mesh) = monotone_strip(&patch, old, along, StripOrder::Normal) {
            return Some(mesh);
        }
    } else if s.u_count() <= 2 && s.v_count() <= 2 {
        return None;
    }
    if s.u_periodic() && !s.v_periodic() && matches!(definition, Some(ProceduralSurfaceDefinition::Loft(_)))
        && (old.refinement_exhausted || has_fold(old))
    {
        return periodic_pole(&patch, old);
    }
    folded_strip(patch, old)
}

// 同一条周期缝在环中去、回各一次，顶端整排控制点收为一点。
// 这两段是面内分界。只把剩下的真实共边作为底圈，保留原来的有向弦段。
fn periodic_pole(patch: &Patch, old: &FaceMesh) -> Option<FaceMesh> {
    let s = patch.s;
    if old.coedges.len() < 3 {
        return None;
    }
    let top = s.v_count() - 1;
    let pole = s.pole(0, top)?.get();
    if (1..s.u_count()).any(|i| s.pole(i, top).is_none_or(|p| p.get().distance(pole) > EPS)) {
        return None;
    }
    let n = old.coedges.len();
    let seam = (0..n).find(|&i| {
        old.coedges[i]
            .points
            .iter()
            .eq(old.coedges[(i + 1) % n].points.iter().rev())
    })?;
    let side = &old.coedges[seam].points;
    if side.len() < 2 || side.last()?.distance(pole) > patch.options.chord {
        return None;
    }
    let period = patch.u[1] - patch.u[0];
    let mut edges = vec![];
    let mut rim: Vec<Uv> = vec![];
    let mut points: Vec<Point3> = vec![];
    for j in 2..n {
        let mut e = old.coedges[(seam + j) % n].clone();
        if e.uv.len() < 2 || e.uv.len() != e.points.len() {
            return None;
        }
        // 短边的参数线可能与三维点序相反。只改变参数方向，每个点仍须在弦高内。
        if patch.sample(e.uv[0])?.0.distance(e.points[0])
            > patch.sample(*e.uv.last()?)?.0.distance(e.points[0])
        {
            e.uv.reverse()
        }
        if points.last().is_some_and(|p| *p != e.points[0]) {
            return None;
        }
        for (&[u, v], &p) in e.uv.iter().zip(&e.points) {
            let mut x = u;
            if let Some(q) = rim.last() {
                x += ((q[0] - x) / period).round() * period;
            }
            if v >= patch.v[1]
                || crate::sphere::rounded(p, patch.sample([x, v])?.0).norm() > patch.options.chord
            {
                return None;
            }
            if points.last() == Some(&p) {
                continue;
            }
            rim.push([x, v]);
            points.push(p);
        }
        edges.push(e);
    }
    let end = rim.last()?;
    let dir = end[0] - rim[0][0];
    if points.first() != points.last()
        || (dir.abs() - period).abs() > EPS
        || rim.windows(2).any(|w| (w[1][0] - w[0][0]) * dir <= 0.)
    {
        return None;
    }
    let options = patch.options;
    let mut rows = (side.len() - 1).next_power_of_two();
    while rows < options.max_vertices / rim.len() {
        for divisions in [1, 2, 4, 8] {
            let cols = (rim.len() - 1) * divisions + 1;
            if rows > (options.max_vertices - rim.len()) / cols {
                break;
            }
            if let Some(mut mesh) = loft_grid(patch, &points, &rim, pole, rows, divisions) {
                mesh.coedges = edges;
                mesh.deviation = mesh.deviation.max(old.deviation);
                return crate::sphere::matches_trim(&mesh).then_some(mesh);
            }
        }
        rows *= 2;
    }
    None
}

fn loft_grid(
    patch: &Patch,
    points: &[Point3],
    rim: &[Uv],
    pole: Point3,
    rows: usize,
    divisions: usize,
) -> Option<FaceMesh> {
    let cols = (rim.len() - 1) * divisions + 1;
    let mut mesh = FaceMesh {
        positions: points.to_vec(),
        normals: vec![],
        triangles: vec![],
        coedges: vec![],
        deviation: 0.,
        refinement_exhausted: false,
    };
    let mut uv = rim.to_vec();
    let mut reversed = None;
    for &q in rim {
        mesh.normals
            .push(patch.sample(q)?.1.unit()?.scale(patch.sign));
    }
    for j in 1..=rows {
        let start = uv.len();
        let t = j as f64 / rows as f64;
        for i in 0..cols {
            let l = (i / divisions).min(rim.len() - 2);
            let [u, v] = mix(
                rim[l],
                rim[l + 1],
                (i - l * divisions) as f64 / divisions as f64,
            );
            let q = [u, v + (patch.v[1] - v) * t];
            // 极点保留每一列的单侧法线，最后一列与第一列使用完全一致的空间坐标。
            let (p, n) = if j == rows {
                (
                    pole,
                    patch.sample([u, patch.v[1] - (patch.v[1] - v) * 1e-7])?.1,
                )
            } else {
                patch.sample(q)?
            };
            mesh.positions.push(if i + 1 == cols {
                mesh.positions[start]
            } else {
                p
            });
            mesh.normals.push(n.unit()?.scale(patch.sign));
            uv.push(q);
        }
        let gap = |a, b| grid_gap(patch, &mesh.positions, &uv, a, b);
        let prev = if j == 1 { 0 } else { start - cols };
        let w = if j == 1 { divisions } else { 1 };
        for i in 0..(cols - 1) / w {
            let a = prev + i;
            let b = a + 1;
            let l = start + i * w;
            let r = l + w;
            // 底圈不能随内部网格加密。把底边连到下一排中弦高最小的点，
            // 其余各段分别接回两个端点。等宽两排时即为选择对角线。
            let (mut k, mut best) = (l, f64::INFINITY);
            for x in l..=r {
                let g = gap(a, x)?.max(gap(b, x)?);
                if g < best {
                    best = g;
                    k = x
                }
            }
            for mut tri in std::iter::once([a, b, k]).chain(
                (l..r)
                    .filter(|_| j < rows)
                    .map(|h| [if h < k { a } else { b }, h + 1, h]),
            ) {
                let [f, g, h] = tri;
                let deviation = gap(f, g)?.max(gap(g, h)?).max(gap(h, f)?);
                if deviation > patch.options.chord {
                    return None;
                }
                mesh.deviation = mesh.deviation.max(deviation);
                check_grid_triangle(patch, &mesh, &uv, &mut tri, &mut reversed)?;
                mesh.triangles.push(tri);
            }
        }
    }
    Some(mesh)
}

fn grid(patch: &Patch, old: &FaceMesh) -> Option<FaceMesh> {
    let [a, b, c, d] = old.coedges.as_slice() else {
        return None;
    };
    grid_sides(patch, old, a, b, Some(c), d)
}

// 在极点，参数域的一整条边收束到同一个空间点。
fn has_pole(s: &NurbsSurface) -> bool {
    if s.u_periodic() || s.v_periodic() || s.u_count() <= 2 || s.v_count() <= 2 {
        return false;
    }
    let (u, v) = (s.u_count() - 1, s.v_count() - 1);
    let same = |i, j, k, l| s.pole(i, j).zip(s.pole(k, l))
        .is_some_and(|(a, b)| a.get().distance(b.get()) <= EPS);
    [0, v].into_iter().any(|j| same(0, j, u, j))
        || [0, u].into_iter().any(|i| same(i, 0, i, v))
}

// 以极点两边的参数跳变为分界，找到对边，按原顺序拼接被截断的两侧。
// 极点一行保留各列自己的参数和单侧法线，所有列使用同一个三维顶点。
fn pole_grid(patch: &Patch, old: &FaceMesh) -> Option<FaceMesh> {
    let edges = &old.coedges;
    let n = edges.len();
    if n < 3 || edges.iter().any(|e| e.uv.len() < 2 || e.uv.len() != e.points.len()) {
        return None;
    }
    let (seam, axis) = (0..n).find_map(|i| {
        let a = *edges[i].uv.last()?;
        let b = edges[(i + 1) % n].uv[0];
        [patch.u, patch.v].into_iter().enumerate().find_map(|(k, [lo, hi])| {
            ((a[k] - b[k]).abs() > 0.5 * (hi - lo)).then_some((i, k))
        })
    })?;
    let edge = |k: usize| &edges[(seam + 1 + k) % n];
    let span = |k| {
        let line = &edge(k).uv;
        (line[line.len() - 1][axis] - line[0][axis]).abs()
    };
    let base = (1..n - 1).max_by(|&i, &j| span(i).total_cmp(&span(j)))?;
    let side = |start, end| {
        let mut curve = edge(start).clone();
        for k in start + 1..end {
            curve.uv.extend_from_slice(&edge(k).uv[1..]);
            curve.points.extend_from_slice(&edge(k).points[1..]);
        }
        curve
    };
    grid_sides(patch, old, edge(base), &side(base + 1, n), None, &side(0, base))
}

fn grid_sides(
    patch: &Patch, old: &FaceMesh, a: &CoedgeTrace, b: &CoedgeTrace,
    c: Option<&CoedgeTrace>, d: &CoedgeTrace,
) -> Option<FaceMesh> {
    let s = patch.s;
    let options = patch.options;
    let (cols, rows) = (a.uv.len(), b.uv.len().max(d.uv.len()));
    if s.u_periodic()
        || s.v_periodic()
        || cols < 2
        || rows < 2
        || c.is_some_and(|c| cols != c.uv.len() || b.uv.len() != d.uv.len())
        || cols.checked_mul(rows)? > options.max_vertices
        || old.coedges.iter().any(|e| e.points.len() != e.uv.len())
    {
        return None;
    }
    let at = |j: usize, side: &CoedgeTrace| {
        (j * (side.uv.len() - 1) + (rows - 1) / 2) / (rows - 1)
    };
    let mut mesh = FaceMesh {
        positions: Vec::with_capacity(rows * cols),
        normals: Vec::with_capacity(rows * cols),
        triangles: Vec::with_capacity((rows - 1) * (cols - 1) * 2),
        coedges: old.coedges.clone(),
        deviation: old.deviation,
        refinement_exhausted: false,
    };
    let mut uv = Vec::with_capacity(rows * cols);
    for j in 0..rows {
        for i in 0..cols {
            let x = cols - 1 - i;
            let y = at(rows - 1 - j, d);
            let r = at(j, b);
            let u = i as f64 / (cols - 1) as f64;
            let end = |x, u| match c {
                Some(e) => e.uv[x],
                None => mix(d.uv[0], b.uv[b.uv.len() - 1], u),
            };
            let (param, point) = if j == 0 {
                (a.uv[i], Some(a.points[i]))
            } else if x == 0 {
                (b.uv[r], Some(b.points[r]))
            } else if j + 1 == rows {
                (end(x, u), Some(c.map_or(d.points[0], |e| e.points[x])))
            } else if i == 0 {
                (d.uv[y], Some(d.points[y]))
            } else {
                let v = j as f64 / (rows - 1) as f64;
                let p = mix(a.uv[i], end(x, u), v);
                let q = mix(d.uv[y], b.uv[r], u);
                let r = mix(mix(a.uv[0], b.uv[0], u), mix(d.uv[0], end(0, 1.), u), v);
                ([p[0] + q[0] - r[0], p[1] + q[1] - r[1]], None)
            };
            let (on, normal) = patch.sample(param)?;
            let p = point.unwrap_or(on);
            if crate::sphere::rounded(p, on).norm() > options.chord {
                return None;
            }
            mesh.positions.push(p);
            let normal = if c.is_none() && j + 1 == rows {
                patch.sample(mix(param, uv[(j - 1) * cols + i], 0.001))?.1
            } else {
                normal
            };
            mesh.normals.push(normal.unit()?.scale(patch.sign));
            uv.push(param);
        }
    }
    // 两种对角线可能分别顺着和横跨螺牙。选弦高小的一条，并用导出精度
    // 复核所有边、三角形重心及绕序，不能逐片翻转来隐藏网格折叠。
    let gap = |a, b| grid_gap(patch, &mesh.positions, &uv, a, b);
    let mut reversed = None;
    for j in 1..rows {
        for i in 1..cols {
            let w = j * cols + i;
            let (x, y, z) = (w - cols - 1, w - cols, w - 1);
            let ac = gap(x, w)?;
            let bd = gap(y, z)?;
            if ac.min(bd) > options.chord
                || gap(x, y)? > options.chord
                || gap(x, z)? > options.chord
                || (i + 1 == cols && gap(y, w)? > options.chord)
                || (j + 1 == rows && gap(z, w)? > options.chord)
            {
                return None;
            }
            let pair = if ac < bd {
                [[x, y, w], [x, w, z]]
            } else {
                [[x, y, z], [y, w, z]]
            };
            for mut tri in pair {
                if c.is_none() {
                    // 两侧点数不等时，较短一侧的同一点可能对应相邻两行。
                    let repeated = |a, b| tri.contains(&a) && tri.contains(&b);
                    if (j + 1 == rows && repeated(z, w))
                        || (i == 1 && at(rows - j, d) == at(rows - 1 - j, d) && repeated(x, z))
                        || (i + 1 == cols && at(j - 1, b) == at(j, b) && repeated(y, w))
                    {
                        continue;
                    }
                }
                check_grid_triangle(patch, &mesh, &uv, &mut tri, &mut reversed)?;
                mesh.triangles.push(tri);
            }
        }
    }
    patch.finish_grid(mesh, &uv)
}

fn has_fold(old: &FaceMesh) -> bool {
    old.triangles.iter().any(|tri| {
        let [a, b, c] = tri.map(|i| old.positions[i]);
        let [x, y, z] = tri.map(|i| old.normals[i]);
        b.vector_from(a).cross(c.vector_from(a)).dot(x + y + z) < 0.
    })
}

// 直纹面和双向弯曲的窄面都可能在短端翻面，即使原细分已经满足弦高。
fn folded_strip(patch: Patch, old: &FaceMesh) -> Option<FaceMesh> {
    let s = patch.s;
    let options = patch.options;
    if s.u_periodic() || s.v_periodic() {
        return None;
    }
    if !has_fold(old) {
        // 极点附近的窄片可能只在导出时翻转。单独翻片会让两片沿同一方向经过共边。
        // 按最终坐标和法线判断，仍由极点网格逐段核对原有边界和弦高。
        let rounded_fold = has_pole(s) && old.triangles.iter().any(|tri| {
            let [a, b, c] = tri.map(|i| crate::sphere::rounded(old.positions[i], Point3::new(0., 0., 0.)));
            let [u, v, w] = tri.map(|i| {
                let n = old.normals[i];
                Vector3::new(n.x as f32 as f64, n.y as f32 as f64, n.z as f32 as f64)
            });
            (b - a).cross(c - a).dot(u + v + w) <= 0.
        });
        return if rounded_fold { pole_grid(&patch, old) } else { None };
    }
    if let Some(along) = profile_axis(s) {
        return monotone_strip(&patch, old, along, StripOrder::FoldedTip).or_else(|| {
            patch.helix?;
            monotone_strip(&patch, old, along, StripOrder::Helix)
        });
    }
    if has_pole(s) && let Some(mesh) = pole_grid(&patch, old) {
        return Some(mesh);
    }
    if let Some(mesh) = monotone_strip(&patch, old, 0, StripOrder::Normal)
        .or_else(|| monotone_strip(&patch, old, 1, StripOrder::Normal))
        .or_else(|| curved_strip(&patch, old))
    {
        return Some(mesh);
    }

    // 极点两侧的共边可能在同一个三维接点横跨参数域的两端。
    // 保留两侧各自的参数，补齐收束的截线，不能直接跨过极点连弦。
    let edges = &old.coedges;
    if edges.is_empty() || edges.iter().map(|e| e.uv.len()).sum::<usize>() > MAX_CUTS {
        return None;
    }
    let (lines, mut gap) = projected_ring(&patch, edges)?;
    if !lines.iter().any(|line| {
        let [.., a, b] = line.as_slice() else { return false };
        (a[1] - b[1]).abs() > (patch.v[1] - patch.v[0]) * 0.5
    }) {
        return None;
    }
    // 投影后的折线（包括极点处补的末段）仍须贴合原三维共边。
    for (edge, line) in edges.iter().zip(&lines) {
        for (i, span) in line.windows(2).enumerate() {
            let a = edge.points[i];
            let b = edge.points.get(i + 1).copied().unwrap_or(a);
            for t in [0.25, 0.5, 0.75] {
                let p = patch.sample(mix(span[0], span[1], t))?.0;
                gap = gap.max(p.distance(a.translated(b.vector_from(a), t)));
                if gap > options.chord {
                    return None;
                }
            }
        }
    }
    let mut mesh = patch.build(&lines, true)?;
    mesh.deviation = gap;
    Some(mesh)
}

#[cfg(test)]
fn check_folded_ruled_trim<const N: usize>(
    uv: [Uv; N], spans: &[(usize, usize)], triangles: Vec<[usize; 3]>,
) {
    use cadmpeg_ir::geometry::nurbs::{NurbsPoleGrid, NurbsSurfaceAxis};
    use cadmpeg_ir::ids::CoedgeId;
    let rows = [0., 1.].map(|x| [0., 0.5, 1.].map(|y| Point3::new(x, y, 0.)).to_vec());
    let s = NurbsSurface::new(
        NurbsSurfaceAxis::new(1, vec![0., 0., 1., 1.], false),
        NurbsSurfaceAxis::new(2, vec![0., 0., 0., 1., 1., 1.], false),
        NurbsPoleGrid::Polynomial { rows: rows.to_vec() }, false,
    ).unwrap();
    let positions = uv.map(|[x, y]| Point3::new(x, y, 0.));
    let coedges = spans.iter().map(|&(a, b)| CoedgeTrace {
        coedge: CoedgeId::mint(&format!("test:ruled:edge#{a}")).unwrap(),
        points: (a..=b).map(|i| positions[i % N]).collect(),
        uv: (a..=b).map(|i| uv[i % N]).collect(),
        from_pcurve: false, derived: None,
    }).collect();
    let mut old = FaceMesh {
        coedges, positions: positions.to_vec(),
        normals: vec![Vector3::new(0., 0., -1.); N],
        triangles,
        deviation: 0., refinement_exhausted: false,
    };
    let folded = repair_strip(&s, None, Sense::Reversed, &old, Options::default());
    old.refinement_exhausted = true;
    let paired = repair_strip(&s, None, Sense::Reversed, &old, Options::default());
    assert!(paired.is_some());
    for mesh in [folded.unwrap(), paired.unwrap()] {
        assert_eq!(mesh.triangles.len(), N - 2);
        assert!(crate::sphere::matches_trim(&mesh));
        for tri in &mesh.triangles {
            let [a, b, c] = tri.map(|i| crate::sphere::rounded(mesh.positions[i], positions[0]));
            assert!((b - a).cross(c - a).z < 0.);
        }
    }
}

#[test]
fn folded_ruled_tip_keeps_both_segments_of_the_short_edge() {
    // 凹口被扇形跨过，原三角网格仍保留完整外环且弦高为零。
    // 末端的短边有两段，过早接到终点会把这两段单独连成退化片。
    check_folded_ruled_trim(
        [[0., 0.99], [0.01, 0.995], [0.02, 1.], [0.25, 0.5], [0.9, 0.], [0., 0.], [0., 0.5]],
        &[(0, 2), (2, 3), (3, 4), (4, 5), (5, 7)],
        vec![[4, 5, 6], [4, 6, 0], [4, 0, 1], [4, 1, 2], [4, 2, 3]],
    );
}

#[test]
fn folded_ruled_side_keeps_the_recess_below_the_return() {
    // 左边界先上升到 0.55，沿斜边折返到 0.4，再向上延伸。
    check_folded_ruled_trim(
        [
            [0., 0.], [0., 0.35], [0., 0.45], [0., 0.55], [0.15, 0.475], [0.3, 0.4],
            [0.3, 0.72], [0.3, 1.], [1., 0.96], [1., 0.7], [1., 0.4], [1., 0.],
        ],
        &[(0, 3), (3, 5), (5, 7), (7, 8), (8, 11), (11, 12)],
        (9..19).map(|i| [8, i % 12, (i + 1) % 12]).collect(),
    );
}

#[test]
fn folded_curved_strip_keeps_the_recess_at_either_end() {
    use cadmpeg_ir::geometry::nurbs::{NurbsPoleGrid, NurbsSurfaceAxis};
    use cadmpeg_ir::ids::CoedgeId;
    let point = |[x, y]: Uv| Point3::new(x, y, 0.01 * x * y);
    let rows = [0., 0.5, 1.].map(|x| [0., 0.25, 0.75, 1.].map(|y| point([x, y])).to_vec());
    let s = NurbsSurface::new(
        NurbsSurfaceAxis::new(2, vec![0., 0., 0., 1., 1., 1.], false),
        NurbsSurfaceAxis::new(2, vec![0., 0., 0., 0.5, 1., 1., 1.], false),
        NurbsPoleGrid::Polynomial { rows: rows.to_vec() }, false,
    ).unwrap();
    // 从宽端推进会提前耗尽右侧短边。分段点也可能在导出时与前一点重合。
    for split in [false, true] {
        let mut uv = vec![[0.8, 0.], [0., 0.2], [0.3, 0.4], [0.3, 0.8],
                          [0.2, 1.], [0.5, 0.7], [1., 0.3]];
        if split {
            uv.insert(3, [0.3, 0.400000001]);
        }
        let n = uv.len();
        let positions: Vec<_> = uv.iter().copied().map(point).collect();
        let old = FaceMesh {
            coedges: (0..n).map(|i| CoedgeTrace {
                coedge: CoedgeId::mint(&format!("test:strip:edge#{i}")).unwrap(),
                points: vec![positions[i], positions[(i + 1) % n]],
                uv: vec![uv[i], uv[(i + 1) % n]],
                from_pcurve: false, derived: None,
            }).collect(),
            positions, normals: vec![Vector3::new(0., 0., -1.); n],
            triangles: (2..n).map(|i| [1, i, (i + 1) % n]).collect(),
            deviation: 0., refinement_exhausted: false,
        };
        let mesh = repair_strip(&s, None, Sense::Reversed, &old, Options::default())
            .expect("应从窄端接回凹口");
        assert!(crate::sphere::matches_trim(&mesh));
        assert_eq!(mesh.triangles.len(), 5);
        for tri in &mesh.triangles {
            let [a, b, c] = tri.map(|i| crate::sphere::rounded(mesh.positions[i], old.positions[0]));
            assert!((b - a).cross(c - a).z < 0.);
        }
    }
}

#[test]
fn folded_pole_keeps_both_sides_and_emits_a_single_fan() {
    use cadmpeg_ir::geometry::nurbs::{NurbsPoleGrid, NurbsSurfaceAxis};
    use cadmpeg_ir::ids::CoedgeId;
    // 整条 v=1 收束到一个顶点。两条侧边从不同 U 抵达，分段数也不同。
    let point = |[u, v]: Uv| Point3::new(u * (1. - v), v, 0.);
    let rows = [0., 0.5, 1.].map(|u| [0., 0.5, 1.].map(|v| point([u, v])).to_vec());
    let axis = || NurbsSurfaceAxis::new(2, vec![0., 0., 0., 1., 1., 1.], false);
    let s = NurbsSurface::new(
        axis(), axis(), NurbsPoleGrid::Polynomial { rows: rows.to_vec() }, false,
    ).unwrap();
    let coedges = [
        (0..=8).map(|i| [i as f64 / 8., 0.]).collect::<Vec<_>>(),
        (0..=9).map(|i| [1., i as f64 / 9.]).collect(),
        (0..=8).rev().map(|i| [0., i as f64 / 8.]).collect(),
    ].into_iter().enumerate().map(|(i, uv)| CoedgeTrace {
        coedge: CoedgeId::mint(&format!("test:pole:edge#{i}")).unwrap(),
        points: uv.iter().copied().map(point).collect(),
        uv, from_pcurve: false, derived: None,
    }).collect();
    let old = FaceMesh {
        coedges, positions: [[0., 0.], [0., 1.], [1., 0.]].map(point).to_vec(),
        normals: vec![Vector3::new(0., 0., 1.); 3],
        triangles: vec![[0, 1, 2]], deviation: 0., refinement_exhausted: false,
    };
    let mesh = repair_strip(&s, None, Sense::Forward, &old, Options::default())
        .expect("极点两侧不能直接跨参数域连弦");
    assert!(crate::sphere::matches_trim(&mesh));
    let mut area = 0.;
    for tri in &mesh.triangles {
        let [a, b, c] = tri.map(|i| crate::sphere::rounded(mesh.positions[i], old.positions[0]));
        let cross = (b - a).cross(c - a).z;
        assert!(cross > 0.);
        area += cross * 0.5;
    }
    assert!((area - 0.5).abs() < 1e-7);
}

// 窄带横向只有一段，沿含内节点的方向推进。凹口可能出现在任一端，
// 从一端先连最短弦无法覆盖另一端时，反向拼接并重做全部校验。
fn curved_axis(s: &NurbsSurface) -> Option<usize> {
    if s.u_periodic() || s.v_periodic() || s.u_count() <= 2 || s.v_count() <= 2 {
        return None;
    }
    match (s.u_count() > s.u_degree() as usize + 1, s.v_count() > s.v_degree() as usize + 1) {
        (false, true) => Some(1),
        (true, false) => Some(0),
        _ => None,
    }
}

fn curved_strip(patch: &Patch, old: &FaceMesh) -> Option<FaceMesh> {
    let along = curved_axis(patch.s)?;
    monotone_strip(patch, old, along, StripOrder::FromLow)
        .or_else(|| monotone_strip(patch, old, along, StripOrder::FromHigh))
}

enum StripOrder {
    Normal,
    FoldedTip,
    FromLow,
    FromHigh,
    Helix,
}

// 按轮廓参数单调的两条裁剪路径拼接，保留每一段原始共边。
// 直纹面翻面时，两侧均推进到末段才接终点，避免把短边自身的相邻两段连成一片。
fn monotone_strip(
    patch: &Patch,
    old: &FaceMesh,
    along: usize,
    order: StripOrder,
) -> Option<FaceMesh> {
    let folded_tip = matches!(order, StripOrder::FoldedTip);
    let helix = matches!(order, StripOrder::Helix);
    let directed = matches!(order, StripOrder::FromLow | StripOrder::FromHigh) || helix;
    let minimum = if helix { 3 } else { 4 };
    if old.coedges.len() < minimum {
        return None;
    }
    let mut uv = Vec::new();
    let mut mesh = FaceMesh {
        positions: Vec::new(),
        normals: Vec::new(),
        triangles: Vec::new(),
        coedges: old.coedges.clone(),
        deviation: old.deviation,
        refinement_exhausted: false,
    };
    // 与有向边校验使用同一导出坐标。只合并相邻的零长段，保留原共边轨迹。
    let key = crate::sphere::vertex_key;
    let mut prev = key(*old.coedges.last()?.points.last()?);
    for e in &old.coedges {
        if e.uv.len() < 2 || e.uv.len() != e.points.len() {
            return None;
        }
        for (&param, &p) in e.uv.iter().zip(&e.points).skip(1) {
            let (on, n) = patch.sample(param)?;
            if crate::sphere::rounded(p, on).norm() > patch.options.chord {
                return None;
            }
            if directed && key(p) == prev {
                continue;
            }
            prev = key(p);
            uv.push(param);
            mesh.positions.push(p);
            mesh.normals.push(n.unit()?.scale(patch.sign));
        }
    }
    let len = uv.len();
    if len < 3 || len > patch.options.max_vertices {
        return None;
    }
    let lo = (0..len).min_by(|&i, &j| uv[i][along].total_cmp(&uv[j][along]))?;
    let hi = (0..len).max_by(|&i, &j| uv[i][along].total_cmp(&uv[j][along]))?;
    // 直纹面按参数中点推进，避免跨越相邻螺距。双向弯曲时短端
    // 可能连续多段近似恒参，选较短的横向连线，避免沿同一侧连成扇形。
    let ruled = profile_axis(patch.s).is_some();
    let mut pending = Vec::new();
    let valid = |i: usize, j: usize, k: usize| {
        let [a, b, c] = [i, j, k].map(|l| uv[l]);
        // 候选片的边 z → x 或 y → z 与原有向边相反，翻到面法线后必须一致。
        ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * patch.sign < 0.
    };
    let mut connect = |a: &[usize], b: &[usize]| {
        let (mut i, mut j) = (0, 0);
        while i + 1 < a.len() || j + 1 < b.len() {
            let (x, y) = (a[i], b[j]);
            let z = if j + 1 == b.len()
                || (i + 1 < a.len() && if (folded_tip || directed) && (i + 2 == a.len() || j + 2 == b.len()) {
                    i + 2 < a.len()
                } else if directed && (i == 0) != (j == 0) {
                    i == 0
                } else if directed && valid(x, y, a[i + 1]) != valid(x, y, b[j + 1]) {
                    valid(x, y, a[i + 1])
                } else if ruled {
                    uv[x][along] + uv[a[i + 1]][along] < uv[y][along] + uv[b[j + 1]][along]
                } else {
                    mesh.positions[y].distance(mesh.positions[a[i + 1]])
                        < mesh.positions[x].distance(mesh.positions[b[j + 1]])
                })
            {
                i += 1;
                a[i]
            } else {
                j += 1;
                b[j]
            };
            if x != y && z != x && z != y {
                pending.push([x, y, z]);
            }
        }
    };
    let mut side = |step: usize| {
        let mut path = vec![lo];
        let mut i = lo;
        while i != hi {
            i = (i + step) % len;
            path.push(i);
        }
        // 起止端均允许一段轮廓参数恒定的母线。
        let n = path.len();
        let v = |k: usize| uv[path[k]][along];
        // 斜切的螺纹端部可沿角度略微折返，甚至只剩三条边。按原环顺序
        // 逐段选择有向连接，再检查所有三角形与边界，不把短端单独切成扇形。
        if !helix && let Some(peak) = (1..n - 2).find(|&k| v(k + 1) <= v(k)) {
            if !folded_tip || v(peak + 1) == v(peak) {
                return None;
            }
            // 斜切边向后折返时，先沿母线方向把凸出的部分分出来，
            // 再用同一条内部弦连接主带。两部分一起检查方向、弦高和外环。
            let valley = (peak + 1..n - 1).find(|&k| v(k + 1) > v(k))?;
            let low = (0..peak).rev().find(|&k| v(k) <= v(valley))?;
            if (valley..n - 2).any(|k| v(k + 1) <= v(k)) {
                return None;
            }
            let left = &path[low..=peak];
            let right: Vec<_> = path[peak..=valley].iter().rev().copied().collect();
            if step == 1 {
                connect(left, &right);
            } else {
                connect(&right, left);
            }
            path.drain(low + 1..valley);
        }
        Some(path)
    };
    let mut a = side(1)?;
    let mut b = side(len - 1)?;
    if matches!(order, StripOrder::FromHigh) {
        a.reverse();
        b.reverse();
        connect(&b, &a);
    } else {
        connect(&a, &b);
    }
    // 斜切牙面横向连线也可能超弦高。优先对分误差最大的边，两侧
    // 必须复用同一个中点。原共边只能在三角化前统一采样。
    let mut mids = std::collections::HashMap::new();
    let mut reversed = None;
    while let Some(mut tri) = pending.pop() {
        let [x, y, z] = tri;
        let mut worst = patch.options.chord;
        let mut split = None;
        for (i, j, k) in [(x, y, z), (y, z, x), (z, x, y)] {
            let gap = grid_gap(patch, &mesh.positions, &uv, i, j)?;
            if gap > worst {
                worst = gap;
                split = Some((i, j, k));
            }
        }
        if let Some((i, j, k)) = split {
            let key = (i.min(j), i.max(j));
            if key.1 < len && (key.1 - key.0 == 1 || key == (0, len - 1)) {
                return None;
            }
            let mid = if let Some(&m) = mids.get(&key) {
                m
            } else {
                let m = uv.len();
                if m >= patch.options.max_vertices {
                    return None;
                }
                let p = mix(uv[i], uv[j], 0.5);
                let (point, n) = patch.sample(p)?;
                uv.push(p);
                mesh.positions.push(point);
                mesh.normals.push(n.unit()?.scale(patch.sign));
                mids.insert(key, m);
                m
            };
            pending.push([i, mid, k]);
            pending.push([mid, j, k]);
        } else {
            check_grid_triangle(patch, &mesh, &uv, &mut tri, &mut reversed)?;
            mesh.triangles.push(tri);
        }
    }
    patch.finish_grid(mesh, &uv)
}

fn grid_gap(patch: &Patch, points: &[Point3], uv: &[Uv], a: usize, b: usize) -> Option<f64> {
    let m = patch.sample(mix(uv[a], uv[b], 0.5))?.0;
    let [x, y] = [a, b].map(|i| crate::sphere::rounded(points[i], m));
    Some((x + y).norm() * 0.5)
}

fn check_grid_triangle(
    patch: &Patch,
    mesh: &FaceMesh,
    uv: &[Uv],
    tri: &mut [usize; 3],
    reversed: &mut Option<bool>,
) -> Option<()> {
    let options = patch.options;
    let [a, b, c] = tri.map(|i| uv[i]);
    let det = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    let reverse = det * patch.sign < 0.;
    if det == 0. || *reversed.get_or_insert(reverse) != reverse {
        return None;
    }
    if reverse {
        tri.swap(1, 2);
    }
    let m = patch.sample(mix(mix(a, b, 0.5), c, 1. / 3.))?.0;
    let [a, b, c] = tri.map(|i| crate::sphere::rounded(mesh.positions[i], m));
    let [u, v, w] = tri.map(|i| mesh.normals[i]);
    if (a + b + c).norm() > 3. * options.chord
        || (b - a).cross(c - a).dot(u + v + w) <= 0.
        || u.dot(v).min(v.dot(w)).min(w.dot(u)) < options.angle.cos()
    {
        return None;
    }
    Some(())
}
pub(super) fn mesh(
    index: &ModelIndex,
    face: &Face,
    options: Options,
    early: bool,
    ir: &cadmpeg_ir::CadIr,
) -> Option<FaceMesh> {
    let SurfaceGeometry::Procedural {
        cache: Some(SolvedSurfaceGeometry::Nurbs(s)),
        ..
    } = &index
        .surfaces(face.surface.as_str(), StandardIndex)?
        .geometry
    else {
        return None;
    };
    let loops = face.loops.boundary()?;
    let pierced = match loops.len() {
        0 => return None,
        1 => false,
        _ => true,
    };
    if (early && !s.u_periodic()) || s.v_periodic() || (pierced && s.u_periodic()) {
        return None;
    }
    let patch = Patch::new(s, face.sense, options);
    let mut curves = Vec::new();
    let mut gap = 0.0_f64;
    let mut trace = None;
    let mut start = 0;
    let mut long_ring = false;
    for id in loops {
        let LoopBoundary::Ring(ring) = &index.loops(id.as_str(), StandardIndex)?.boundary else {
            return None;
        };
        // 多段单环也可能在同一截线上反复进出。与孔口一样共用列顶点，
        // 保留周期面和多环面的原限制，不让长环消耗任意数量的采样。
        let ids = ring.coedges();
        long_ring = ids.len() > SIMPLE_RING;
        if long_ring && (pierced || s.u_periodic() || ids.len() > MAX_CUTS) {
            return None;
        }
        let Some((lines, offset)) = patch.ring(index, ring, early) else {
            if early || pierced {
                return None;
            }
            break;
        };
        let end = start + ids.len();
        // 只反求有偏移的环。外轮廓和每个孔各自闭合，禁止跨环补线。
        if offset > options.chord && !early
            && let Some(edges) = trace.get_or_insert_with(|| shared_edges(ir, face, options, long_ring))
            && let Some(group) = edges.get(start..end)
            // 采样器可将过极点的闭环起点移至正常接点。只接受同向的循环轮换。
            && let Some(k) = ids.iter().position(|id| id == &group[0].coedge)
            && group.iter().map(|c| &c.coedge).eq(ids[k..].iter().chain(&ids[..k]))
            && let Some((projected, residual)) = projected_ring(&patch, group)
        {
            gap = gap.max(residual);
            curves.extend(projected);
        } else {
            gap = gap.max(offset);
            curves.extend(lines);
        }
        start = end;
    }
    if let Some(mut mesh) = patch.build(&curves, pierced || long_ring) {
        // 源文件的三维边可能不在支撑面上。保留已闭合的曲面并上报实测偏差，
        // 避免无法反求时整面消失，或将未对齐的边界误判为达标。
        mesh.deviation = mesh.deviation.max(gap);
        return Some(mesh);
    }
    if early || pierced || trace.is_some() {
        return None;
    }
    let edges = shared_edges(ir, face, options, long_ring)?;
    let (lines, residual) = projected_ring(&patch, &edges)?;
    let mut mesh = patch.build(&lines, long_ring)?;
    mesh.deviation = mesh.deviation.max(residual);
    Some(mesh)
}

fn shared_edges(
    ir: &cadmpeg_ir::CadIr,
    face: &Face,
    options: Options,
    long_ring: bool,
) -> Option<Vec<CoedgeTrace>> {
    // 仅使用细采样的共享边，内部三角形由下方重新生成。
    let trace = cadmpeg_tessellate::Tessellator::new(
        ir,
        Options {
            max_vertices: 1,
            chord: options.chord * 0.1,
            angle: options.angle * 0.2,
            ..options
        },
    )
    .face(&face.id)
    .ok()?;
    if trace.coedges.is_empty() || (!long_ring && trace.coedges.len() > SIMPLE_RING)
        || (long_ring && trace.coedges.iter().map(|c| c.uv.len()).sum::<usize>() > MAX_CUTS)
    {
        return None;
    }
    Some(trace.coedges)
}

fn projected_ring(
    patch: &Patch,
    edges: &[CoedgeTrace],
) -> Option<(Vec<Vec<Uv>>, f64)> {
    let options = patch.options;
    // 缓存参数用作初值时，需先消除拟合偏移，再判断共边的弦高。
    let tolerance = options.chord * if patch.taper.is_some() { 0.001 } else { 0.5 };
    let mut lines = Vec::new();
    let mut residual = 0.0_f64;
    for c in edges {
        let mut line = c.uv.clone();
        if line.len() != c.points.len() {
            return None;
        }
        for (uv, p) in line.iter_mut().zip(&c.points) {
            // 曲线的参数采样可能与三维边不同步。只沿局部切平面反求，
            // 以原三维边的距离判定收敛，不允许投到参数域外。
            for _ in 0..8 {
                let (point, du, dv) = patch.partials(uv[0], uv[1])?;
                let d = p.vector_from(point);
                if d.norm() <= tolerance {
                    break;
                }
                let n = du.cross(dv);
                let det = n.dot(n);
                if det <= 0. {
                    return None;
                }
                uv[0] = (uv[0] + d.cross(dv).dot(n) / det).clamp(patch.u[0], patch.u[1]);
                uv[1] = (uv[1] + du.cross(d).dot(n) / det).clamp(patch.v[0], patch.v[1]);
            }
            residual = residual.max(patch.sample(*uv)?.0.distance(*p));
            if residual > options.chord {
                return None;
            }
        }
        lines.push(line);
    }
    for i in 0..lines.len() {
        let end = *lines[(i + 1) % lines.len()].first()?;
        let line = &mut lines[i];
        if patch
            .sample(*line.last()?)?
            .0
            .distance(patch.sample(end)?.0)
            > options.chord
        {
            return None;
        }
        line.push(end);
    }
    Some((lines, residual))
}
