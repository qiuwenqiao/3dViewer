//////////////////////////////////////////////////////////////////////////
//Desc:  补充 OCCT 三角网格接口未输出的 IGES 模型空间曲线及独立点。
import { Matrix4, Vector3, Vector4 } from 'three';
import { calcBSplinePoint } from 'three/examples/jsm/curves/NURBSUtils.js';
import { Coord3D } from '../geometry/coord3d.js';
import { IgesColor } from './iges.js';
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
//Desc:  计算直线和圆弧在给定区间的平面偏移，方向为平面法向叉乘正向切线。
//Params: [IN] file 解析后的 IGES 目录
//        [IN] a 130 型偏移记录
//Result: 偏移后的坐标列，不支持的基线或距离函数返回空数组
function OffsetCurve (file, a)
{
    const base = file.entries.get (a[1]);
    if (!base || ![100, 110].includes (base.type) || ![1, 2].includes (a[2])) return [];
    const b = file.values (base), normal = new Vector3 (...a.slice (10, 13)).normalize ();
    const transform = file.entries.get (base.transform);
    const matrix = new Matrix4 ();
    if (transform?.type === 124) matrix.set (...file.values (transform).slice (1, 13), 0, 0, 0, 1);
    const origin = new Vector3 (...b.slice (1, 4)), delta = new Vector3 (...b.slice (4, 7)).sub (origin);
    const radius = Math.hypot (b[4] - b[2], b[5] - b[3]);
    const start = Math.atan2 (b[5] - b[3], b[4] - b[2]);
    const length = base.type === 100 ? radius : delta.length ();
    if (a[2] === 2 && a[9] === a[7]) return [];
    const steps = base.type === 110 ? 1 : 64;
    const points = [];
    for (let i = 0; i <= steps; ++i) {
        const t = a[13] + (a[14] - a[13]) * i / steps;
        const s = a[5] === 1 ? t * length : t;
        const distance = a[2] === 1 ? a[6] : a[6] + (a[8] - a[6]) * (s - a[7]) / (a[9] - a[7]);
        let point, tangent;
        if (base.type === 100) {
            const c = Math.cos (start + t), sin = Math.sin (start + t);
            point = new Vector3 (b[2] + radius * c, b[3] + radius * sin, b[1]);
            tangent = new Vector3 (-sin, c, 0);
        } else {
            point = origin.clone ().addScaledVector (delta, t);
            tangent = delta.clone ();
        }
        const offset = new Vector3 ().crossVectors (normal, tangent.transformDirection (matrix));
        points.push (point.applyMatrix4 (matrix).addScaledVector (offset, distance).toArray ());
    }
    return points;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  展开矩形和圆形阵列的插入点，矩形阵列按列从下到上编号。
//Params: [IN] a 412 或 414 型记录
//        [IN] visit 接收当前插入点及比例的回调
function ArrayInstances (a, visit)
{
    const rectangular = a[0] === 412;
    const count = rectangular ? a[6] * a[7] : a[2];
    const k = rectangular ? 11 : 9;
    const selected = new Set (a.slice (k + 2, k + 2 + a[k]));
    if (!Number.isSafeInteger (count) || count < 1) return;
    for (let i = 0; i < count; ++i) {
        if (a[k] && selected.has (i + 1) === (a[k+1] === 1)) continue;
        // 旋转的是阵列位置，实例自身的局部方向保持不变。
        const angle = rectangular ? a[10] : a[7] + i * a[8];
        const x = rectangular ? Math.floor (i / a[7]) * a[8] : a[6];
        const y = rectangular ? (i % a[7]) * a[9] : 0;
        const c = Math.cos (angle), sin = Math.sin (angle);
        visit (a[3] + c*x - sin*y, a[4] + sin*x + c*y, a[5], rectangular ? a[2] || 1 : 1);
    }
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
    if (a[0] === 106 && (form <= 12 || form === 63)) {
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
//        [IN] emit 逐条接收变换后的坐标、颜色和点集标记
export function VisitIgesCurves (file, emit)
{
    const {entries, values, scale} = file;
    const path = new Set ();
    const types = new Set ([100, 102, 104, 106, 110, 112, 116, 126, 130, 142, 308, 408, 412, 414]);

    //////////////////////////////////////////////////////////////////////////
    //Desc:  递归展开当前实例的模型空间几何，同一子图允许在多个位置分别出现。
    //Params: [IN] id 目录序号
    //        [IN] parent 包含单位换算的父变换矩阵
    //        [IN] inherited 父级颜色编号，零表示未指定
    //        [IN] composite 当前实体是否为复合曲线的组成段
    function Visit (id, parent, inherited, composite = false)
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
        // 复合曲线是单个显示实体，组成段的目录色不覆盖整条线的样式。
        if (composite && entry.type === 116) return;
        // eDrawings 对未指定颜色的复合曲线使用黑色，不能沿用单段的红色或黄色。
        const color = composite ? inherited || 1 : entry.color || inherited;
        path.add (id);
        if (entry.type === 408) {
            const factor = a[5] || 1;
            matrix.scale (new Vector3 (factor, factor, factor));
            Visit (a[1], matrix, color);
        } else if (entry.type === 412 || entry.type === 414) {
            ArrayInstances (a, (x, y, z, factor) => {
                const instance = matrix.clone ().multiply (new Matrix4 ().makeTranslation (x, y, z));
                instance.scale (new Vector3 (factor, factor, factor));
                Visit (a[1], instance, color);
            });
        } else if (entry.type === 308 || entry.type === 102) {
            const k = entry.type === 308 ? 3 : 1;
            for (const child of a.slice (k + 1, k + 1 + a[k])) Visit (child, matrix, color, entry.type === 102);
        } else if (entry.type === 142) {
            Visit (a[4], matrix, color);
        } else {
            const points = entry.type === 130 ? OffsetCurve (file, a) : Coordinates (a, entry.form);
            const isPoint = entry.type === 116 || (entry.type === 106 && entry.form <= 3);
            if (points.length >= (isPoint ? 1 : 2) && points.every (p => p.length === 3 && p.every (Number.isFinite))) {
                const worldPoints = points.map (xyz => new Vector3 (...xyz).applyMatrix4 (matrix));
                emit (worldPoints, IgesColor (file, color), isPoint);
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
}

//////////////////////////////////////////////////////////////////////////
//Desc:  把模型空间线点加入主线程模型，工作线程只传递坐标和颜色。
//Params: [IN/OUT] model 接收线点的模型，[IN/OUT] materials 与曲面共用的材质索引缓存
//        [IN] curves 工作线程展开的线点
export function ImportIgesCurves (model, materials, curves)
{
    const mesh = new Mesh ();
    //////////////////////////////////////////////////////////////////////////
    //Desc:  保留独立几何的类型和原有颜色。
    //Params: [IN] points 变换后的空间坐标，[IN] rgb 可选颜色，[IN] isPoint 是否为点集
    function Add (points, rgb, isPoint)
    {
        const vertices = points.map (p => mesh.AddVertex (new Coord3D (p.x, p.y, p.z)));
        const mat = rgb ? materials.GetMaterialIndex (...rgb) : null;
        if (isPoint) mesh.AddPointSet ({vertices, colors: null, mat});
        else mesh.AddLine (new Line (vertices).SetMaterial (mat));
    }
    for (const curve of curves) Add (curve.points, curve.rgb, curve.isPoint);
    if (mesh.VertexCount ()) model.AddMeshToRootNode (mesh);
}
