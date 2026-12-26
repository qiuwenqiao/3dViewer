//////////////////////////////////////////////////////////////////////////
//Desc:  按母线顺序重建通用细分未收敛的窄直纹曲面，保持原有修剪边界。

use cadmpeg_ir::{
    eval::{
        admission::EvaluationAdmission, model_surface_partials_by_id, model_surface_point_by_id,
    },
    index::ModelIndex,
    topology::{Face, Sense},
};
use cadmpeg_tessellate::{FaceMesh, Options};
use std::collections::HashMap;

//////////////////////////////////////////////////////////////////////////
//Desc:  沿两条单调边链扫描，每次仅连接当前顶点在多边形内可见的对侧或同侧顶点。
//Params: [IN] uv 从扫描参数最小处开始的有向边界点
//        [IN] axis 扫描参数的下标
//        [IN] sign 正向面为 1，反向面为 -1
//        [IN] facing 检查参数域中的凸耳在实际曲面上是否仍朝向面外
//Result: 返回覆盖单环区域的三角形，无法分成单调区域或分割不完整时返回 None。
fn triangulate(
    uv: &[[f64; 2]],
    axis: usize,
    sign: f64,
    facing: impl Fn([usize; 3]) -> bool,
) -> Option<Vec<[usize; 3]>> {
    if let Some(tris) = monotone(uv, axis, sign, &facing) {
        return Some(tris);
    }
    // 螺纹收尾处的凹口会使扫描线同时穿过两段材料。在凹口底部
    // 连接对侧已经过的最近顶点，两个分区的公共边仍交给后续统一细分。
    let n = uv.len();
    let i = (1..n - 1).find(|&k| uv[k - 1][axis] > uv[k][axis] && uv[k + 1][axis] > uv[k][axis])?;
    let level = uv[i][axis];
    let j = (0..n)
        .filter(|&k| {
            uv[k][axis] < level
                && (uv[(k + 1) % n][axis] >= level || uv[(k + n - 1) % n][axis] >= level)
        })
        .max_by(|&a, &b| uv[a][axis].total_cmp(&uv[b][axis]))?;
    let mut triangles = Vec::new();
    for (from, to) in [(i, j), (j, i)] {
        let mut ids: Vec<_> = (from..=if to > from { to } else { to + n })
            .map(|k| k % n)
            .collect();
        if ids.len() < 3 {
            return None;
        }
        let first =
            (0..ids.len()).min_by(|&a, &b| uv[ids[a]][axis].total_cmp(&uv[ids[b]][axis]))?;
        ids.rotate_left(first);
        let part: Vec<_> = ids.iter().map(|&k| uv[k]).collect();
        let tris = monotone(&part, axis, sign, |tri| facing(tri.map(|k| ids[k])))?;
        triangles.extend(tris.into_iter().map(|tri| tri.map(|k| ids[k])));
    }
    Some(triangles)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  对单个单调多边形执行双链扫描。
//Params: [IN] uv 从扫描参数最小处开始的有向边界点
//        [IN] axis 扫描参数的下标
//        [IN] sign 面朝向的符号
//        [IN] facing 检查同链三角形的空间朝向
//Result: 成功时返回三角形，边链回折或分割不完整时返回 None。
fn monotone(
    uv: &[[f64; 2]],
    axis: usize,
    sign: f64,
    facing: impl Fn([usize; 3]) -> bool,
) -> Option<Vec<[usize; 3]>> {
    let n = uv.len();
    let end = (0..n).max_by(|&a, &b| uv[a][axis].total_cmp(&uv[b][axis]))?;
    let (mut forward, mut backward) = (0, n);
    let mut stack = vec![0];
    let mut previous = true;
    let mut triangles = Vec::new();
    for _ in 1..n {
        let increasing =
            backward == end || forward < end && uv[forward + 1][axis] <= uv[backward - 1][axis];
        let i = if increasing {
            forward += 1;
            forward
        } else {
            backward -= 1;
            backward
        };
        if uv[i][axis] < uv[*stack.last()?][axis] {
            return None;
        }
        let triangle = |a, b| if previous { [a, b, i] } else { [b, a, i] };
        if increasing != previous {
            // 换链时，栈内尚未连接的边均可与当前点构成三角形。
            for pair in stack.windows(2) {
                triangles.push(triangle(pair[0], pair[1]));
            }
            let last = *stack.last()?;
            stack.clear();
            stack.push(last);
        } else {
            // 同链遇到凹口，留到对侧边链推进后再连接，防止跨过修剪线。
            while stack.len() >= 2 {
                let k = stack.len() - 2;
                let tri = triangle(stack[k], stack[k + 1]);
                let [a, b, c] = tri.map(|j| uv[j]);
                let cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
                // 近乎共线的边界在三维空间中可能反折，改由对侧点连边。
                if sign * cross <= 0.0 || !facing(tri) {
                    break;
                }
                triangles.push(tri);
                stack.pop();
            }
        }
        stack.push(i);
        previous = increasing;
    }
    (triangles.len() + 2 == n).then_some(triangles)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  对沿母线方向为一次样条的样条面重排连边并校验曲面精度。
//Params: [IN] index 零件几何索引
//        [IN] face 原面及其法向
//        [IN/OUT] mesh 复用相邻面的边界点，仅在全部三角形合格时替换网格
//        [IN] axis 扫描方向，与母线方向垂直的参数下标（0 为 u，1 为 v）
//        [IN] options 弦高、法向转角和顶点上限
//Result: 重建成功返回 Some，带孔、边界不连续或精度不足时返回 None。
pub(super) fn mesh_strip(
    index: &ModelIndex,
    face: &Face,
    mesh: &mut FaceMesh,
    axis: usize,
    options: Options,
) -> Option<()> {
    if face.loops.boundary()?.len() != 1 {
        return None;
    }
    let mut uv = Vec::new();
    let mut positions = Vec::new();
    for (i, edge) in mesh.coedges.iter().enumerate() {
        let next = &mesh.coedges[(i + 1) % mesh.coedges.len()];
        let end = edge.uv.last()?;
        let start = next.uv.first()?;
        if edge.uv.len() < 2
            || edge.uv.len() != edge.points.len()
            || edge.points.last()?.distance(*next.points.first()?) > 1e-8
            || (0..2).any(|k| (end[k] - start[k]).abs() > 1e-8)
        {
            return None;
        }
        uv.extend_from_slice(&edge.uv[..edge.uv.len() - 1]);
        positions.extend_from_slice(&edge.points[..edge.points.len() - 1]);
    }
    let boundary = uv.len();
    if boundary < 3 || boundary > options.max_vertices {
        return None;
    }
    let first = (0..boundary).min_by(|&a, &b| uv[a][axis].total_cmp(&uv[b][axis]))?;
    uv.rotate_left(first);
    positions.rotate_left(first);
    let sign = if face.sense == Sense::Forward {
        1.0
    } else {
        -1.0
    };
    let sample = |[u, v]: [f64; 2]| {
        let d =
            model_surface_partials_by_id(EvaluationAdmission::Standard, index, &face.surface, u, v)
                .ok()?
                .into_raw();
        Some((d.point, d.du.cross(d.dv).unit()?.scale(sign)))
    };
    let mut normals = Vec::new();
    for (&param, &p) in uv.iter().zip(&positions) {
        let (q, normal) = sample(param)?;
        if q.distance(p) > options.chord {
            return None;
        }
        normals.push(normal);
    }
    let mut pending = triangulate(&uv, axis, sign, |[a, b, c]| {
        let normal = positions[b]
            .vector_from(positions[a])
            .cross(positions[c].vector_from(positions[a]));
        [a, b, c].iter().all(|&i| normal.dot(normals[i]) > 0.0)
    })?;
    let mut triangles = Vec::new();
    let mut splits = HashMap::new();
    let cosine = options.angle.cos();
    'refine: while let Some(tri) = pending.pop() {
        for k in 0..3 {
            let [a, b, c] = [tri[k], tri[(k + 1) % 3], tri[(k + 2) % 3]];
            let mid = [0, 1].map(|j| (uv[a][j] + uv[b][j]) * 0.5);
            let (p, normal) = sample(mid)?;
            let key = (a.min(b), a.max(b));
            let chord =
                positions[key.0].translated(positions[key.1].vector_from(positions[key.0]), 0.5);
            if p.distance(chord) <= options.chord && normals[a].dot(normals[b]) >= cosine {
                continue;
            }
            // 只二分内部对角线，两个相邻三角形复用分点，不能移动或加密共享边界。
            if a < boundary && b < boundary && (a.abs_diff(b) == 1 || a.abs_diff(b) == boundary - 1)
            {
                return None;
            }
            let i = if let Some(&i) = splits.get(&key) {
                i
            } else {
                let i = uv.len();
                if i >= options.max_vertices || mid == uv[a] || mid == uv[b] {
                    return None;
                }
                uv.push(mid);
                positions.push(p);
                normals.push(normal);
                splits.insert(key, i);
                i
            };
            pending.extend([[a, i, c], [i, b, c]]);
            continue 'refine;
        }
        let [a, b, c] = tri;
        let [p, q, r] = tri.map(|i| uv[i]);
        if sign * ((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])) <= 0.0 {
            return None;
        }
        let normal = positions[b]
            .vector_from(positions[a])
            .cross(positions[c].vector_from(positions[a]));
        let centre = [0, 1].map(|j| (uv[a][j] + uv[b][j] + uv[c][j]) / 3.0);
        let on = model_surface_point_by_id(
            EvaluationAdmission::Standard,
            index,
            &face.surface,
            centre[0],
            centre[1],
        )
        .ok()?
        .get();
        let centroid = positions[a].translated(
            positions[b].vector_from(positions[a]) + positions[c].vector_from(positions[a]),
            1.0 / 3.0,
        );
        if tri.iter().any(|&i| normal.dot(normals[i]) <= 0.0)
            || centroid.distance(on) > options.chord
        {
            return None;
        }
        triangles.push(tri);
    }
    mesh.positions = positions;
    mesh.normals = normals;
    mesh.triangles = triangles;
    mesh.refinement_exhausted = false;
    Some(())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  还原螺纹收尾处的凹口，检查展开面只覆盖一次且没有跨越槽口。
#[test]
fn thread_runout_preserves_notch() {
    let uv = [
        [1.0, 0.2],
        [1.0, 0.90625],
        [1.0, 1.0],
        [0.94444, 1.0],
        [0.94444, 0.90569],
        [0.0, 0.9989],
        [0.0, 0.90396],
        [0.0, 0.38961],
        [0.70556, 0.22932],
    ];
    let triangles = triangulate(&uv, 1, 1.0, |_| true).unwrap();
    assert_eq!(triangles.len(), uv.len() - 2);
    let area = |[u, v]: [f64; 2], [x, y]: [f64; 2]| u * y - x * v;
    let expected: f64 = (0..uv.len())
        .map(|i| area(uv[i], uv[(i + 1) % uv.len()]))
        .sum();
    let mut actual = 0.0;
    for tri in triangles {
        let [a, b, c] = tri.map(|i| uv[i]);
        let signed = area(a, b) + area(b, c) + area(c, a);
        assert!(signed > 0.0);
        actual += signed;
    }
    assert!((expected - actual).abs() < 1e-10);
}
