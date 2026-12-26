//////////////////////////////////////////////////////////////////////////
//Desc:  为 OCCT 网页接口准备等价的有理直纹面，避免内螺纹三角形跨圈连接。

//////////////////////////////////////////////////////////////////////////
//Desc:  在只有两排控制点的直线方向等距插入节点，保留原参数域和所有边界。
//Params: [IN] buffer 原始 STEP 字节
//Result: 供 OCCT 读取的内存副本，无需细分时返回原缓冲区
//Note:  网页接口不提供 Geom_BSplineSurface.InsertUKnot。一次曲面的对应权重相等时，
//       新控制点是两端的线性插值，权重不变，与原生端的节点插入等价。
export function RefineStepSurfaces (buffer)
{
    // 单字节解码保证实体偏移就是原文件偏移，产品名等非 ASCII 文本按原字节复制。
    const text = new TextDecoder ('latin1').decode (buffer);
    if (!/\bB_SPLINE_SURFACE\s*\(\s*1\s*,\s*2\s*,/i.test (text)) return buffer;

    const divisions = 16;
    const surfaces = [];
    const points = new Map ();
    let lastId = 0;
    const records = /'(?:''|[^'])*'|\/\*[\s\S]*?\*\/|#(\d+)\s*=\s*((?:'(?:''|[^'])*'|[^';])*)\s*;/gi;
    for (const match of text.matchAll (records)) {
        const [, id, value] = match;
        if (!id) continue;
        lastId = Math.max (lastId, Number (id));
        const point = /^CARTESIAN_POINT\s*\(\s*'(?:''|[^'])*'\s*,\s*\(([^)]+)\)/i.exec (value);
        if (point) {
            points.set ('#' + id, point[1]);
        } else if (value.startsWith ('(') && /RATIONAL_B_SPLINE_SURFACE\s*\(/i.test (value)) {
            surfaces.push (match);
        }
    }

    const chunks = [];
    let offset = 0;
    for (const match of surfaces) {
        const record = match[0];
        const poles = /\bB_SPLINE_SURFACE\s*\(\s*1\s*,\s*2\s*,\s*\(\s*\(([^)]+)\)\s*,\s*\(([^)]+)\)\s*\)/i.exec (record);
        const knots = /B_SPLINE_SURFACE_WITH_KNOTS\s*\(\s*\(\s*2\s*,\s*2\s*\)\s*,\s*(\([^)]+\))\s*,\s*\(([^)]+)\)/i.exec (record);
        const weights = /RATIONAL_B_SPLINE_SURFACE\s*\(\s*\(\s*\(([^)]+)\)\s*,\s*\(([^)]+)\)\s*\)\s*\)/i.exec (record);
        if (!poles || !knots || !weights) continue;

        const first = poles[1].match (/#\d+/g) || [];
        const last = poles[2].match (/#\d+/g) || [];
        // 密集绕行的二次曲面每跨最多新增两个控制点。短曲面保留原有采样。
        if (first.length <= 2 * divisions || first.length !== last.length) continue;
        const w = weights[1].split (',').map (Number);
        const other = weights[2].split (',').map (Number);
        if (w.length !== first.length || other.length !== w.length ||
            w.some ((v, i) => v !== other[i] || !(v > 0)) || w.every (v => v === w[0])) continue;
        const [start, end] = knots[2].split (',').map (Number);
        if (!(end > start)) continue;
        const control = [...first, ...last].map (id => points.get (id)?.split (',').map (Number));
        if (control.some (p => p?.length !== 3 || !p.every (Number.isFinite))) continue;

        const rows = [poles[1]];
        const parameters = [start];
        const added = [];
        for (let i = 1; i < divisions; ++i) {
            const t = i / divisions;
            parameters.push (start + t * (end - start));
            const refs = [];
            for (let j = 0; j < first.length; ++j) {
                const a = control[j], b = control[first.length + j];
                const xyz = a.map ((v, k) => (v + t * (b[k] - v)).toExponential (16).toUpperCase ());
                const ref = '#' + (++lastId);
                added.push (ref + "=CARTESIAN_POINT('',(" + xyz.join (',') + '));');
                refs.push (ref);
            }
            rows.push (refs.join (','));
        }
        rows.push (poles[2]);
        parameters.push (end);
        const multiplicities = [2, ...Array (divisions - 1).fill (1), 2];
        const values = parameters.map (v => v.toExponential (16).toUpperCase ());
        const refined = record.replace (poles[0], 'B_SPLINE_SURFACE(1,2,((' + rows.join ('),(') + '))')
            .replace (knots[0], 'B_SPLINE_SURFACE_WITH_KNOTS((' + multiplicities.join (',') + '),' + knots[1] + ',(' + values.join (',') + ')')
            .replace (weights[0], 'RATIONAL_B_SPLINE_SURFACE(((' + Array (rows.length).fill (weights[1]).join ('),(') + ')))');
        chunks.push (buffer.subarray (offset, match.index), new TextEncoder ().encode (added.join ('\n') + '\n' + refined));
        offset = match.index + record.length;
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
