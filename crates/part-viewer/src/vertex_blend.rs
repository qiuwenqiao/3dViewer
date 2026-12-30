//! 无控制网的八边顶点过渡面。只有两侧原件独立采样可以互证时才重建。
//! 这是预览近似，不能用于恢复建模特征或输出精确曲面。
use cadmpeg_codec_inventor::Facets;
use cadmpeg_ir::{
    CadIr,
    eval::{admission::EvaluationAdmission::Standard, model_curve_point_by_id},
    geometry::{SurfaceGeometry, procedural_surfaces::ProceduralSurfaceDefinition},
    ids::FaceId,
    index::{ModelIndex, StandardIndex},
    math::{Point3, Vector3},
    topology::{EdgeCarrier, Face, LoopBoundary, Sense},
};
use cadmpeg_tessellate::{FaceMesh, Options};
use std::collections::HashMap;

fn point([x, y, z]: [f32; 3]) -> Point3 {
    Point3::new(x.into(), y.into(), z.into())
}
fn mirror(p: Point3) -> Point3 {
    Point3::new(-p.x, p.y, p.z)
}
fn reflected(n: Vector3) -> Vector3 {
    Vector3::new(-n.x, n.y, n.z)
}
type Uv = [f64; 2];

struct Patch {
    origin: Point3,
    x: Vector3,
    y: Vector3,
    axis: Vector3,
    sites: Vec<Uv>,
    coeff: Vec<f64>,
}

// 三次径向基 |p-q|³ 及其导数。行是求值点的高度和两个偏导，
// 列是约束点的值和两个偏导。附加仿射项使平面能够精确再现。
fn kernel([u, v]: Uv, [a, b]: Uv) -> [[f64; 3]; 3] {
    let (x, y) = (u - a, v - b);
    let r = (x * x + y * y).sqrt();
    let s = if r == 0. { 0. } else { 3. / r };
    [
        [r * r * r, -3. * r * x, -3. * r * y],
        [3. * r * x, -3. * r - s * x * x, -s * x * y],
        [3. * r * y, -s * x * y, -3. * r - s * y * y],
    ]
}
fn solve(mut rows: Vec<Vec<f64>>) -> Option<Vec<f64>> {
    let n = rows.len();
    for k in 0..n {
        let pivot = (k..n).max_by(|&i, &j| rows[i][k].abs().total_cmp(&rows[j][k].abs()))?;
        rows.swap(k, pivot);
        let (upper, lower) = rows.split_at_mut(k + 1);
        let row = &mut upper[k];
        let d = row[k];
        if d.abs() < 1e-12 {
            return None;
        }
        for x in &mut row[k..] {
            *x /= d
        }
        for r in lower {
            let f = r[k];
            for (x, y) in r[k..].iter_mut().zip(&row[k..]) {
                *x -= f * y
            }
        }
    }
    let mut c = vec![0.; n];
    for k in (0..n).rev() {
        c[k] = rows[k][n] - (k + 1..n).map(|i| rows[k][i] * c[i]).sum::<f64>();
        if !c[k].is_finite() {
            return None;
        }
    }
    Some(c)
}

impl Patch {
    fn uv(&self, p: Point3) -> Uv {
        let d = p.vector_from(self.origin);
        [d.dot(self.x), d.dot(self.y)]
    }
    fn fit(data: &Facets, axis: Vector3) -> Option<Self> {
        let x = axis.cross(Vector3::new(0., 1., 0.)).unit()?;
        let y = axis.cross(x);
        let mut patch = Self {
            origin: point(data.positions[0]),
            x,
            y,
            axis,
            sites: vec![],
            coeff: vec![],
        };
        patch.sites = data.positions.iter().map(|&p| patch.uv(point(p))).collect();
        let n = 3 * patch.sites.len();
        let mut a = vec![vec![0.; n + 4]; n + 3];
        for (i, &p) in patch.sites.iter().enumerate() {
            let [u, v] = p;
            let [nx, ny, nz] = data.normals[i].map(f64::from);
            let normal = Vector3::new(nx, ny, nz);
            let cos = normal.dot(axis);
            if cos < 0.5 {
                return None;
            }
            let z = point(data.positions[i]).vector_from(patch.origin).dot(axis);
            for (j, &q) in patch.sites.iter().enumerate() {
                for (k, r) in kernel(p, q).iter().enumerate() {
                    a[3 * i + k][3 * j..3 * j + 3].copy_from_slice(r)
                }
            }
            for (k, r) in [
                [1., u, v, z],
                [0., 1., 0., -normal.dot(x) / cos],
                [0., 0., 1., -normal.dot(y) / cos],
            ]
            .iter()
            .enumerate()
            {
                a[3 * i + k][n..].copy_from_slice(r);
                for j in 0..3 {
                    a[n + j][3 * i + k] = r[j]
                }
            }
        }
        patch.coeff = solve(a)?;
        Some(patch)
    }
    fn sample(&self, uv: Uv) -> Option<(Point3, Vector3)> {
        let [u, v] = uv;
        let c = &self.coeff[self.sites.len() * 3..];
        let mut values = [c[0] + u * c[1] + v * c[2], c[1], c[2]];
        for (&q, c) in self.sites.iter().zip(self.coeff.chunks_exact(3)) {
            for (s, r) in values.iter_mut().zip(kernel(uv, q)) {
                *s += c[0] * r[0] + c[1] * r[1] + c[2] * r[2];
            }
        }
        let [h, dx, dy] = values;
        if !h.is_finite() {
            return None;
        }
        let p = self
            .origin
            .translated(self.x, u)
            .translated(self.y, v)
            .translated(self.axis, h);
        Some((p, (self.axis - self.x.scale(dx) - self.y.scale(dy)).unit()?))
    }
}

// 只认与当前单环相连的实际三维曲线。逐段限弦高、限步长，
// 并检查两套独立拟合在原边和中点上都没有漂离。
fn boundary(
    index: &ModelIndex,
    face: &Face,
    patch: &Patch,
    other: &Patch,
    opt: Options,
) -> Option<Vec<Uv>> {
    let loops = face.loops.boundary()?;
    if loops.len() != 1 {
        return None;
    }
    let id = loops.into_iter().next()?;
    let LoopBoundary::Ring(ring) = &index.loops(id.as_str(), StandardIndex)?.boundary else {
        return None;
    };
    if ring.coedges().len() != 8 {
        return None;
    }
    let mut path = Vec::new();
    for cid in ring.coedges() {
        let c = index.coedges(cid.as_str(), StandardIndex)?;
        let edge = index.edges(c.edge.as_str(), StandardIndex)?;
        let EdgeCarrier::Bounded(curve, range) = &edge.carrier else {
            return None;
        };
        let [mut a, mut b]: [f64; 2] = (*range).into();
        if c.sense == Sense::Reversed {
            std::mem::swap(&mut a, &mut b)
        }
        let at = |t| {
            Some(
                model_curve_point_by_id(Standard, index, curve, t)
                    .ok()?
                    .get(),
            )
        };
        let mut stack = vec![(a, at(a)?, b, at(b)?, 0)];
        while let Some((l, p, r, q, d)) = stack.pop() {
            if path.len() > 768 || d > 14 {
                return None;
            }
            let t = (l + r) * 0.5;
            let m = at(t)?;
            if p.distance(q) > opt.chord * 5.
                || (p.vector_from(m) + q.vector_from(m)).norm() > opt.chord * 0.2
                || d < 2
            {
                stack.extend([(t, m, r, q, d + 1), (l, p, t, m, d + 1)]);
                continue;
            }
            for (w, uv) in [
                (p, patch.uv(p)),
                (m, patch.uv(p.translated(q.vector_from(p), 0.5))),
                (q, patch.uv(q)),
            ] {
                let (on, _) = patch.sample(uv)?;
                if on.distance(w) > opt.chord
                    || other.sample(other.uv(mirror(w)))?.0.distance(mirror(w)) > opt.chord
                {
                    return None;
                }
            }
            path.push((p, q));
        }
    }
    for i in 0..path.len() {
        if path[i].1.distance(path[(i + 1) % path.len()].0) > 1e-5 {
            return None;
        }
    }
    Some(path.into_iter().map(|(p, _)| patch.uv(p)).collect())
}

// 在共同切平面逐列扫描。保留原件内点及每个裁剪转折处，
// 纵向分割以同一坐标网格为准，避免相邻条带接缝开裂。
fn build(p: &Patch, peer: &Patch, ring: &[Uv], opt: Options) -> Option<FaceMesh> {
    // 边界和显示采样可能只差几个单精度末位。在生成条带前合并，
    // 避免导出到浏览器后极窄的三角形翻向。合并幅度受弦高预算限制。
    let scale = [p.origin.x, p.origin.y, p.origin.z]
        .into_iter()
        .map(f64::abs)
        .fold(1., f64::max);
    let spacing = (scale * f64::from(f32::EPSILON) * 8.).min(opt.chord * 0.01);
    let mut cuts: Vec<_> = ring.iter().chain(&p.sites).map(|v| v[0]).collect();
    let sort = |v: &mut Vec<f64>| {
        v.sort_by(f64::total_cmp);
        v.dedup_by(|a, b| (*a - *b).abs() < spacing)
    };
    sort(&mut cuts);
    let mut mesh = FaceMesh {
        positions: vec![],
        normals: vec![],
        triangles: vec![],
        coedges: vec![],
        deviation: 0.,
        refinement_exhausted: false,
    };
    let step = opt.chord * 5.;
    let limit = opt.max_vertices.min(40000);
    for w in cuts.windows(2) {
        let mid = (w[0] + w[1]) * 0.5;
        let mut hits = Vec::new();
        for i in 0..ring.len() {
            let [x, y] = ring[i];
            let [u, v] = ring[(i + 1) % ring.len()];
            if (x > mid) == (u > mid) {
                continue;
            }
            hits.push([w[0], w[1]].map(|k| y + (v - y) * ((k - x) / (u - x)).clamp(0., 1.)))
        }
        if hits.len() % 2 != 0 {
            return None;
        }
        hits.sort_by(|a, b| (a[0] + a[1]).total_cmp(&(b[0] + b[1])));
        if hits
            .windows(2)
            .any(|s| s[0][0] > s[1][0] + 1e-8 || s[0][1] > s[1][1] + 1e-8)
        {
            return None;
        }
        for bounds in hits.chunks_exact(2) {
            let mut columns = [Vec::new(), Vec::new()];
            for (k, col) in columns.iter_mut().enumerate() {
                let (x, a, b) = (w[k], bounds[0][k], bounds[1][k]);
                if b - a > step * 256. {
                    return None;
                }
                let mut ys = vec![a, b];
                for j in 1..=((b - a) / step) as usize {
                    ys.push(a + j as f64 * step)
                }
                for &[u, y] in ring.iter().chain(&p.sites) {
                    if (u - x).abs() < spacing && y > a && y < b {
                        ys.push(y)
                    }
                }
                sort(&mut ys);
                for y in ys {
                    if mesh.positions.len() >= limit {
                        return None;
                    }
                    let (pt, n) = p.sample([x, y])?;
                    col.push((mesh.positions.len(), y));
                    mesh.positions
                        .push(point([pt.x as f32, pt.y as f32, pt.z as f32]));
                    mesh.normals.push(n);
                }
            }
            let [a, b] = columns;
            let (mut i, mut j) = (0, 0);
            while i + 1 < a.len() || j + 1 < b.len() {
                let (l, r) = (a[i].0, b[j].0);
                let next = if j + 1 == b.len() || (i + 1 < a.len() && a[i + 1].1 < b[j + 1].1) {
                    i += 1;
                    a[i].0
                } else {
                    j += 1;
                    b[j].0
                };
                mesh.triangles.push([l, r, next]);
            }
        }
    }
    if mesh.triangles.is_empty() {
        return None;
    }
    for t in &mesh.triangles {
        let [a, b, c] = t.map(|i| mesh.positions[i]);
        let normal = b.vector_from(a).cross(c.vector_from(a));
        if !t.iter().all(|&i| normal.dot(mesh.normals[i]) > 0.) {
            return None;
        }
        let mut check = |q: Point3| -> Option<()> {
            let (on, n) = p.sample(p.uv(q))?;
            let (other, n2) = peer.sample(peer.uv(mirror(q)))?;
            let d = q.distance(on).max(mirror(q).distance(other));
            if d > opt.chord || n.dot(reflected(n2)) < opt.angle.cos() {
                return None;
            }
            mesh.deviation = mesh.deviation.max(d);
            Some(())
        };
        check(a)?;
        check(b)?;
        check(c)?;
        check(a.translated(b.vector_from(a) + c.vector_from(a), 1. / 3.))?;
        for k in 0..3 {
            let (u, v) = (t[k], t[(k + 1) % 3]);
            if mesh.normals[u].dot(mesh.normals[v]) < opt.angle.cos() {
                return None;
            }
            let x = mesh.positions[u];
            check(x.translated(mesh.positions[v].vector_from(x), 0.5))?;
        }
    }
    Some(mesh)
}

pub(super) fn mesh(
    ir: &CadIr,
    index: &ModelIndex,
    face: &Face,
    display: &HashMap<FaceId, Facets>,
    opt: Options,
) -> Option<FaceMesh> {
    let candidate = |f: &Face| -> Option<&Facets> {
        let SurfaceGeometry::Procedural {
            construction,
            cache: None,
        } = &index.surfaces(f.surface.as_str(), StandardIndex)?.geometry
        else {
            return None;
        };
        let src = ir
            .geometry
            .procedural_surfaces
            .iter()
            .find(|s| s.id == *construction)?;
        let ProceduralSurfaceDefinition::VertexBlend(blend) = src.definition() else {
            return None;
        };
        if blend.construction().boundaries.len() != 8
            || f64::from(blend.construction().fit_tolerance) > opt.chord * 0.5
        {
            return None;
        }
        let data = display.get(&f.id)?;
        ((16..=96).contains(&data.positions.len()) && data.normals.len() == data.positions.len())
            .then_some(data)
    };
    let data = candidate(face)?;
    let points: Vec<_> = data.positions.iter().map(|&q| point(q)).collect();
    // 先用共有顶点识别关于 YZ 平面对称的面，必须各有独立采样。
    // 同一份网格的镜像副本不能拿来验证自身。
    for f in ir.geometry.faces.iter().filter(|f| f.id != face.id) {
        let Some(other) = candidate(f) else { continue };
        let matched = points
            .iter()
            .filter(|&&p| {
                other
                    .positions
                    .iter()
                    .any(|&q| mirror(p).distance(point(q)) < 1e-5)
            })
            .count();
        let smaller = points.len().min(other.positions.len());
        if matched < smaller / 2 || matched + 4 > smaller {
            continue;
        }
        let sum = data.normals.iter().fold(Vector3::new(0., 0., 0.), |s, q| {
            let [x, y, z] = q.map(f64::from);
            s + Vector3::new(x, y, z)
        });
        let axis = sum.unit()?;
        let own = Patch::fit(data, axis)?;
        let peer = Patch::fit(other, reflected(axis))?;
        for (src, dst) in [(data, &peer), (other, &own)] {
            for (&q, &n) in src.positions.iter().zip(&src.normals) {
                let x = mirror(point(q));
                let (v, t) = dst.sample(dst.uv(x))?;
                let [a, b, c] = n.map(f64::from);
                if x.distance(v) > opt.chord * 0.5
                    || t.dot(reflected(Vector3::new(a, b, c))) < opt.angle.cos()
                {
                    return None;
                }
            }
        }
        let ring = boundary(index, face, &own, &peer, opt)?;
        boundary(index, f, &peer, &own, opt)?;
        let result = build(&own, &peer, &ring, opt)?;
        return super::inventor::similar_area(&result, data).then_some(result);
    }
    None
}

#[test]
fn vertex_blend_survives_viewer_precision() {
    let (part, sketch) =
        super::inventor::read(include_bytes!("../../../tests/fixtures/vertex-blend.ipt")).unwrap();
    let (ir, _, _) = part.into_parts();
    let index = ModelIndex::new_model_only(&ir);
    for id in [469, 901] {
        let m = mesh(
            &ir,
            &index,
            &ir.geometry.faces[id],
            &sketch.facets,
            Options::default(),
        )
        .expect("两侧过渡面均应收敛");
        for t in &m.triangles {
            let [a, b, c] = t.map(|i| {
                let p = m.positions[i];
                point([p.x as f32, p.y as f32, p.z as f32])
            });
            let n = b.vector_from(a).cross(c.vector_from(a));
            assert!(
                t.iter().all(|&i| n.dot(m.normals[i]) > 0.),
                "面 {id} 单精度翻转或退化"
            );
        }
    }
}

#[test]
fn independent_samples_required_for_vertex_blend() {
    let (part, mut sketch) =
        super::inventor::read(include_bytes!("../../../tests/fixtures/vertex-blend.ipt")).unwrap();
    let (ir, _, _) = part.into_parts();
    let index = ModelIndex::new_model_only(&ir);
    let face = &ir.geometry.faces[469];
    let peer = &ir.geometry.faces[901].id;
    let build = |data: &HashMap<FaceId, Facets>| mesh(&ir, &index, face, data, Options::default());
    let result = build(&sketch.facets).expect("独立采样及八条解析边界均应通过");
    assert!(result.deviation > 0. && result.deviation <= Options::default().chord);
    let mut original = sketch.facets.remove(peer).unwrap();
    assert!(build(&sketch.facets).is_none());
    original.positions[15][2] += 0.2;
    sketch.facets.insert(peer.clone(), original);
    assert!(build(&sketch.facets).is_none());
    let m = &sketch.facets[&face.id];
    let reflect = |&[x, y, z]: &[f32; 3]| [-x, y, z];
    let copy = Facets {
        positions: m.positions.iter().map(reflect).collect(),
        normals: m.normals.iter().map(reflect).collect(),
        triangles: m.triangles.iter().map(|&[a, b, c]| [a, c, b]).collect(),
    };
    sketch.facets.insert(peer.clone(), copy);
    assert!(build(&sketch.facets).is_none());
}
