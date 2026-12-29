//////////////////////////////////////////////////////////////////////////
//Desc:  按固定列读取 IGES 目录与参数，按可见性和拓扑关系修正 OCCT 输入。
import { ExchangeText, ReadBytes } from '../io/rangeinput.js';
import { SRGBToLinear } from '../model/color.js';

const Colors = [null, [0,0,0], [255,0,0], [0,255,0], [0,0,255], [255,255,0], [255,0,255], [0,255,255], [255,255,255]];

//////////////////////////////////////////////////////////////////////////
//Desc:  统一解析目录标准色及指向 314 自定义色的负指针。
//Params: [IN] file IGES 目录
//        [IN] color 带符号的颜色编号
//Result: sRGB 字节数组，未指定或无有效定义时为空
export function IgesColor (file, color)
{
    if (color >= 0) return Colors[color];
    const custom = file.entries.get (-color);
    if (custom?.type !== 314) return null;
    return file.values (custom).slice (1, 4).map (v => Math.round (v * 255 / 100));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按字节长度跳过 Hollerith 字符串，防止名称中的分隔符改变字段编号。
//Params: [IN] text 已拼接的全局段或实体参数
//        [IN] separator 参数分隔符
//        [IN] end 记录结束符
//Result: 数值和字符串字段，省略的数值按零处理
function Fields (text, separator, end)
{
    const result = [];
    let i = 0;
    while (i < text.length) {
        while (text[i] === ' ') ++i;
        const start = i;
        while (text[i] >= '0' && text[i] <= '9') ++i;
        if (i > start && text[i] === 'H') {
            const length = Number (text.slice (start, i));
            ++i;
            result.push (text.slice (i, i + length));
            i += length;
            while (text[i] === ' ') ++i;
        } else {
            while (i < text.length && text[i] !== separator && text[i] !== end) ++i;
            result.push (Number (text.slice (start, i).replace (/[Dd]/, 'E')));
        }
        if (text[i++] !== separator) break;
    }
    return result;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解析全局段中的分隔符和单位。模型空间坐标与 OCCT 一样直接按单位转毫米。
//Params: [IN] global 已拼接的全局段字段
//Result: 字段分隔符、终止符和每个长度单位的毫米数
function Header (global)
{
    const separator = global.startsWith ('1H') ? global[2] : ',';
    const second = global.startsWith ('1H') ? 4 : 1;
    const end = global.startsWith ('1H', second) ? global[second + 2] : ';';
    const unit = Fields (global, separator, end)[13];
    const mm = {1: 25.4, 2: 1, 4: 304.8, 5: 1609344, 6: 1000, 7: 1000000, 8: 0.0254, 9: 0.001, 10: 10, 11: 0.0000254};
    return {separator, end, scale: mm[unit] || 1};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  获取 eDrawings 的 IGES 原始相机单位与查看器毫米之间的换算系数。
//Params: [IN] buffer 原件字节
//Result: 每个文件长度单位对应的毫米数
export function IgesUnitScale (buffer)
{
    let global = '';
    for (const line of Records (buffer)) {
        if (line[72] === 'D') break;
        if (line[72] === 'G') global += line.slice (0, 72);
    }
    return Header (global).scale;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  识别实体拓扑中沿控制网长边反复绕行的双三次曲面。
//Params: [IN] a 128 型有理 B 样条曲面的参数
//Result: 长边切向累计转过至少两圈时为真
function IsWoundSurface (a)
{
    const [, u, v, p, q] = a;
    if (p !== 3 || q !== 3 || Math.max (u, v) < 16) return false;
    const stride = v > u ? 3 * (u + 1) : 3;
    let offset = 10 + u + p + v + q + 4 + (u + 1) * (v + 1);
    let previous = null, turn = 0;
    for (let i = 0; i < Math.max (u, v) && offset + stride + 2 < a.length; ++i, offset += stride) {
        const tangent = [0, 1, 2].map (k => a[offset + stride + k] - a[offset + k]);
        const length = Math.hypot (...tangent);
        if (!length) continue;
        if (previous) {
            const dot = tangent.reduce ((sum, x, k) => sum + x * previous[k], 0) / length;
            turn += Math.acos (Math.max (-1, Math.min (1, dot)));
        }
        previous = tangent.map (x => x / length);
    }
    return turn >= 4 * Math.PI;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  逐行读取固定列记录。用单字节字符保留原始编码，兼容跨段换行。
//Params: [IN] buffer 原件或读取句柄
//Result: 每次产出一行，不含行尾换行符。
function * Records (buffer)
{
    let tail = '';
    for (let at = 0; at < buffer.byteLength;) {
        const size = Math.min (at === 0 ? 80 : 16384, buffer.byteLength - at);
        const data = ReadBytes (buffer, at, size);
        if (data.length !== size) throw Error ('IGES 读取不完整');
        const chunk = tail + ExchangeText (data);
        if (buffer.readAt) data.fill (0);
        at += size;
        let pos = 0;
        for (const match of chunk.matchAll (/[\r\n]/g)) {
            if (pos < match.index) yield chunk.slice (pos, match.index);
            pos = match.index + 1;
        }
        tail = chunk.slice (pos);
        if (tail.length > 16384) throw new Error ('IGES 记录过长');
    }
    if (tail) yield tail;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 80 列记录加换行重建内核请求的区间，所有网格批次共用已解析的行。
//Params: [IN] rows 按交换顺序排列的记录，保留原有列位置和单字节编码
//Result: 提供给 OCCT 的只读文件。
function IgesFile (rows)
{
    const byteLength = rows.length * 81;
    return {
        byteLength,
        //////////////////////////////////////////////////////////////////////////
        //Desc:  按行号定位，原始文本行末省略的空格在这里补齐。
        //Params: [IN] at 文件偏移，[IN] length 读取长度，[IN] ptr 目标地址，[OUT] heap 内核内存
        readInto (at, length, ptr, heap) {
            if (at < 0 || length < 0 || at + length > byteLength) throw Error ('IGES 读取越界');
            while (length > 0) {
                const row = rows[Math.floor (at / 81)];
                const col = at % 81, n = Math.min (81 - col, length);
                for (let j = col; j < col + n; ++j) {
                    heap[ptr++] = j === 80 ? 10 : j < row.length ? row.charCodeAt (j) : 32;
                }
                at += n;
                length -= n;
            }
        }
    };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将两行目录类型改为空实体，保留其他实体的目录指针。
//Params: [IN/OUT] input 仅供 OCCT 使用的修正表
//        [IN] entry 需要从当前网格批次中排除的实体
function OmitEntity (input, entry)
{
    for (const offset of entry.offsets) {
        for (let i = 0; i < 8; ++i) input.set (offset + i, i === 7 ? 48 : 32);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  保持目录编号、固定列宽及原文件不变，单独处理 OCCT 会误转的实体。
//Params: [IN] buffer 原始 IGES 字节
//Result: 供网格和独立线点共用的目录、参数读取器、毫米比例和 OCCT 输入
export function ReadIges (buffer)
{
    const decoder = new TextDecoder ('latin1');
    const rows = [];
    let global = '';
    const entries = new Map (), params = [];
    let first = null;
    for (const line of Records (buffer)) {
        const offset = rows.length * 81;
        rows.push (line.slice (0, 80));
        if (line[72] === 'G') {
            global += line.slice (0, 72);
        } else if (line[72] === 'P') {
            params[Number (line.slice (73, 80))] = offset;
        } else if (line[72] === 'D') {
            if (!first) {
                first = {line, offset};
                continue;
            }
            const d = first.line;
            const id = Number (d.slice (73, 80));
            entries.set (id, {
                type: Number (d.slice (0, 8)), start: Number (d.slice (8, 16)),
                level: Number (d.slice (32, 40)), transform: Number (d.slice (48, 56)),
                hidden: Number (d.slice (64, 66)) === 1,
                dependency: Number (d.slice (66, 68)), use: Number (d.slice (68, 70)),
                color: Number (line.slice (16, 24)), count: Number (line.slice (24, 32)),
                form: Number (line.slice (32, 40)), offsets: [first.offset, offset]
            });
            first = null;
        }
    }
    const {separator, end, scale} = Header (global);

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按需拼接参数段的前 64 列，排除目录指针和行号。
    //Params: [IN] entry 目录项
    //Result: 实体参数文本，缺少记录时返回空串
    function Raw (entry)
    {
        let raw = '';
        for (let i = 0; i < entry.count; ++i) {
            const offset = params[entry.start + i];
            if (offset === undefined) return '';
            raw += rows[offset / 81].slice (0, 64);
        }
        if (/[^\x00-\x7f]/.test (raw)) return decoder.decode (Uint8Array.from (raw, c => c.charCodeAt (0)));
        return raw;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  只解析查看器需要的实体，避免为全部剪裁曲面重复分配控制网。
    //Params: [IN] entry 目录项
    //Result: 含实体类型号的字段数组
    function Values (entry)
    {
        return Fields (Raw (entry), separator, end);
    }

    const input = new Map ();
    let wound = false;
    const instances = [];
    for (const entry of entries.values ()) {
        // OCCT 会把隐藏的根面一起送入网格器。重合面会覆盖原色，无界平面还会放大弦高。
        // 保留作为裁剪、装配依据的物理从属实体。类型 0 是 IGES 的空实体。
        let omit = entry.hidden && !(entry.dependency & 1) && [108, 120, 122, 128, 144, 186].includes (entry.type);
        if (entry.type === 184) {
            // 固体装配不能直接包含独立的裸曲面。无实例变换时保留这些根面供 OCCT 转换。
            const a = Values (entry);
            const members = a.slice (2, 2 + a[1]);
            omit = members.some (id => entries.get (id)?.type === 128 && entries.get (id).dependency === 0) &&
                a.slice (2 + a[1], 2 + 2 * a[1]).every (id => id === 0);
        }
        if (omit) {
            OmitEntity (input, entry);
        } else if (entry.type === 308) {
            // 空名称 0H 会使 OCCT 抛出异常。仅将子图名称字段置空，保留所有后续参数的位置。
            const raw = Raw (entry);
            const fields = raw.split (separator, 3);
            if (fields[2]?.trim () === '0H') {
                const pos = fields[0].length + fields[1].length + 2 + fields[2].indexOf ('0H');
                for (const i of [pos, pos + 1]) input.set (params[entry.start + Math.floor (i / 64)] + i % 64, 32);
            }
        } else if (entry.type === 408 && !entry.hidden && !(entry.dependency & 1)) {
            const a = Values (entry), definition = entries.get (a[1]);
            if (definition?.type !== 308) continue;
            const group = Values (definition);
            const members = group.slice (4, 4 + group[3]).map (id => entries.get (id));
            const factor = a[5] || 1;
            const origin = a.slice (2, 5);
            const transform = entries.get (entry.transform);
            if (transform?.type === 124) {
                const m = Values (transform);
                for (let i = 0; i < 3; ++i) origin[i] += m[4 + 4*i];
            }
            instances.push ({name: group[2], members, factor, origin: origin.map (v => v * scale)});
            if (factor !== 1 && group[2]) {
                // OCCT 的装配位置只能表示刚体变换，缩放会使整个实例丢失。
                // 只改写网格输入副本的比例字段，线框仍读取原始参数。
                const raw = Raw (entry);
                const start = raw.split (separator, 5).join (separator).length + 1;
                for (let i = start; i < raw.length && raw[i] !== separator && raw[i] !== end; ++i) {
                    input.set (params[entry.start + Math.floor (i / 64)] + i % 64, i === start ? 49 : 32);
                }
            }
        } else if (entry.type === 510 && !wound) {
            const surface = entries.get (Values (entry)[1]);
            if (surface?.type === 128) wound = IsWoundSurface (Values (surface));
        }
    }
    return {entries, values: Values, scale, input, wound, instances, file: IgesFile (rows)};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按同名子图的实例顺序恢复局部缩放和合并时丢失的逐面颜色。
//Params: [IN] file 保留原始实例参数的 IGES 目录
//        [IN/OUT] result OCCT 的装配树和三角网格
export function RestoreIgesInstances (file, result)
{
    const groups = new Map ();
    for (const node of result.root.children) {
        if (!node.name || node.meshes.length !== 1) continue;
        if (!groups.has (node.name)) groups.set (node.name, []);
        groups.get (node.name).push (result.meshes[node.meshes[0]]);
    }
    for (const {name, members, factor, origin} of file.instances) {
        const mesh = groups.get (name)?.shift ();
        if (!mesh) continue;
        if (factor !== 1) {
            const xyz = mesh.attributes.position.array;
            for (let i = 0; i < xyz.length; ++i) {
                const center = origin[i % 3];
                xyz[i] = center + (xyz[i] - center) * factor;
            }
        }
        // 只有每个成员各生成一个面时，才能按定义顺序对应三角形区间。
        if (members.length !== mesh.brep_faces.length || !members.every (e => e?.type === 144 || e?.type === 128)) continue;
        for (const [i, face] of mesh.brep_faces.entries ()) {
            const rgb = IgesColor (file, members[i].color);
            if (rgb && !face.color) face.color = rgb.map (v => SRGBToLinear (v / 255));
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  对独立曲面按层号稳定绘制，等深处由低编号层覆盖高编号层，保留各层原有几何。
//Params: [IN] file IGES 目录
//        [IN/OUT] meshes OCCT 按根实体顺序生成的网格
//Note:  仅在独立曲面与网格一一对应时应用，装配和合并网格不能按目录顺序匹配。
export function ApplyIgesLevels (file, meshes)
{
    const levels = [];
    for (const entry of file.entries.values ()) {
        if (entry.hidden || entry.dependency !== 0) continue;
        if ([186, 408, 184, 402].includes (entry.type)) return;
        if ([120, 122, 128, 144].includes (entry.type)) levels.push (entry.level);
    }
    if (levels.length !== meshes.length || levels.some (level => level < 0) || new Set (levels).size < 2) return;
    for (let i = 0; i < levels.length; ++i) meshes[i].renderOrder = -levels[i];
}

//////////////////////////////////////////////////////////////////////////
//Desc:  识别两条样条由短直线封口的窄带，避免离散后两侧边界交叉。
//Params: [IN] file IGES 目录
//        [IN] face 独立修剪面
//Result: 窄带所需的毫米弦高，普通面返回零
function StripDeflection (file, face)
{
    const {entries, values, scale} = file;
    const a = values (face);
    if (!a[2] || a[3] !== 0) return 0;
    const boundary = entries.get (a[4]);
    if (boundary?.type !== 142) return 0;
    const loop = entries.get (values (boundary)[4]);
    if (loop?.type !== 102) return 0;
    const edges = values (loop);
    if (edges[1] !== 4) return 0;
    const sides = edges.slice (2, 6).map (id => entries.get (id));
    if (sides[0]?.type === 126) sides.push (sides.shift ());
    if (sides.length !== 4 || !sides.every ((e, i) => e?.type === (i % 2 ? 126 : 110) && !e.transform)) return 0;
    const ends = [values (sides[0]), values (sides[2])];
    const widths = ends.map (p => Math.hypot (p[4]-p[1], p[5]-p[2], p[6]-p[3]));
    const length = Math.hypot (...[1, 2, 3].map (i => ends[0][i] - ends[1][i]));
    // 两端都窄于默认弦高时，给两条边各留四分之一带宽的离散误差。
    return Math.max (...widths) < length * 0.001 ? Math.min (...widths) * scale / 4 : 0;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将独立窄带与普通修剪面分批，避免整模按最窄面的精度剖分。
//Params: [IN/OUT] file IGES 目录及普通批次的输入副本
//Result: 需单独细分的输入、面序号和弦高，无窄带时为空
export function SplitIgesStrips (file)
{
    const faces = [], indices = [];
    let deflection = Infinity;
    for (const entry of file.entries.values ()) {
        if (entry.hidden || entry.dependency !== 0) continue;
        if ([108, 114, 118, 120, 122, 128, 140, 143, 184, 186, 402, 408, 510].includes (entry.type)) return null;
        if (entry.type !== 144) continue;
        const tolerance = StripDeflection (file, entry);
        if (tolerance > 0) {
            indices.push (faces.length);
            deflection = Math.min (deflection, tolerance);
        }
        faces.push (entry);
    }
    if (!indices.length) return null;
    const params = {linearDeflectionType: 'absolute_value', linearDeflection: deflection};
    if (indices.length === faces.length) return {params};
    const buffer = new Map (file.input);
    const strips = new Set (indices);
    const fineSupports = new Set (indices.map (i => file.values (faces[i])[1]));
    for (const [i, face] of faces.entries ()) {
        const target = strips.has (i) ? file.input : buffer;
        OmitEntity (target, face);
        // 无显式外环的自然边界面被移除后，OCCT 会将孤立的支承面重新当作根面导入。
        // 细分批中仍被窄带引用的支承面必须保留。
        const a = file.values (face);
        const support = file.entries.get (a[1]);
        if (!a[2] && !a[3] && support && !fineSupports.has (a[1])) OmitEntity (target, support);
    }
    return {buffer, params, indices};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在持有文件句柄的线程准备目录和窄带修正，避免主线程为同一份 IGES 再次授权。
//Params: [IN] source 原始字节或范围读取器，[IN/OUT] params OCCT 网格参数
//Result: 可按需访问的目录和可选的分批修正表。
export function PrepareIges (source, params)
{
    const file = ReadIges (source);
    const strips = SplitIgesStrips (file);
    if (strips && !strips.buffer) Object.assign (params, strips.params);
    // 反复绕行的裁剪面在过密边界采样下会触发 OCCT 网格器长时间细分。
    if (file.wound) params.linearDeflection = 0.004;
    return {file, strips};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在目录仍可读取时恢复实例和层属性。
//Params: [IN] file IGES 目录，[IN/OUT] result 成功的网格化结果
export function ApplyIgesDirectory (file, result)
{
    if (file.instances.length) RestoreIgesInstances (file, result);
    ApplyIgesLevels (file, result.meshes);
}
