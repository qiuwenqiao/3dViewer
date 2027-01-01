import { Box3, ShapeUtils, Vector2, Vector3 } from 'three';
import { LinearToSRGB } from '../model/color.js';
import { StepRegions } from './stepregions.js';
import { StepSurfaceStyles } from './stepstyles.js';

function EdgeSegments ({start, end, shape}, span, medium)
{
    if (!shape) return (end - start) / 6;
    const diameter = 2 * Math.max (shape.rx, shape.ry);
    const full = Math.max (medium ? 10 : 6, Math.ceil ((medium ? 128 : 48) * Math.sqrt (Math.min (1, diameter / span))));
    return Math.ceil (full * Math.abs (shape.sweep) / (2 * Math.PI));
}

// 以实际装配的尺寸选择圆弧分段。共享边在两个相邻面上使用相同的采样点。
function SampleEdge (lines, {range, reverse}, span, medium)
{
    const {start, end, shape} = range;
    const points = [new Vector3 ().fromArray (lines, start)];
    if (shape) {
        const {rx, ry, basis, sweep} = shape;
        const count = EdgeSegments (range, span, medium);
        for (let i = 1; i < count; i++) {
            const t = shape.start + sweep * i / count;
            points.push (new Vector3 (rx * Math.cos (t), ry * Math.sin (t), 0).applyMatrix4 (basis));
        }
    } else {
        // 长样条在粗略实体也保留原有采样密度，避免狭窄槽口两侧相交。
        for (let i = start + 6; i < end; i += 6) points.push (new Vector3 ().fromArray (lines, i));
    }
    points.push (new Vector3 ().fromArray (lines, end - 3));
    return reverse ? points.reverse () : points;
}

function AreaNormal (points)
{
    const normal = new Vector3 (), cross = new Vector3 ();
    for (let i = 0; i < points.length; i++) normal.add (cross.crossVectors (points[i], points[(i+1) % points.length]));
    return normal;
}

// 圆柱、圆锥的两个闭环起点与方向可以不同。先对齐最近端点，再按弧长配对，
// 不要求两侧分段数相同。开边界的直纹面也使用相同的三角带。
function Bridge (a, b, closed, emit)
{
    if (closed) {
        let closest = 0;
        for (let i = 1; i < b.length; i++) {
            if (a[0].distanceToSquared (b[i]) < a[0].distanceToSquared (b[closest])) closest = i;
        }
        b = b.slice (closest).concat (b.slice (0, closest));
        if (AreaNormal (a).dot (AreaNormal (b)) < 0) {
            b = [b[0], ...b.slice (1).reverse ()];
        }
        a.push (a[0]);
        b.push (b[0]);
    }
    function fractions (edge) {
        const lengths = [0];
        for (let i = 1; i < edge.length; i++) lengths.push (lengths[i-1] + edge[i].distanceTo (edge[i-1]));
        return lengths.map (length => length / lengths.at (-1));
    }
    const left = fractions (a), right = fractions (b);
    let i = 0, j = 0;
    while (i + 1 < a.length || j + 1 < b.length) {
        if (j + 1 === b.length || left[i+1] <= right[j+1]) {
            emit (a[i], b[j], a[i+1]);
            i++;
        } else {
            emit (a[i], b[j], b[j+1]);
            j++;
        }
    }
}

// 带台阶的圆柱侧壁沿轴向展开。把跨越 ±π 的圆弧连续化后，沿两侧的角度同步剖分。
function CylinderPatch (points, cylinder, emit)
{
    const angles = [];
    let first = 0, last = 0;
    for (const [i, point] of points.entries ()) {
        const p = point.clone ().applyMatrix4 (cylinder);
        let angle = Math.atan2 (p.y, p.x);
        if (i) angle += Math.round ((angles[i-1] - angle) / (2 * Math.PI)) * 2 * Math.PI;
        angles.push (angle);
        if (angle < angles[first]) first = i;
        if (angle > angles[last]) last = i;
    }
    if (first === last) return;
    const next = i => (i + 1) % points.length;
    const prev = i => (i + points.length - 1) % points.length;
    let a = first, b = first;
    while (a !== last || b !== last) {
        if (b === last || (a !== last && angles[next (a)] <= angles[prev (b)])) {
            if (a !== b && next (a) !== b) emit (points[a], points[b], points[next (a)]);
            a = next (a);
        } else {
            if (a !== b && prev (b) !== a) emit (points[a], points[b], points[prev (b)]);
            b = prev (b);
        }
    }
}

// 将外环和孔投影到同一坐标平面，剖分后沿索引取回原始三维坐标。
function Fill (loops, emit)
{
    const outer = loops[0].points;
    const axis = AreaNormal (outer).toArray ().map (Math.abs);
    const depth = axis.indexOf (Math.max (...axis));
    if (!axis[depth]) return;
    const project = p => new Vector2 (p.getComponent ((depth+1) % 3), p.getComponent ((depth+2) % 3));
    const vertices = [];
    const contours = loops.map (({points}) => {
        const contour = points.map (project);
        // Three.js 剖分前会去掉首尾重复点，三维顶点序号需要和投影后的环同步。
        if (contour[0].equals (contour.at (-1))) contour.pop ();
        for (let i = 0; i < contour.length; i++) vertices.push (points[i]);
        return contour;
    });
    for (const [a,b,c] of ShapeUtils.triangulateShape (contours[0], contours.slice (1))) {
        emit (vertices[a], vertices[b], vertices[c]);
    }
}

export class StepPreview
{
    constructor (lines, faces)
    {
        this.lines = lines;
        this.faces = faces;
        // 仅由直边单环构成的模型没有可加密的轮廓，无需再发送一份相同的网格。
        this.canRefine = faces.some (face => face.loops.length > 1 || face.loops[0].some (e => e.range.shape));
    }

    // 含孔面的三角数上界为顶点数加每个孔两片。按当前分段数分别预算临时点、
    // 剖分索引和交接时的绘制缓冲，主线程只接收坐标和压缩后的显示颜色。
    Budget (medium)
    {
        this.span ??= new Box3 ().setFromArray (this.lines).getSize (new Vector3 ()).length ();
        let capacity = 0;
        for (const {loops} of this.faces) {
            for (const loop of loops) {
                for (const edge of loop) capacity += EdgeSegments (edge.range, this.span, medium);
                capacity += 2;
            }
        }
        return {capacity, medium, estimate: capacity * 320, heapEstimate: capacity * 48};
    }

    Regions ()
    {
        return new StepRegions (this);
    }

    Build (styles, {medium, capacity})
    {
        const span = this.span;
        const colors = StepSurfaceStyles (styles);
        for (const [id, {type, refs}] of styles) {
            if (!colors.has (id)) continue;
            if (type === 'MANIFOLD_SOLID_BREP' || type === 'FACETED_BREP' || type === 'SHELL_BASED_SURFACE_MODEL') {
                for (const shell of refs) if (!colors.has (shell)) colors.set (shell, colors.get (id));
            }
        }
        for (const [id, {type, refs}] of styles) {
            if (!colors.has (id) || (type !== 'CLOSED_SHELL' && type !== 'OPEN_SHELL')) continue;
            for (const face of refs) if (!colors.has (face)) colors.set (face, colors.get (id));
        }

        const positions = new Float32Array (capacity * 9), rgb = new Uint8ClampedArray (positions.length);
        let offset = 0;
        const defaultColor = [0.38, 0.54, 0.7];
        for (const face of this.faces) {
            const {id, surface, loops, cylinder} = face;
            face.first = face.end = offset / 3;
            const color = colors.get (id)?.color.map (LinearToSRGB) || defaultColor;
            face.color = color;
            const emit = (a,b,c) => {
                a.toArray (positions, offset);
                b.toArray (positions, offset + 3);
                c.toArray (positions, offset + 6);
                for (let i = 0; i < 3; i++) {
                    rgb[offset++] = color[0] * 255;
                    rgb[offset++] = color[1] * 255;
                    rgb[offset++] = color[2] * 255;
                }
            };
            const rings = [];
            for (const loop of loops) {
                const edges = loop.map (edge => SampleEdge (this.lines, edge, span, medium));
                const points = edges.flatMap (edge => edge.slice (0, -1));
                if (points.length < 3) continue;
                const size = new Box3 ().setFromPoints (points).getSize (new Vector3 ()).length ();
                rings.push ({edges, points, size});
            }
            if (!rings.length) continue;
            rings.sort ((a, b) => b.size - a.size);
            const outer = rings[0];
            if (surface === 'PLANE') {
                Fill (medium ? rings : rings.filter (r => r === outer || r.size >= span / 100), emit);
            } else if (cylinder && outer.edges.length > 4) {
                CylinderPatch (outer.points, cylinder, emit);
            } else if (rings.length === 2 && (surface === 'CYLINDRICAL_SURFACE' || surface === 'CONICAL_SURFACE' ||
                rings.every (ring => ring.edges.length === 1) || rings[1].size > outer.size * 0.8)) {
                if (medium || outer.size >= span / 100) Bridge (outer.points, rings[1].points, true, emit);
            } else {
                const edges = outer.edges;
                const sides = edges.flatMap ((edge, i) => edge.length === 2 ? [i] : []);
                if (sides.length === 2 && sides[1] > sides[0] + 1 && sides[1] - sides[0] < edges.length - 1) {
                    const chain = parts => [parts[0][0], ...parts.flatMap (edge => edge.slice (1))];
                    const a = chain (edges.slice (sides[0]+1, sides[1]));
                    const b = chain (edges.slice (sides[1]+1).concat (edges.slice (0, sides[0])));
                    Bridge (a, b.reverse (), false, emit);
                } else if (edges.length === 4 && edges.some (e => e.length > 2)) {
                    // 螺旋槽两侧由长样条界定，直接投影整个环会把相邻圈连在一起。
                    const k = edges[0].length + edges[2].length >= edges[1].length + edges[3].length ? 0 : 1;
                    Bridge (edges[k], edges[k+2].reverse (), false, emit);
                } else {
                    Fill ([outer], emit);
                }
            }
            face.end = offset / 3;
        }
        if (!offset) return null;
        // 粗略层省掉大量小孔后，避免将未使用的整块缓冲带到主线程。
        const trim = array => offset < array.length / 2 ? array.slice (0, offset) : array.subarray (0, offset);
        return {triangles: trim (positions), colors: trim (rgb)};
    }
}
