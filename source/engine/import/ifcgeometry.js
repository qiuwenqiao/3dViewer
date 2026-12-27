//////////////////////////////////////////////////////////////////////////
//Desc:  在 web-ifc 生成几何前，将内核无法直接求值的 IFC 定位和曲线转为等价表示。
//Note:  只改本次打开的内存模型，不回写源文件。
import { ShapeUtils, Vector2, Vector3, Vector4 } from 'three';
import { calcBSplinePoint } from 'three/examples/jsm/curves/NURBSUtils.js';
import {
    ResolveDefectiveProfiles,
    ResolveIndexedPolyCurveArcs,
    ResolveReversedCompositeProfiles,
    ResolveSurfaceCurveSweeps,
    ResolveTaperedSolids,
    SampleProfile2D
} from './ifcextensions.js';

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
//Desc:  把两条直线轴网交点换算为相对网格的局部位置，兼容 IFC2X3/IFC4/IFC4X3。
//Params: [IN] placement 轴网定位记录
//        [IN] read 按引用读取实体
//        [IN] gridPlacements 轴网轴线编号到所属 IfcGrid 定位的映射
//Result: 位置和局部 X 方向，不属于直线交点时返回 null
function GridPosition (placement, read, gridPlacements)
{
    const intersection = read (placement.PlacementLocation);
    if (!intersection?.IntersectingAxes || intersection.IntersectingAxes.length < 2) {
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
        const sign = axis.SameSense?.value === false ? -1 : 1;
        axes.push ({ x : a[0], y : a[1], dx : sign * (b[0] - a[0]), dy : sign * (b[1] - a[1]) });
    }
    const [u, v] = axes;
    const det = u.dx * v.dy - u.dy * v.dx;
    if (det === 0) {
        return null;
    }
    const offsets = (intersection.OffsetDistances ?? []).map (offset => Number (offset.value ?? 0));
    const uLen = Math.hypot (u.dx, u.dy), vLen = Math.hypot (v.dx, v.dy);
    if (!uLen || !vLen) return null;
    // 轴线偏移沿各轴法向平移直线（左手/右手由叉积符号确定），第三分量沿局部 Z 平移。
    const ox = offsets[0] ?? 0, oy = offsets[1] ?? 0, oz = offsets[2] ?? 0;
    const u0x = u.x - (u.dy / uLen) * ox, u0y = u.y + (u.dx / uLen) * ox;
    const v0x = v.x - (v.dy / vLen) * oy, v0y = v.y + (v.dx / vLen) * oy;
    const t = ((v0x - u0x) * v.dy - (v0y - u0y) * v.dx) / det;
    const point = [u0x + t * u.dx, u0y + t * u.dy, oz];
    let xDir = [u.dx, u.dy, 0];
    if (placement.PlacementRefDirection) {
        const refDir = read (placement.PlacementRefDirection);
        if (refDir?.type === WebIFC.IFCDIRECTION) {
            const ratios = refDir.DirectionRatios.map (c => c.value ?? c);
            xDir = [ratios[0] ?? 1, ratios[1] ?? 0, ratios[2] ?? 0];
        } else {
            return null;
        }
    }
    return {
        parent : placement.PlacementRelTo ?? gridPlacements.get (intersection.IntersectingAxes[0].value) ?? null,
        point,
        x : xDir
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
    const gridIds = IfcIds (api, model, WebIFC.IFCGRIDPLACEMENT);
    if (gridIds.length > 0) {
        const gridPlacements = new Map ();
        for (const gridId of IfcIds (api, model, WebIFC.IFCGRID)) {
            const grid = api.GetLine (model, gridId);
            if (!grid.ObjectPlacement) continue;
            for (const list of [grid.UAxes, grid.VAxes, grid.WAxes]) {
                for (const ref of list ?? []) gridPlacements.set (ref.value, grid.ObjectPlacement);
            }
        }
        for (const id of gridIds) {
            const position = GridPosition (api.GetLine (model, id), read, gridPlacements);
            if (position) {
                positions.set (id, position);
            }
        }
    }
    if (schema === 'IFC4X1') {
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
    const raw = id ? api.GetRawLineData (model, id) : null;
    const units = raw?.arguments?.at (-1);
    if (!units?.value || api.GetLineType (model, units.value) !== WebIFC.IFCUNITASSIGNMENT) return [];
    return api.GetLine (model, units.value)?.Units ?? [];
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
//Desc:  按 IFC 空间轴系构建圆或椭圆的参数坐标系。
//Params: [IN] curve 三维圆或椭圆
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
    return {center, x, y, a: curve.Radius?.value ?? curve.SemiAxis1.value, b: curve.Radius?.value ?? curve.SemiAxis2.value};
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
function RouteSegments (curve, read, radiansPerUnit = 1)
{
    const isLength = v => v?.name === 'IFCLENGTHMEASURE' || v?.name === 'IFCNONNEGATIVELENGTHMEASURE';
    const segments = [];
    for (const ref of curve.Segments ?? []) {
        const segment = read (ref);
        if (!segment?.SegmentLength || !segment.SegmentStart) return null;
        const startOk = isLength (segment.SegmentStart) || segment.SegmentStart.name === 'IFCPARAMETERVALUE';
        const lenOk = isLength (segment.SegmentLength) || segment.SegmentLength.name === 'IFCPARAMETERVALUE';
        if (!startOk || !lenOk) return null;
        const parent = read (segment.ParentCurve);
        if (!parent) return null;
        let length = segment.SegmentLength.value;
        if (segment.SegmentLength.name === 'IFCPARAMETERVALUE') {
            if (parent.type === WebIFC.IFCCIRCLE) {
                length *= radiansPerUnit * parent.Radius.value;
            } else if (parent.type === WebIFC.IFCLINE) {
                const mag = parent.Dir ? read (parent.Dir)?.Magnitude?.value ?? 1 : 1;
                length *= mag;
            } else if (parent.type !== WebIFC.IFCCLOTHOID) {
                return null;
            }
        }
        if (!length) continue;
        const frame = read (segment.Placement);
        if (frame?.type !== WebIFC.IFCAXIS2PLACEMENT2D) return null;
        const [x, y] = read (frame.Location).Coordinates.map (v => v.value);
        const [dx, dy] = frame.RefDirection ? read (frame.RefDirection).DirectionRatios.map (v => v.value) : [1, 0];
        segments.push ({x, y, angle : Math.atan2 (dy, dx), length, start : segment.SegmentStart.value, parent});
    }
    return segments.length ? segments : null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按水平里程计算纵坡高程，避免母曲线起点与分段定位重复叠加。
//Params: [IN] profile 纵坡分段
//        [IN] station 水平里程，单位同模型
//Result: 当前里程高程和纵坡角（弧度），无法按水平距离求值时返回 null
function RouteElevation (profile, station)
{
    const segment = profile.findLast (s => s.x <= station);
    if (!segment) return null;
    const {x, y, angle, length, parent} = segment;
    const d = station - x;
    if (parent.type === WebIFC.IFCLINE) return {z : y + d * Math.tan (angle), pitch : angle};
    if (parent.type === WebIFC.IFCCIRCLE) {
        const r = Math.sign (length) * parent.Radius.value;
        const sin = Math.sin (angle) + d / r;
        if (Math.abs (sin) > 1) return null;
        return {z : y + r * (Math.cos (angle) - Math.sqrt (1 - sin * sin)), pitch : Math.asin (sin)};
    }
    if (parent.type === WebIFC.IFCPOLYNOMIALCURVE && segment.start === 0) {
        const cx = parent.CoefficientsX, cy = parent.CoefficientsY;
        // 仅处理以水平距离为自变量、初始斜率与定位一致的抛物线。
        if (cx?.length === 2 && cx[0].value === 0 && cx[1].value === 1 && cy?.length === 3 &&
            Math.abs (cy[1].value - Math.tan (angle)) < 1e-9) {
            return {z : y + d * (cy[1].value + d * cy[2].value), pitch : Math.atan (cy[1].value + 2 * d * cy[2].value)};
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
//        [IN] stations 分段截面里程，省略时仅生成路径折线
//Result: 三维折线点，指定截面时同时返回里程、平面切向角和纵坡角，不支持的曲线返回 null
function RoutePoints (path, from, to, read, stations = null, radiansPerUnit = 1)
{
    const base = read (path.BaseCurve);
    if (base?.type !== WebIFC.IFCCOMPOSITECURVE) return null;
    const plan = RouteSegments (base, read, radiansPerUnit);
    const profile = RouteSegments (path, read, radiansPerUnit);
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
        const cuts = [station, ...profile.map (s => s.x), ...(stations ?? []), from, end]
            .filter (s => s >= station && s <= end).sort ((a, b) => a - b);
        let {x, y} = segment;
        if (station === from && !points.length) {
            const elevation = RouteElevation (profile, station);
            if (!elevation) return null;
            const point = new Vector3 (x, y, elevation.z);
            points.push (stations ? {point, station, angle, pitch : elevation.pitch} : point);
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
                const elevation = RouteElevation (profile, at);
                if (!elevation) return null;
                const point = new Vector3 (x, y, elevation.z);
                points.push (stations ? {point, station : at, angle : c, pitch : elevation.pitch} : point);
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
    const coords = [];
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
            for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
                const p = center.clone ().addScaledVector (x, u * rect.XDim.value / 2).addScaledVector (y, v * rect.YDim.value / 2);
                coords.push (p.toArray ());
            }
        }
    }
    return SectionMesh (api, model, coords, 4, true, true);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  以水平里程连接矩形实体或水平开口横断面，避免用三维弧长替代里程并丢失中间截面。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] item 水平分段实体或分段曲面
//        [IN] read 按引用读取实体
//Result: 由对应断点连接的三角网格，其他截面或带独立旋转的定位交给内核处理
function RouteSections (api, model, item, read, radiansPerUnit = 1)
{
    const closed = item.type === WebIFC.IFCSECTIONEDSOLIDHORIZONTAL;
    const sections = [];
    let tags = null;
    for (const [i, ref] of item.CrossSectionPositions.entries ()) {
        const frame = read (ref);
        if (frame?.type !== WebIFC.IFCAXIS2PLACEMENTLINEAR || frame.Axis || frame.RefDirection) return null;
        const position = read (frame.Location);
        const distName = position?.DistanceAlong?.name;
        if (position?.BasisCurve?.value !== item.Directrix.value || position.OffsetLongitudinal?.value ||
            (distName !== 'IFCLENGTHMEASURE' && distName !== 'IFCNONNEGATIVELENGTHMEASURE')) return null;
        const station = position.DistanceAlong.value;
        if (i && station <= sections[i - 1].station) return null;
        const x = position.OffsetLateral?.value ?? 0, y = position.OffsetVertical?.value ?? 0;
        const profile = read (item.CrossSections[i]);
        let points;
        if (closed) {
            const sampled = SampleProfile2D (profile, read, radiansPerUnit);
            if (!sampled || sampled.holes.length) return null;
            points = sampled.outer.map (p => [x + p.x, y + p.y]);
        } else {
            if (profile.type !== WebIFC.IFCOPENCROSSPROFILEDEF || profile.Slopes.some (s => s.value !== 0)) return null;
            const labels = profile.Tags?.map (t => t.value) ?? [];
            if (i && (labels.length !== tags.length || labels.some ((v, j) => v !== tags[j]))) return null;
            tags = labels;
            // 开口截面的起点位于左侧，各段宽度从左到右依次累加。
            const [left, height] = profile.OffsetPoint ? read (profile.OffsetPoint).Coordinates.map (v => v.value) : [0, 0];
            points = [[x + left, y + height]];
            for (const width of profile.Widths) points.push ([points.at (-1)[0] - width.value, y + height]);
        }
        if (i && points.length !== sections[0].points.length) return null;
        sections.push ({station, points});
    }
    if (sections.length < 2) return null;
    const stations = sections.map (s => s.station);
    const path = RoutePoints (read (item.Directrix), stations[0], stations.at (-1), read, stations, radiansPerUnit);
    if (!path) return null;
    const coords = [];
    const width = sections[0].points.length;
    const fixedVertical = item.FixedAxisVertical?.value === true || item.FixedAxisVertical === true;
    let index = 1;
    for (const {point, station, angle, pitch} of path) {
        // 省略 Axis 时截面向上方向默认取纵断面路线法向，声明 FixedAxisVertical 时保持竖直向上。
        const left = new Vector3 (-Math.sin (angle), Math.cos (angle), 0);
        const up = fixedVertical ? new Vector3 (0, 0, 1) :
            new Vector3 (-Math.cos (angle) * Math.sin (pitch), -Math.sin (angle) * Math.sin (pitch), Math.cos (pitch));
        while (index < sections.length - 1 && station > stations[index]) ++index;
        const a = sections[index - 1], b = sections[index];
        const t = (station - a.station) / (b.station - a.station);
        for (let j = 0; j < width; ++j) {
            const u = a.points[j], v = b.points[j];
            const lateral = u[0] + t * (v[0] - u[0]);
            const height = u[1] + t * (v[1] - u[1]);
            coords.push (point.clone ().addScaledVector (left, lateral).addScaledVector (up, height).toArray ());
        }
    }
    const capStart = closed ? sections[0].points.map (([u, v]) => new Vector2 (u, v)) : null;
    const capEnd = closed ? sections.at (-1).points.map (([u, v]) => new Vector2 (u, v)) : null;
    return SectionMesh (api, model, coords, width, closed, false, capStart, capEnd);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将沿线截面组成的网格写为 IFC 三角面集，并为封闭截面实体补齐两端耳切封口。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN/OUT] coords 按里程排列的横断点坐标，扭转时追加侧面中心点
//        [IN] width 每个截面的点数
//        [IN] closed 是否为封闭截面实体
//        [IN] twisted 是否存在绕轴线变化的横坡
//        [IN] capStart2D 首端封闭截面的二维顶点（可选，缺省按矩形处理）
//        [IN] capEnd2D 末端封闭截面的二维顶点（可选，缺省按矩形处理）
//Result: 供形状表示引用的三角面集
function SectionMesh (api, model, coords, width, closed, twisted = false, capStart2D = null, capEnd2D = null)
{
    const n = coords.length, faces = [];
    for (let first = width + 1; first <= n; first += width) {
        for (let j = 0; j < (closed ? width : width - 1); ++j) {
            const p = first + j, q = first + (j + 1) % width;
            const a = p - width, b = q - width;
            if (twisted) {
                // 横坡扭转时侧面四角不共面，固定对角线会让各面同时外鼓或内凹。
                const center = coords.push ([0, 1, 2].map (k =>
                    (coords[a - 1][k] + coords[b - 1][k] + coords[p - 1][k] + coords[q - 1][k]) / 4));
                faces.push ([a, b, center], [b, q, center], [q, p, center], [p, a, center]);
            } else {
                faces.push ([a, b, q], [a, q, p]);
            }
        }
    }
    if (closed) {
        if (capStart2D && capEnd2D) {
            for (const [a, b, c] of ShapeUtils.triangulateShape (capStart2D, [])) {
                faces.push ([1 + a, 1 + c, 1 + b]);
            }
            const endBase = n - width + 1;
            for (const [a, b, c] of ShapeUtils.triangulateShape (capEnd2D, [])) {
                faces.push ([endBase + a, endBase + b, endBase + c]);
            }
        } else {
            faces.push ([1, 3, 2], [1, 4, 3], [n - 3, n - 2, n - 1], [n - 3, n - 1, n]);
        }
    }
    const rows = coords.map (row => row.map (v => new WebIFC.IFC4X3.IfcLengthMeasure (v)));
    const vertices = api.CreateIfcEntity (model, WebIFC.IFCCARTESIANPOINTLIST3D, rows, null);
    const indices = faces.map (face => face.map (v => new WebIFC.IFC4X3.IfcPositiveInteger (v)));
    return api.CreateIfcEntity (model, WebIFC.IFCTRIANGULATEDFACESET, vertices, null, new WebIFC.IFC4X3.IfcBoolean (closed), indices, null);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为扫掠和水平分段实体展开纵坡路径，保留各实体独立的起止里程。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
//        [IN] radiansPerUnit 平面角单位到弧度换算系数
function ResolveGradientSweeps (api, model, read, radiansPerUnit = 1)
{
    const paths = new Set (IfcIds (api, model, WebIFC.IFCGRADIENTCURVE));
    if (!paths.size) return;
    // web-ifc 不生成派生参考扫掠体。仅替换形状中的对应项，继续由内核处理构件定位。
    const rolling = new Set (IfcIds (api, model, WebIFC.IFCDIRECTRIXDERIVEDREFERENCESWEPTAREASOLID));
    const sections = new Set ([...IfcIds (api, model, WebIFC.IFCSECTIONEDSOLIDHORIZONTAL), ...IfcIds (api, model, WebIFC.IFCSECTIONEDSURFACE)]);
    const converted = new Map ();
    if (rolling.size || sections.size) {
        for (const id of IfcIds (api, model, WebIFC.IFCSHAPEREPRESENTATION)) {
            const shape = api.GetLine (model, id);
            let changed = false;
            for (const [index, item] of shape.Items.entries ()) {
                if (!rolling.has (item.value) && !sections.has (item.value)) continue;
                if (!converted.has (item.value)) {
                    const solid = read (item);
                    const mesh = rolling.has (item.value) ? RollingRectangle (api, model, solid, read) :
                        (paths.has (solid.Directrix.value) && RouteSections (api, model, solid, read, radiansPerUnit));
                    if (!mesh) continue;
                    api.WriteLine (model, mesh);
                    converted.set (item.value, mesh.expressID);
                }
                shape.Items[index] = new WebIFC.Handle (converted.get (item.value));
                changed = true;
            }
            if (changed) api.WriteLine (model, shape);
        }
    }
    for (const type of [WebIFC.IFCFIXEDREFERENCESWEPTAREASOLID, WebIFC.IFCSECTIONEDSOLIDHORIZONTAL, WebIFC.IFCSECTIONEDSURFACE]) {
        for (const id of IfcIds (api, model, type)) {
            if (converted.has (id)) continue;
            const solid = api.GetLine (model, id);
            if (!paths.has (solid.Directrix.value)) continue;
            if ([solid.StartParam, solid.EndParam].some (v => v && v.name !== 'IFCLENGTHMEASURE' && v.name !== 'IFCNONNEGATIVELENGTHMEASURE')) continue;
            const points = RoutePoints (read (solid.Directrix), solid.StartParam?.value ?? 0, solid.EndParam?.value ?? Infinity, read, null, radiansPerUnit);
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
//Desc:  为多面体洞口读取模型允许的平面偏差，避免扣除洞口时合并相邻的薄壁。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//Result: 源文件单位下的平面偏差，缺少更精确的上下文时保持内核默认值
export function OpeningPlaneTolerance (api, model)
{
    const read = ref => ref?.value != null ? api.GetLine (model, ref.value) : null;
    let tolerance = 0.0001;
    for (const id of IfcIds (api, model, WebIFC.IFCOPENINGELEMENT)) {
        const opening = api.GetLine (model, id);
        if (!opening?.Representation) continue;
        for (const ref of read (opening.Representation)?.Representations ?? []) {
            const shape = read (ref);
            if (!shape?.Items?.some (item => api.GetLineType (model, item.value) === WebIFC.IFCFACETEDBREP)) continue;
            const context = read (shape.ContextOfItems);
            if (!context) continue;
            const precision = (context.ParentContext ? read (context.ParentContext) : context)?.Precision?.value;
            if (precision > 0) tolerance = Math.min (tolerance, precision);
        }
    }
    return tolerance;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  仅取项目实际使用的毫米单位，排除文件中其他换算关系附带的单位记录。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号，校正项目单位中误用空值的派生量纲
//Result: 项目的毫米单位，采用其他单位时返回 null
export function IfcMillimeterUnit (api, model)
{
    let millimeter = null;
    for (const ref of ProjectUnits (api, model)) {
        if (!ref?.value || api.GetLineType (model, ref.value) !== WebIFC.IFCSIUNIT) continue;
        const unit = api.GetLine (model, ref.value);
        if (unit?.UnitType === null) {
            // 内核会略过派生量纲的 *，却保留 $，导致后面三列错位。按原字段恢复后
            // 用实体接口写回，让网格内核和查看器读取相同的单位及前缀。
            const fields = api.GetRawLineData (model, ref.value)?.arguments;
            if (!fields || fields.length !== 4 || fields[0] !== null) continue;
            [, unit.UnitType, unit.Prefix, unit.Name] = fields;
            api.WriteLine (model, unit);
        }
        if (unit?.UnitType?.value === 'LENGTHUNIT' && unit.Prefix?.value === 'MILLI') millimeter ??= unit;
    }
    return millimeter;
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
        const args = api.GetRawLineData (model, id)?.arguments;
        if (!args) continue;
        const [, first, second] = args;
        if (raw (second)?.type !== WebIFC.IFCPOLYGONALBOUNDEDHALFSPACE) continue;
        const solid = raw (first);
        if (solid?.type !== WebIFC.IFCEXTRUDEDAREASOLID) continue;
        const profile = raw (solid.arguments?.[0]);
        if (profile?.type !== WebIFC.IFCARBITRARYCLOSEDPROFILEDEF) continue;
        // 旧模型的星号占位可能从参数中省去，外轮廓始终位于截面定义末尾。
        const curve = raw (profile.arguments?.at (-1));
        if (curve?.type !== WebIFC.IFCCOMPOSITECURVE) continue;
        for (const segment of curve.arguments?.[0] ?? []) {
            const arc = raw (raw (segment)?.arguments?.at (-1));
            if (arc?.type === WebIFC.IFCTRIMMEDCURVE && raw (arc.arguments?.[0])?.type === WebIFC.IFCCIRCLE) return true;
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
//Desc:  在每个非空节点区间采样有理或普通 B 样条。
//Params: [IN] curve 带节点和控制点的样条
//        [IN] read 按引用读取实体
//Result: 包含两端点的空间坐标序列，节点不完整时返回空数组
function SplinePoints (curve, read)
{
    const degree = curve.Degree.value;
    const poles = curve.ControlPointsList.map ((ref, i) => {
        const [x, y, z] = read (ref).Coordinates;
        return new Vector4 (Number (x.value), Number (y.value), Number (z?.value ?? 0), curve.WeightsData?.[i]?.value ?? 1);
    });
    const counts = curve.KnotMultiplicities.map (n => n.value);
    if (degree < 1 || degree >= poles.length || counts.length !== curve.Knots.length ||
        counts.some (n => !Number.isInteger (n) || n < 1) || counts.reduce ((a, b) => a + b, 0) !== poles.length + degree + 1) {
        return [];
    }
    const knots = curve.Knots.flatMap ((k, i) => Array (counts[i]).fill (Number (k.value)));
    const points = [];
    const steps = degree === 1 ? 1 : 16;
    for (let i = degree; i < poles.length; ++i) {
        const lo = knots[i], hi = knots[i + 1];
        if (hi <= lo) continue;
        for (let j = 0; j < steps; ++j) {
            const p = calcBSplinePoint (degree, knots, poles, lo + (hi - lo) * j / steps);
            points.push (new Vector3 (p.x, p.y, p.z).divideScalar (p.w));
        }
    }
    const end = calcBSplinePoint (degree, knots, poles, knots[poles.length]);
    points.push (new Vector3 (end.x, end.y, end.z).divideScalar (end.w));
    return points;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  沿面环的遍历方向截取扫掠曲面的空间边线。
//Params: [IN] oriented 有向拓扑边
//        [IN] read 按引用读取实体
//Result: 边线采样点及圆弧的旋转参数，不支持的曲线返回 null
function SweepEdge (oriented, read)
{
    const edge = read (oriented.EdgeElement);
    const vertex = ref => new Vector3 (...read (read (ref).VertexGeometry).Coordinates.map (c => c.value));
    const [from, to] = oriented.Orientation.value ? [vertex (edge.EdgeStart), vertex (edge.EdgeEnd)] :
        [vertex (edge.EdgeEnd), vertex (edge.EdgeStart)];
    let forward = oriented.Orientation.value === edge.SameSense.value;
    let curve = read (edge.EdgeGeometry);
    if (curve.type === WebIFC.IFCTRIMMEDCURVE) {
        if (!curve.SenseAgreement.value) forward = !forward;
        curve = read (curve.BasisCurve);
    }
    if (curve.type === WebIFC.IFCLINE) return {points: [from, to], line: true};
    if (curve.type === WebIFC.IFCCIRCLE) {
        const frame = EllipseFrame (curve, read);
        if (!frame) return null;
        const [start, end] = [from, to].map (point => {
            const offset = point.clone ().sub (frame.center);
            return Math.atan2 (offset.dot (frame.y), offset.dot (frame.x));
        });
        let angle = end - start;
        if (forward && angle <= 0) angle += 2 * Math.PI;
        if (!forward && angle >= 0) angle -= 2 * Math.PI;
        const points = ArcPoints (frame, start, start + angle);
        points[0] = from;
        points[points.length - 1] = to;
        return {points, center: frame.center, normal: frame.x.cross (frame.y), angle};
    }
    if (curve.type !== WebIFC.IFCRATIONALBSPLINECURVEWITHKNOTS && curve.type !== WebIFC.IFCBSPLINECURVEWITHKNOTS) return null;
    const points = SplinePoints (curve, read);
    if (!points.length) return null;
    if (!forward) points.reverse ();
    // 多条边可共用一条样条，仅保留两拓扑顶点之间的采样点。
    const nearest = p => points.reduce ((best, q, i) => q.distanceToSquared (p) < points[best].distanceToSquared (p) ? i : best, 0);
    const first = nearest (from), last = nearest (to);
    if (first > last) return null;
    return {points: [from, ...points.slice (first + 1, last), to], spline: true};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将两条方向一致的离散截线按参数顺序连接成三角带。
//Params: [IN] a 按面环方向取点的第一条截线
//        [IN] b 逆面环方向取点的对侧截线
//        [IN] distance 相邻点在扫掠方向上的间距
//Result: 两条边界间的有向三角形
function SweepStrip (a, b, distance)
{
    const parameters = points => {
        const lengths = [0];
        for (let i = 1; i < points.length; ++i) {
            lengths.push (lengths[i - 1] + distance (points[i - 1], points[i]));
        }
        return lengths.map (v => v / lengths[lengths.length - 1]);
    };
    const u = parameters (a), v = parameters (b);
    const triangles = [];
    let i = 0, j = 0;
    while (i + 1 < a.length || j + 1 < b.length) {
        if (j + 1 === b.length || u[i + 1] <= v[j + 1]) {
            triangles.push ([a[i], a[i + 1], b[j]]);
            ++i;
        } else {
            triangles.push ([a[i], b[j + 1], b[j]]);
            ++j;
        }
    }
    return triangles;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  依据空间边环生成有限的直纹面或圆弧旋转面。
//Params: [IN] surface 拉伸面、圆柱面或旋转面的基面定义
//        [IN] edges 沿面环排列的边线
//        [IN] read 按引用读取实体
//Result: 面环内的三角形，无法确定母线时返回空数组并保留原面
function SweepTriangles (surface, edges, read)
{
    if (edges.length < 4 || edges.some (edge => !edge)) return [];
    let distance = (a, b) => a.distanceTo (b);
    if (surface.type === WebIFC.IFCSURFACEOFREVOLUTION) {
        const placement = read (surface.AxisPosition);
        const axis = placement.Axis ? new Vector3 (...read (placement.Axis).DirectionRatios.map (v => v.value)).normalize () :
            new Vector3 (0, 0, 1);
        const profile = read (surface.SweptCurve);
        if (!profile.Curve && !profile.OuterCurve) return [];
        let curve = read (profile.Curve || profile.OuterCurve);
        if (curve.type === WebIFC.IFCTRIMMEDCURVE) curve = read (curve.BasisCurve);
        if (curve.type === WebIFC.IFCCIRCLE && edges.length === 4 && edges.every (e => e.normal)) {
            // 弯管的两条导弧与转轴同轴，截面圆弧随导弧一起转动。
            const guideIndex = edges.findIndex (e => Math.abs (e.normal.dot (axis)) > 1 - 1e-8);
            if (guideIndex < 0) return [];
            const guide = edges[guideIndex];
            const section = edges[(guideIndex + 3) % 4];
            const triangles = [];
            let row = section.points;
            for (let i = 1; i < guide.points.length; ++i) {
                const angle = guide.angle * i / (guide.points.length - 1);
                const next = section.points.map (p => p.clone ().sub (guide.center).applyAxisAngle (guide.normal, angle).add (guide.center));
                triangles.push (...SweepStrip (row, next, distance));
                row = next;
            }
            return triangles;
        }
        if (curve.type !== WebIFC.IFCLINE && !(curve.Degree?.value === 1 && curve.ControlPointsList.length === 2)) return [];
        const center = new Vector3 (...read (placement.Location).Coordinates.map (c => c.value));
        const radial = p => p.clone ().sub (center).cross (axis);
        distance = (a, b) => radial (a).angleTo (radial (b));
    } else {
        // 圆柱的斜切口由样条限定，按整圈等高拉伸会越过切口。普通圆柱仍交给内核。
        if (surface.type === WebIFC.IFCCYLINDRICALSURFACE && !edges.some (edge => edge.spline)) return [];
        const side = edges.find (edge => edge.line);
        if (!side) return [];
        const axis = side.points[1].clone ().sub (side.points[0]).normalize ();
        // 拉伸长度由两侧的实际裁剪顶点决定。阶梯边沿拉伸方向的变化不计入截线长度。
        distance = (a, b) => a.clone ().sub (b).cross (axis).length ();
    }
    // 选取相距最远的两条直母线作为条带两端，其余直边属于截线上的台阶。
    let start, end, span = 0;
    for (let i = 0; i < edges.length; ++i) {
        if (!edges[i].line) continue;
        for (let j = i + 1; j < edges.length; ++j) {
            if (!edges[j].line) continue;
            const d = distance (edges[i].points[0], edges[j].points[0]);
            if (d > span) {
                span = d;
                start = i;
                end = j;
            }
        }
    }
    if (!span) return [];
    const chain = parts => parts.flatMap ((edge, i) => edge.points.slice (i ? 1 : 0));
    const a = chain (edges.slice (start + 1, end));
    const b = chain (edges.slice (end + 1).concat (edges.slice (0, start))).reverse ();
    return a.length && b.length ? SweepStrip (a, b, distance) : [];
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在原壳内替换内核漏绘或忽略裁剪的扫掠面，保留构件变换和布尔关系。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前内存模型编号
//        [IN] read 按引用读取实体
function ResolveSweptFaces (api, model, read)
{
    if (api.GetModelSchema (model) === 'IFC2X3') return;
    const surfaces = new Set ([...IfcIds (api, model, WebIFC.IFCSURFACEOFLINEAREXTRUSION),
        ...IfcIds (api, model, WebIFC.IFCSURFACEOFREVOLUTION)]);
    if (IfcIds (api, model, WebIFC.IFCBSPLINECURVEWITHKNOTS, true).length) {
        for (const id of IfcIds (api, model, WebIFC.IFCCYLINDRICALSURFACE)) surfaces.add (id);
    }
    if (!surfaces.size) return;
    const create = (type, ...args) => api.CreateIfcEntity (model, type, ...args);
    for (const id of IfcIds (api, model, WebIFC.IFCCLOSEDSHELL)) {
        const shell = api.GetLine (model, id);
        const faces = [];
        for (const ref of shell.CfsFaces) {
            if (api.GetLineType (model, ref.value) !== WebIFC.IFCADVANCEDFACE) {
                faces.push (ref);
                continue;
            }
            const face = read (ref);
            if (!surfaces.has (face.FaceSurface?.value) || face.Bounds.length !== 1) {
                faces.push (ref);
                continue;
            }
            const bound = read (face.Bounds[0]);
            const loop = read (bound.Bound);
            const edges = loop.EdgeList?.map (edge => SweepEdge (read (edge), read)) ?? [];
            const triangles = SweepTriangles (read (face.FaceSurface), edges, read);
            if (!triangles.length) {
                faces.push (ref);
                continue;
            }
            const vertices = new Map ();
            for (const triangle of triangles) {
                if (!bound.Orientation.value) triangle.reverse ();
                const points = triangle.map (p => {
                    if (!vertices.has (p)) {
                        const point = create (WebIFC.IFCCARTESIANPOINT, p.toArray ().map (v => new WebIFC.IFC4X3.IfcLengthMeasure (v)));
                        api.WriteLine (model, point);
                        vertices.set (p, new WebIFC.Handle (point.expressID));
                    }
                    return vertices.get (p);
                });
                const polygon = create (WebIFC.IFCPOLYLOOP, points);
                const outer = create (WebIFC.IFCFACEOUTERBOUND, polygon, new WebIFC.IFC4X3.IfcBoolean (true));
                faces.push (create (WebIFC.IFCFACE, [outer]));
            }
        }
        if (faces.length !== shell.CfsFaces.length) {
            shell.CfsFaces = faces;
            api.WriteLine (model, shell);
        }
    }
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
        const points = SplinePoints (curve, read);
        if (points.length > 3) {
            points[points.length - 1] = points[0];
            edge.EdgeGeometry = Polyline (api, model, points);
            api.WriteLine (model, edge);
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  展开直翼缘型钢的内圆角，避免内核将其省略、切成斜面或放在外缘。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] profile 拉伸体引用的基本截面
//        [IN] read 按引用读取实体
//Result: 带原截面定位的闭合轮廓，斜翼缘或另有外缘半径时仍由内核处理
function FilletProfile (api, model, profile, read)
{
    const r = profile.FilletRadius?.value;
    if (!(r > 0) || profile.WebSlope?.value || profile.FlangeSlope?.value || profile.LegSlope?.value ||
        profile.EdgeRadius?.value || profile.FlangeEdgeRadius?.value || profile.WebEdgeRadius?.value) return null;
    let corners;
    if (profile.type === WebIFC.IFCLSHAPEPROFILEDEF) {
        const h = profile.Depth.value / 2, w = (profile.Width?.value ?? profile.Depth.value) / 2;
        const t = profile.Thickness.value;
        if (t + r > 2 * Math.min (w, h)) return null;
        corners = [[-w, -h], [w, -h], [w, t - h], [t - w, t - h], [t - w, h], [-w, h]];
    } else if (profile.type === WebIFC.IFCISHAPEPROFILEDEF || profile.type === WebIFC.IFCTSHAPEPROFILEDEF) {
        const tee = profile.type === WebIFC.IFCTSHAPEPROFILEDEF;
        const h = (tee ? profile.Depth : profile.OverallDepth).value / 2;
        const w = (tee ? profile.FlangeWidth : profile.OverallWidth).value / 2;
        const b = profile.WebThickness.value / 2, y = h - profile.FlangeThickness.value;
        if (r > w - b || r > (tee ? h + y : y)) return null;
        corners = [[w, y], [w, h], [-w, h], [-w, y], [-b, y]];
        if (tee) corners.push ([-b, -h], [b, -h]);
        else corners.push ([-b, -y], [-w, -y], [-w, -h], [w, -h], [w, -y], [b, -y]);
        corners.push ([b, y]);
    } else {
        return null;
    }
    const position = profile.Position && read (profile.Position);
    const [ox, oy] = position ? read (position.Location).Coordinates.map (v => v.value) : [0, 0];
    const [dx, dy] = position?.RefDirection ? read (position.RefDirection).DirectionRatios.map (v => v.value ?? v) : [1, 0];
    const angle = Math.atan2 (dy, dx);
    const points = [];
    for (const [i, [x, y]] of corners.entries ()) {
        // 轮廓逆时针排列，只有向右转的凹角需要补圆弧。相切点距原角点一个半径。
        const [px, py] = corners.at (i - 1), [nx, ny] = corners[(i + 1) % corners.length];
        if ((x - px) * (ny - y) >= (y - py) * (nx - x)) {
            points.push ([x, y]);
            continue;
        }
        const u = Math.sign (px - x), v = Math.sign (py - y);
        const s = Math.sign (nx - x), t = Math.sign (ny - y);
        for (let j = 0; j <= 32; ++j) {
            const a = j * Math.PI / 64;
            const from = r * (1 - Math.sin (a)), to = r * (1 - Math.cos (a));
            points.push ([x + u * from + s * to, y + v * from + t * to]);
        }
    }
    const coords = points.map (([x, y]) => api.CreateIfcEntity (model, WebIFC.IFCCARTESIANPOINT,
        [ox + x * Math.cos (angle) - y * Math.sin (angle), oy + x * Math.sin (angle) + y * Math.cos (angle)]
            .map (v => new WebIFC.IFC4X3.IfcLengthMeasure (v))));
    coords.push (coords[0]);
    const curve = api.CreateIfcEntity (model, WebIFC.IFCPOLYLINE, coords);
    return api.CreateIfcEntity (model, WebIFC.IFCARBITRARYCLOSEDPROFILEDEF, profile.ProfileType, profile.ProfileName, curve);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  仅替换有圆角的基本截面，保留派生截面的镜像及拉伸体自身的空间变换。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
function ResolveFillets (api, model, read)
{
    const profiles = new Map ();
    for (const type of [WebIFC.IFCTSHAPEPROFILEDEF, WebIFC.IFCISHAPEPROFILEDEF, WebIFC.IFCLSHAPEPROFILEDEF]) {
        for (const id of IfcIds (api, model, type)) {
            const profile = FilletProfile (api, model, api.GetLine (model, id), read);
            if (profile) profiles.set (id, profile);
        }
    }
    if (!profiles.size) return;
    for (const [type, key] of [[WebIFC.IFCDERIVEDPROFILEDEF, 'ParentProfile'], [WebIFC.IFCEXTRUDEDAREASOLID, 'SweptArea']]) {
        for (const id of IfcIds (api, model, type)) {
            const item = api.GetLine (model, id);
            const profile = profiles.get (item[key]?.value);
            if (!profile) continue;
            if (profile.expressID === -1) api.WriteLine (model, profile);
            item[key] = new WebIFC.Handle (profile.expressID);
            if (item.Depth) item.Depth.value = Number (item.Depth.value);
            api.WriteLine (model, item);
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为连续钢筋的全长参数路径生成共用接点，避免内核沿弧段间的细小缝隙扫出折返面。
//Params: [IN] solid 圆盘扫掠体
//        [IN] path 直线和圆弧组成的复合路径
//        [IN] read 按引用读取实体
//        [IN] radians 项目每个角度单位对应的弧度
//Result: 合并接点后的路径，未覆盖全长或不适合合并时返回 null
function ContinuousBarPoints (solid, path, read, radians)
{
    if (path.type !== WebIFC.IFCCOMPOSITECURVE || solid.StartParam?.value !== 0 || !solid.EndParam) return null;
    const points = [];
    let extent = 0, hasArc = false, hasGap = false;
    for (const ref of path.Segments) {
        const segment = read (ref), trim = read (segment.ParentCurve);
        // Transition 描述与下一段的连接，开放曲线的末段可标为不连续。
        if (ref !== path.Segments.at (-1) && segment.Transition.value === 'DISCONTINUOUS') return null;
        if (trim.type !== WebIFC.IFCTRIMMEDCURVE ||
            trim.Trim1[0].type === WebIFC.REF || trim.Trim2[0].type === WebIFC.REF) return null;
        const a = trim.Trim1[0].value, b = trim.Trim2[0].value;
        if (b <= a || !trim.SenseAgreement || !segment.SameSense) return null;
        const curve = read (trim.BasisCurve);
        let part;
        if (curve.type === WebIFC.IFCLINE) {
            const start = new Vector3 (...read (curve.Pnt).Coordinates.map (v => v.value));
            const vector = read (curve.Dir);
            const axis = new Vector3 (...read (vector.Orientation).DirectionRatios.map (v => v.value ?? v)).normalize ();
            part = [a, b].map (t => start.clone ().addScaledVector (axis, t * vector.Magnitude.value));
        } else if (curve.type === WebIFC.IFCCIRCLE) {
            const frame = EllipseFrame (curve, read);
            if (!frame) return null;
            hasArc = true;
            part = ArcPoints (frame, a * radians, b * radians);
        } else {
            return null;
        }
        extent += b - a;
        if (points.length) {
            // 只合并接缝位于同一圆盘内的连续段。接点取两侧中点，不改变首尾裁剪位置。
            const last = points.at (-1);
            const gap = last.distanceTo (part[0]);
            if (gap >= solid.Radius.value) return null;
            hasGap ||= gap > 0;
            last.lerp (part.shift (), 0.5);
        }
        points.push (...part);
    }
    return hasArc && hasGap && Math.abs (extent - solid.EndParam.value) < 1e-8 ? points : null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 web-ifc 未实现的多边形圆盘扫掠体展开为等价的 IfcSweptDiskSolid。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
function ResolvePolygonalSweptDisks (api, model, read)
{
    const ids = IfcIds (api, model, WebIFC.IFCSWEPTDISKSOLIDPOLYGONAL);
    if (!ids.length) return;
    const replacements = new Map ();
    for (const id of ids) {
        const solid = api.GetLine (model, id);
        if (!solid.Directrix || !solid.Radius) continue;
        let directrix = solid.Directrix;
        const fillet = Number (solid.FilletRadius?.value ?? 0);
        const path = read (solid.Directrix);
        if (fillet > 0 && path?.type === WebIFC.IFCPOLYLINE && path.Points?.length >= 3) {
            const raw = path.Points.map (ref => new Vector3 (...read (ref).Coordinates.map (c => Number (c.value))));
            const rounded = [raw[0]];
            for (let i = 1; i < raw.length - 1; ++i) {
                const prev = raw[i - 1], curr = raw[i], next = raw[i + 1];
                const d1 = prev.clone ().sub (curr), d2 = next.clone ().sub (curr);
                const l1 = d1.length (), l2 = d2.length ();
                if (l1 <= 1e-9 || l2 <= 1e-9) continue;
                d1.divideScalar (l1);
                d2.divideScalar (l2);
                const cos = Math.max (-1, Math.min (1, d1.dot (d2)));
                const halfAngle = Math.acos (cos) / 2;
                if (halfAngle <= 1e-4 || halfAngle >= Math.PI / 2 - 1e-4) {
                    rounded.push (curr);
                    continue;
                }
                const tanDist = Math.min (fillet / Math.tan (halfAngle), l1 * 0.49, l2 * 0.49);
                const r = tanDist * Math.tan (halfAngle);
                const t1 = curr.clone ().addScaledVector (d1, tanDist);
                const t2 = curr.clone ().addScaledVector (d2, tanDist);
                const bisector = d1.clone ().add (d2).normalize ();
                const center = curr.clone ().addScaledVector (bisector, r / Math.sin (halfAngle));
                const u = t1.clone ().sub (center), v = t2.clone ().sub (center);
                const sweep = Math.acos (Math.max (-1, Math.min (1, u.dot (v) / (r * r))));
                const normal = u.clone ().cross (v).normalize ();
                const ortho = normal.cross (u).normalize ().multiplyScalar (r);
                const steps = Math.max (4, Math.ceil (sweep * 16 / Math.PI));
                for (let s = 0; s <= steps; ++s) {
                    const a = sweep * s / steps;
                    rounded.push (center.clone ().addScaledVector (u, Math.cos (a)).addScaledVector (ortho, Math.sin (a)));
                }
            }
            rounded.push (raw.at (-1));
            directrix = Polyline (api, model, rounded);
        }
        const num = (v, Ctor) => v != null ? new Ctor (Number (v.value)) : null;
        const disk = api.CreateIfcEntity (
            model,
            WebIFC.IFCSWEPTDISKSOLID,
            directrix,
            num (solid.Radius, WebIFC.IFC4X3.IfcPositiveLengthMeasure),
            num (solid.InnerRadius, WebIFC.IFC4X3.IfcPositiveLengthMeasure),
            num (solid.StartParam, WebIFC.IFC4X3.IfcParameterValue),
            num (solid.EndParam, WebIFC.IFC4X3.IfcParameterValue)
        );
        api.WriteLine (model, disk);
        replacements.set (id, new WebIFC.Handle (disk.expressID));
    }
    if (!replacements.size) return;
    for (const repId of IfcIds (api, model, WebIFC.IFCSHAPEREPRESENTATION)) {
        const rep = api.GetLine (model, repId);
        let changed = false;
        rep.Items = rep.Items.map (ref => {
            const next = replacements.get (ref.value);
            if (!next) return ref;
            changed = true;
            return next;
        });
        if (changed) api.WriteLine (model, rep);
    }
    for (const boolId of IfcIds (api, model, WebIFC.IFCBOOLEANRESULT, true)) {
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
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将无界半空间裁剪平面原点投影到同一无限平面上距坐标原点最近处。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 当前模型编号
//        [IN] read 按引用读取实体
//Note:  web-ifc 以平面原点为中心构造有限裁剪盒，原点沿平面偏移数亿单位时会漏切或数值失真。
function NormalizeHalfSpacePlanes (api, model, read)
{
    for (const id of IfcIds (api, model, WebIFC.IFCHALFSPACESOLID)) {
        const halfSpace = api.GetLine (model, id);
        const surface = halfSpace.BaseSurface && read (halfSpace.BaseSurface);
        if (surface?.type !== WebIFC.IFCPLANE || !surface.Position) continue;
        const pos = read (surface.Position);
        if (pos?.type !== WebIFC.IFCAXIS2PLACEMENT3D || !pos.Location) continue;
        const p = new Vector3 (...read (pos.Location).Coordinates.map (c => Number (c.value)));
        const z = pos.Axis ? new Vector3 (...read (pos.Axis).DirectionRatios.map (c => Number (c.value ?? c))).normalize ()
            : new Vector3 (0, 0, 1);
        const d = p.dot (z);
        const projected = z.clone ().multiplyScalar (d);
        if (p.distanceTo (projected) <= 1e4) continue;
        const loc = api.CreateIfcEntity (model, WebIFC.IFCCARTESIANPOINT,
            projected.toArray ().map (v => new WebIFC.IFC4X3.IfcLengthMeasure (v)));
        const axis = api.CreateIfcEntity (model, WebIFC.IFCAXIS2PLACEMENT3D, loc, pos.Axis ?? null, pos.RefDirection ?? null);
        const plane = api.CreateIfcEntity (model, WebIFC.IFCPLANE, axis);
        api.WriteLine (model, plane);
        halfSpace.BaseSurface = new WebIFC.Handle (plane.expressID);
        api.WriteLine (model, halfSpace);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  展开内核不能正确推导的可选值和定位，供后续布尔及扫掠运算使用。
//Params: [IN] api web-ifc 接口
//        [IN/OUT] model 已打开、尚未生成几何的 IFC 模型编号
export function PrepareIfcGeometry (api, model)
{
    const read = ref => ref?.value != null ? api.GetLine (model, ref.value) : null;
    const radiansPerUnit = RadiansPerUnit (api, model, read);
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
            const fullBar = bars.has (id) && path?.type === WebIFC.IFCPOLYLINE && path.Points.length > 2 &&
                solid.StartParam?.value === 0 && solid.EndParam?.value === 1;
            const points = bars.has (id) && path?.type === WebIFC.IFCCOMPOSITECURVE ?
                ContinuousBarPoints (solid, path, read, radiansPerUnit) : null;
            if (points || fullBar || IsFullCompositeSweep (solid, read)) {
                if (points) solid.Directrix = Polyline (api, model, points);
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
    ResolveDefectiveProfiles (api, model, read);
    ResolveReversedCompositeProfiles (api, model, read, radiansPerUnit);
    ResolveIndexedPolyCurveArcs (api, model, read);
    ResolveTaperedSolids (api, model, read, radiansPerUnit);
    ResolveSurfaceCurveSweeps (api, model, read, radiansPerUnit);
    ResolveFillets (api, model, read);
    ResolvePolygonalSweptDisks (api, model, read);
    NormalizeHalfSpacePlanes (api, model, read);
    ResolveSweptFaces (api, model, read);
    ResolveConicTrims (api, model, read);
    ResolveEllipseEdges (api, model, read);
    ResolveGradientSweeps (api, model, read, radiansPerUnit);
    ResolveClosedSplineEdges (api, model, read);
    ResolvePlacements (api, model, read);
}
