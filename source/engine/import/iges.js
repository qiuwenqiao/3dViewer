//////////////////////////////////////////////////////////////////////////
//Desc:  读取 IGES 固定列目录与参数，按可见性和拓扑关系准备 OCCT 的输入副本。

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
//Params: [IN] text 单字节解码的 IGES 文本
//Result: 字段分隔符、终止符和每个长度单位的毫米数
function Header (text)
{
    let global = '';
    for (const line of text.matchAll (/[^\r\n]+/g)) {
        if (line[0][72] === 'D') break;
        if (line[0][72] === 'G') global += line[0].slice (0, 72);
    }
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
    return Header (new TextDecoder ('latin1').decode (buffer)).scale;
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
//Desc:  保持目录编号、固定列宽及原文件不变，单独处理 OCCT 会误转的实体。
//Params: [IN] buffer 原始 IGES 字节
//Result: 供网格和独立线点共用的目录、参数读取器、毫米比例和 OCCT 输入
export function ReadIges (buffer)
{
    const text = new TextDecoder ('latin1').decode (buffer);
    const {separator, end, scale} = Header (text);
    const entries = new Map (), params = [];
    let first = null;
    for (const match of text.matchAll (/[^\r\n]+/g)) {
        const line = match[0];
        if (line[72] === 'P') {
            params[Number (line.slice (73, 80))] = match.index;
        } else if (line[72] === 'D') {
            if (!first) {
                first = match;
                continue;
            }
            const d = first[0];
            const id = Number (d.slice (73, 80));
            entries.set (id, {
                type: Number (d.slice (0, 8)), start: Number (d.slice (8, 16)),
                level: Number (d.slice (32, 40)), transform: Number (d.slice (48, 56)),
                hidden: Number (d.slice (64, 66)) === 1,
                dependency: Number (d.slice (66, 68)), use: Number (d.slice (68, 70)),
                color: Number (line.slice (16, 24)), count: Number (line.slice (24, 32)),
                form: Number (line.slice (32, 40)), offsets: [first.index, match.index]
            });
            first = null;
        }
    }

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
            raw += text.slice (offset, offset + 64);
        }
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

    let input = buffer, wound = false;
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
            if (input === buffer) input = new Uint8Array (buffer);
            for (const offset of entry.offsets) {
                input.fill (32, offset, offset + 7);
                input[offset + 7] = 48;
            }
        } else if (entry.type === 308) {
            // 空名称 0H 会使 OCCT 抛出异常。仅将子图名称字段置空，保留所有后续参数的位置。
            const raw = Raw (entry);
            const fields = raw.split (separator, 3);
            if (fields[2]?.trim () === '0H') {
                const pos = fields[0].length + fields[1].length + 2 + fields[2].indexOf ('0H');
                if (input === buffer) input = new Uint8Array (buffer);
                for (const i of [pos, pos + 1]) input[params[entry.start + Math.floor (i / 64)] + i % 64] = 32;
            }
        } else if (entry.type === 510 && !wound) {
            const surface = entries.get (Values (entry)[1]);
            if (surface?.type === 128) wound = IsWoundSurface (Values (surface));
        }
    }
    return {entries, values: Values, scale, input, wound};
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
