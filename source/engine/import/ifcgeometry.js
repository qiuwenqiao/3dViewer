//////////////////////////////////////////////////////////////////////////
//Desc:  在 web-ifc 生成几何前，将内核无法直接求值的 IFC 定位和曲线转为等价表示。
//Note:  只改本次打开的内存模型，不回写源文件。
import { Vector3, Vector4 } from 'three';
import { calcBSplinePoint } from 'three/examples/jsm/curves/NURBSUtils.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  复制实体编号，避免修改记录时继续持有内核的查询向量。
//Params: [IN] api 已初始化的 web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] type 实体类型码
//        [IN] inherited 是否包含派生类型
//Result: 匹配实体的编号数组
export function IfcIds (api, model, type, inherited = false)
{
    const ids = api.GetLineIDsWithType (model, type, inherited);
    try {
        return Array.from (ids);
    } finally {
        ids.delete ();
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  把两条直线轴网的无偏移交点换算为相对网格的局部位置。
//Params: [IN] placement 轴网定位记录
//        [IN] read 按引用读取实体
//Result: 位置和局部 X 方向，不属于直线交点时返回 null
function GridPosition (placement, read)
{
    const intersection = read (placement.PlacementLocation);
    if (placement.PlacementRefDirection || !intersection?.IntersectingAxes ||
        intersection.OffsetDistances.some (offset => offset.value !== 0)) {
        return null;
    }
    const axes = [];
    for (const ref of intersection.IntersectingAxes) {
        const axis = read (ref);
        const curve = read (axis.AxisCurve);
        if (curve.type !== WebIFC.IFCPOLYLINE || curve.Points.length !== 2) {
            return null;
        }
        const [a, b] = curve.Points.map (point => read (point).Coordinates.map (c => c.value));
        const sign = axis.SameSense.value === false ? -1 : 1;
        axes.push ({ x : a[0], y : a[1], dx : sign * (b[0] - a[0]), dy : sign * (b[1] - a[1]) });
    }
    const [u, v] = axes;
    const det = u.dx * v.dy - u.dy * v.dx;
    if (det === 0) {
        return null;
    }
    const t = ((v.x - u.x) * v.dy - (v.y - u.y) * v.dx) / det;
    return {
        parent : placement.PlacementRelTo,
        point : [u.x + t * u.dx, u.y + t * u.dy, 0],
        x : [u.dx, u.dy, 0]
    };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 IFC4X1 水平里程求直线段上的位置及纵断面高程。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] id 线性定位编号
//Result: 对应的三维位置和方向，其他曲线或距离定义返回 null
//Note:  IFC4X1 和 IFC4X3 的同名实体布局不同，旧版属性必须按原始记录读取。
function LinearPosition (api, model, id)
{
    const raw = ref => api.GetRawLineData (model, ref.value);
    const args = ref => raw (ref).arguments;
    const coords = ref => args (ref)[0].map (v => Number (v.value));
    const [basis, distance, orientation] = api.GetRawLineData (model, id).arguments;
    if (raw (basis).type !== api.GetTypeCodeFromName ('IFCALIGNMENTCURVE')) {
        return null;
    }
    const [horizontal, vertical] = args (basis);
    const [along, lateral, height, offset, byHorizontal] = args (distance);
    if (!horizontal || !byHorizontal?.value || !orientation) {
        return null;
    }
    const station = Number (along.value);
    const [start, segments] = args (horizontal);
    let remaining = station - Number (start?.value ?? 0);
    let point = null;
    for (const segment of segments) {
        const curve = raw (args (segment)[3]);
        const [origin, direction, length] = curve.arguments;
        if (remaining > Number (length.value)) {
            remaining -= Number (length.value);
            continue;
        }
        if (remaining < 0 || curve.type !== api.GetTypeCodeFromName ('IFCLINESEGMENT2D')) {
            return null;
        }
        const [x, y] = coords (origin);
        const cos = Math.cos (direction.value);
        const sin = Math.sin (direction.value);
        const forward = remaining + Number (offset?.value ?? 0);
        const left = Number (lateral?.value ?? 0);
        point = [x + forward * cos - left * sin, y + forward * sin + left * cos, Number (height?.value ?? 0)];
        break;
    }
    if (!point) {
        return null;
    }
    if (vertical) {
        const section = args (vertical)[0].map (raw).find (line => {
            const s = station - Number (line.arguments[3].value);
            return s >= 0 && s <= Number (line.arguments[4].value);
        });
        if (!section) {
            return null;
        }
        const [, , , from, , elevation, slope, radius, convex] = section.arguments;
        const s = station - Number (from.value);
        point[2] += Number (elevation.value) + slope.value * s;
        // 抛物线坡度沿里程线性变化，凸形竖曲线的坡度递减。
        if (section.type === api.GetTypeCodeFromName ('IFCALIGNMENT2DVERSEGPARABOLICARC')) {
            point[2] += (convex.value ? -1 : 1) * s * s / (2 * radius.value);
        } else if (section.type !== api.GetTypeCodeFromName ('IFCALIGNMENT2DVERSEGLINE')) {
            return null;
        }
    }
    const [side, up] = args (orientation);
    const z = new Vector3 (...coords (up));
    const x = new Vector3 (...coords (side)).cross (z);
    return { point, x : x.toArray (), z : z.toArray () };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将轴网和旧版里程定位转换为内核支持的局部定位，保留父级变换。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号，仅更新构件的位置引用
//        [IN] read 按引用读取实体
function ResolvePlacements (api, model, read)
{
    const positions = new Map ();
    const schema = api.GetModelSchema (model);
    if (schema.startsWith ('IFC4X3')) {
        for (const id of IfcIds (api, model, WebIFC.IFCGRIDPLACEMENT)) {
            const position = GridPosition (api.GetLine (model, id), read);
            if (position) {
                positions.set (id, position);
            }
        }
    } else if (schema === 'IFC4X1') {
        for (const id of IfcIds (api, model, WebIFC.IFCLINEARPLACEMENT)) {
            const position = LinearPosition (api, model, id);
            if (position) {
                positions.set (id, position);
            }
        }
    }
    if (positions.size === 0) {
        return;
    }
    const create = (type, ...args) => api.CreateIfcEntity (model, type, ...args);
    const direction = v => create (WebIFC.IFCDIRECTION, v.map (n => new WebIFC.IFC4X3.IfcReal (n)));
    for (const id of IfcIds (api, model, WebIFC.IFCPRODUCT, true)) {
        const product = api.GetLine (model, id);
        const pos = positions.get (product.ObjectPlacement?.value);
        if (!pos) {
            continue;
        }
        const point = create (WebIFC.IFCCARTESIANPOINT, pos.point.map (n => new WebIFC.IFC4X3.IfcLengthMeasure (n)));
        const axis = create (WebIFC.IFCAXIS2PLACEMENT3D, point, pos.z ? direction (pos.z) : null, direction (pos.x));
        product.ObjectPlacement = create (WebIFC.IFCLOCALPLACEMENT, pos.parent ?? null, axis);
        api.WriteLine (model, product);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按项目末尾引用定位单位表，避免旧文件的星号占位被内核省略后字段错位。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//Result: 项目使用的单位引用列表，没有单位表时为空
function ProjectUnits (api, model)
{
    const [id] = IfcIds (api, model, WebIFC.IFCPROJECT);
    const units = id && api.GetRawLineData (model, id).arguments.at (-1);
    if (!units?.value || api.GetLineType (model, units.value) !== WebIFC.IFCUNITASSIGNMENT) return [];
    return api.GetLine (model, units.value).Units;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取项目平面角单位，供椭圆参数角从弧度换算回文件单位。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] read 按引用读取实体
//Result: 每单位对应的弧度数
function RadiansPerUnit (api, model, read)
{
    for (const ref of ProjectUnits (api, model)) {
        const unit = read (ref);
        if (unit.UnitType?.value === 'PLANEANGLEUNIT' && unit.ConversionFactor) {
            return read (unit.ConversionFactor).ValueComponent.value;
        }
    }
    return 1;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按文件指定的主表示裁剪圆弧，用椭圆参数角代替圆的极角。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号，保留原来的裁剪方向
//        [IN] read 按引用读取实体
function ResolveConicTrims (api, model, read)
{
    let radians = null;
    for (const id of IfcIds (api, model, WebIFC.IFCTRIMMEDCURVE)) {
        const trim = api.GetLine (model, id);
        const type = api.GetLineType (model, trim.BasisCurve.value);
        if (type !== WebIFC.IFCELLIPSE && type !== WebIFC.IFCCIRCLE) {
            continue;
        }
        // 点与参数共存时，内核会优先取参数。文件指定坐标为准时只传裁剪点，
        // 避免把辅助角度按另一种角度单位解释成整圈。
        const start = trim.Trim1.find (value => value.type === WebIFC.REF);
        const end = trim.Trim2.find (value => value.type === WebIFC.REF);
        if (!start || !end) {
            continue;
        }
        const mixed = trim.Trim1.length > 1 || trim.Trim2.length > 1;
        if (mixed && trim.MasterRepresentation.value !== 'CARTESIAN') {
            continue;
        }
        if (type === WebIFC.IFCCIRCLE) {
            if (mixed) {
                trim.Trim1 = [start];
                trim.Trim2 = [end];
                api.WriteLine (model, trim);
            }
            continue;
        }
        const ellipse = read (trim.BasisCurve);
        const placement = read (ellipse.Position);
        if (placement.type !== WebIFC.IFCAXIS2PLACEMENT2D) {
            continue;
        }
        radians ??= RadiansPerUnit (api, model, read);
        trim.Trim1 = [start];
        trim.Trim2 = [end];
        const [cx, cy] = read (placement.Location).Coordinates;
        const [u, v] = placement.RefDirection ? read (placement.RefDirection).DirectionRatios : [1, 0];
        for (const limit of [trim.Trim1, trim.Trim2]) {
            const [px, py] = read (limit[0]).Coordinates;
            const dx = px.value - cx.value;
            const dy = py.value - cy.value;
            const angle = Math.atan2 ((dy * u - dx * v) / ellipse.SemiAxis2.value, (dx * u + dy * v) / ellipse.SemiAxis1.value);
            limit[0] = new WebIFC.IFC2X3.IfcParameterValue ((angle < 0 ? angle + 2 * Math.PI : angle) / radians);
        }
        trim.MasterRepresentation.value = 'PARAMETER';
        api.WriteLine (model, trim);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 IFC 空间轴系构建椭圆的参数坐标系。
//Params: [IN] curve 三维椭圆
//        [IN] read 按引用读取实体
//Result: 中心、长短轴方向和半径，非三维曲线返回 null
function EllipseFrame (curve, read)
{
    const frame = read (curve.Position);
    if (frame.type !== WebIFC.IFCAXIS2PLACEMENT3D) return null;
    const center = new Vector3 (...read (frame.Location).Coordinates.map (c => c.value));
    // IFC2X3 返回数值数组，IFC4 则返回 IfcReal 包装对象。
    const direction = ref => new Vector3 (...read (ref).DirectionRatios.map (v => v.value ?? v));
    const z = frame.Axis ? direction (frame.Axis).normalize () : new Vector3 (0, 0, 1);
    const ref = frame.RefDirection ? direction (frame.RefDirection) :
        (Math.abs (z.x) < 1 ? new Vector3 (1, 0, 0) : new Vector3 (0, 1, 0));
    const y = z.clone ().cross (ref).normalize ();
    const x = y.clone ().cross (z);
    return {center, x, y, a: curve.SemiAxis1.value, b: curve.SemiAxis2.value};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按参数角采样空间圆弧，保留端点与路径方向。
//Params: [IN] frame 圆锥曲线坐标系及半径
//        [IN] start 起始弧度
//        [IN] end 终止弧度，可小于起点
//Result: 以文件长度单位表达的弧段采样点
function ArcPoints ({center, x, y, a, b}, start, end)
{
    const count = Math.max (2, Math.min (128, Math.ceil (Math.abs (end - start) * 32 / Math.PI)));
    return Array.from ({length: count + 1}, (_, i) => {
        const angle = start + (end - start) * i / count;
        return center.clone ().addScaledVector (x, a * Math.cos (angle)).addScaledVector (y, b * Math.sin (angle));
    });
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将曲线点列写成内核可用于边界或扫掠的折线。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] points 文件坐标中的有序点
//Result: 供父记录写入的折线实体
function Polyline (api, model, points)
{
    return api.CreateIfcEntity (model, WebIFC.IFCPOLYLINE, points.map (p => api.CreateIfcEntity (model,
        WebIFC.IFCCARTESIANPOINT, p.toArray ().map (v => new WebIFC.IFC4X3.IfcLengthMeasure (v)))));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取按长度定义的平面线段，保留连接点方向和有符号的曲线参数。
//Params: [IN] curve 水平组合曲线或纵坡曲线
//        [IN] read 按引用读取实体
//Result: 按里程排列的有效线段，非长度参数或非平面定位返回 null
function RouteSegments (curve, read)
{
    const segments = [];
    for (const ref of curve.Segments) {
        const segment = read (ref);
        if (segment.SegmentLength?.name !== 'IFCLENGTHMEASURE' || segment.SegmentStart.name !== 'IFCLENGTHMEASURE') return null;
        const length = segment.SegmentLength.value;
        if (!length) continue;
        const frame = read (segment.Placement);
        if (frame.type !== WebIFC.IFCAXIS2PLACEMENT2D) return null;
        const [x, y] = read (frame.Location).Coordinates.map (v => v.value);
        const [dx, dy] = frame.RefDirection ? read (frame.RefDirection).DirectionRatios.map (v => v.value) : [1, 0];
        segments.push ({x, y, angle : Math.atan2 (dy, dx), length, start : segment.SegmentStart.value,
            parent : read (segment.ParentCurve)});
    }
    return segments.length ? segments : null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按水平里程计算纵坡高程，避免母曲线起点与分段定位重复叠加。
//Params: [IN] profile 纵坡分段
//        [IN] station 水平里程，单位同模型
//Result: 当前里程高程，无法按水平距离求值时返回 null
function RouteElevation (profile, station)
{
    const segment = profile.findLast (s => s.x <= station);
    if (!segment) return null;
    const {x, y, angle, length, parent} = segment;
    const d = station - x;
    if (parent.type === WebIFC.IFCLINE) return y + d * Math.tan (angle);
    if (parent.type === WebIFC.IFCCIRCLE) {
        const r = Math.sign (length) * parent.Radius.value;
        const sin = Math.sin (angle) + d / r;
        if (Math.abs (sin) > 1) return null;
        return y + r * (Math.cos (angle) - Math.sqrt (1 - sin * sin));
    }
    if (parent.type === WebIFC.IFCPOLYNOMIALCURVE && segment.start === 0) {
        const cx = parent.CoefficientsX, cy = parent.CoefficientsY;
        // 仅处理以水平距离为自变量、初始斜率与定位一致的抛物线。
        if (cx?.length === 2 && cx[0].value === 0 && cx[1].value === 1 && cy?.length === 3 &&
            Math.abs (cy[1].value - Math.tan (angle)) < 1e-9) {
            return y + d * (cy[1].value + d * cy[2].value);
        }
    }
    return null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将水平线形和纵坡按同一里程采样，保留精确的扫掠端点和变坡点。
//Params: [IN] path 纵坡曲线
//        [IN] from 起始里程
//        [IN] to 终止里程，Infinity 表示路径末尾
//        [IN] read 按引用读取实体
//Result: 可交给内核扫掠的三维折线点，不支持的曲线返回 null
function RoutePoints (path, from, to, read)
{
    const base = read (path.BaseCurve);
    if (base.type !== WebIFC.IFCCOMPOSITECURVE) return null;
    const plan = RouteSegments (base, read);
    const profile = RouteSegments (path, read);
    if (!plan || !profile) return null;
    const points = [];
    let station = 0;
    for (const segment of plan) {
        const {angle, length, start, parent} = segment;
        const span = Math.abs (length);
        let turn;
        if (parent.type === WebIFC.IFCLINE) {
            turn = () => angle;
        } else if (parent.type === WebIFC.IFCCIRCLE) {
            turn = s => angle + Math.sign (length) * s / parent.Radius.value;
        } else if (parent.type === WebIFC.IFCCLOTHOID) {
            // 缓和曲线曲率随弧长线性变化，积分得到相对该段起点的切线转角。
            const a = parent.ClothoidConstant.value;
            turn = s => angle + ((start + Math.sign (length) * s) ** 2 - start ** 2) / (2 * a * Math.abs (a));
        } else {
            return null;
        }
        const end = Math.min (to, station + span);
        const cuts = [station, ...profile.map (s => s.x), from, end]
            .filter (s => s >= station && s <= end).sort ((a, b) => a - b);
        let {x, y} = segment;
        if (station === from && !points.length) {
            const z = RouteElevation (profile, station);
            if (z === null) return null;
            points.push (new Vector3 (x, y, z));
        }
        for (let j = 1; j < cuts.length; ++j) {
            const begin = cuts[j - 1], finish = cuts[j];
            if (finish <= begin) continue;
            const slope = profile.findLast (s => s.x <= begin);
            const straight = parent.type === WebIFC.IFCLINE && slope?.parent.type === WebIFC.IFCLINE;
            const count = straight ? 1 : 64;
            const step = (finish - begin) / count;
            for (let i = 1; i <= count; ++i) {
                const at = i === count ? finish : begin + i * step;
                const s = at - station;
                // 辛普森积分用于连续变化的切向，不能把缓和曲线当作定半径圆弧。
                const a = turn (s - step), b = turn (s - step / 2), c = turn (s);
                x += step * (Math.cos (a) + 4 * Math.cos (b) + Math.cos (c)) / 6;
                y += step * (Math.sin (a) + 4 * Math.sin (b) + Math.sin (c)) / 6;
                if (at < from) continue;
                const z = RouteElevation (profile, at);
                if (z === null) return null;
                points.push (new Vector3 (x, y, z));
            }
        }
        station += span;
        if (station >= to) break;
    }
    return points.length > 1 ? points : null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  沿直线纵坡展开分段横坡的矩形扫掠体，供内核按普通三角网格实例化。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] solid 按路径参考面转动截面的扫掠体
//        [IN] read 按引用读取实体
//Result: 带封口的三角网格，非直线基线、非矩形截面或非竖向参考返回 null
function RollingRectangle (api, model, solid, read)
{
    const path = read (solid.Directrix), rect = read (solid.SweptArea);
    if (solid.Position || solid.StartParam || solid.EndParam || path.type !== WebIFC.IFCSEGMENTEDREFERENCECURVE ||
        rect.type !== WebIFC.IFCRECTANGLEPROFILEDEF || rect.Position) return null;
    const ref = read (solid.FixedReference).DirectionRatios;
    if (ref[0].value || ref[1].value || ref[2].value <= 0) return null;
    const base = read (path.BaseCurve);
    if (base.type !== WebIFC.IFCGRADIENTCURVE) return null;
    const points = RoutePoints (base, 0, Infinity, read);
    if (points?.length !== 2) return null;
    const tangent = points[1].clone ().sub (points[0]);
    const span = Math.hypot (tangent.x, tangent.y);
    tangent.normalize ();
    const left = new Vector3 (-tangent.y, tangent.x, 0).normalize ();
    const up = tangent.clone ().cross (left);
    const frames = [];
    for (const item of path.Segments) {
        const segment = read (item);
        const placement = read (segment.Placement);
        if (!placement.Axis || ![WebIFC.IFCLINE, WebIFC.IFCCLOTHOID].includes (read (segment.ParentCurve).type)) return null;
        const [station, height] = read (placement.Location).Coordinates.map (v => v.value);
        const [, side, vertical] = read (placement.Axis).DirectionRatios.map (v => v.value);
        frames.push ({station, height, roll : Math.atan2 (side, vertical)});
    }
    if (frames.length < 2 || frames[0].station !== 0 || Math.abs (frames.at (-1).station - span) > 1e-6) return null;
    const coords = [], faces = [];
    for (let i = 1; i < frames.length; ++i) {
        const a = frames[i - 1], b = frames[i];
        if (b.station <= a.station) return null;
        // 截面从固定参考方向起转，横坡的首个方向为零点。相邻分段共用接缝顶点。
        const count = Math.max (1, Math.ceil (Math.abs (b.roll - a.roll) * 64 / Math.PI));
        for (let j = i === 1 ? 0 : 1; j <= count; ++j) {
            const t = j / count;
            const angle = a.roll + t * (b.roll - a.roll) - frames[0].roll;
            const center = points[0].clone ().lerp (points[1], (a.station + t * (b.station - a.station)) / span);
            center.z += a.height + t * (b.height - a.height);
            const x = up.clone ().multiplyScalar (Math.cos (angle)).addScaledVector (left, Math.sin (angle));
            const y = tangent.clone ().cross (x);
            const first = coords.length + 1;
            for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
                const p = center.clone ().addScaledVector (x, u * rect.XDim.value / 2).addScaledVector (y, v * rect.YDim.value / 2);
                coords.push (p.toArray ().map (value => new WebIFC.IFC4X3.IfcLengthMeasure (value)));
            }
            if (first === 1) continue;
            for (let k = 0; k < 4; ++k) {
                const p = first + k, q = first + (k + 1) % 4;
                faces.push ([p - 4, q - 4, q], [p - 4, q, p]);
            }
        }
    }
    const n = coords.length;
    faces.push ([1, 3, 2], [1, 4, 3], [n - 3, n - 2, n - 1], [n - 3, n - 1, n]);
    const vertices = api.CreateIfcEntity (model, WebIFC.IFCCARTESIANPOINTLIST3D, coords, null);
    const indices = faces.map (face => face.map (v => new WebIFC.IFC4X3.IfcPositiveInteger (v)));
    return api.CreateIfcEntity (model, WebIFC.IFCTRIANGULATEDFACESET, vertices, null, new WebIFC.IFC4X3.IfcBoolean (true), indices, null);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为扫掠和水平分段实体展开纵坡路径，保留各实体独立的起止里程。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
function ResolveGradientSweeps (api, model, read)
{
    const paths = new Set (IfcIds (api, model, WebIFC.IFCGRADIENTCURVE));
    if (!paths.size) return;
    // web-ifc 不生成派生参考扫掠体。仅替换形状中的对应项，继续由内核处理构件定位。
    const rolling = new Set (IfcIds (api, model, WebIFC.IFCDIRECTRIXDERIVEDREFERENCESWEPTAREASOLID));
    if (rolling.size) {
        for (const id of IfcIds (api, model, WebIFC.IFCSHAPEREPRESENTATION)) {
            const shape = api.GetLine (model, id);
            let changed = false;
            for (const [index, item] of shape.Items.entries ()) {
                if (!rolling.has (item.value)) continue;
                const mesh = RollingRectangle (api, model, read (item), read);
                if (!mesh) continue;
                shape.Items[index] = mesh;
                changed = true;
            }
            if (changed) api.WriteLine (model, shape);
        }
    }
    for (const type of [WebIFC.IFCFIXEDREFERENCESWEPTAREASOLID, WebIFC.IFCSECTIONEDSOLIDHORIZONTAL, WebIFC.IFCSECTIONEDSURFACE]) {
        for (const id of IfcIds (api, model, type)) {
            const solid = api.GetLine (model, id);
            if (!paths.has (solid.Directrix.value)) continue;
            if ([solid.StartParam, solid.EndParam].some (v => v && v.name !== 'IFCLENGTHMEASURE')) continue;
            const points = RoutePoints (read (solid.Directrix), solid.StartParam?.value ?? 0, solid.EndParam?.value ?? Infinity, read);
            if (!points) continue;
            solid.Directrix = Polyline (api, model, points);
            if (type === WebIFC.IFCFIXEDREFERENCESWEPTAREASOLID) {
                solid.StartParam = null;
                solid.EndParam = null;
            }
            api.WriteLine (model, solid);
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将椭圆边的拓扑端点转换为参数角，避免按极角截取时圆弧越过端点。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
function ResolveEllipseEdges (api, model, read)
{
    const ellipses = new Set (IfcIds (api, model, WebIFC.IFCELLIPSE));
    if (!ellipses.size) return;
    for (const id of IfcIds (api, model, WebIFC.IFCEDGECURVE)) {
        const edge = api.GetLine (model, id);
        if (!ellipses.has (edge.EdgeGeometry.value)) continue;
        const frame = EllipseFrame (read (edge.EdgeGeometry), read);
        if (!frame) continue;
        const [start, end] = [edge.EdgeStart, edge.EdgeEnd].map (ref => {
            const p = new Vector3 (...read (read (ref).VertexGeometry).Coordinates.map (v => v.value)).sub (frame.center);
            return Math.atan2 (p.dot (frame.y) / frame.b, p.dot (frame.x) / frame.a);
        });
        const forward = edge.SameSense.value ?? edge.SameSense;
        const finish = forward ? (end <= start ? end + 2 * Math.PI : end) : (end >= start ? end - 2 * Math.PI : end);
        edge.EdgeGeometry = Polyline (api, model, ArcPoints (frame, start, finish));
        if (typeof edge.SameSense === 'boolean') edge.SameSense = true;
        else edge.SameSense.value = true;
        api.WriteLine (model, edge);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  仅取项目实际使用的毫米单位，排除文件中其他换算关系附带的单位记录。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//Result: 项目的毫米单位，采用其他单位时返回 null
export function IfcMillimeterUnit (api, model)
{
    for (const ref of ProjectUnits (api, model)) {
        if (api.GetLineType (model, ref.value) !== WebIFC.IFCSIUNIT) continue;
        const unit = api.GetLine (model, ref.value);
        if (unit.UnitType.value === 'LENGTHUNIT' && unit.Prefix?.value === 'MILLI') return unit;
    }
    return null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  检查多边形半空间实际裁剪的拉伸截面是否含圆弧。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//Result: 存在需保留短弧段精度的裁剪时返回 true
//Note:  直边楼板使用内核原有米制公差，避免共面裁剪留下重叠面。
export function HasClippedArcs (api, model)
{
    const raw = ref => ref?.value ? api.GetRawLineData (model, ref.value) : null;
    for (const id of IfcIds (api, model, WebIFC.IFCBOOLEANCLIPPINGRESULT)) {
        const [, first, second] = api.GetRawLineData (model, id).arguments;
        if (raw (second)?.type !== WebIFC.IFCPOLYGONALBOUNDEDHALFSPACE) continue;
        const solid = raw (first);
        if (solid?.type !== WebIFC.IFCEXTRUDEDAREASOLID) continue;
        const profile = raw (solid.arguments[0]);
        if (profile?.type !== WebIFC.IFCARBITRARYCLOSEDPROFILEDEF) continue;
        // 旧模型的星号占位可能从参数中省去，外轮廓始终位于截面定义末尾。
        const curve = raw (profile.arguments.at (-1));
        if (curve?.type !== WebIFC.IFCCOMPOSITECURVE) continue;
        for (const segment of curve.arguments[0]) {
            const arc = raw (raw (segment).arguments.at (-1));
            if (arc?.type === WebIFC.IFCTRIMMEDCURVE && raw (arc.arguments[0])?.type === WebIFC.IFCCIRCLE) return true;
        }
    }
    return false;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  查找钢筋构件直接使用或经映射复用的圆盘扫掠体。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] read 按引用读取实体
//Result: 钢筋扫掠体编号，其他构件的局部裁剪不受影响
function BarSweeps (api, model, read)
{
    const sweeps = new Set ();
    const seen = new Set ();
    const pending = [];
    for (const id of IfcIds (api, model, WebIFC.IFCREINFORCINGBAR)) {
        const shape = api.GetLine (model, id).Representation;
        if (shape) pending.push (...read (shape).Representations);
    }
    while (pending.length) {
        const ref = pending.pop ();
        if (seen.has (ref.value)) continue;
        seen.add (ref.value);
        for (const item of read (ref).Items) {
            const type = api.GetLineType (model, item.value);
            if (type === WebIFC.IFCMAPPEDITEM) pending.push (read (read (item).MappingSource).MappedRepresentation);
            if (type === WebIFC.IFCSWEPTDISKSOLID) sweeps.add (item.value);
        }
    }
    return sweeps;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  识别以整条折线为一个参数区间的旧版全长扫掠。
//Params: [IN] solid 扫掠圆盘实体
//        [IN] read 按引用读取实体
//Result: 仅当起止值覆盖这种计参方式下的整条复合路径且包含多边折线时返回 true
function IsFullCompositeSweep (solid, read)
{
    if (solid.StartParam?.value !== 0 || !solid.EndParam) {
        return false;
    }
    const path = read (solid.Directrix);
    if (path.type !== WebIFC.IFCCOMPOSITECURVE) {
        return false;
    }
    let extent = 0;
    let hasArc = false;
    let multiEdge = false;
    for (const segment of path.Segments) {
        const curve = read (read (segment).ParentCurve);
        if (curve.type === WebIFC.IFCPOLYLINE) {
            multiEdge ||= curve.Points.length > 2;
            extent += 1;
        } else if (curve.type === WebIFC.IFCTRIMMEDCURVE && read (curve.BasisCurve).type === WebIFC.IFCCIRCLE &&
            curve.Trim1[0].type !== WebIFC.REF && curve.Trim2[0].type !== WebIFC.REF) {
            const angle = curve.Trim2[0].value - curve.Trim1[0].value;
            if (angle <= 0 || !curve.SenseAgreement) {
                return false;
            }
            hasArc = true;
            extent += angle;
        } else {
            return false;
        }
    }
    return hasArc && multiEdge && Math.abs (extent - solid.EndParam.value) < 1e-8;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按节点区间离散完整闭合的非有理 B 样条边，供相邻面共用。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号，仅替换闭合边的曲线引用
//        [IN] read 按引用读取实体
//Note:  内核在平面封口处仅按控制点数采样，周期曲线会漏掉极值并在曲面交界处留下缺口。
function ResolveClosedSplineEdges (api, model, read)
{
    const curves = new Set (IfcIds (api, model, WebIFC.IFCBSPLINECURVEWITHKNOTS));
    if (curves.size === 0) {
        return;
    }
    for (const id of IfcIds (api, model, WebIFC.IFCEDGECURVE)) {
        const edge = api.GetLine (model, id);
        if (!curves.has (edge.EdgeGeometry.value) || edge.EdgeStart.value !== edge.EdgeEnd.value) {
            continue;
        }
        const curve = read (edge.EdgeGeometry);
        if (curve.ClosedCurve.value !== true) {
            continue;
        }
        const degree = curve.Degree.value;
        const poles = curve.ControlPointsList.map (ref => {
            const [x, y, z] = read (ref).Coordinates;
            return new Vector4 (Number (x.value), Number (y.value), Number (z?.value ?? 0), 1);
        });
        const counts = curve.KnotMultiplicities.map (n => n.value);
        if (degree < 1 || degree >= poles.length || counts.length !== curve.Knots.length ||
            counts.some (n => !Number.isInteger (n) || n < 1) || counts.reduce ((a, b) => a + b, 0) !== poles.length + degree + 1) {
            continue;
        }
        const knots = curve.Knots.flatMap ((k, i) => Array (counts[i]).fill (Number (k.value)));
        const points = [];
        const steps = degree === 1 ? 1 : 16;
        for (let i = degree; i < poles.length; ++i) {
            const lo = knots[i], hi = knots[i + 1];
            if (hi <= lo) {
                continue;
            }
            for (let j = 0; j < steps; ++j) {
                const p = calcBSplinePoint (degree, knots, poles, lo + (hi - lo) * j / steps);
                const coords = [p.x, p.y, p.z].map (n => new WebIFC.IFC4X3.IfcLengthMeasure (n / p.w));
                points.push (api.CreateIfcEntity (model, WebIFC.IFCCARTESIANPOINT, coords));
            }
        }
        if (points.length > 2) {
            points.push (points[0]);
            edge.EdgeGeometry = api.CreateIfcEntity (model, WebIFC.IFCPOLYLINE, points);
            api.WriteLine (model, edge);
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  展开内核不能正确推导的可选值和定位，供后续布尔及扫掠运算使用。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 已打开、尚未生成几何的 IFC 模型编号
export function PrepareIfcGeometry (api, model)
{
    const read = ref => api.GetLine (model, ref.value);
    for (const id of IfcIds (api, model, WebIFC.IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM)) {
        const op = api.GetLine (model, id);
        if (op.Scale && (!op.Scale2 || !op.Scale3)) {
            // 缺省的 Y、Z 比例随 Scale 变化。写入接口需要数值而非读取时保存的 STEP 字面量。
            op.Scale2 ??= op.Scale;
            op.Scale3 ??= op.Scale;
            for (const scale of [op.Scale, op.Scale2, op.Scale3]) {
                scale.value = Number (scale.value);
            }
            api.WriteLine (model, op);
        }
    }
    if (api.GetModelSchema (model) === 'IFC2X3') {
        const bars = BarSweeps (api, model, read);
        for (const id of IfcIds (api, model, WebIFC.IFCSWEPTDISKSOLID)) {
            const solid = api.GetLine (model, id);
            const path = read (solid.Directrix);
            // 旧版配筋以 0..1 表示从首端弯钩到末端弯钩的整条折线。
            const fullBar = bars.has (id) && path.type === WebIFC.IFCPOLYLINE && path.Points.length > 2 &&
                solid.StartParam?.value === 0 && solid.EndParam?.value === 1;
            if (fullBar || IsFullCompositeSweep (solid, read)) {
                solid.StartParam = null;
                solid.EndParam = null;
                solid.Radius.value = Number (solid.Radius.value);
                if (solid.InnerRadius) {
                    solid.InnerRadius.value = Number (solid.InnerRadius.value);
                }
                api.WriteLine (model, solid);
            }
        }
    }
    ResolveConicTrims (api, model, read);
    ResolveEllipseEdges (api, model, read);
    ResolveGradientSweeps (api, model, read);
    ResolveClosedSplineEdges (api, model, read);
    ResolvePlacements (api, model, read);
}
