//////////////////////////////////////////////////////////////////////////
//Desc:  按 3MF 梁格扩展规范（v1.2）将梁段、端帽、节点球与裁剪网格展开为三角网格。
import { Vector3 } from 'three';
import { Coord3D } from '../geometry/coord3d.js';
import { Triangle } from '../model/triangle.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  取得指定本地名的直接子元素，兼容带命名空间前缀的 3MF 扩展标签。
//Params: [IN] parent XML 父元素
//        [IN] name 本地标签名
//Result: 匹配的直接子元素列表
function Children (parent, name)
{
    return Array.from (parent?.children ?? []).filter (child =>
        child.localName === name || child.localName.endsWith (':' + name));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取裁剪对象的三角网格，用于计算梁段或节点球相对封闭实体的内外关系。
//Params: [IN] object 裁剪网格对应的 3MF 对象元素
//Result: 三角形顶点数组，缺少有效几何时返回 null
function ReadClippingTriangles (object)
{
    const meshEl = object && Children (object, 'mesh')[0];
    if (!meshEl) return null;
    const verts = Array.from (meshEl.getElementsByTagNameNS ('*', 'vertex'), v => new Vector3 (
        Number (v.getAttribute ('x')), Number (v.getAttribute ('y')), Number (v.getAttribute ('z'))
    ));
    const tris = [];
    for (const f of meshEl.getElementsByTagNameNS ('*', 'triangle')) {
        const a = verts[Number (f.getAttribute ('v1'))];
        const b = verts[Number (f.getAttribute ('v2'))];
        const c = verts[Number (f.getAttribute ('v3'))];
        if (!a || !b || !c) continue;
        tris.push ({ a, b, c, e1 : b.clone ().sub (a), e2 : c.clone ().sub (a) });
    }
    return tris.length ? tris : null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用 Möller–Trumbore 算法求射线与三角形的交点参数 t。
//Params: [IN] origin 射线起点
//        [IN] dir 射线方向向量
//        [IN] tri 三角形数据
//Result: 交点参数 t，不相交或平行时返回 null
function RayTriangleT (origin, dir, tri)
{
    const h = dir.clone ().cross (tri.e2);
    const det = tri.e1.dot (h);
    if (Math.abs (det) < 1e-12) return null;
    const inv = 1 / det;
    const s = origin.clone ().sub (tri.a);
    const u = inv * s.dot (h);
    if (u < -1e-7 || u > 1 + 1e-7) return null;
    const q = s.cross (tri.e1);
    const v = inv * dir.dot (q);
    if (v < -1e-7 || u + v > 1 + 1e-7) return null;
    return inv * tri.e2.dot (q);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用奇偶射线法判断空间点是否位于封闭裁剪网格内部。
//Params: [IN] point 待测空间点
//        [IN] tris 裁剪网格三角形列表
//Result: 点在内部时返回 true
function PointInsideMesh (point, tris)
{
    // 选用非坐标轴对齐方向降低恰好擦过三角形顶点或公共边的概率。
    const dir = new Vector3 (0.577350269, 0.707106781, 0.408248290).normalize ();
    let hits = 0;
    for (const tri of tris) {
        const t = RayTriangleT (point, dir, tri);
        if (t !== null && t > 1e-7) ++hits;
    }
    return (hits & 1) === 1;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  沿梁轴线将梁段按裁剪网格分割为位于允许区域内的子段。
//Params: [IN] p1 梁起点
//        [IN] p2 梁终点
//        [IN] tris 裁剪网格三角形列表
//        [IN] keepInside true 保留内部，false 保留外部
//Result: 有效参数区间数组 [tStart, tEnd]
function ClipSegment (p1, p2, tris, keepInside)
{
    const dir = p2.clone ().sub (p1);
    const cuts = [0, 1];
    for (const tri of tris) {
        const t = RayTriangleT (p1, dir, tri);
        if (t !== null && t > 1e-6 && t < 1 - 1e-6) cuts.push (t);
    }
    cuts.sort ((a, b) => a - b);
    const merged = [cuts[0]];
    for (let i = 1; i < cuts.length; ++i) {
        if (cuts[i] - merged.at (-1) > 1e-5) merged.push (cuts[i]);
    }
    const kept = [];
    for (let i = 0; i < merged.length - 1; ++i) {
        const t0 = merged[i], t1 = merged[i + 1];
        const mid = p1.clone ().lerp (p2, (t0 + t1) * 0.5);
        if (PointInsideMesh (mid, tris) === keepInside) {
            if (kept.length && Math.abs (kept.at (-1)[1] - t0) < 1e-5) kept.at (-1)[1] = t1;
            else kept.push ([t0, t1]);
        }
    }
    return kept;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  构造垂直于单位轴向的正交基底 (u, v)，使 (u, v, axis) 为右手系。
//Params: [IN] axis 单位方向向量
//Result: 单位正交向量 u 与 v
function OrthoBasis (axis)
{
    const ref = Math.abs (axis.z) < 0.9 ? new Vector3 (0, 0, 1) : new Vector3 (1, 0, 0);
    const u = ref.cross (axis).normalize ();
    const v = axis.clone ().cross (u).normalize ();
    return { u, v };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 3MF 梁格的梁段、端帽和节点球离散为三角面并追加到目标网格。
//Params: [IN/OUT] part 当前 3MF 部件
//        [IN] object 所属对象元素
//        [IN] geometry 所属网格元素
//        [IN] lattice beamlattice 元素
//        [IN/OUT] mesh 目标查看器网格（已包含 <vertices> 与常规三角面）
//        [IN/OUT] model 目标模型
//        [IN] applyProperties 3MF 三角形属性绑定函数
export function AddBeamLattice (part, object, geometry, lattice, mesh, model, applyProperties)
{
    const baseVertices = [];
    for (let i = 0; i < mesh.VertexCount (); ++i) {
        const v = mesh.GetVertex (i);
        baseVertices.push (new Vector3 (v.x, v.y, v.z));
    }
    const beamsContainer = Children (lattice, 'beams')[0];
    const beamEls = Children (beamsContainer, 'beam');
    const ballsContainer = Children (lattice, 'balls')[0];
    const ballEls = Children (ballsContainer, 'ball');
    if (!beamEls.length && !ballEls.length) return;

    // 清理仅作为梁端点、未被常规三角面引用的原始顶点，避免裁剪后孤立点撑大包围盒。
    if (mesh.TriangleCount () === 0) {
        mesh.vertices = [];
    } else {
        const remap = new Map ();
        const kept = [];
        const mapIdx = idx => {
            if (!remap.has (idx)) {
                remap.set (idx, kept.length);
                kept.push (mesh.vertices[idx]);
            }
            return remap.get (idx);
        };
        for (let i = 0; i < mesh.TriangleCount (); ++i) {
            const tri = mesh.GetTriangle (i);
            tri.v0 = mapIdx (tri.v0);
            tri.v1 = mapIdx (tri.v1);
            tri.v2 = mapIdx (tri.v2);
        }
        mesh.vertices = kept;
    }

    const defaultRadius = Number (lattice.getAttribute ('radius') ?? 1);
    const minLength = Number (lattice.getAttribute ('minlength') ?? 0);
    const defaultCap = (lattice.getAttribute ('cap') ?? 'sphere').toLowerCase ();
    const ballMode = (lattice.getAttribute ('ballmode') ?? 'none').toLowerCase ();
    const defaultBallRadius = Number (lattice.getAttribute ('ballradius') ?? 0);
    const clipMode = (lattice.getAttribute ('clippingmode') ?? 'none').toLowerCase ();
    const clipMeshId = lattice.getAttribute ('clippingmesh');
    const clipTris = (clipMode === 'inside' || clipMode === 'outside') && clipMeshId
        ? ReadClippingTriangles (part.resources.get (clipMeshId)) : null;

    const latticePid = lattice.getAttribute ('pid') ?? object.getAttribute ('pid');
    const latticePindex = lattice.getAttribute ('pindex') ?? object.getAttribute ('pindex');

    const segs = beamEls.length > 1000 ? 8 : beamEls.length > 200 ? 12 : 16;
    const hemiRings = segs >= 12 ? 4 : 3;

    const addVert = p => mesh.AddVertex (new Coord3D (p.x, p.y, p.z));
    const emitTri = (a, b, c, pid, p0, p1, p2) => {
        const tri = new Triangle (a, b, c);
        if (pid !== null && p0 !== null) {
            applyProperties (part, mesh, tri, pid, [p0, p1 ?? p0, p2 ?? p0], model);
        }
        mesh.AddTriangle (tri);
    };

    const spheresEmitted = new Map ();
    const emitSphere = (center, radius, pid, pIdx) => {
        if (!(radius > 0)) return;
        const vKey = `${Math.round (center.x * 1e5)},${Math.round (center.y * 1e5)},${Math.round (center.z * 1e5)}/${pid ?? ''}/${pIdx ?? ''}`;
        if ((spheresEmitted.get (vKey) ?? 0) >= radius - 1e-6) return;
        spheresEmitted.set (vKey, radius);
        const latSteps = hemiRings * 2;
        const north = addVert (new Vector3 (center.x, center.y, center.z + radius));
        const south = addVert (new Vector3 (center.x, center.y, center.z - radius));
        const rings = [];
        for (let r = 1; r < latSteps; ++r) {
            const phi = (Math.PI * r) / latSteps;
            const z = radius * Math.cos (phi);
            const sinP = radius * Math.sin (phi);
            const ring = [];
            for (let s = 0; s < segs; ++s) {
                const theta = (2 * Math.PI * s) / segs;
                ring.push (addVert (new Vector3 (
                    center.x + sinP * Math.cos (theta),
                    center.y + sinP * Math.sin (theta),
                    center.z + z
                )));
            }
            rings.push (ring);
        }
        for (let s = 0; s < segs; ++s) {
            const sn = (s + 1) % segs;
            emitTri (north, rings[0][s], rings[0][sn], pid, pIdx, pIdx, pIdx);
            emitTri (south, rings.at (-1)[sn], rings.at (-1)[s], pid, pIdx, pIdx, pIdx);
        }
        for (let r = 0; r < rings.length - 1; ++r) {
            for (let s = 0; s < segs; ++s) {
                const sn = (s + 1) % segs;
                emitTri (rings[r][s], rings[r + 1][s], rings[r + 1][sn], pid, pIdx, pIdx, pIdx);
                emitTri (rings[r][s], rings[r + 1][sn], rings[r][sn], pid, pIdx, pIdx, pIdx);
            }
        }
    };

    const emitHemisphere = (center, radius, outAxis, u, v, baseRing, invertOrder, pid, pIdx) => {
        if (!(radius > 0)) return;
        const pole = addVert (center.clone ().addScaledVector (outAxis, radius));
        let prev = baseRing;
        for (let r = 1; r < hemiRings; ++r) {
            const phi = (Math.PI * 0.5 * r) / hemiRings;
            const c = Math.cos (phi) * radius, s = Math.sin (phi) * radius;
            const next = [];
            for (let i = 0; i < segs; ++i) {
                const a = (2 * Math.PI * i) / segs;
                next.push (addVert (center.clone ()
                    .addScaledVector (u, c * Math.cos (a))
                    .addScaledVector (v, c * Math.sin (a))
                    .addScaledVector (outAxis, s)));
            }
            for (let i = 0; i < segs; ++i) {
                const j = (i + 1) % segs;
                if (invertOrder) {
                    emitTri (prev[j], prev[i], next[i], pid, pIdx, pIdx, pIdx);
                    emitTri (prev[j], next[i], next[j], pid, pIdx, pIdx, pIdx);
                } else {
                    emitTri (prev[i], prev[j], next[j], pid, pIdx, pIdx, pIdx);
                    emitTri (prev[i], next[j], next[i], pid, pIdx, pIdx, pIdx);
                }
            }
            prev = next;
        }
        for (let i = 0; i < segs; ++i) {
            const j = (i + 1) % segs;
            if (invertOrder) emitTri (prev[j], prev[i], pole, pid, pIdx, pIdx, pIdx);
            else emitTri (prev[i], prev[j], pole, pid, pIdx, pIdx, pIdx);
        }
    };

    const emitBeamPiece = (a, b, r1, r2, cap1, cap2, pid, p1Idx, p2Idx) => {
        const axis = b.clone ().sub (a);
        const len = axis.length ();
        if (len < 1e-9 || (r1 <= 0 && r2 <= 0)) return;
        axis.divideScalar (len);
        const { u, v } = OrthoBasis (axis);
        const ring1 = [], ring2 = [];
        const tip1 = r1 <= 0 ? addVert (a) : null;
        const tip2 = r2 <= 0 ? addVert (b) : null;
        for (let i = 0; i < segs; ++i) {
            const ang = (2 * Math.PI * i) / segs;
            const ca = Math.cos (ang), sa = Math.sin (ang);
            const dir = u.clone ().multiplyScalar (ca).addScaledVector (v, sa);
            if (r1 > 0) ring1.push (addVert (a.clone ().addScaledVector (dir, r1)));
            if (r2 > 0) ring2.push (addVert (b.clone ().addScaledVector (dir, r2)));
        }
        for (let i = 0; i < segs; ++i) {
            const j = (i + 1) % segs;
            if (r1 > 0 && r2 > 0) {
                emitTri (ring1[i], ring1[j], ring2[j], pid, p1Idx, p1Idx, p2Idx);
                emitTri (ring1[i], ring2[j], ring2[i], pid, p1Idx, p2Idx, p2Idx);
            } else if (r1 > 0) {
                emitTri (ring1[i], ring1[j], tip2, pid, p1Idx, p1Idx, p2Idx);
            } else {
                emitTri (tip1, ring2[j], ring2[i], pid, p1Idx, p2Idx, p2Idx);
            }
        }
        if (cap1 === 'butt' && r1 > 0) {
            const c1 = addVert (a);
            for (let i = 0; i < segs; ++i) emitTri (c1, ring1[(i + 1) % segs], ring1[i], pid, p1Idx, p1Idx, p1Idx);
        } else if (cap1 === 'sphere' && r1 > 0) {
            emitSphere (a, r1, pid, p1Idx);
        } else if (cap1 === 'hemisphere' && r1 > 0) {
            emitHemisphere (a, r1, axis.clone ().negate (), u, v, ring1, true, pid, p1Idx);
        }
        if (cap2 === 'butt' && r2 > 0) {
            const c2 = addVert (b);
            for (let i = 0; i < segs; ++i) emitTri (c2, ring2[i], ring2[(i + 1) % segs], pid, p2Idx, p2Idx, p2Idx);
        } else if (cap2 === 'sphere' && r2 > 0) {
            emitSphere (b, r2, pid, p2Idx);
        } else if (cap2 === 'hemisphere' && r2 > 0) {
            emitHemisphere (b, r2, axis, u, v, ring2, false, pid, p2Idx);
        }
    };

    const usedVertices = new Set ();
    for (const beam of beamEls) {
        const i1 = Number (beam.getAttribute ('v1'));
        const i2 = Number (beam.getAttribute ('v2'));
        const p1 = baseVertices[i1], p2 = baseVertices[i2];
        if (!p1 || !p2) continue;
        const length = p1.distanceTo (p2);
        if (length < minLength || length < 1e-9) continue;
        usedVertices.add (i1);
        usedVertices.add (i2);
        const r1 = beam.hasAttribute ('r1') ? Number (beam.getAttribute ('r1')) : defaultRadius;
        const r2 = beam.hasAttribute ('r2') ? Number (beam.getAttribute ('r2')) : r1;
        const cap1 = (beam.getAttribute ('cap1') ?? defaultCap).toLowerCase ();
        const cap2 = (beam.getAttribute ('cap2') ?? defaultCap).toLowerCase ();
        const pid = beam.getAttribute ('pid') ?? latticePid;
        const rawP1 = beam.getAttribute ('p1') ?? latticePindex;
        const p1Idx = rawP1 !== null ? Number (rawP1) : null;
        const p2Idx = beam.hasAttribute ('p2') ? Number (beam.getAttribute ('p2')) : p1Idx;

        if (!clipTris) {
            emitBeamPiece (p1, p2, r1, r2, cap1, cap2, pid, p1Idx, p2Idx);
            continue;
        }
        const intervals = ClipSegment (p1, p2, clipTris, clipMode === 'inside');
        for (const [t0, t1] of intervals) {
            const subA = p1.clone ().lerp (p2, t0);
            const subB = p1.clone ().lerp (p2, t1);
            const subR1 = r1 + (r2 - r1) * t0;
            const subR2 = r1 + (r2 - r1) * t1;
            const subCap1 = t0 <= 1e-5 ? cap1 : 'butt';
            const subCap2 = t1 >= 1 - 1e-5 ? cap2 : 'butt';
            emitBeamPiece (subA, subB, subR1, subR2, subCap1, subCap2, pid, p1Idx, p2Idx);
        }
    }

    if (ballMode === 'mixed' || ballMode === 'all') {
        const ballRadii = new Map ();
        if (ballMode === 'all' && defaultBallRadius > 0) {
            for (const vi of usedVertices) ballRadii.set (vi, defaultBallRadius);
        }
        for (const ball of ballEls) {
            const vi = Number (ball.getAttribute ('vindex'));
            const r = ball.hasAttribute ('r') ? Number (ball.getAttribute ('r')) : defaultBallRadius;
            if (baseVertices[vi] && r > 0) ballRadii.set (vi, r);
        }
        const pIdx = latticePindex !== null ? Number (latticePindex) : null;
        for (const [vi, r] of ballRadii) {
            const center = baseVertices[vi];
            if (clipTris && PointInsideMesh (center, clipTris) !== (clipMode === 'inside')) continue;
            emitSphere (center, r, latticePid, pIdx);
        }
    }
    if (mesh.TriangleCount () > 0) mesh.hasBeamLattice = true;
}
