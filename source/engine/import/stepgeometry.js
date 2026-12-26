//////////////////////////////////////////////////////////////////////////
//Desc:  将 OCCT 网页接口无法直接传递的 STEP 几何表示整理为等价的内存输入。
import { Vector3 } from 'three';

const SolidRepresentations = new Set (['ADVANCED_BREP_SHAPE_REPRESENTATION', 'FACETED_BREP_SHAPE_REPRESENTATION']);
const GeometryTypes = new Set ([
    ...SolidRepresentations, 'MANIFOLD_SURFACE_SHAPE_REPRESENTATION', 'SHAPE_REPRESENTATION',
    'MECHANICAL_DESIGN_AND_DRAUGHTING_RELATIONSHIP', 'COMPLEX_TRIANGULATED_FACE',
    'FACE_SURFACE', 'POLY_LOOP', 'PLANE', 'ADVANCED_FACE', 'FACE_OUTER_BOUND', 'FACE_BOUND',
    'EDGE_LOOP', 'ORIENTED_EDGE', 'EDGE_CURVE', 'VERTEX_POINT', 'CONICAL_SURFACE', 'AXIS2_PLACEMENT_3D',
    'CARTESIAN_POINT', 'DIRECTION', 'LINE', 'SURFACE_CURVE', 'SEAM_CURVE', 'PCURVE',
    'B_SPLINE_CURVE_WITH_KNOTS', 'B_SPLINE_SURFACE_WITH_KNOTS', 'UNCERTAINTY_MEASURE_WITH_UNIT'
]);

//////////////////////////////////////////////////////////////////////////
//Desc:  把各条三角带按自身长度展开，保留局部顶点编号、法向和几何关联。
//Params: [IN] value 复杂三角面实体内容
//Result: 普通三角面内容，含扇形或索引不完整时保留原记录
//Note:  OCCT 按首条带的长度读取后续带，会截掉较长带末端的三角形。
function ExpandStrips (value)
{
    const strips = /,\s*\(\s*(\([\d,\s]+\)(?:\s*,\s*\([\d,\s]+\))*)\s*\)\s*,\s*\(\s*\)\s*\)$/.exec (value);
    if (!strips) return value;
    const triangles = [];
    for (const match of strips[1].matchAll (/\(([^)]+)\)/g)) {
        const indices = match[1].split (',').map (Number);
        if (indices.length < 3 || indices.some (i => !Number.isSafeInteger (i) || i < 1)) return value;
        for (let i = 2; i < indices.length; ++i) {
            const a = indices[i - 2], b = indices[i - 1], c = indices[i];
            // 重复顶点仅用于转接条带，不产生有效面积，奇偶次序仍按原位置计算。
            if (a === b || b === c || a === c) continue;
            triangles.push (i % 2 ? `(${b},${a},${c})` : `(${a},${b},${c})`);
        }
    }
    if (!triangles.length) return value;
    return value.slice ('COMPLEX_'.length, strips.index) + ',(' + triangles.join (',') + '))';
}

//////////////////////////////////////////////////////////////////////////
//Desc:  取得三维点或方向的原始坐标。
//Params: [IN] entity 点或方向记录
//Result: 有限三维坐标，缺失或维度不符时返回 null
function Coordinates (entity)
{
    const values = entity?.value.match (/\(([^()]+)\)\s*\)$/)?.[1].split (',').map (Number);
    return values?.length === 3 && values.every (Number.isFinite) ? new Vector3 (...values) : null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按外环的实际方向为不在所引平面上的多边形建立独立支承面。
//Params: [IN] face 平面多边形面
//        [IN] get 按引用读取实体
//        [IN] add 向内存副本追加几何记录并返回新编号
//Result: 修正后的面记录；原平面有效或无法确定平面时保持原面
function RepairFacet (face, get, add)
{
    const plane = get (face.refs.at (-1));
    const bound = get (face.refs[0]);
    const loop = get (bound?.refs[0]);
    if (plane?.type !== 'PLANE' || bound?.type !== 'FACE_OUTER_BOUND' || loop?.type !== 'POLY_LOOP') return face.value;
    const placement = get (plane.refs[0]);
    const origin = Coordinates (get (placement?.refs[0]));
    const axis = Coordinates (get (placement?.refs[1]))?.normalize ();
    const points = loop.refs.map (ref => Coordinates (get (ref)));
    if (!origin || !axis || points.length < 3 || points.some (p => !p)) return face.value;
    const onPlane = (o, n) => points.every (p => Math.abs (p.clone ().sub (o).dot (n)) <= 1e-7);
    if (onPlane (origin, axis)) return face.value;

    // 有些分面体的所有面共用同一个占位平面。用有向面积确定外环法向，不能修改共享平面。
    const normal = new Vector3 ();
    const edges = points.slice (1).map (p => p.clone ().sub (points[0]));
    for (let i = 1; i < edges.length; ++i) normal.add (new Vector3 ().crossVectors (edges[i - 1], edges[i]));
    if (!normal.lengthSq () || !edges[0].lengthSq () || !onPlane (points[0], normal.normalize ())) return face.value;
    if (/\.F\.\s*\)$/i.test (bound.value) !== /\.F\.\s*\)$/i.test (face.value)) normal.negate ();
    const z = add (DirectionRecord (normal));
    const x = add (DirectionRecord (edges[0].normalize ()));
    const frame = add (`AXIS2_PLACEMENT_3D('',${loop.refs[0]},${z},${x})`);
    const support = add (`PLANE('',${frame})`);
    return face.value.replace (/#\d+(?=\s*,\s*\.[TF]\.\s*\)$)/i, support);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 STEP 实数格式写出新坐标轴。
//Params: [IN] vector 三维方向
//Result: 不含编号和分号的方向记录
function DirectionRecord (vector)
{
    const values = vector.toArray ().map (v => v.toExponential (16).toUpperCase ());
    return `DIRECTION('',(${values.join (',')}))`;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将圆锥角度零点对齐到与参考方向相反的实际接缝，避免周期裁剪丢失半圈网格。
//Params: [IN] face 含直线接缝的锥面
//        [IN] get 按引用读取实体
//        [IN] add 向内存副本追加几何记录并返回新编号
//Result: 使用独立锥面的面记录，无反向接缝时返回原记录
//Note:  只处理由三维曲线定义的边界，不能改变已有参数曲线的坐标系。
function AlignCone (face, get, add)
{
    const cone = get (face.refs.at (-1));
    if (cone?.type !== 'CONICAL_SURFACE' || face.refs.length !== 2) return face.value;
    const loop = get (get (face.refs[0])?.refs[0]);
    if (loop?.type !== 'EDGE_LOOP') return face.value;
    const edges = loop.refs.map (ref => get (get (ref)?.refs[0]));
    const seen = new Set ();
    let seam = null;
    for (const edge of edges) {
        if (edge?.type !== 'EDGE_CURVE') return face.value;
        const curve = get (edge.refs[2]);
        if (curve?.type === 'SURFACE_CURVE' || curve?.type === 'SEAM_CURVE' || curve?.type === 'PCURVE') return face.value;
        if (seen.has (edge) && curve?.type === 'LINE') seam = edge;
        seen.add (edge);
    }
    if (!seam) return face.value;
    const frame = get (cone.refs[0]);
    const origin = Coordinates (get (frame?.refs[0]));
    const z = Coordinates (get (frame?.refs[1]))?.normalize ();
    const x = Coordinates (get (frame?.refs[2]))?.normalize ();
    const point = Coordinates (get (get (seam.refs[0])?.refs[0]));
    if (!origin || !z || !x || !point) return face.value;
    const radial = point.sub (origin);
    radial.addScaledVector (z, -radial.dot (z)).normalize ();
    if (radial.dot (x) > -1 + 1e-10) return face.value;
    const direction = add (DirectionRecord (x.negate ()));
    const placement = add (`AXIS2_PLACEMENT_3D('',${frame.refs[0]},${frame.refs[1]},${direction})`);
    const support = add (cone.value.replace (/^\w+\s*\(\s*'(?:''|[^'])*'\s*,\s*#\d+/i, "CONICAL_SURFACE(''," + placement));
    return face.value.replace (/#\d+(?=\s*,\s*\.[TF]\.\s*\)$)/i, support);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  计算两条共端点样条围成的曲面修剪带相对公共弦线的偏离上界。
//Params: [IN] face 待检查的曲面记录
//        [IN] get 按引用读取实体
//Result: 控制点到弦线的最大距离，单位同原件；不适用时返回 Infinity
function SplineStripDeviation (face, get)
{
    if (face.refs.length !== 2 || get (face.refs[1])?.type !== 'B_SPLINE_SURFACE_WITH_KNOTS') return Infinity;
    const loop = get (get (face.refs[0])?.refs[0]);
    if (loop?.type !== 'EDGE_LOOP' || loop.refs.length !== 2) return Infinity;
    const [first, second] = loop.refs.map (get);
    if (first?.type !== 'ORIENTED_EDGE' || second?.type !== 'ORIENTED_EDGE' ||
        /\.T\.\s*\)$/i.test (first.value) === /\.T\.\s*\)$/i.test (second.value)) return Infinity;
    const a = get (first.refs[0]), b = get (second.refs[0]);
    if (a?.type !== 'EDGE_CURVE' || b?.type !== 'EDGE_CURVE' || a === b ||
        a.refs[0] !== b.refs[0] || a.refs[1] !== b.refs[1]) return Infinity;
    const origin = Coordinates (get (get (a.refs[0])?.refs[0]));
    const end = Coordinates (get (get (a.refs[1])?.refs[0]));
    if (!origin || !end || origin.equals (end)) return Infinity;
    const direction = end.sub (origin).normalize ();
    let deviation = 0;
    for (const edge of [a, b]) {
        const curve = get (edge.refs[2]);
        if (curve?.type !== 'B_SPLINE_CURVE_WITH_KNOTS' || !curve.refs.length) return Infinity;
        for (const ref of curve.refs) {
            const point = Coordinates (get (ref));
            if (!point) return Infinity;
            deviation = Math.max (deviation, point.sub (origin).cross (direction).length ());
        }
    }
    return deviation;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为独立形状补充产品入口，并在交给 OCCT 前规范化几何引用。
//Params: [IN] buffer 原始 STEP 文件字节
//        [IN/OUT] params OCCT 网格参数，遇到同端点样条修剪带时降低相对弦高
//Result: 仅替换有问题的记录，未改动时直接返回原字节
export function PrepareStepGeometry (buffer, params = null)
{
    // 按单字节定位记录，只改写 ASCII 几何字段，保留产品名称等原始字节。
    const text = new TextDecoder ('latin1').decode (buffer);
    const checkStrips = params && /\bB_SPLINE_SURFACE_WITH_KNOTS\s*\(/i.test (text) &&
        /\bEDGE_LOOP\s*\(\s*'(?:''|[^'])*'\s*,\s*\(\s*#\d+\s*,\s*#\d+\s*\)/i.test (text);
    if (!checkStrips && /\bSHAPE_DEFINITION_REPRESENTATION\s*\(/i.test (text) &&
        !/\b(?:MECHANICAL_DESIGN_AND_DRAUGHTING_RELATIONSHIP|COMPLEX_TRIANGULATED_FACE|POLY_LOOP|CONICAL_SURFACE)\s*\(/i.test (text)) return buffer;
    const records = /'(?:''|[^'])*'|\/\*[\s\S]*?\*\/|#(\d+)\s*=\s*((?:'(?:''|[^'])*'|[^';])*)\s*;/gi;
    const entities = new Map ();
    const placements = [];
    let lastId = 0;
    let hasProduct = false;
    for (const match of text.matchAll (records)) {
        if (!match[1]) continue;
        lastId = Math.max (lastId, Number (match[1]));
        const value = match[2].trim ();
        const type = /^\w+/.exec (value)?.[0].toUpperCase ();
        if (!type && /\bREPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION\s*\(/i.test (value) &&
            /\bSHAPE_REPRESENTATION_RELATIONSHIP\s*\(/i.test (value)) {
            const refs = value.replace (/'(?:''|[^'])*'/g, '').match (/#\d+/g);
            if (refs?.length === 3) placements.push ({ relation: '#' + match[1], child: refs[0], parent: refs[1] });
        }
        if (type === 'SHAPE_DEFINITION_REPRESENTATION') hasProduct = true;
        if (!GeometryTypes.has (type)) continue;
        const refs = value.includes ('#') ? value.replace (/'(?:''|[^'])*'/g, '').match (/#\d+/g) || [] : [];
        entities.set ('#' + match[1], { type, value, refs, start: match.index, end: match.index + match[0].length });
    }

    const get = ref => entities.get (ref);
    let deviation = Infinity;
    if (checkStrips) {
        for (const entry of entities.values ()) {
            if (entry.type === 'ADVANCED_FACE') deviation = Math.min (deviation, SplineStripDeviation (entry, get));
        }
    }
    const added = [];
    const definitions = new Map ();
    const add = value => {
        const id = '#' + (++lastId);
        added.push (id + '=' + value + ';');
        return id;
    };
    const chunks = [];
    const encoder = new TextEncoder ();
    let offset = 0;
    for (const [id, entry] of entities) {
        const { type, refs, value } = entry;
        let replacement = value;
        if (!hasProduct && (SolidRepresentations.has (type) || type === 'MANIFOLD_SURFACE_SHAPE_REPRESENTATION')) {
            // STEPCAF 只从产品定义传递形状。每个独立表示沿用自己的单位和几何上下文。
            const app = add ("APPLICATION_CONTEXT('')");
            const context = add (`PRODUCT_CONTEXT('',${app},'mechanical')`);
            const product = add (`PRODUCT('${id.slice (1)}','','',(${context}))`);
            const formation = add (`PRODUCT_DEFINITION_FORMATION('','',${product})`);
            const design = add (`PRODUCT_DEFINITION_CONTEXT('',${app},'design')`);
            const definition = add (`PRODUCT_DEFINITION('design','',${formation},${design})`);
            definitions.set (id, definition);
            const shape = add (`PRODUCT_DEFINITION_SHAPE('','',${definition})`);
            add (`SHAPE_DEFINITION_REPRESENTATION(${shape},${id})`);
        } else if (type === 'UNCERTAINTY_MEASURE_WITH_UNIT' && Number.isFinite (deviation)) {
            // 两条边均落在连接公差内时，投影可能重合。网页接口仅支持全局网格参数，
            // 不能给普通双边曲面都增加细分。
            const measure = /\bLENGTH_MEASURE\s*\(\s*([+\d.E-]+)/i.exec (value);
            if (measure && Number (measure[1]) > Math.max (deviation, 1e-7)) {
                replacement = value.replace (measure[0], 'LENGTH_MEASURE(1.E-7');
                params.linearDeflection = Math.min (params.linearDeflection, 0.00005);
            }
        } else if (type === 'MECHANICAL_DESIGN_AND_DRAUGHTING_RELATIONSHIP' &&
            get (refs[0])?.type === 'SHAPE_REPRESENTATION' && SolidRepresentations.has (get (refs[1])?.type)) {
            replacement = value.replace (/^\w+/, 'SHAPE_REPRESENTATION_RELATIONSHIP');
        } else if (type === 'COMPLEX_TRIANGULATED_FACE') {
            replacement = ExpandStrips (value);
        } else if (type === 'FACE_SURFACE') {
            replacement = RepairFacet (entry, get, add);
        } else if (type === 'ADVANCED_FACE') {
            replacement = AlignCone (entry, get, add);
        }
        if (replacement === value) continue;
        chunks.push (buffer.subarray (offset, entry.start));
        // 浏览器将 latin1 解码为 Windows-1252。名称若含多字节字符，必须原样复制字符串区间。
        const record = id + '=' + replacement + ';';
        const name = record.indexOf ("'");
        const last = record.lastIndexOf ("'");
        if (name >= 0 && last > name) {
            const start = text.indexOf ("'", entry.start);
            chunks.push (encoder.encode (record.slice (0, name)), buffer.subarray (start, start + last - name + 1),
                encoder.encode (record.slice (last + 1)));
        } else {
            chunks.push (encoder.encode (record));
        }
        offset = entry.end;
    }
    // 只有形状表示的文件也可能包含装配。补齐实例关系后，OCCT 才会按各自的单位
    // 读取两端坐标系并应用原有变换，不能把子件和父件都作为原点处的独立根。
    for (const { relation, child, parent } of placements) {
        if (child === parent || !definitions.has (child) || !definitions.has (parent)) continue;
        const usage = add (`NEXT_ASSEMBLY_USAGE_OCCURRENCE('${relation.slice (1)}','','',${definitions.get (parent)},${definitions.get (child)},$)`);
        const shape = add (`PRODUCT_DEFINITION_SHAPE('','',${usage})`);
        add (`CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(${relation},${shape})`);
    }
    if (added.length) {
        const end = text.lastIndexOf ('ENDSEC;');
        if (end < offset) return buffer;
        chunks.push (buffer.subarray (offset, end), encoder.encode (added.join ('\n') + '\n'));
        offset = end;
    }
    if (!chunks.length) return buffer;
    chunks.push (buffer.subarray (offset));
    const result = new Uint8Array (chunks.reduce ((sum, chunk) => sum + chunk.length, 0));
    let pos = 0;
    for (const chunk of chunks) {
        result.set (chunk, pos);
        pos += chunk.length;
    }
    return result;
}
