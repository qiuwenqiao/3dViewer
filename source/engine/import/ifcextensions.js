//////////////////////////////////////////////////////////////////////////
//Desc:  将 web-ifc 未实现或求值异常的 IFC 截面、变截面实体、曲面扫掠和圆弧折线转为标准几何。
//Note:  仅修改当前内存模型，保留原有构件定位、布尔裁剪和样式关联。
import { ShapeUtils, Vector2, Vector3 } from 'three';

//////////////////////////////////////////////////////////////////////////
//Desc:  复制实体编号，避免在写回实体时继续持有 WASM 向量。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] type 实体类型码
//        [IN] inherited 是否包含派生类型
//Result: 匹配的实体编号数组
function Ids (api, model, type, inherited = false)
{
    if (!type) return [];
    const ids = api.GetLineIDsWithType (model, type, inherited);
    try {
        return Array.from (ids);
    } finally {
        ids.delete ();
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取数值包装或原生数值。
//Params: [IN] v web-ifc 属性值
//        [IN] fallback 缺省值
//Result: 有限实数
function Num (v, fallback = 0)
{
    const raw = v?.value ?? v;
    if (raw === null || raw === undefined || raw === '') return fallback;
    const n = Number (raw);
    return Number.isFinite (n) ? n : fallback;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取 IFC 二维定位变换。
//Params: [IN] pos IfcAxis2Placement2D 实体或 null
//        [IN] read 按引用读取实体
//Result: 二维原点与正交局部轴 { ox, oy, ux, uy, vx, vy }
function ReadAxis2D (pos, read)
{
    if (!pos) return { ox : 0, oy : 0, ux : 1, uy : 0, vx : 0, vy : 1 };
    const loc = pos.Location ? read (pos.Location)?.Coordinates : null;
    const ox = loc ? Num (loc[0]) : 0;
    const oy = loc ? Num (loc[1]) : 0;
    let ux = 1, uy = 0;
    if (pos.RefDirection) {
        const dir = read (pos.RefDirection)?.DirectionRatios;
        if (dir?.length >= 2) {
            const dx = Num (dir[0]), dy = Num (dir[1]);
            const len = Math.hypot (dx, dy);
            if (len > 1e-12) { ux = dx / len; uy = dy / len; }
        }
    }
    return { ox, oy, ux, uy, vx : -uy, vy : ux };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将局部二维点按 IfcAxis2Placement2D 变换到截面坐标系。
//Params: [IN] pts 二维点列表
//        [IN] frame ReadAxis2D 返回的局部标架
//Result: 变换后的二维点数组
function Transform2D (pts, frame)
{
    return pts.map (p => new Vector2 (
        frame.ox + p.x * frame.ux + p.y * frame.vx,
        frame.oy + p.x * frame.uy + p.y * frame.vy
    ));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  计算二维多边形有向面积（逆时针为正）。
//Params: [IN] pts 顶点列表（不含末尾重复点）
//Result: 有向面积
function SignedArea2D (pts)
{
    let area = 0;
    for (let i = 0; i < pts.length; ++i) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        area += a.x * b.y - b.x * a.y;
    }
    return area * 0.5;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  去除相邻重复顶点，保留干净的闭合多边形顶点序列（不含首尾重复点）。
//Params: [IN] pts 原始二维点数组
//Result: 清理后的二维点数组
function CleanLoop2D (pts)
{
    const out = [];
    for (const p of pts) {
        if (!out.length || out.at (-1).distanceToSquared (p) > 1e-14) out.push (p);
    }
    while (out.length > 2 && out[0].distanceToSquared (out.at (-1)) <= 1e-14) out.pop ();
    return out;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按圆角半径对二维闭合多边形的指定角点生成光滑圆弧倒角。
//Params: [IN] pts 闭合多边形角点列表（不含重复首点）
//        [IN] radii 与每个角点对应的圆角半径（0 表示尖角）
//        [IN] segsPerQuarter 每 90° 圆弧的采样段数
//Result: 带圆角的多边形顶点列表
function FilletPolygon2D (pts, radii, segsPerQuarter = 6)
{
    const n = pts.length;
    const out = [];
    for (let i = 0; i < n; ++i) {
        const r = radii[i] ?? 0;
        const curr = pts[i];
        if (!(r > 1e-9)) {
            out.push (curr);
            continue;
        }
        const prev = pts[(i - 1 + n) % n];
        const next = pts[(i + 1) % n];
        const d1 = prev.clone ().sub (curr);
        const d2 = next.clone ().sub (curr);
        const l1 = d1.length (), l2 = d2.length ();
        if (l1 <= 1e-9 || l2 <= 1e-9) { out.push (curr); continue; }
        d1.divideScalar (l1);
        d2.divideScalar (l2);
        const dot = Math.max (-1, Math.min (1, d1.dot (d2)));
        const half = Math.acos (dot) / 2;
        if (half <= 1e-4 || half >= Math.PI / 2 - 1e-4) { out.push (curr); continue; }
        const maxTan = Math.min (l1 * 0.49, l2 * 0.49);
        const tanLen = Math.min (r / Math.tan (half), maxTan);
        const effR = tanLen * Math.tan (half);
        const p1 = curr.clone ().addScaledVector (d1, tanLen);
        const p2 = curr.clone ().addScaledVector (d2, tanLen);
        const bis = d1.clone ().add (d2).normalize ();
        const center = curr.clone ().addScaledVector (bis, effR / Math.sin (half));
        const a1 = Math.atan2 (p1.y - center.y, p1.x - center.x);
        const a2 = Math.atan2 (p2.y - center.y, p2.x - center.x);
        let da = a2 - a1;
        while (da > Math.PI) da -= 2 * Math.PI;
        while (da < -Math.PI) da += 2 * Math.PI;
        const steps = Math.max (2, Math.ceil (Math.abs (da) * segsPerQuarter / (Math.PI / 2)));
        for (let s = 0; s <= steps; ++s) {
            const ang = a1 + da * (s / steps);
            out.push (new Vector2 (center.x + effR * Math.cos (ang), center.y + effR * Math.sin (ang)));
        }
    }
    return CleanLoop2D (out);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 ISO 16739-1 规范生成 C 型钢二维外轮廓（含可选内外圆角）。
//Params: [IN] p IfcCShapeProfileDef 实体
//        [IN] read 按引用读取实体
//Result: 逆时针闭合二维轮廓点数组
function CShapeLoop (p, read)
{
    const h = Num (p.Depth), w = Num (p.Width), t = Num (p.WallThickness);
    const g = Num (p.Girth), rIn = Math.max (0, Num (p.InternalFilletRadius));
    const rOut = rIn > 0 ? rIn + t : 0;
    if (!(h > 0 && w > 0 && t > 0 && g > 0)) return null;
    const x0 = -w / 2, x1 = w / 2, y0 = -h / 2, y1 = h / 2;
    // 从左下外角逆时针绕行，共 12 个角点：外角 4 处半径 rOut，内角 4 处半径 rIn。
    const raw = [
        new Vector2 (x0, y0),
        new Vector2 (x1, y0),
        new Vector2 (x1, y0 + g),
        new Vector2 (x1 - t, y0 + g),
        new Vector2 (x1 - t, y0 + t),
        new Vector2 (x0 + t, y0 + t),
        new Vector2 (x0 + t, y1 - t),
        new Vector2 (x1 - t, y1 - t),
        new Vector2 (x1 - t, y1 - g),
        new Vector2 (x1, y1 - g),
        new Vector2 (x1, y1),
        new Vector2 (x0, y1)
    ];
    const radii = [rOut, rOut, 0, 0, rIn, rIn, rIn, rIn, 0, 0, rOut, rOut];
    const loop = FilletPolygon2D (raw, radii);
    const frame = ReadAxis2D (p.Position ? read (p.Position) : null, read);
    return Transform2D (loop, frame);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 ISO 16739-1 规范生成 Z 型钢二维外轮廓（含可选根部及边缘圆角）。
//Params: [IN] p IfcZShapeProfileDef 实体
//        [IN] read 按引用读取实体
//Result: 逆时针闭合二维轮廓点数组
function ZShapeLoop (p, read)
{
    const h = Num (p.Depth), fw = Num (p.FlangeWidth), tw = Num (p.WebThickness), tf = Num (p.FlangeThickness);
    const rFillet = Math.max (0, Num (p.FilletRadius));
    const rEdge = Math.max (0, Num (p.EdgeRadius));
    if (!(h > 0 && fw > 0 && tw > 0 && tf > 0)) return null;
    const hx = tw / 2, hy = h / 2;
    const xLeft = -fw, xRight = fw;
    // ISO 16739 IfcZShapeProfileDef：FlangeWidth 从腹板中心线起算，总宽为 2 * FlangeWidth。
    const raw = [
        new Vector2 (-hx, -hy),
        new Vector2 (xRight, -hy),
        new Vector2 (xRight, -hy + tf),
        new Vector2 (hx, -hy + tf),
        new Vector2 (hx, hy),
        new Vector2 (xLeft, hy),
        new Vector2 (xLeft, hy - tf),
        new Vector2 (-hx, hy - tf)
    ];
    const radii = [0, 0, rEdge, rFillet, 0, 0, rEdge, rFillet];
    const loop = FilletPolygon2D (raw, radii);
    const frame = ReadAxis2D (p.Position ? read (p.Position) : null, read);
    return Transform2D (loop, frame);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 ISO 16739-1 规范生成梯形二维外轮廓（底边居中于 x=0，顶边相对左下角偏移 TopXOffset）。
//Params: [IN] p IfcTrapeziumProfileDef 实体
//        [IN] read 按引用读取实体
//Result: 逆时针闭合二维轮廓点数组
function TrapeziumLoop (p, read)
{
    const bx = Num (p.BottomXDim), tx = Num (p.TopXDim), y = Num (p.YDim), off = Num (p.TopXOffset);
    if (!(bx > 0 && tx > 0 && y > 0)) return null;
    // ISO 16739 IfcTrapeziumProfileDef：局部原点位于梯形包围盒中心。
    const xMid = (Math.min (0, off) + Math.max (bx, off + tx)) / 2;
    const raw = [
        new Vector2 (-xMid, -y / 2),
        new Vector2 (bx - xMid, -y / 2),
        new Vector2 (off + tx - xMid, y / 2),
        new Vector2 (off - xMid, y / 2)
    ];
    const frame = ReadAxis2D (p.Position ? read (p.Position) : null, read);
    return Transform2D (raw, frame);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按三点计算二维或三维空间圆弧采样点（起点 a -> 经过点 b -> 终点 c）。
//Params: [IN] a 弧起点（Vector3）
//        [IN] b 弧上中点（Vector3）
//        [IN] c 弧终点（Vector3）
//        [IN] maxStepAngle 每段最大圆心角（弧度）
//Result: 包含起止点的空间点数组，三点共线时返回 [a, b, c]
export function ThreePointArc3D (a, b, c, maxStepAngle = Math.PI / 30)
{
    const ab = b.clone ().sub (a);
    const ac = c.clone ().sub (a);
    const n = ab.clone ().cross (ac);
    const nLenSq = n.lengthSq ();
    if (nLenSq < 1e-18) return [a.clone (), b.clone (), c.clone ()];
    // 在三点所在平面 (u, v) 中求外接圆心。
    const u = ab.clone ().normalize ();
    const normal = n.clone ().divideScalar (Math.sqrt (nLenSq));
    const v = normal.clone ().cross (u).normalize ();
    const bx = ab.dot (u), by = 0;
    const cx = ac.dot (u), cy = ac.dot (v);
    const d = 2 * (bx * cy - by * cx);
    if (Math.abs (d) < 1e-12) return [a.clone (), b.clone (), c.clone ()];
    const b2 = bx * bx + by * by;
    const c2 = cx * cx + cy * cy;
    const ux = (cy * b2 - by * c2) / d;
    const uy = (bx * c2 - cx * b2) / d;
    const center = a.clone ().addScaledVector (u, ux).addScaledVector (v, uy);
    const r = center.distanceTo (a);
    const angleOf = p => {
        const rel = p.clone ().sub (center);
        return Math.atan2 (rel.dot (v), rel.dot (u));
    };
    const a0 = angleOf (a), a1 = angleOf (b), a2 = angleOf (c);
    // 确定从 a0 经由 a1 到达 a2 的圆弧扫角（保证沿经过 b 的方向）。
    const normPos = ang => ((ang % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const dMid = normPos (a1 - a0);
    const dEnd = normPos (a2 - a0);
    const sweep = dMid < dEnd ? dEnd : dEnd - 2 * Math.PI;
    const steps = Math.max (4, Math.ceil (Math.abs (sweep) / maxStepAngle));
    const out = [];
    for (let i = 0; i <= steps; ++i) {
        const ang = a0 + sweep * (i / steps);
        out.push (center.clone ()
            .addScaledVector (u, r * Math.cos (ang))
            .addScaledVector (v, r * Math.sin (ang)));
    }
    out[0] = a.clone ();
    out[out.length - 1] = c.clone ();
    return out;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将二维曲线（Polyline、IndexedPolyCurve、TrimmedCurve、CompositeCurve）离散为二维点列。
//Params: [IN] curve 曲线实体
//        [IN] read 按引用读取实体
//        [IN] radiansPerUnit 平面角单位到弧度的换算系数
//Result: 二维点数组，不支持的曲线返回 null
function SampleCurve2D (curve, read, radiansPerUnit = 1)
{
    if (!curve) return null;
    if (curve.type === WebIFC.IFCPOLYLINE) {
        return (curve.Points ?? []).map (ref => {
            const c = read (ref).Coordinates;
            return new Vector2 (Num (c[0]), Num (c[1]));
        });
    }
    if (curve.type === WebIFC.IFCINDEXEDPOLYCURVE) {
        const list = read (curve.Points);
        const rawPts = (list?.CoordList ?? []).map (c => new Vector3 (Num (c[0]), Num (c[1]), 0));
        if (!rawPts.length) return null;
        if (!curve.Segments?.length) return rawPts.map (p => new Vector2 (p.x, p.y));
        const out = [];
        for (const seg of curve.Segments) {
            const vals = Array.isArray (seg.value) ? seg.value : seg;
            const idxs = vals.map (v => Num (v) - 1);
            if (seg.name === 'IFCARCINDEX' && idxs.length === 3) {
                const arc = ThreePointArc3D (rawPts[idxs[0]], rawPts[idxs[1]], rawPts[idxs[2]]);
                for (let k = out.length ? 1 : 0; k < arc.length; ++k) out.push (new Vector2 (arc[k].x, arc[k].y));
            } else {
                for (let k = 0; k < idxs.length; ++k) {
                    const p = rawPts[idxs[k]];
                    if (!p) continue;
                    if (!out.length || out.at (-1).distanceToSquared (new Vector2 (p.x, p.y)) > 1e-14) {
                        out.push (new Vector2 (p.x, p.y));
                    }
                }
            }
        }
        return out;
    }
    if (curve.type === WebIFC.IFCTRIMMEDCURVE) {
        const basis = read (curve.BasisCurve);
        if (!basis) return null;
        const sense = curve.SenseAgreement?.value ?? curve.SenseAgreement ?? true;
        if (basis.type === WebIFC.IFCLINE) {
            const ptRef1 = curve.Trim1?.find (v => v.type === WebIFC.REF);
            const ptRef2 = curve.Trim2?.find (v => v.type === WebIFC.REF);
            if (ptRef1 && ptRef2) {
                const c1 = read (ptRef1).Coordinates, c2 = read (ptRef2).Coordinates;
                return [new Vector2 (Num (c1[0]), Num (c1[1])), new Vector2 (Num (c2[0]), Num (c2[1]))];
            }
            const p0 = read (basis.Pnt).Coordinates;
            const vec = read (basis.Dir);
            const dir = read (vec.Orientation).DirectionRatios;
            const mag = Num (vec.Magnitude, 1);
            const t1 = Num (curve.Trim1?.[0]), t2 = Num (curve.Trim2?.[0]);
            const x0 = Num (p0[0]), y0 = Num (p0[1]);
            const dx = Num (dir[0]) * mag, dy = Num (dir[1]) * mag;
            return [new Vector2 (x0 + dx * t1, y0 + dy * t1), new Vector2 (x0 + dx * t2, y0 + dy * t2)];
        }
        if (basis.type === WebIFC.IFCCIRCLE) {
            const frame = ReadAxis2D (basis.Position ? read (basis.Position) : null, read);
            const r = Num (basis.Radius);
            if (!(r > 0)) return null;
            const angleFromTrim = trim => {
                const param = trim?.find (v => v.type !== WebIFC.REF);
                const ptRef = trim?.find (v => v.type === WebIFC.REF);
                if (curve.MasterRepresentation?.value === 'CARTESIAN' && ptRef) {
                    const c = read (ptRef).Coordinates;
                    const dx = Num (c[0]) - frame.ox, dy = Num (c[1]) - frame.oy;
                    return Math.atan2 (dx * frame.vx + dy * frame.vy, dx * frame.ux + dy * frame.uy);
                }
                if (param) return Num (param) * radiansPerUnit;
                if (ptRef) {
                    const c = read (ptRef).Coordinates;
                    const dx = Num (c[0]) - frame.ox, dy = Num (c[1]) - frame.oy;
                    return Math.atan2 (dx * frame.vx + dy * frame.vy, dx * frame.ux + dy * frame.uy);
                }
                return null;
            };
            const a1 = angleFromTrim (curve.Trim1);
            const a2 = angleFromTrim (curve.Trim2);
            if (a1 === null || a2 === null) return null;
            let da = a2 - a1;
            if (sense) {
                while (da <= 1e-9) da += 2 * Math.PI;
                while (da > 2 * Math.PI + 1e-9) da -= 2 * Math.PI;
            } else {
                while (da >= -1e-9) da -= 2 * Math.PI;
                while (da < -2 * Math.PI - 1e-9) da += 2 * Math.PI;
            }
            const steps = Math.max (8, Math.ceil (Math.abs (da) * 32 / Math.PI));
            const out = [];
            for (let i = 0; i <= steps; ++i) {
                const ang = a1 + da * (i / steps);
                const lx = r * Math.cos (ang), ly = r * Math.sin (ang);
                out.push (new Vector2 (frame.ox + lx * frame.ux + ly * frame.vx, frame.oy + lx * frame.uy + ly * frame.vy));
            }
            return out;
        }
    }
    if (curve.type === WebIFC.IFCCOMPOSITECURVE || curve.type === WebIFC.IFC2DCOMPOSITECURVE) {
        const out = [];
        for (const segRef of curve.Segments ?? []) {
            const seg = read (segRef);
            const sub = seg ? SampleCurve2D (read (seg.ParentCurve), read, radiansPerUnit) : null;
            if (!sub?.length) return null;
            if (seg.SameSense?.value === false) sub.reverse ();
            for (const p of sub) {
                if (!out.length || out.at (-1).distanceToSquared (p) > 1e-12) out.push (p);
            }
        }
        return out;
    }
    return null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将任意标准、参数化或派生 IFC 2D 截面采样为逆时针外环与顺时针内孔列表。
//Params: [IN] profile IFC 截面实体
//        [IN] read 按引用读取实体
//        [IN] radiansPerUnit 平面角单位到弧度换算系数
//Result: { outer: Vector2[], holes: Vector2[][] }，不支持时返回 null
export function SampleProfile2D (profile, read, radiansPerUnit = 1)
{
    if (!profile) return null;
    const normalize = (outer, holes = []) => {
        const cleanOuter = CleanLoop2D (outer);
        if (cleanOuter.length < 3) return null;
        if (SignedArea2D (cleanOuter) < 0) cleanOuter.reverse ();
        const cleanHoles = holes.map (h => {
            const ch = CleanLoop2D (h);
            if (ch.length < 3) return null;
            if (SignedArea2D (ch) > 0) ch.reverse ();
            return ch;
        }).filter (Boolean);
        return { outer : cleanOuter, holes : cleanHoles };
    };

    if (profile.type === WebIFC.IFCDERIVEDPROFILEDEF) {
        const parent = SampleProfile2D (read (profile.ParentProfile), read, radiansPerUnit);
        if (!parent) return null;
        const op = profile.Operator ? read (profile.Operator) : null;
        if (!op) return parent;
        const loc = op.LocalOrigin ? read (op.LocalOrigin)?.Coordinates : null;
        const ox = loc ? Num (loc[0]) : 0, oy = loc ? Num (loc[1]) : 0;
        const sx = Num (op.Scale, 1);
        const sy = op.Scale2 != null ? Num (op.Scale2, sx) : sx;
        let ax = 1, ay = 0, bx = 0, by = 1;
        if (op.Axis1) {
            const r = read (op.Axis1)?.DirectionRatios;
            const l = r ? Math.hypot (Num (r[0]), Num (r[1])) : 0;
            if (l > 1e-12) { ax = Num (r[0]) / l; ay = Num (r[1]) / l; }
        }
        if (op.Axis2) {
            const r = read (op.Axis2)?.DirectionRatios;
            const l = r ? Math.hypot (Num (r[0]), Num (r[1])) : 0;
            if (l > 1e-12) { bx = Num (r[0]) / l; by = Num (r[1]) / l; }
        } else {
            bx = -ay; by = ax;
        }
        const mapPt = p => new Vector2 (ox + p.x * sx * ax + p.y * sy * bx, oy + p.x * sx * ay + p.y * sy * by);
        return normalize (parent.outer.map (mapPt), parent.holes.map (h => h.map (mapPt)));
    }

    if (profile.type === WebIFC.IFCRECTANGLEPROFILEDEF) {
        const hx = Num (profile.XDim) / 2, hy = Num (profile.YDim) / 2;
        if (!(hx > 0 && hy > 0)) return null;
        const frame = ReadAxis2D (profile.Position ? read (profile.Position) : null, read);
        return normalize (Transform2D ([
            new Vector2 (-hx, -hy), new Vector2 (hx, -hy), new Vector2 (hx, hy), new Vector2 (-hx, hy)
        ], frame));
    }

    if (profile.type === WebIFC.IFCRECTANGLEHOLLOWPROFILEDEF) {
        const hx = Num (profile.XDim) / 2, hy = Num (profile.YDim) / 2, t = Num (profile.WallThickness);
        const rOut = Math.max (0, Num (profile.OuterFilletRadius));
        const rIn = Math.max (0, Num (profile.InnerFilletRadius));
        if (!(hx > 0 && hy > 0)) return null;
        const frame = ReadAxis2D (profile.Position ? read (profile.Position) : null, read);
        const outerRaw = [new Vector2 (-hx, -hy), new Vector2 (hx, -hy), new Vector2 (hx, hy), new Vector2 (-hx, hy)];
        const outer = Transform2D (FilletPolygon2D (outerRaw, [rOut, rOut, rOut, rOut], 8), frame);
        const holes = [];
        if (t > 0 && t < hx && t < hy) {
            const ihx = hx - t, ihy = hy - t;
            const innerRaw = [new Vector2 (-ihx, -ihy), new Vector2 (ihx, -ihy), new Vector2 (ihx, ihy), new Vector2 (-ihx, ihy)];
            holes.push (Transform2D (FilletPolygon2D (innerRaw, [rIn, rIn, rIn, rIn], 8), frame));
        }
        return normalize (outer, holes);
    }

    if (profile.type === WebIFC.IFCCIRCLEPROFILEDEF || profile.type === WebIFC.IFCCIRCLEHOLLOWPROFILEDEF) {
        const r = Num (profile.Radius);
        if (!(r > 0)) return null;
        const frame = ReadAxis2D (profile.Position ? read (profile.Position) : null, read);
        const segs = 32;
        const circle = rad => Array.from ({ length : segs }, (_, i) => {
            const a = (2 * Math.PI * i) / segs;
            return new Vector2 (rad * Math.cos (a), rad * Math.sin (a));
        });
        const outer = Transform2D (circle (r), frame);
        const holes = [];
        if (profile.type === WebIFC.IFCCIRCLEHOLLOWPROFILEDEF) {
            const t = Num (profile.WallThickness);
            if (t > 0 && t < r) holes.push (Transform2D (circle (r - t), frame));
        }
        return normalize (outer, holes);
    }

    if (profile.type === WebIFC.IFCISHAPEPROFILEDEF) {
        const w = Num (profile.OverallWidth), h = Num (profile.OverallDepth);
        const tw = Num (profile.WebThickness), tf = Num (profile.FlangeThickness);
        const rf = Math.max (0, Num (profile.FilletRadius));
        if (!(w > 0 && h > 0 && tw > 0 && tf > 0)) return null;
        const hx = w / 2, hy = h / 2, hw = tw / 2;
        const raw = [
            new Vector2 (-hx, -hy), new Vector2 (hx, -hy), new Vector2 (hx, -hy + tf),
            new Vector2 (hw, -hy + tf), new Vector2 (hw, hy - tf), new Vector2 (hx, hy - tf),
            new Vector2 (hx, hy), new Vector2 (-hx, hy), new Vector2 (-hx, hy - tf),
            new Vector2 (-hw, hy - tf), new Vector2 (-hw, -hy + tf), new Vector2 (-hx, -hy + tf)
        ];
        const radii = [0, 0, 0, rf, rf, 0, 0, 0, 0, rf, rf, 0];
        const frame = ReadAxis2D (profile.Position ? read (profile.Position) : null, read);
        return normalize (Transform2D (FilletPolygon2D (raw, radii, 4), frame));
    }

    if (profile.type === WebIFC.IFCCSHAPEPROFILEDEF) {
        const loop = CShapeLoop (profile, read);
        return loop ? normalize (loop) : null;
    }

    if (profile.type === WebIFC.IFCZSHAPEPROFILEDEF) {
        const loop = ZShapeLoop (profile, read);
        return loop ? normalize (loop) : null;
    }

    if (profile.type === WebIFC.IFCTRAPEZIUMPROFILEDEF) {
        const loop = TrapeziumLoop (profile, read);
        return loop ? normalize (loop) : null;
    }

    if (profile.type === WebIFC.IFCARBITRARYCLOSEDPROFILEDEF || profile.type === WebIFC.IFCARBITRARYPROFILEDEFWITHVOIDS) {
        const outer = SampleCurve2D (read (profile.OuterCurve), read, radiansPerUnit);
        if (!outer) return null;
        const holes = (profile.InnerCurves ?? []).map (ref => SampleCurve2D (read (ref), read, radiansPerUnit)).filter (Boolean);
        return normalize (outer, holes);
    }

    return null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将二维闭合轮廓创建为 IfcPolyline 实体引用。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] loop 二维点数组
//Result: IfcPolyline 实体句柄
function CreatePolyline2D (api, model, loop)
{
    const refs = loop.map (p => {
        const pt = api.CreateIfcEntity (model, WebIFC.IFCCARTESIANPOINT, [
            new WebIFC.IFC4X3.IfcLengthMeasure (p.x),
            new WebIFC.IFC4X3.IfcLengthMeasure (p.y)
        ]);
        api.WriteLine (model, pt);
        return new WebIFC.Handle (pt.expressID);
    });
    refs.push (refs[0]);
    const poly = api.CreateIfcEntity (model, WebIFC.IFCPOLYLINE, refs);
    api.WriteLine (model, poly);
    return new WebIFC.Handle (poly.expressID);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将三维点列表创建为 IfcPolyline 实体引用。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] pts 三维点数组
//Result: IfcPolyline 实体句柄
function CreatePolyline3D (api, model, pts)
{
    const refs = pts.map (p => {
        const pt = api.CreateIfcEntity (model, WebIFC.IFCCARTESIANPOINT, [
            new WebIFC.IFC4X3.IfcLengthMeasure (p.x),
            new WebIFC.IFC4X3.IfcLengthMeasure (p.y),
            new WebIFC.IFC4X3.IfcLengthMeasure (p.z)
        ]);
        api.WriteLine (model, pt);
        return new WebIFC.Handle (pt.expressID);
    });
    const poly = api.CreateIfcEntity (model, WebIFC.IFCPOLYLINE, refs);
    api.WriteLine (model, poly);
    return new WebIFC.Handle (poly.expressID);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将网格顶点与三角形索引写为兼容 IFC2X3/IFC4/IFC4X3 的 IfcFacetedBrep。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] verts 三维顶点数组（Vector3[]）
//        [IN] tris 三角形索引数组（[i0, i1, i2][]，0-based）
//Result: 已写回模型的 IfcFacetedBrep 句柄
function CreateFacetedBrep (api, model, verts, tris)
{
    const ptHandles = verts.map (v => {
        const pt = api.CreateIfcEntity (model, WebIFC.IFCCARTESIANPOINT, [
            new WebIFC.IFC4X3.IfcLengthMeasure (v.x),
            new WebIFC.IFC4X3.IfcLengthMeasure (v.y),
            new WebIFC.IFC4X3.IfcLengthMeasure (v.z)
        ]);
        api.WriteLine (model, pt);
        return new WebIFC.Handle (pt.expressID);
    });
    const faceHandles = [];
    for (const [a, b, c] of tris) {
        if (a === b || b === c || c === a) continue;
        const loop = api.CreateIfcEntity (model, WebIFC.IFCPOLYLOOP, [ptHandles[a], ptHandles[b], ptHandles[c]]);
        api.WriteLine (model, loop);
        const bound = api.CreateIfcEntity (model, WebIFC.IFCFACEOUTERBOUND, new WebIFC.Handle (loop.expressID), new WebIFC.IFC4X3.IfcBoolean (true));
        api.WriteLine (model, bound);
        const face = api.CreateIfcEntity (model, WebIFC.IFCFACE, [new WebIFC.Handle (bound.expressID)]);
        api.WriteLine (model, face);
        faceHandles.push (new WebIFC.Handle (face.expressID));
    }
    const shell = api.CreateIfcEntity (model, WebIFC.IFCCLOSEDSHELL, faceHandles);
    api.WriteLine (model, shell);
    const brep = api.CreateIfcEntity (model, WebIFC.IFCFACETEDBREP, new WebIFC.Handle (shell.expressID));
    api.WriteLine (model, brep);
    return new WebIFC.Handle (brep.expressID);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在形状表示、布尔操作和样式记录中批量替换指定几何实体引用。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] replacements 原实体编号到新实体句柄的映射
function ReplaceGeometryRefs (api, model, replacements)
{
    if (!replacements.size) return;
    for (const repId of Ids (api, model, WebIFC.IFCSHAPEREPRESENTATION)) {
        const rep = api.GetLine (model, repId);
        let changed = false;
        rep.Items = (rep.Items ?? []).map (ref => {
            const next = replacements.get (ref.value);
            if (!next) return ref;
            changed = true;
            return next;
        });
        if (changed) api.WriteLine (model, rep);
    }
    for (const boolId of Ids (api, model, WebIFC.IFCBOOLEANRESULT, true)) {
        const bool = api.GetLine (model, boolId);
        let changed = false;
        for (const key of ['FirstOperand', 'SecondOperand']) {
            const next = replacements.get (bool[key]?.value);
            if (next) {
                bool[key] = next;
                changed = true;
            }
        }
        if (changed) api.WriteLine (model, bool);
    }
    for (const styleId of Ids (api, model, WebIFC.IFCSTYLEDITEM)) {
        const style = api.GetLine (model, styleId);
        const next = replacements.get (style.Item?.value);
        if (next) {
            style.Item = next;
            api.WriteLine (model, style);
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 web-ifc 存在几何缺陷的 C/Z/梯形截面展开为标准 IfcArbitraryClosedProfileDef。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
export function ResolveDefectiveProfiles (api, model, read)
{
    const targets = [
        ...Ids (api, model, WebIFC.IFCCSHAPEPROFILEDEF),
        ...Ids (api, model, WebIFC.IFCZSHAPEPROFILEDEF),
        ...Ids (api, model, WebIFC.IFCTRAPEZIUMPROFILEDEF)
    ];
    if (!targets.length) return;
    const replacements = new Map ();
    for (const id of targets) {
        const p = api.GetLine (model, id);
        const sampled = SampleProfile2D (p, read);
        if (!sampled) continue;
        const poly = CreatePolyline2D (api, model, sampled.outer);
        const arb = api.CreateIfcEntity (
            model,
            WebIFC.IFCARBITRARYCLOSEDPROFILEDEF,
            p.ProfileType ?? { type : 3, value : 'AREA' },
            p.ProfileName ?? null,
            poly
        );
        api.WriteLine (model, arb);
        replacements.set (id, new WebIFC.Handle (arb.expressID));
    }
    if (!replacements.size) return;

    // 替换所有引用这些截面的实体（拉伸体、旋转体、扫掠体、复合截面、派生截面）。
    const owners = [
        ...Ids (api, model, WebIFC.IFCEXTRUDEDAREASOLID, true),
        ...Ids (api, model, WebIFC.IFCREVOLVEDAREASOLID, true),
        ...Ids (api, model, WebIFC.IFCSURFACECURVESWEPTAREASOLID),
        ...Ids (api, model, WebIFC.IFCFIXEDREFERENCESWEPTAREASOLID)
    ];
    for (const id of owners) {
        const ent = api.GetLine (model, id);
        let changed = false;
        for (const field of ['SweptArea', 'EndSweptArea']) {
            const next = replacements.get (ent[field]?.value);
            if (next) { ent[field] = next; changed = true; }
        }
        if (changed) {
            if (ent.Depth) ent.Depth.value = Number (ent.Depth.value);
            if (ent.Angle) ent.Angle.value = Number (ent.Angle.value);
            api.WriteLine (model, ent);
        }
    }
    for (const id of Ids (api, model, WebIFC.IFCDERIVEDPROFILEDEF)) {
        const ent = api.GetLine (model, id);
        const next = replacements.get (ent.ParentProfile?.value);
        if (next) { ent.ParentProfile = next; api.WriteLine (model, ent); }
    }
    for (const id of Ids (api, model, WebIFC.IFCCOMPOSITEPROFILEDEF)) {
        const ent = api.GetLine (model, id);
        let changed = false;
        ent.Profiles = (ent.Profiles ?? []).map (ref => {
            const next = replacements.get (ref.value);
            if (!next) return ref;
            changed = true;
            return next;
        });
        if (changed) api.WriteLine (model, ent);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按弧长参数将二维闭合环重采样为固定点数，供不同拓扑点数的起止截面平滑放样。
//Params: [IN] loop 原始二维闭合环
//        [IN] count 目标点数
//Result: 重采样后的二维点数组
function ResampleLoop2D (loop, count)
{
    if (loop.length === count) return loop.map (p => p.clone ());
    const n = loop.length;
    const cum = [0];
    for (let i = 0; i < n; ++i) {
        cum.push (cum[i] + loop[i].distanceTo (loop[(i + 1) % n]));
    }
    const total = cum[n];
    if (total <= 1e-12) return Array.from ({ length : count }, () => loop[0].clone ());
    const out = [];
    let seg = 0;
    for (let k = 0; k < count; ++k) {
        const target = (total * k) / count;
        while (seg + 1 < n && cum[seg + 1] < target) ++seg;
        const len = cum[seg + 1] - cum[seg];
        const t = len > 1e-12 ? (target - cum[seg]) / len : 0;
        out.push (loop[seg].clone ().lerp (loop[(seg + 1) % n], t));
    }
    return out;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取 IfcAxis2Placement3D 的局部坐标系（原点 + 正交基底 X/Y/Z）。
//Params: [IN] pos 局部定位实体或 null
//        [IN] read 按引用读取实体
//Result: { origin, x, y, z }
function ReadAxis3D (pos, read)
{
    if (!pos) {
        return {
            origin : new Vector3 (0, 0, 0),
            x : new Vector3 (1, 0, 0),
            y : new Vector3 (0, 1, 0),
            z : new Vector3 (0, 0, 1)
        };
    }
    const loc = pos.Location ? read (pos.Location)?.Coordinates : null;
    const origin = loc ? new Vector3 (Num (loc[0]), Num (loc[1]), Num (loc[2])) : new Vector3 (0, 0, 0);
    let z = new Vector3 (0, 0, 1);
    if (pos.Axis) {
        const r = read (pos.Axis)?.DirectionRatios;
        if (r?.length >= 3) z = new Vector3 (Num (r[0]), Num (r[1]), Num (r[2])).normalize ();
    }
    let x = Math.abs (z.z) < 0.9 ? new Vector3 (0, 0, 1).cross (z).normalize () : new Vector3 (1, 0, 0);
    if (pos.RefDirection) {
        const r = read (pos.RefDirection)?.DirectionRatios;
        if (r?.length >= 3) {
            const ref = new Vector3 (Num (r[0]), Num (r[1]), Num (r[2]));
            ref.addScaledVector (z, -ref.dot (z));
            if (ref.lengthSq () > 1e-12) x = ref.normalize ();
        }
    }
    const y = z.clone ().cross (x).normalize ();
    return { origin, x, y, z };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将二维点环组（外环 + 内孔）放样连接为带端面封口的封闭三维网格。
//Params: [IN] ringSteps 每步截面的点组 [{ outer: Vector3[], holes: Vector3[][] }]
//        [IN] cap2DStart 起点截面的二维点（用于端面耳切三角化）
//        [IN] cap2DEnd 终点截面的二维点（用于端面耳切三角化）
//        [IN] flipWinding 若扫描方向使侧面法向朝内则翻转绕序
//Result: { verts: Vector3[], tris: [number, number, number][] }
function LoftRingsToMesh (ringSteps, cap2DStart, cap2DEnd, flipWinding = false)
{
    const verts = [];
    const tris = [];
    const holeCount = ringSteps[0].holes.length;
    const stepOffsets = [];
    for (const step of ringSteps) {
        const outerOff = verts.length;
        for (const p of step.outer) verts.push (p);
        const holeOffs = [];
        for (let h = 0; h < holeCount; ++h) {
            holeOffs.push (verts.length);
            for (const p of step.holes[h]) verts.push (p);
        }
        stepOffsets.push ({ outerOff, outerLen : step.outer.length, holeOffs, holeLens : step.holes.map (hh => hh.length) });
    }
    const emit = (a, b, c) => {
        if (flipWinding) tris.push ([a, c, b]);
        else tris.push ([a, b, c]);
    };
    const connectRing = (offA, offB, len) => {
        for (let i = 0; i < len; ++i) {
            const j = (i + 1) % len;
            emit (offA + i, offA + j, offB + j);
            emit (offA + i, offB + j, offB + i);
        }
    };
    for (let s = 0; s < stepOffsets.length - 1; ++s) {
        const A = stepOffsets[s], B = stepOffsets[s + 1];
        connectRing (A.outerOff, B.outerOff, A.outerLen);
        for (let h = 0; h < holeCount; ++h) {
            connectRing (A.holeOffs[h], B.holeOffs[h], A.holeLens[h]);
        }
    }
    // 首尾端面耳切封口（支持内孔）。
    const capFacesStart = ShapeUtils.triangulateShape (cap2DStart.outer, cap2DStart.holes);
    const startBase = stepOffsets[0].outerOff;
    for (const [a, b, c] of capFacesStart) emit (startBase + a, startBase + c, startBase + b);

    const capFacesEnd = ShapeUtils.triangulateShape (cap2DEnd.outer, cap2DEnd.holes);
    const endBase = stepOffsets.at (-1).outerOff;
    for (const [a, b, c] of capFacesEnd) emit (endBase + a, endBase + b, endBase + c);

    return { verts, tris };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 web-ifc 未实现的变截面拉伸体和变截面旋转体转为标准封闭多面体网格。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
//        [IN] radiansPerUnit 平面角单位到弧度换算系数
export function ResolveTaperedSolids (api, model, read, radiansPerUnit = 1)
{
    const replacements = new Map ();

    for (const id of Ids (api, model, WebIFC.IFCEXTRUDEDAREASOLIDTAPERED)) {
        const solid = api.GetLine (model, id);
        const startProf = SampleProfile2D (read (solid.SweptArea), read, radiansPerUnit);
        const endProf = SampleProfile2D (read (solid.EndSweptArea), read, radiansPerUnit);
        const depth = Num (solid.Depth);
        if (!startProf || !endProf || !(Math.abs (depth) > 1e-9)) continue;
        const dirRatios = solid.ExtrudedDirection ? read (solid.ExtrudedDirection)?.DirectionRatios : null;
        const extDir = dirRatios ? new Vector3 (Num (dirRatios[0]), Num (dirRatios[1]), Num (dirRatios[2])).normalize () : new Vector3 (0, 0, 1);
        const frame = ReadAxis3D (solid.Position ? read (solid.Position) : null, read);

        const outerN = Math.max (startProf.outer.length, endProf.outer.length);
        const sOuter = ResampleLoop2D (startProf.outer, outerN);
        const eOuter = ResampleLoop2D (endProf.outer, outerN);
        const hCount = Math.min (startProf.holes.length, endProf.holes.length);
        const sHoles = [], eHoles = [];
        for (let h = 0; h < hCount; ++h) {
            const hn = Math.max (startProf.holes[h].length, endProf.holes[h].length);
            sHoles.push (ResampleLoop2D (startProf.holes[h], hn));
            eHoles.push (ResampleLoop2D (endProf.holes[h], hn));
        }

        const toWorld = (pt2, offset) => frame.origin.clone ()
            .addScaledVector (frame.x, pt2.x + offset.x)
            .addScaledVector (frame.y, pt2.y + offset.y)
            .addScaledVector (frame.z, offset.z);
        const zero = new Vector3 (0, 0, 0);
        const shift = extDir.clone ().multiplyScalar (depth);
        const steps = [
            { outer : sOuter.map (p => toWorld (p, zero)), holes : sHoles.map (h => h.map (p => toWorld (p, zero))) },
            { outer : eOuter.map (p => toWorld (p, shift)), holes : eHoles.map (h => h.map (p => toWorld (p, shift))) }
        ];
        const { verts, tris } = LoftRingsToMesh (steps, { outer : sOuter, holes : sHoles }, { outer : eOuter, holes : eHoles }, extDir.z * depth < 0);
        if (tris.length) replacements.set (id, CreateFacetedBrep (api, model, verts, tris));
    }

    for (const id of Ids (api, model, WebIFC.IFCREVOLVEDAREASOLIDTAPERED)) {
        const solid = api.GetLine (model, id);
        const startProf = SampleProfile2D (read (solid.SweptArea), read, radiansPerUnit);
        const endProf = SampleProfile2D (read (solid.EndSweptArea), read, radiansPerUnit);
        const angle = Num (solid.Angle) * radiansPerUnit;
        if (!startProf || !endProf || !(Math.abs (angle) > 1e-9)) continue;
        const axisPl = solid.Axis ? read (solid.Axis) : null;
        if (!axisPl?.Location) continue;
        const loc = read (axisPl.Location).Coordinates;
        const axisOrigin = new Vector3 (Num (loc[0]), Num (loc[1]), Num (loc[2]));
        const axisDirRaw = axisPl.Axis ? read (axisPl.Axis).DirectionRatios : null;
        const axisDir = axisDirRaw ? new Vector3 (Num (axisDirRaw[0]), Num (axisDirRaw[1]), Num (axisDirRaw[2])).normalize () : new Vector3 (0, 0, 1);
        const frame = ReadAxis3D (solid.Position ? read (solid.Position) : null, read);

        const outerN = Math.max (startProf.outer.length, endProf.outer.length);
        const sOuter = ResampleLoop2D (startProf.outer, outerN);
        const eOuter = ResampleLoop2D (endProf.outer, outerN);
        const hCount = Math.min (startProf.holes.length, endProf.holes.length);
        const sHoles = [], eHoles = [];
        for (let h = 0; h < hCount; ++h) {
            const hn = Math.max (startProf.holes[h].length, endProf.holes[h].length);
            sHoles.push (ResampleLoop2D (startProf.holes[h], hn));
            eHoles.push (ResampleLoop2D (endProf.holes[h], hn));
        }

        const segs = Math.max (8, Math.ceil (Math.abs (angle) * 24 / Math.PI));
        const toWorld = pLocal => frame.origin.clone ()
            .addScaledVector (frame.x, pLocal.x)
            .addScaledVector (frame.y, pLocal.y)
            .addScaledVector (frame.z, pLocal.z);
        const steps = [];
        for (let s = 0; s <= segs; ++s) {
            const t = s / segs;
            const theta = angle * t;
            const evalLoop = (aLoop, bLoop) => aLoop.map ((a, i) => {
                const p2 = a.clone ().lerp (bLoop[i], t);
                const pLocal = new Vector3 (p2.x, p2.y, 0).sub (axisOrigin).applyAxisAngle (axisDir, theta).add (axisOrigin);
                return toWorld (pLocal);
            });
            steps.push ({
                outer : evalLoop (sOuter, eOuter),
                holes : sHoles.map ((h, hi) => evalLoop (h, eHoles[hi]))
            });
        }
        // 根据初始截面质心绕转轴的运动方向与局部 +Z 点积判断绕序。
        const centroid = sOuter.reduce ((acc, p) => acc.add (p), new Vector2 ()).divideScalar (sOuter.length);
        const rVec = new Vector3 (centroid.x, centroid.y, 0).sub (axisOrigin);
        const vel = axisDir.clone ().cross (rVec).multiplyScalar (angle);
        const { verts, tris } = LoftRingsToMesh (steps, { outer : sOuter, holes : sHoles }, { outer : eOuter, holes : eHoles }, vel.z < 0);
        if (tris.length) replacements.set (id, CreateFacetedBrep (api, model, verts, tris));
    }

    ReplaceGeometryRefs (api, model, replacements);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 web-ifc 无法生成几何的二维圆弧曲面曲线扫掠体转为标准封闭多面体网格。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
//        [IN] radiansPerUnit 平面角单位到弧度换算系数
export function ResolveSurfaceCurveSweeps (api, model, read, radiansPerUnit = 1)
{
    const ids = Ids (api, model, WebIFC.IFCSURFACECURVESWEPTAREASOLID);
    if (!ids.length) return;
    const replacements = new Map ();

    for (const id of ids) {
        const solid = api.GetLine (model, id);
        const directrix = solid.Directrix ? read (solid.Directrix) : null;
        const refSurf = solid.ReferenceSurface ? read (solid.ReferenceSurface) : null;
        if (!directrix || !refSurf || refSurf.type !== WebIFC.IFCSURFACEOFLINEAREXTRUSION) continue;

        // 仅针对 web-ifc 失败的二维圆弧基线（IFCTRIMMEDCURVE -> IFCCIRCLE with IFCAXIS2PLACEMENT2D）。
        const basis = directrix.type === WebIFC.IFCTRIMMEDCURVE ? read (directrix.BasisCurve) : directrix;
        if (basis?.type !== WebIFC.IFCCIRCLE) continue;
        const cPos = basis.Position ? read (basis.Position) : null;
        if (cPos?.type !== WebIFC.IFCAXIS2PLACEMENT2D) continue;

        const profile = SampleProfile2D (read (solid.SweptArea), read, radiansPerUnit);
        if (!profile) continue;
        const cFrame = ReadAxis2D (cPos, read);
        const radius = Num (basis.Radius);
        if (!(radius > 0)) continue;

        // 起止角优先取 IfcTrimmedCurve 的显式裁剪角（避免 Directrix 与 Solid 参数区间不一致导致 360° 误绕）。
        let aStart, aEnd, sense = true;
        if (directrix.type === WebIFC.IFCTRIMMEDCURVE) {
            sense = directrix.SenseAgreement?.value ?? directrix.SenseAgreement ?? true;
            const t1 = directrix.Trim1?.find (v => v.type !== WebIFC.REF);
            const t2 = directrix.Trim2?.find (v => v.type !== WebIFC.REF);
            if (!t1 || !t2) continue;
            aStart = Num (t1) * radiansPerUnit;
            aEnd = Num (t2) * radiansPerUnit;
        } else {
            aStart = Num (solid.StartParam) * radiansPerUnit;
            aEnd = Num (solid.EndParam, 2 * Math.PI / radiansPerUnit) * radiansPerUnit;
        }
        let da = aEnd - aStart;
        if (sense) {
            while (da <= 1e-9) da += 2 * Math.PI;
            while (da > 2 * Math.PI + 1e-9) da -= 2 * Math.PI;
        } else {
            while (da >= -1e-9) da -= 2 * Math.PI;
            while (da < -2 * Math.PI - 1e-9) da += 2 * Math.PI;
        }
        const frame = ReadAxis3D (solid.Position ? read (solid.Position) : null, read);
        const extDirRaw = refSurf.ExtrusionAxis ? read (refSurf.ExtrusionAxis).DirectionRatios : null;
        const surfAxis = extDirRaw ? new Vector3 (Num (extDirRaw[0]), Num (extDirRaw[1]), Num (extDirRaw[2])).normalize () : new Vector3 (0, 0, 1);

        const segs = Math.max (12, Math.ceil (Math.abs (da) * 32 / Math.PI));
        const steps = [];
        for (let s = 0; s <= segs; ++s) {
            const ang = aStart + da * (s / segs);
            const ca = Math.cos (ang), sa = Math.sin (ang);
            const px = cFrame.ox + radius * (ca * cFrame.ux + sa * cFrame.vx);
            const py = cFrame.oy + radius * (ca * cFrame.uy + sa * cFrame.vy);
            const posLocal = new Vector3 (px, py, 0);
            const dSign = da >= 0 ? 1 : -1;
            const tx = dSign * (-sa * cFrame.ux + ca * cFrame.vx);
            const ty = dSign * (-sa * cFrame.uy + ca * cFrame.vy);
            const tangent = new Vector3 (tx, ty, 0).normalize ();
            // 曲面法向 = 导轨切向 × 参考面拉伸轴；截面 X 沿曲面法向，Y 沿参考面拉伸方向（ISO 16739）。
            const normal = tangent.clone ().cross (surfAxis).normalize ();
            const binormal = tangent.clone ().cross (normal).normalize ();
            const mapLoop = loop => loop.map (pt => {
                const p = posLocal.clone ().addScaledVector (normal, pt.x).addScaledVector (binormal, pt.y);
                return frame.origin.clone ()
                    .addScaledVector (frame.x, p.x)
                    .addScaledVector (frame.y, p.y)
                    .addScaledVector (frame.z, p.z);
            });
            steps.push ({
                outer : mapLoop (profile.outer),
                holes : profile.holes.map (mapLoop)
            });
        }
        const { verts, tris } = LoftRingsToMesh (steps, profile, profile, false);
        if (tris.length) replacements.set (id, CreateFacetedBrep (api, model, verts, tris));
    }

    ReplaceGeometryRefs (api, model, replacements);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  展开含 IfcArcIndex 的三维或二维 IfcIndexedPolyCurve 为光滑 IfcPolyline。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
export function ResolveIndexedPolyCurveArcs (api, model, read)
{
    const ids = Ids (api, model, WebIFC.IFCINDEXEDPOLYCURVE);
    if (!ids.length) return;
    const replacements = new Map ();
    for (const id of ids) {
        const raw = api.GetRawLineData (model, id);
        const rawSegs = raw?.arguments?.[1];
        if (!Array.isArray (rawSegs) || !rawSegs.some (s => s?.typecode === WebIFC.IFCARCINDEX)) continue;
        const curve = api.GetLine (model, id);
        const ptList = curve.Points ? read (curve.Points) : null;
        const coordList = ptList?.CoordList;
        if (!coordList?.length) continue;
        const is3D = ptList.type === WebIFC.IFCCARTESIANPOINTLIST3D;
        const rawPts = coordList.map (c => new Vector3 (Num (c[0]), Num (c[1]), is3D ? Num (c[2]) : 0));
        const sampled = [];
        for (const seg of rawSegs) {
            const vals = Array.isArray (seg?.value) ? seg.value : [];
            const idxs = vals.map (v => Num (v) - 1);
            if (seg.typecode === WebIFC.IFCARCINDEX && idxs.length === 3) {
                const a = rawPts[idxs[0]], b = rawPts[idxs[1]], c = rawPts[idxs[2]];
                if (!a || !b || !c) continue;
                const arc = ThreePointArc3D (a, b, c);
                for (let k = sampled.length ? 1 : 0; k < arc.length; ++k) sampled.push (arc[k]);
            } else {
                for (const idx of idxs) {
                    const p = rawPts[idx];
                    if (!p) continue;
                    if (!sampled.length || sampled.at (-1).distanceToSquared (p) > 1e-14) sampled.push (p);
                }
            }
        }
        if (sampled.length < 2) continue;
        const handle = is3D
            ? CreatePolyline3D (api, model, sampled)
            : CreatePolyline2D (api, model, sampled.map (p => new Vector2 (p.x, p.y)));
        replacements.set (id, handle);
    }
    if (!replacements.size) return;
    for (const id of Ids (api, model, WebIFC.IFCSWEPTDISKSOLID, true)) {
        const s = api.GetLine (model, id);
        const next = replacements.get (s.Directrix?.value);
        if (next) {
            s.Directrix = next;
            if (s.Radius) s.Radius.value = Number (s.Radius.value);
            if (s.InnerRadius) s.InnerRadius.value = Number (s.InnerRadius.value);
            // 若原扫掠体带有 (0, <=1) 归一化参数区间，转为全长扫掠避免新折线被误截断在首段。
            if (s.StartParam?.value === 0 && s.EndParam?.value > 0 && s.EndParam?.value <= 1) {
                s.StartParam = null;
                s.EndParam = null;
            } else {
                if (s.StartParam) s.StartParam.value = Number (s.StartParam.value);
                if (s.EndParam) s.EndParam.value = Number (s.EndParam.value);
            }
            api.WriteLine (model, s);
        }
    }
    for (const id of Ids (api, model, WebIFC.IFCFIXEDREFERENCESWEPTAREASOLID)) {
        const s = api.GetLine (model, id);
        const next = replacements.get (s.Directrix?.value);
        if (next) {
            s.Directrix = next;
            if (s.StartParam) s.StartParam.value = Number (s.StartParam.value);
            if (s.EndParam) s.EndParam.value = Number (s.EndParam.value);
            api.WriteLine (model, s);
        }
    }
    for (const id of Ids (api, model, WebIFC.IFCARBITRARYCLOSEDPROFILEDEF, true)) {
        const p = api.GetLine (model, id);
        const next = replacements.get (p.OuterCurve?.value);
        if (next) { p.OuterCurve = next; api.WriteLine (model, p); }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将含反向圆弧段的闭合 IfcCompositeCurve 截面轮廓离散为标准 IfcPolyline。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
//        [IN] radiansPerUnit 平面角单位到弧度换算系数
export function ResolveReversedCompositeProfiles (api, model, read, radiansPerUnit = 1)
{
    for (const id of Ids (api, model, WebIFC.IFCARBITRARYCLOSEDPROFILEDEF, true)) {
        const profile = api.GetLine (model, id);
        const curve = profile.OuterCurve ? read (profile.OuterCurve) : null;
        if (curve?.type !== WebIFC.IFCCOMPOSITECURVE && curve?.type !== WebIFC.IFC2DCOMPOSITECURVE) continue;
        const hasReversedArc = (curve.Segments ?? []).some (ref => {
            const seg = read (ref);
            const parent = seg?.ParentCurve ? read (seg.ParentCurve) : null;
            if (parent?.type !== WebIFC.IFCTRIMMEDCURVE) return false;
            const basis = parent.BasisCurve ? read (parent.BasisCurve) : null;
            if (basis?.type !== WebIFC.IFCCIRCLE) return false;
            const sense = parent.SenseAgreement?.value ?? parent.SenseAgreement ?? true;
            return sense === false || seg.SameSense?.value === false;
        });
        if (!hasReversedArc) continue;
        const sampled = SampleCurve2D (curve, read, radiansPerUnit);
        const clean = sampled ? CleanLoop2D (sampled) : null;
        if (!clean || clean.length < 3) continue;
        profile.OuterCurve = CreatePolyline2D (api, model, clean);
        api.WriteLine (model, profile);
    }
}
