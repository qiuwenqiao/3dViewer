//////////////////////////////////////////////////////////////////////////
//Desc:  为 OCCT 网页接口准备等价的有理直纹面，避免内螺纹三角形跨圈连接。

//////////////////////////////////////////////////////////////////////////
//Desc:  利用同一批实体中的控制点细分有理直纹面，不再搜索原文件。
//Params: [IN/OUT] surfaces 有理曲面索引，[IN] get 按编号查找控制点
//        [IN] add 分配新编号并加入补充实体，返回引用字符串
//Note:  对应权重相同的一次方向可线性插入控制点，保留参数域与边界。
export function RefineStepSurfaces (surfaces, get, add)
{
    const divisions = 16;
    for (const entry of surfaces) {
        const record = entry.value;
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
        const control = [...first, ...last].map (id => {
            const point = get (id);
            if (point?.type !== 'CARTESIAN_POINT') return null;
            return point.value.match (/\(([^()]+)\)\s*\)$/)?.[1].split (',').map (Number);
        });
        if (control.some (p => p?.length !== 3 || !p.every (Number.isFinite))) continue;

        const rows = [poles[1]];
        const parameters = [start];
        for (let i = 1; i < divisions; ++i) {
            const t = i / divisions;
            parameters.push (start + t * (end - start));
            const refs = [];
            for (let j = 0; j < first.length; ++j) {
                const a = control[j], b = control[first.length + j];
                const xyz = a.map ((v, k) => (v + t * (b[k] - v)).toExponential (16).toUpperCase ());
                refs.push (add ("CARTESIAN_POINT('',(" + xyz.join (',') + '))'));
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
        entry.value = refined;
    }
}
