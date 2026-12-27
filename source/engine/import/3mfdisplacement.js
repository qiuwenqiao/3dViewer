//////////////////////////////////////////////////////////////////////////
//Desc:  按 3MF 位移扩展的纹素边界细分三角形，生成位移面和相邻面之间的连接面。
import { Vector3 } from 'three';
import { Coord3D } from '../geometry/coord3d.js';
import { Triangle } from '../model/triangle.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  从部件引用的 PNG 中读取标量通道，不应用显示器色彩变换。
//Params: [IN] part 当前模型部件
//        [IN] image 位移纹理资源
//Result: 按图像行序排列的像素数据，纹理缺失或无法解码时抛出错误
async function ReadPixels (part, image)
{
    const texture = part.readTexture (image);
    if (!texture) throw new Error ('3MF 找不到位移纹理');
    const bitmap = await createImageBitmap (new Blob ([texture.buffer], {type : 'image/png'}), {
        colorSpaceConversion : 'none', premultiplyAlpha : 'none'
    });
    try {
        const canvas = document.createElement ('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext ('2d');
        context.drawImage (bitmap, 0, 0);
        return context.getImageData (0, 0, bitmap.width, bitmap.height);
    } finally {
        bitmap.close ();
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按平铺规则将像素索引映射到纹理内。
//Params: [IN] i 从零开始的像素序号，可越界
//        [IN] size 当前轴像素数
//        [IN] style 平铺方式，缺省为重复
//Result: 实际像素序号
function PixelIndex (i, size, style)
{
    if (style === 'clamp' || style === 'none') return Math.max (0, Math.min (size - 1, i));
    const tile = Math.floor (i / size);
    const index = i - size * tile;
    return style === 'mirror' && tile % 2 !== 0 ? size - 1 - index : index;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在位移组内建立纹理采样器，坐标原点位于左下角。
//Params: [IN] part 当前模型部件
//        [IN] group 位移坐标组
//Result: 法向、纹理坐标、纹理尺寸和位移量采样方法
async function DisplacementGroup (part, group)
{
    const image = part.resources.get (group.getAttribute ('dispid'));
    const normals = part.resources.get (group.getAttribute ('nid'));
    if (!image || !normals) throw new Error ('3MF 位移资源引用无效');
    const {width, height, data} = await ReadPixels (part, image);
    const channel = 'RGB'.indexOf (image.getAttribute ('channel') ?? 'G');
    if (channel < 0) throw new Error ('3MF 位移通道无效');
    const uStyle = image.getAttribute ('tilestyleu'), vStyle = image.getAttribute ('tilestylev');
    const nearest = image.getAttribute ('filter') === 'nearest';
    const scale = Number (group.getAttribute ('height')) / 255;
    const offset = Number (group.getAttribute ('offset'));
    const values = (el, keys) => keys.map (key => Number (el.getAttribute (key)));
    const directions = Array.from (normals.children, n => new Vector3 (...values (n, ['x', 'y', 'z'])).normalize ());
    const coords = Array.from (group.children, coord => {
        const [u, v, n] = values (coord, ['u', 'v', 'n']);
        return {u : u * width, v : v * height, normal : directions[n], factor : Number (coord.getAttribute ('f') ?? 1)};
    });
    const pixel = (x, y) => data[4 * (PixelIndex (x, width, uStyle) +
        width * (height - 1 - PixelIndex (y, height, vStyle))) + channel];
    const sample = (u, v) => {
        if ((uStyle === 'none' && (u < 0 || u > width)) || (vStyle === 'none' && (v < 0 || v > height))) return 0;
        if (nearest) return offset + scale * pixel (Math.floor (u), Math.floor (v));
        const x = Math.floor (u - 0.5), y = Math.floor (v - 0.5);
        const a = u - 0.5 - x, b = v - 0.5 - y;
        return offset + scale * ((1 - b) * ((1 - a) * pixel (x, y) + a * pixel (x + 1, y)) +
            b * ((1 - a) * pixel (x, y + 1) + a * pixel (x + 1, y + 1)));
    };
    return {coords, nearest, sample};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  沿一条纹理轴逐条切分凸多边形，在线性模式下经过像素中心，最近邻模式下经过像素边界。
//Params: [IN] polygon 带空间点、方向和像素坐标的多边形
//        [IN] axis 纹理轴 u 或 v
//        [IN] shift 切分位置相对像素边界的偏移
//Result: 依次返回保留原绕序的条带
function * PixelStrips (polygon, axis, shift)
{
    const coords = polygon.map (p => p[axis]);
    if (coords.some (v => Math.abs (v) >= Number.MAX_SAFE_INTEGER)) throw new Error ('3MF 位移纹理坐标超出可细分范围');
    const end = Math.max (...coords);
    for (let cut = Math.floor (Math.min (...coords) - shift) + 1 + shift; cut < end; ++cut) {
        const low = [], high = [];
        let a = polygon[polygon.length - 1];
        for (const b of polygon) {
            if ((a[axis] - cut) * (b[axis] - cut) < 0) {
                const t = (cut - a[axis]) / (b[axis] - a[axis]);
                const p = {
                    position : a.position.clone ().lerp (b.position, t),
                    sides : a.sides & b.sides,
                    normal : a.normal.clone ().lerp (b.normal, t),
                    factor : a.factor + (b.factor - a.factor) * t,
                    u : a.u + (b.u - a.u) * t, v : a.v + (b.v - a.v) * t
                };
                p[axis] = cut;
                low.push (p);
                high.push (p);
            }
            if (b[axis] <= cut) low.push (b);
            if (b[axis] >= cut) high.push (b);
            a = b;
        }
        yield low;
        polygon = high;
    }
    yield polygon;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  把带位移索引的三角形替换为纹素网格，保留未指定位移的面。
//Params: [IN] part 位移资源所属部件
//        [IN] geometry 位移网格 XML
//        [IN/OUT] mesh 已读取的基面顶点和三角形
export async function DisplaceMesh (part, geometry, mesh)
{
    const groups = new Map (), edges = new Map (), vertices = new Map ();
    const faces = mesh.triangles;
    mesh.triangles = [];
    // 同一条空间边可能沿相反方向计算交点，消除插值末位误差后再配对。
    // 单独四舍五入仍会把落在舍入分界两侧的同一点分开，沿每个轴核对相邻桶。
    const coordinates = new Map ();
    const coordinate = value => {
        const cell = Math.round (value * 1e9);
        if (coordinates.has (cell)) return cell;
        for (const neighbor of [cell - 1, cell + 1]) {
            if (Math.abs (value - coordinates.get (neighbor)) < 1e-9) return neighbor;
        }
        coordinates.set (cell, value);
        return cell;
    };
    const key = p => [coordinate (p.x), coordinate (p.y), coordinate (p.z)].join (',');
    mesh.vertices.forEach ((p, i) => vertices.set (key (p), i));
    const vertex = p => {
        const id = key (p);
        if (!vertices.has (id)) vertices.set (id, mesh.AddVertex (new Coord3D (p.x, p.y, p.z)));
        return vertices.get (id);
    };
    const add = (a, b, c, mat) => {
        if (a !== b && b !== c && c !== a) mesh.AddTriangle (new Triangle (a, b, c).SetMaterial (mat));
    };
    // 相邻纹素在同一角点最多有四个高度。待所有侧壁确定后再沿竖边分段，
    // 使跨越多层的台阶和相邻短台阶共用相同的边，避免 T 形连接。
    const walls = [], columns = new Map ();
    const connect = (a, b, c, d, mat, start, end) => {
        if (a === c && b === d) return;
        for (const [id, u, v] of [[start, a, c], [end, b, d]]) {
            if (!columns.has (id)) columns.set (id, new Set ());
            columns.get (id).add (u).add (v);
        }
        walls.push ({a, b, c, d, mat, start, end});
    };
    const wallTriangle = (tip, a, b, mat, id) => {
        if (a === b || a === tip || b === tip) return;
        const column = columns.get (id);
        if (column.size === 2) return add (tip, a, b, mat);
        const origin = mesh.GetVertex (a);
        const axis = new Vector3 ().subVectors (mesh.GetVertex (b), origin);
        const length = axis.lengthSq ();
        const inside = [];
        for (const v of column) {
            if (v === a || v === b) continue;
            const delta = new Vector3 ().subVectors (mesh.GetVertex (v), origin);
            const t = delta.dot (axis) / length;
            if (t > 0 && t < 1 && delta.addScaledVector (axis, -t).lengthSq () < 1e-18) inside.push ({t, v});
        }
        let prev = a;
        for (const {v} of inside.sort ((p, q) => p.t - q.t)) {
            add (tip, prev, v, mat);
            prev = v;
        }
        add (tip, prev, b, mat);
    };
    const plain = [];
    const faceEls = Array.from (geometry.getElementsByTagNameNS ('*', 'triangle'));
    // 预扫描各组位移跨度：超过单面纹素预算时按整组统一整数步长降采样，保证公共边严格对齐且不触发内存溢出。
    const groupMaxCells = new Map ();
    for (const face of faceEls) {
        if (!face.hasAttribute ('d1')) continue;
        const id = face.getAttribute ('did') ?? face.parentElement.getAttribute ('did');
        if (!groups.has (id)) groups.set (id, await DisplacementGroup (part, part.resources.get (id)));
        const {coords} = groups.get (id);
        const pts = [0, 1, 2].map (i => coords[Number (face.getAttribute ('d' + (i + 1)) ?? face.getAttribute ('d1'))]);
        if (pts.some (p => !p || !Number.isFinite (p.u) || !Number.isFinite (p.v))) {
            throw new Error ('3MF 位移纹理坐标超出可细分范围');
        }
        const spanU = Math.max (...pts.map (p => p.u)) - Math.min (...pts.map (p => p.u));
        const spanV = Math.max (...pts.map (p => p.v)) - Math.min (...pts.map (p => p.v));
        const cells = (1 + spanU) * (1 + spanV);
        if (!Number.isFinite (cells) || cells > 1e12) throw new Error ('3MF 位移面超出可细分范围');
        groupMaxCells.set (id, Math.max (groupMaxCells.get (id) ?? 0, cells));
    }
    const groupStride = new Map ();
    for (const [id, maxCells] of groupMaxCells) {
        groupStride.set (id, maxCells > 1000000 ? Math.ceil (Math.sqrt (maxCells / 250000)) : 1);
    }
    let index = 0;
    for (const face of faceEls) {
        const source = faces[index++];
        if (!face.hasAttribute ('d1')) {
            plain.push (source);
            continue;
        }
        const id = face.getAttribute ('did') ?? face.parentElement.getAttribute ('did');
        const {coords, nearest, sample} = groups.get (id);
        const stride = groupStride.get (id) ?? 1;
        const corners = [source.v0, source.v1, source.v2].map ((v, i) => {
            const c = coords[Number (face.getAttribute ('d' + (i + 1)) ?? face.getAttribute ('d1'))];
            return {
                ...c,
                u : c.u / stride,
                v : c.v / stride,
                // 每一位代表一条原三角边，插值时仅继承两端共同所属的边。
                sides : [5, 3, 6][i], position : new Vector3 ().copy (mesh.GetVertex (v))
            };
        });
        const shift = nearest ? 0 : 0.5;
        for (const row of PixelStrips (corners, 'v', shift)) {
            for (const cell of PixelStrips (row, 'u', shift)) {
                // 最近邻在整个单元内取同一高度，边界两侧分别取值，避免把凸字斜切成坡面。
                const center = axis => cell.reduce ((sum, p) => sum + p[axis], 0) / cell.length;
                const height = nearest ? sample (center ('u') * stride, center ('v') * stride) : null;
                const ids = cell.map (p => vertex (p.position.clone ().addScaledVector (p.normal.clone ().normalize (),
                    p.factor * (height ?? sample (p.u * stride, p.v * stride)))));
                for (let i = 2; i < ids.length; ++i) add (ids[0], ids[i - 1], ids[i], source.mat);
                const keys = cell.map (p => key (p.position));
                for (let i = 0; i < ids.length; ++i) {
                    const j = (i + 1) % ids.length;
                    if (keys[i] === keys[j]) continue;
                    const reverse = keys[j] + '/' + keys[i];
                    const other = edges.get (reverse);
                    if (other) {
                        connect (ids[i], ids[j], other.b, other.a, source.mat, keys[i], keys[j]);
                        edges.delete (reverse);
                    } else {
                        edges.set (keys[i] + '/' + keys[j], {a : ids[i], b : ids[j], p : cell[i], q : cell[j], source});
                    }
                }
            }
        }
    }
    // 位移面的裙边与相邻基面必须共用细分顶点，否则布尔内核会把 T 形连接判为开口。
    const splits = new Map ();
    for (const {a, b, p, q, source} of edges.values ()) {
        const u = vertex (p.position), v = vertex (q.position);
        connect (a, b, u, v, source.mat, key (p.position), key (q.position));
        const side = p.sides & q.sides;
        if (!side) continue;
        const ring = [source.v0, source.v1, source.v2, source.v0];
        const i = Math.log2 (side);
        const reverse = ring[i + 1] + '/' + ring[i];
        if (!splits.has (reverse)) splits.set (reverse, new Set ());
        if (u !== ring[i] && u !== ring[i + 1]) splits.get (reverse).add (u);
        if (v !== ring[i] && v !== ring[i + 1]) splits.get (reverse).add (v);
    }
    for (const {a, b, c, d, mat, start, end} of walls) {
        wallTriangle (b, a, c, mat, start);
        wallTriangle (c, d, b, mat, end);
    }
    for (const face of plain) {
        const corners = [face.v0, face.v1, face.v2];
        const ring = [];
        for (let i = 0; i < 3; ++i) {
            const a = corners[i], b = corners[(i + 1) % 3];
            ring.push (a);
            const points = splits.get (a + '/' + b);
            if (!points?.size) continue;
            const origin = new Vector3 ().copy (mesh.GetVertex (a));
            const distance = j => origin.distanceToSquared (mesh.GetVertex (j));
            ring.push (...Array.from (points).sort ((x, y) => distance (x) - distance (y)));
        }
        if (ring.length === 3) {
            mesh.AddTriangle (face);
            continue;
        }
        const center = vertex (corners.reduce ((p, i) => p.add (mesh.GetVertex (i)), new Vector3 ()).divideScalar (3));
        for (let i = 0; i < ring.length; ++i) add (center, ring[i], ring[(i + 1) % ring.length], face.mat);
    }
}
