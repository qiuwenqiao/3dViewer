//////////////////////////////////////////////////////////////////////////
//Desc:  求值 3MF 隐式函数图，并在 levelset 指定的包围盒中提取零等值面。
import { triTable } from 'three/examples/jsm/objects/MarchingCubes.js';
import { Coord3D } from '../geometry/coord3d.js';
import { LinearToSRGB, RGBColorFromFloatComponents } from '../model/color.js';
import { Mesh } from '../model/mesh.js';
import { Triangle } from '../model/triangle.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  将函数调用和向量运算展开为标量操作，反复采样时复用同一组中间值。
//Params: [IN] resources 部件内资源表
//        [IN] field 指定函数和输出通道的边界或颜色节点
//Result: 在模型坐标中求值的采样器
//Note:  仅读取输出实际依赖的节点。未参与建模的函数库中可能有其他类型的运算。
function CompileField (resources, field)
{
    const values = [0, 0, 0], steps = [];
    const active = new Set ();
    const expressions = ['p.x', 'p.y', 'p.z'];
    let periodic = false;
    const id = el => el.getAttribute ('identifier');
    const child = (el, name) => Array.from (el.children).find (c => c.localName === name);
    const constant = n => {
        if (!Number.isFinite (n)) throw new Error ('3MF 隐式函数常量无效');
        expressions.push ('float(' + n + ')');
        return values.push (n) - 1;
    };
    const operations = {
        addition : (a, b) => a + b, subtraction : (a, b) => a - b,
        multiplication : (a, b) => a * b, division : (a, b) => a / b,
        fmod : (a, b) => a % b,
        max : (a, b) => Math.max (a, b), min : (a, b) => Math.min (a, b),
        clamp : (a, b, c) => Math.min (Math.max (a, b), c),
        abs : Math.abs, sqrt : Math.sqrt, sin : Math.sin, cos : Math.cos, atan2 : Math.atan2
    };
    const operation = (name, a, b, c) => {
        if (!Object.hasOwn (operations, name)) throw new Error ('3MF 不支持的隐式运算：' + name);
        const fn = operations[name], index = values.length;
        if (a === undefined || steps.length > 4096) throw new Error ('3MF 隐式函数输入或规模无效');
        // 两个求值端共用同一份运算顺序。着色器只接收白名单里的运算及数字槽号，
        // 文件中的函数名、节点标识和属性文本均不拼入程序。
        const binary = {addition : '+', subtraction : '-', multiplication : '*', division : '/'};
        const args = [a, b, c].filter (v => v !== undefined).map (v => 't' + v);
        if (name === 'fmod') {
            // GLSL 的 mod 向下取整，而 fmod 对负坐标也向零截断。
            expressions.push (args[0] + '-trunc(' + args.join ('/') + ')*' + args[1]);
        } else {
            expressions.push (binary[name] ? args.join (binary[name]) :
                (name === 'atan2' ? 'atan' : name) + '(' + args.join (',') + ')');
        }
        if (name === 'sin' || name === 'cos') periodic = true;
        values.push (0);
        steps.push (() => { values[index] = fn (values[a], values[b ?? 0], values[c ?? 0]); });
        return index;
    };

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将一次函数调用的形参绑定到调用方的标量槽，解析指定输出的依赖。
    //Params: [IN] key 函数资源编号
    //        [IN] inputs 输入名到标量槽列表的映射
    //        [IN] channel 需要的输出名
    //Result: 标量或向量输出的槽编号列表
    function compile (key, inputs, channel)
    {
        const fn = resources.get (key);
        if (!['function', 'implicitfunction'].includes (fn?.localName) || active.has (fn)) throw new Error ('3MF 隐式函数引用无效：' + key);
        active.add (fn);
        const nodes = new Map (Array.from (fn.children, el => [id (el), el]));
        const cache = new Map ();
        const resolve = port => {
            const ref = port?.getAttribute ('ref');
            if (!ref) throw new Error ('3MF 隐式函数缺少输出：' + channel);
            if (cache.has (ref)) return cache.get (ref);
            const [name, output] = ref.split ('.');
            if (name === 'inputs' && inputs.has (output)) return inputs.get (output);
            const node = nodes.get (name);
            if (!node || active.has (node)) throw new Error ('3MF 隐式节点引用无效：' + ref);
            active.add (node);
            const args = new Map ();
            // 旧版常量节点会为各个分量写出空引用，此时实际数值在节点属性中。
            for (const input of child (node, 'in')?.children ?? []) {
                if (input.getAttribute ('ref') === '' && node.localName.startsWith ('const')) continue;
                args.set (id (input), resolve (input));
            }
            const op = node.localName, a = args.get ('A'), b = args.get ('B');
            const axes = ['x', 'y', 'z'];
            let result;
            if (op === 'constant' || op === 'constresourceid') {
                result = [constant (Number (node.getAttribute ('value')))];
            } else if (op === 'constvec') {
                result = axes.map (axis => constant (Number (node.getAttribute (axis))));
            } else if (op === 'constmat') {
                result = node.getAttribute ('matrix').trim ().split (/\s+/).map (v => constant (Number (v)));
                if (result.length !== 16) throw new Error ('3MF 隐式矩阵无效');
            } else if (op === 'matvecmultiplication') {
                // 矩阵为列主序，位置向量的齐次分量为 1。
                result = axes.map ((axis, i) => b.reduce ((sum, slot, j) => operation ('addition', sum,
                    operation ('multiplication', a[4 * j + i], slot)), a[12 + i]));
            } else if (op === 'functioncall') {
                result = compile (String (values[args.get ('functionID')[0]]), args, output);
            } else if (op === 'composevector') {
                result = axes.map (axis => args.get (axis)[0]);
            } else if (op === 'decomposevector') {
                result = [a[axes.indexOf (output)]];
            } else if (op === 'vectorfromscalar') {
                result = [a[0], a[0], a[0]];
            } else if (op === 'length' || op === 'dot') {
                const products = a.map ((x, i) => operation ('multiplication', x, (b ?? a)[i]));
                const dot = products.reduce ((x, y) => operation ('addition', x, y));
                result = [op === 'length' ? operation ('sqrt', dot) : dot];
            } else {
                const second = b ?? args.get ('min'), third = args.get ('max');
                result = a.map ((x, i) => operation (op, x, second?.[i], third?.[i]));
            }
            active.delete (node);
            cache.set (ref, result);
            return result;
        };
        const output = Array.from (child (fn, 'out').children).find (c => id (c) === channel);
        const result = resolve (output);
        active.delete (fn);
        return result;
    }

    const slots = compile (field.getAttribute ('functionid'), new Map ([['pos', [0, 1, 2]]]), field.getAttribute ('channel'));
    const matrix = field.getAttribute ('transform')?.trim ().split (/\s+/).map (Number);
    const fallback = Number (field.getAttribute ('fallbackvalue'));
    const sample = (x, y, z) => {
        values[0] = x;
        values[1] = y;
        values[2] = z;
        if (matrix) {
            for (let i = 0; i < 3; ++i) values[i] = x * matrix[i] + y * matrix[i + 3] + z * matrix[i + 6] + matrix[i + 9];
        }
        for (let i = 0; i < steps.length; ++i) steps[i] ();
        if (slots.length === 3) return slots.map (slot => values[slot]);
        return Number.isFinite (values[slots[0]]) ? values[slots[0]] : fallback;
    };
    if (matrix) {
        if (matrix.length !== 12 || !matrix.every (Number.isFinite)) throw new Error ('3MF 等值面变换无效');
        for (let i = 0; i < 3; ++i) {
            const row = [matrix[i], matrix[i + 3], matrix[i + 6], matrix[i + 9]];
            expressions[i] = 'dot(vec4(p,1.0),vec4(' + row.join (',') + '))';
        }
    }
    sample.periodic = periodic;
    const result = slots.map (i => 't' + i).join (',');
    sample.glsl = expressions.map ((expr, i) => 'float t' + i + '=' + expr + ';').join ('\n') +
        'return ' + (slots.length === 3 ? 'vec3(' + result + ')' : result) + ';';
    return sample;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  以三维网格边上符号变化的位置为顶点，按 Marching Cubes 的拓扑表拼接曲面。
//Params: [IN] part 当前模型部件
//        [IN] object 所属模型对象
//        [IN] levelset 等值面定义
//Result: 含可选顶点颜色的网格，采样域内无实体时返回 null
export function LevelSetMesh (part, object, levelset)
{
    const resources = part.resources;
    const domain = resources.get (levelset.getAttribute ('meshid'));
    if (!domain || !['true', '1'].includes (levelset.getAttribute ('meshbboxonly'))) {
        throw new Error ('3MF 等值面需要有效的包围盒求值域');
    }
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const point of domain.getElementsByTagNameNS ('*', 'vertex')) {
        for (const [i, axis] of ['x', 'y', 'z'].entries ()) {
            const v = Number (point.getAttribute (axis));
            lo[i] = Math.min (lo[i], v);
            hi[i] = Math.max (hi[i], v);
        }
    }
    const span = hi.map ((v, i) => v - lo[i]);
    if (!span.every (v => Number.isFinite (v) && v > 0)) throw new Error ('3MF 等值面求值域为空');
    const field = CompileField (resources, levelset);
    const volume = resources.get (levelset.getAttribute ('volumeid'));
    const color = volume?.getElementsByTagNameNS ('*', 'color')[0];
    const rgb = color && CompileField (resources, color);
    return SampleSurface (object, field, rgb, lo, hi, !field.periodic);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在给定范围提取三角网格，小实体可按初次求得的范围再细分一次。
//Params: [IN] object 所属模型对象
//        [IN] field 边界函数
//        [IN] rgb 可选颜色函数
//        [IN] lo 求值域下界
//        [IN] hi 求值域上界
//        [IN] refine 是否允许缩小范围重新采样
//Result: 等值面网格，未找到实体时返回 null
function SampleSurface (object, field, rgb, lo, hi, refine)
{
    const span = hi.map ((v, i) => v - lo[i]);
    const mesh = new Mesh ();
    mesh.SetName (object.getAttribute ('name') ?? '');
    // 在求值域两侧各加一层外部点。跨出求值域的交点落在盒面上，保证裁剪后的实体闭合。
    // 限制三维采样的内存占用，周期结构的细节另由连续场求交。
    const step = Math.max (...span) / 112;
    const [xs, ys, zs] = span.map ((length, i) => {
        const count = Math.ceil (length / step);
        return Array.from ({length : count + 3}, (_, j) => lo[i] + length * Math.max (0, Math.min (count, j - 1)) / count);
    });
    const w = xs.length, h = ys.length, plane = w * h;
    const data = new Float32Array (plane * zs.length).fill (1);
    const corners = [0, 1, w + 1, w, plane, plane + 1, plane + w + 1, plane + w];
    const end = [1, 2, 3, 0, 5, 6, 7, 4, 4, 5, 6, 7];
    const vertices = new Map ();
    const interpolate = (a, b, t) => a + (b - a) * t;
    const vertex = (base, edge) => {
        const a = base + corners[edge % 8], b = base + corners[end[edge]];
        // 当零点恰好在格点上时，同一点可能被相邻的多条边命中。
        const key = data[a] === 0 ? -a : data[b] === 0 ? -b : 3 * Math.min (a, b) + (edge >= 8 ? 2 : edge % 2);
        if (vertices.has (key)) return vertices.get (key);
        const x0 = xs[a % w], x1 = xs[b % w];
        const y0 = ys[Math.floor (a / w) % h], y1 = ys[Math.floor (b / w) % h];
        const z0 = zs[Math.floor (a / plane)], z1 = zs[Math.floor (b / plane)];
        let low = 0, high = 1, left = data[a], right = data[b];
        // 布尔运算或周期场在单元内往往非线性，直接按端点幅值插值会削平外缘。
        for (let i = 0; i < 7 && left && right; ++i) {
            const mid = (low + high) / 2;
            const value = field (interpolate (x0, x1, mid), interpolate (y0, y1, mid), interpolate (z0, z1, mid));
            if ((value < 0) === (left < 0)) {
                low = mid;
                left = value;
            } else {
                high = mid;
                right = value;
            }
        }
        const t = interpolate (low, high, left / (left - right));
        const x = interpolate (x0, x1, t), y = interpolate (y0, y1, t), z = interpolate (z0, z1, t);
        const index = mesh.AddVertex (new Coord3D (x, y, z));
        if (rgb) mesh.AddVertexColor (RGBColorFromFloatComponents (...rgb (x, y, z).map (v => LinearToSRGB (Math.max (0, Math.min (1, v))))));
        vertices.set (key, index);
        return index;
    };
    for (let k = 1; k < zs.length - 1; ++k) {
        for (let j = 1; j < h - 1; ++j) {
            const offset = k * plane + j * w;
            for (let i = 1; i < w - 1; ++i) data[offset + i] = field (xs[i], ys[j], zs[k]);
        }
    }
    for (let k = 0; k < zs.length - 1; ++k) {
        for (let j = 0; j < h - 1; ++j) {
            for (let i = 0; i < w - 1; ++i) {
                const base = k * plane + j * w + i;
                let mask = 0;
                for (let c = 0; c < 8; ++c) if (data[base + corners[c]] < 0) mask |= 1 << c;
                // 表中绕序朝向负值区域，3MF 实体内部为负，交换后法线朝外。
                for (let p = mask * 16; triTable[p] !== -1; p += 3) {
                    const a = vertex (base, triTable[p]), b = vertex (base, triTable[p + 2]), c = vertex (base, triTable[p + 1]);
                    if (a === b || b === c || c === a) continue;
                    const triangle = new Triangle (a, b, c);
                    if (rgb) triangle.SetVertexColors (a, b, c);
                    mesh.AddTriangle (triangle);
                }
            }
        }
    }
    if (refine && mesh.VertexCount ()) {
        // 包围盒描述可求值范围，有时包含整张打印平台。按首轮曲面范围向外留一格，
        // 既保留求值域对模型的裁切，又避免小实体只剩几个粗糙三角形。
        const min = hi.slice (), max = lo.slice ();
        mesh.EnumerateVertices (p => {
            for (const [i, value] of [p.x, p.y, p.z].entries ()) {
                min[i] = Math.min (min[i], value);
                max[i] = Math.max (max[i], value);
            }
        });
        const lower = min.map ((v, i) => Math.max (lo[i], v - step));
        const upper = max.map ((v, i) => Math.min (hi[i], v + step));
        if (Math.max (...upper.map ((v, i) => v - lower[i])) < Math.max (...span) / 2) {
            return SampleSurface (object, field, rgb, lower, upper, false);
        }
    }
    // 高频周期面在均匀网格上会混叠成断片。网格保留给导出及量测统计，
    // 显示与拾取直接求解同一个连续场，以免在浏览器内展开数千万个细分面。
    if (field.periodic) mesh.implicitSurface = {field, rgb, lo, hi, step};
    return mesh.TriangleCount () ? mesh : null;
}
