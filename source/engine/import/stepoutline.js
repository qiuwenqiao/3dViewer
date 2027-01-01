import { StepPreview } from './steppreview.js';
import { Matrix4, Vector3, Vector4 } from 'three';
import { calcBSplinePoint } from 'three/examples/jsm/curves/NURBSUtils.js';

// 只追踪实体的拓扑边，支承曲面和孔的辅助点可能远在零件以外。
const containers = new Set ([
    'MANIFOLD_SOLID_BREP', 'FACETED_BREP', 'BREP_WITH_VOIDS', 'SHELL_BASED_SURFACE_MODEL',
    'CLOSED_SHELL', 'OPEN_SHELL', 'ADVANCED_FACE', 'FACE_SURFACE', 'FACE',
    'FACE_OUTER_BOUND', 'FACE_BOUND', 'EDGE_LOOP', 'ORIENTED_EDGE'
]);

export const OutlineTypes = new Set ([
    ...containers, 'ELLIPSE', 'ITEM_DEFINED_TRANSFORMATION', 'SHAPE_REPRESENTATION_RELATIONSHIP'
]);

// 在 OCCT 接手前使用同一份实体索引。每个装配实例按父、子坐标系变换一次。
export function StepOutline (entities, placements, coordinates)
{
    const get = id => entities.get (id);
    const point = id => coordinates (get (id));
    function frame (id) {
        const axis = get (id);
        if (axis?.type !== 'AXIS2_PLACEMENT_3D') return null;
        const [p, zId, xId] = axis.refs;
        const origin = point (p);
        const z = zId ? point (zId) : new Vector3 (0, 0, 1);
        const x = xId ? point (xId) : new Vector3 (1, 0, 0);
        if (!origin || !x || !z) return null;
        const y = new Vector3 ().crossVectors (z, x).normalize ();
        if (!y.lengthSq ()) return null;
        return new Matrix4 ().makeBasis (x.crossVectors (y, z).normalize (), y, z.normalize ()).setPosition (origin);
    }

    const children = new Map (), nested = new Set ();
    function link (parent, child, transform) {
        if (!children.has (parent)) children.set (parent, []);
        children.get (parent).push ({child, transform});
        nested.add (child);
    }
    for (const {parent, child, transform} of placements) {
        const refs = get (transform)?.refs;
        if (!refs) return null;
        const from = frame (refs[0]), to = frame (refs[1]);
        if (!from || !to) return null;
        link (parent, child, to.multiply (from.invert ()));
    }
    const roots = [];
    for (const [id, {type, refs}] of entities) {
        if (type === 'SHAPE_REPRESENTATION_RELATIONSHIP') link (refs[0], refs[1], new Matrix4 ());
        if (type === 'SHAPE_REPRESENTATION' || type.endsWith ('_SHAPE_REPRESENTATION')) roots.push (id);
        if (type === 'MAPPED_ITEM') return null;
    }

    const lines = [], faces = [];
    function segment (a, b, world) {
        if (!a || !b || a.equals (b)) return;
        a.applyMatrix4 (world);
        b.applyMatrix4 (world);
        lines.push (a.x, a.y, a.z, b.x, b.y, b.z);
    }
    // 端点在圆锥曲线的局部坐标系中确定参数。EDGE_CURVE 的同向标记决定走哪一段，
    // ORIENTED_EDGE 的方向只影响轮廓的遍历次序，不改变这条边的轨迹。
    function arc (curve, a, b, reverse, world) {
        const basis = frame (curve.refs[0]);
        const radii = curve.value.match (/#\d+\s*,\s*([^()]+)\)$/)?.[1].split (',').map (Number);
        if (!basis || !radii) return;
        const [rx, ry = rx] = radii;
        if (!(rx > 0 && ry > 0 && Number.isFinite (rx + ry))) return;
        const local = basis.clone ().invert ();
        function angle (p) {
            const v = p.clone ().applyMatrix4 (local);
            return Math.atan2 (v.y / ry, v.x / rx);
        }
        const start = angle (a), turn = Math.PI * 2;
        let sweep = angle (b) - start;
        if (reverse && sweep >= 0) sweep -= turn;
        if (!reverse && sweep <= 0) sweep += turn;
        const count = Math.ceil (Math.abs (sweep) * 16 / turn);
        let previous = a;
        for (let i = 1; i <= count; i++) {
            const t = start + sweep * i / count;
            const next = i === count ? b : new Vector3 (rx * Math.cos (t), ry * Math.sin (t), 0).applyMatrix4 (basis);
            segment (previous, next.clone (), world);
            previous = next;
        }
        return {basis: basis.premultiply (world), rx, ry, start, sweep};
    }

    // 按非空节点区间采样，既保留细长螺旋上的转折，也覆盖首尾重合的样条孔。
    function spline (curve, world, a, b, reverse) {
        const degree = Number (curve.value.match (/^\w+\s*\(\s*'(?:''|[^'])*'\s*,\s*(\d+)/)?.[1]);
        const lists = curve.value.match (/\(([\d,\s]+)\)\s*,\s*\(([-+\d.E,\s]+)\)\s*,\s*\.\w+\.\s*\)$/i);
        if (!lists || !degree || degree >= curve.refs.length) return;
        const counts = lists[1].split (',').map (Number), values = lists[2].split (',').map (Number);
        const knots = [], poles = [];
        const expected = curve.refs.length + degree + 1;
        if (counts.length !== values.length) return;
        for (let i = 0; i < counts.length; i++) {
            if (!Number.isFinite (values[i]) || (i && values[i] <= values[i-1]) ||
                counts[i] < 1 || counts[i] > degree + 1 || knots.length + counts[i] > expected) return;
            for (let j = 0; j < counts[i]; j++) knots.push (values[i]);
        }
        if (knots.length !== expected || !(knots[degree] < knots[curve.refs.length])) return;
        for (const ref of curve.refs) {
            const p = point (ref);
            if (!p) return;
            poles.push (new Vector4 (p.x, p.y, p.z, 1));
        }
        const samples = [];
        const steps = degree === 1 ? 1 : 2;
        for (let i = degree; i < poles.length; i++) {
            const lo = knots[i], hi = knots[i+1];
            if (lo === hi) continue;
            for (let j = samples.length ? 1 : 0; j <= steps; j++) {
                const p = calcBSplinePoint (degree, knots, poles, j === steps ? hi : lo + (hi - lo) * j / steps);
                samples.push (new Vector3 (p.x, p.y, p.z).divideScalar (p.w));
            }
        }
        // EDGE_CURVE 可以只使用样条的一部分。按拓扑端点裁掉延伸段，避免在闭环处跨接。
        if (reverse) samples.reverse ();
        function nearest (point) {
            let index = 0;
            for (let i = 1; i < samples.length; i++) {
                if (samples[i].distanceToSquared (point) < samples[index].distanceToSquared (point)) index = i;
            }
            return index;
        }
        const closed = a.equals (b);
        const first = closed ? 0 : nearest (a), last = closed ? samples.length - 1 : nearest (b);
        let previous = a;
        for (let i = first + 1; i < last; i++) {
            segment (previous, samples[i].clone (), world);
            previous = samples[i];
        }
        segment (previous, b, world);
    }

    function edge ({refs, value}, world) {
        const a = point (get (refs[0])?.refs[0]), b = point (get (refs[1])?.refs[0]);
        if (!a || !b) return;
        let curve = get (refs[2]);
        if (curve?.type === 'SURFACE_CURVE' || curve?.type === 'SEAM_CURVE') curve = get (curve.refs[0]);
        if (curve?.type === 'CIRCLE' || curve?.type === 'ELLIPSE') {
            return arc (curve, a, b, /\.F\.\s*\)$/i.test (value), world);
        } else if (curve?.type === 'B_SPLINE_CURVE_WITH_KNOTS') {
            spline (curve, world, a, b, /\.F\.\s*\)$/i.test (value));
        } else {
            segment (a, b, world);
        }
    }

    const queue = roots.filter (id => !nested.has (id)).map (id => ({id, world: new Matrix4 ()}));
    // 展开上限随源拓扑规模增长，避免循环或指数级装配在预览中耗尽内存。
    let remaining = entities.size * 8;
    while (queue.length) {
        const {id, world} = queue.pop ();
        for (const {child, transform} of children.get (id) || []) {
            if (--remaining < 0) return null;
            queue.push ({id: child, world: world.clone ().multiply (transform)});
        }
        const ranges = new Map (), faceIds = [];
        const pending = get (id)?.refs.slice () || [], visited = new Set ();
        while (pending.length) {
            const ref = pending.pop (), entity = get (ref);
            if (!entity || visited.has (ref)) continue;
            if (--remaining < 0) return null;
            visited.add (ref);
            const {type, refs} = entity;
            if (type === 'EDGE_CURVE') {
                const start = lines.length;
                const shape = edge (entity, world);
                if (lines.length > start) ranges.set (ref, {start, end: lines.length, shape});
            } else if (type === 'POLY_LOOP') {
                const start = lines.length;
                for (let i = 0; i < refs.length; i++) segment (point (refs[i]), point (refs[(i + 1) % refs.length]), world);
                if (lines.length > start) ranges.set (ref, {start, end: lines.length});
            } else if (containers.has (type)) {
                if (type === 'ADVANCED_FACE' || type === 'FACE_SURFACE' || type === 'FACE') faceIds.push (ref);
                for (const child of refs) pending.push (child);
            }
        }
        // 按实例保存有向边对轮廓缓冲的引用，后续不再需要 STEP 实体表和原始文本。
        for (const faceId of faceIds) {
            const face = get (faceId);
            const surface = face.type === 'FACE' ? 'PLANE' : get (face.refs.at (-1))?.type;
            const loops = [];
            for (const boundId of face.refs) {
                const bound = get (boundId);
                if (bound?.type !== 'FACE_OUTER_BOUND' && bound?.type !== 'FACE_BOUND') continue;
                const loopId = bound.refs[0], loop = get (loopId);
                if (!loop) continue;
                const edges = [];
                if (loop.type === 'POLY_LOOP') {
                    if (ranges.has (loopId)) edges.push ({range: ranges.get (loopId)});
                } else if (loop.type === 'EDGE_LOOP') {
                    for (const oe of loop.refs) {
                        const oriented = get (oe), range = ranges.get (oriented?.refs[0]);
                        if (!range) break;
                        edges.push ({range, reverse: /\.F\.\s*\)$/i.test (oriented.value)});
                    }
                    if (edges.length !== loop.refs.length) continue;
                }
                if (edges.length) loops.push (edges);
            }
            if (!loops.length) continue;
            const cylinder = loops.length === 1 && surface === 'CYLINDRICAL_SURFACE'
                ? frame (get (face.refs.at (-1)).refs[0])?.premultiply (world).invert () : null;
            faces.push ({id: faceId, surface, loops, cylinder, world, contextId: get (id).refs.at (-1)});
        }
    }
    return lines.length ? new StepPreview (new Float32Array (lines), faces) : null;
}
