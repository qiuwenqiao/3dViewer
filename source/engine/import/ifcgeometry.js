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
//Desc:  读取项目平面角单位，供椭圆参数角从弧度换算回文件单位。
//Params: [IN] api web-ifc 接口
//        [IN] model 当前模型编号
//        [IN] read 按引用读取实体
//Result: 每单位对应的弧度数
function RadiansPerUnit (api, model, read)
{
    const [id] = IfcIds (api, model, WebIFC.IFCPROJECT);
    const units = id && api.GetLine (model, id).UnitsInContext;
    if (units) {
        for (const ref of read (units).Units) {
            const unit = read (ref);
            if (unit.UnitType?.value === 'PLANEANGLEUNIT' && unit.ConversionFactor) {
                return read (unit.ConversionFactor).ValueComponent.value;
            }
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
        for (const id of IfcIds (api, model, WebIFC.IFCSWEPTDISKSOLID)) {
            const solid = api.GetLine (model, id);
            if (IsFullCompositeSweep (solid, read)) {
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
    ResolveClosedSplineEdges (api, model, read);
    ResolvePlacements (api, model, read);
}
