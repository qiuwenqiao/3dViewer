//////////////////////////////////////////////////////////////////////////
//Desc:  补充 OCCT 三角网格接口未输出的 IGES 模型空间曲线及独立点。
import { Matrix4, Vector3, Vector4 } from 'three';
import { calcBSplinePoint } from 'three/examples/jsm/curves/NURBSUtils.js';
import { Coord3D } from '../geometry/coord3d.js';
import { Mesh } from '../model/mesh.js';
import { Line } from '../model/line.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  按逆时针参数方向采样圆弧或椭圆弧，首尾重合表示整圆。
//Params: [IN] start 起始角（弧度）
//        [IN] end 终止角（弧度）
//        [IN] point 由角度计算三维坐标的函数
//Result: 包含两个端点的折线坐标
function Arc (start, end, point)
{
    const span = end > start ? end - start : end - start + 2 * Math.PI;
    const count = Math.max (1, Math.ceil (span * 64 / Math.PI));
    return Array.from ({length: count + 1}, (_, i) => point (start + span * i / count));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将二次曲线旋转到主轴坐标系后按端点截取有限弧段。
//Params: [IN] a 104 型记录中的隐式方程系数、平面高度和端点
//Result: 模型坐标系下的弧段，退化方程返回空数组
function Conic (a)
{
    const [, A, B, C, D, E, F, z, x1, y1, x2, y2] = a;
    const angle = Math.atan2 (B, A - C) / 2;
    const c = Math.cos (angle), s = Math.sin (angle);
    const p = A*c*c + B*c*s + C*s*s, q = A*s*s - B*c*s + C*c*c;
    const d = D*c + E*s, e = E*c - D*s;
    const point = (u, v) => [c*u - s*v, s*u + c*v, z];
    const u1 = x1*c + y1*s, u2 = x2*c + y2*s, v1 = y1*c - x1*s, v2 = y2*c - x2*s;
    const sample = fn => Array.from ({length: 65}, (_, i) => fn (i / 64));
    if (Math.abs (q) < Math.abs (p) * 1e-12 && e !== 0) {
        return sample (t => {
            const u = u1 + (u2 - u1) * t;
            return point (u, -(p*u*u + d*u + F) / e);
        });
    }
    if (Math.abs (p) < Math.abs (q) * 1e-12 && d !== 0) {
        return sample (t => {
            const v = v1 + (v2 - v1) * t;
            return point (-(q*v*v + e*v + F) / d, v);
        });
    }
    const h = -d / (2*p), k = -e / (2*q), f = p*h*h + q*k*k - F;
    const rx = f / p, ry = f / q;
    if (rx > 0 && ry > 0) {
        const x = Math.sqrt (rx), y = Math.sqrt (ry);
        return Arc (Math.atan2 ((v1-k)/y, (u1-h)/x), Math.atan2 ((v2-k)/y, (u2-h)/x),
            t => point (h + x*Math.cos (t), k + y*Math.sin (t)));
    }
    if (rx * ry >= 0) return [];
    return sample (t => {
        const u = u1 + (u2-u1)*t, v = v1 + (v2-v1)*t;
        return rx > 0 ? point (h + Math.sign (u1-h)*Math.sqrt (rx*(1-(v-k)**2/ry)), v) :
            point (u, k + Math.sign (v1-k)*Math.sqrt (ry*(1-(u-h)**2/rx)));
    });
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在有理样条各非零节点区间内求值，保留权重和原记录限定的起止参数。
//Params: [IN] a 126 型记录
//Result: 有序的三维坐标，节点或控制网不完整时为空
function Spline (a)
{
    const count = a[1] + 1, degree = a[2], base = 7 + count + degree + 1;
    const start = base + 4 * count;
    if (!Number.isInteger (count) || !Number.isInteger (degree) || degree < 1 || degree >= count || start + 1 >= a.length) return [];
    const knots = a.slice (7, base);
    if (knots.some ((k, i) => !Number.isFinite (k) || k < knots[i-1])) return [];
    const poles = [];
    for (let i = 0; i < count; ++i) {
        const k = base + count + 3 * i;
        poles.push (new Vector4 (a[k], a[k+1], a[k+2], a[base+i]));
    }
    const result = [], steps = degree === 1 ? 1 : 16;
    for (let i = degree; i < count; ++i) {
        const lo = Math.max (knots[i], a[start]), hi = Math.min (knots[i+1], a[start+1]);
        if (!(hi > lo)) continue;
        for (let j = result.length ? 1 : 0; j <= steps; ++j) {
            const p = calcBSplinePoint (degree, knots, poles, lo + (hi - lo) * j / steps);
            result.push ([p.x / p.w, p.y / p.w, p.z / p.w]);
        }
    }
    return result;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将有限模型空间几何转换为坐标列，不延长射线和无限构造线。
//Params: [IN] a 含实体类型的参数
//        [IN] form 目录中的形式号
//Result: 局部三维坐标列，没有有限几何时为空
function Coordinates (a, form)
{
    if (a[0] === 116) return [a.slice (1, 4)];
    if (a[0] === 110 && form <= 2) return [a.slice (1, 4), a.slice (4, 7)];
    if (a[0] === 126) return Spline (a);
    if (a[0] === 104) return Conic (a);
    if (a[0] === 100) {
        const [, z, x, y, x1, y1, x2, y2] = a;
        const r = Math.hypot (x1 - x, y1 - y);
        return Arc (Math.atan2 (y1-y, x1-x), Math.atan2 (y2-y, x2-x),
            t => [x + r * Math.cos (t), y + r * Math.sin (t), z]);
    }
    const points = [];
    if (a[0] === 106 && form <= 12) {
        const stride = [0, 2, 3, 6][a[1]], start = stride === 2 ? 4 : 3;
        if (!stride || start + stride * a[2] > a.length) return [];
        for (let i = 0; i < a[2]; ++i) {
            const k = start + i * stride;
            points.push ([a[k], a[k+1], stride === 2 ? a[3] : a[k+2]]);
        }
    } else if (a[0] === 112) {
        // 参数多项式每段分别存放 X、Y、Z 的四个系数，局部参数从本段断点起算。
        const n = a[4];
        if (6 + 13 * n > a.length) return [];
        for (let i = 0; i < n; ++i) {
            for (let j = i ? 1 : 0; j <= 16; ++j) {
                const t = (a[6+i] - a[5+i]) * j / 16;
                points.push ([0, 1, 2].map (axis => {
                    const k = 6 + n + 12*i + 4*axis;
                    return a[k] + t * (a[k+1] + t * (a[k+2] + t * a[k+3]));
                }));
            }
        }
    }
    return points;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按目录层级展开独立曲线、复合曲线和子图，避免重复绘制裁剪边和 UV 曲线。
//Params: [IN] file 解析后的 IGES 目录
//        [IN/OUT] model 接收线点网格的模型
//        [IN/OUT] materials 与曲面共用的材质索引缓存
export function ImportIgesCurves (file, model, materials)
{
    const {entries, values, scale} = file;
    const mesh = new Mesh (), path = new Set ();
    const colors = [null, [0,0,0], [255,0,0], [0,255,0], [0,0,255], [255,255,0], [255,0,255], [0,255,255], [255,255,255]];
    const types = new Set ([100, 102, 104, 106, 110, 112, 116, 126, 142, 308, 408]);

    //////////////////////////////////////////////////////////////////////////
    //Desc:  递归展开当前实例的模型空间几何，同一子图允许在多个位置分别出现。
    //Params: [IN] id 目录序号
    //        [IN] parent 包含单位换算的父变换矩阵
    //        [IN] inherited 父级颜色编号，零表示未指定
    function Visit (id, parent, inherited)
    {
        const entry = entries.get (id);
        if (!entry || !types.has (entry.type) || entry.hidden || entry.use === 5 || path.has (id)) return;
        const a = values (entry);
        if (a[0] !== entry.type) return;
        const matrix = parent.clone ();
        // 插入点是父坐标系中的位置，子图自身的旋转只作用于局部坐标。
        if (entry.type === 408) matrix.multiply (new Matrix4 ().makeTranslation (a[2], a[3], a[4]));
        const transform = entries.get (entry.transform);
        if (transform?.type === 124) {
            const m = values (transform);
            matrix.multiply (new Matrix4 ().set (...m.slice (1, 13), 0, 0, 0, 1));
        }
        const color = entry.color || inherited;
        path.add (id);
        if (entry.type === 408) {
            const factor = a[5] || 1;
            matrix.scale (new Vector3 (factor, factor, factor));
            Visit (a[1], matrix, color);
        } else if (entry.type === 308 || entry.type === 102) {
            const k = entry.type === 308 ? 3 : 1;
            for (const child of a.slice (k + 1, k + 1 + a[k])) Visit (child, matrix, color);
        } else if (entry.type === 142) {
            Visit (a[4], matrix, color);
        } else {
            const points = Coordinates (a, entry.form);
            const isPoint = entry.type === 116 || (entry.type === 106 && entry.form <= 3);
            if (points.length >= (isPoint ? 1 : 2) && points.every (p => p.length === 3 && p.every (Number.isFinite))) {
                const vertices = points.map (xyz => {
                    const p = new Vector3 (...xyz).applyMatrix4 (matrix);
                    return mesh.AddVertex (new Coord3D (p.x, p.y, p.z));
                });
                let rgb = colors[color];
                const custom = entries.get (-color);
                if (color < 0 && custom?.type === 314) rgb = values (custom).slice (1, 4).map (v => Math.round (v * 255 / 100));
                const mat = rgb ? materials.GetMaterialIndex (...rgb) : null;
                if (isPoint) mesh.AddPointSet ({vertices, colors: null, mat});
                else mesh.AddLine (new Line (vertices).SetMaterial (mat));
            }
        }
        path.delete (id);
    }

    const world = new Matrix4 ().makeScale (scale, scale, scale);
    // 有些文件把平面边界、母线和剪裁环也标成独立项。以实际引用为准，
    // 否则在正投影侧视时会把构造圆画成贯穿实体的长直线。
    const boundaries = new Set ();
    for (const entry of entries.values ()) {
        if (entry.type === 108) boundaries.add (values (entry)[5]);
        if (entry.type === 122) boundaries.add (values (entry)[1]);
        if (entry.type === 142) {
            const a = values (entry);
            boundaries.add (a[3]);
            boundaries.add (a[4]);
        }
        if (entry.type === 144) {
            const a = values (entry);
            for (const id of a.slice (4, 5 + a[3])) boundaries.add (id);
        }
    }
    for (const [id, entry] of entries) {
        // 逻辑分组的成员仍是独立几何。物理从属项只由其复合曲线或实例展开。
        if (!(entry.dependency & 1) && entry.type !== 308 && !boundaries.has (id)) Visit (id, world, 0);
    }
    if (mesh.VertexCount ()) model.AddMeshToRootNode (mesh);
}
