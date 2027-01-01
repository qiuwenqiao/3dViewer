import { Box3, Vector3 } from 'three';
import { StepFile } from './stepinput.js';

// 按原拓扑引用闭包生成一个独立的开壳。不拷贝其他零件，也不裁断一张面的内环。
function DetailFile (records, faces, contextId, lastId, limit)
{
    const entries = [
        "ISO-10303-21", "HEADER", "FILE_DESCRIPTION((''),'2;1')",
        "FILE_NAME('detail.step','',(''),(''),'','','')", "FILE_SCHEMA(('AUTOMOTIVE_DESIGN'))", "ENDSEC", "DATA"
    ].map (value => ({value}));
    const pending = [...faces, contextId], used = new Set ();
    let size = 0;
    while (pending.length) {
        const id = pending.pop ();
        if (used.has (id)) continue;
        used.add (id);
        const entry = records.get (id);
        if (!entry) throw Error ('STEP 缺少引用 ' + id);
        // 预览和实例矩阵均使用原始坐标。保留角度单位，禁止 OCCT 再将长度换算成毫米。
        entries.push (/^\(\s*(?:CONVERSION_BASED_UNIT\b[\s\S]*?)?LENGTH_UNIT\s*\(/i.test (entry.value)
            ? {id, value: '(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))'} : entry);
        size += entry.value.length + id.length + 3;
        if (size * 80 > limit) return null;
        const refs = entry.value.replace (/'(?:''|[^'])*'/g, '').match (/#\d+/g);
        if (refs) for (const ref of refs) pending.push (ref);
    }
    function add (value) {
        const id = '#' + (++lastId);
        entries.push ({id, value});
        return id;
    }
    const shell = add ("OPEN_SHELL('',(" + faces.join (',') + "))");
    const model = add ("SHELL_BASED_SURFACE_MODEL('',(" + shell + "))");
    const rep = add (`MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(${model}),${contextId})`);
    const app = add ("APPLICATION_CONTEXT('')");
    const context = add (`PRODUCT_CONTEXT('',${app},'mechanical')`);
    const product = add (`PRODUCT('1','','',(${context}))`);
    const formation = add (`PRODUCT_DEFINITION_FORMATION('','',${product})`);
    const design = add (`PRODUCT_DEFINITION_CONTEXT('',${app},'design')`);
    const definition = add (`PRODUCT_DEFINITION('design','',${formation},${design})`);
    const shape = add (`PRODUCT_DEFINITION_SHAPE('','',${definition})`);
    add (`SHAPE_DEFINITION_REPRESENTATION(${shape},${rep})`);
    entries.push ({value: 'ENDSEC'}, {value: 'END-ISO-10303-21'});
    return StepFile (entries, () => {});
}

// 在确认整模内存不足之后才建立空间索引。不同实例、材质和几何上下文不能共用一次变换。
export class StepRegions
{
    constructor (preview)
    {
        this.records = new Map ();
        this.lastId = 0;
        for (const entry of preview.records) {
            if (!entry.id) continue;
            this.records.set (entry.id, entry);
            this.lastId = Math.max (this.lastId, Number (entry.id.slice (1)));
        }
        this.regions = [];
        const groups = new Map (), point = new Vector3 ();
        for (const face of preview.faces) {
            if (!face.contextId || !face.color) continue;
            const {world, color, loops} = face;
            if (!groups.has (world)) groups.set (world, new Map ());
            const byColor = groups.get (world);
            const key = color.join (',');
            if (!byColor.has (key)) byColor.set (key, []);
            const box = new Box3 ();
            let bytes = 0;
            for (const loop of loops) {
                for (const {range} of loop) {
                    for (let i = range.start; i < range.end; i += 3) box.expandByPoint (point.fromArray (preview.lines, i));
                    bytes += (range.end - range.start) * 4;
                }
            }
            if (box.isEmpty ()) continue;
            const cost = bytes * 128 + loops.length * (loops.length - 1) * 1024;
            byColor.get (key).push ({face, box, cost, center: box.getCenter (new Vector3 ())});
        }
        for (const byColor of groups.values ()) {
            for (const items of byColor.values ()) this.Split (items);
        }
    }

    Split (items)
    {
        const box = new Box3 ();
        let estimate = 0;
        for (const item of items) {
            box.union (item.box);
            estimate += item.cost;
        }
        // 将密集孔面单独调度，避免其预算阻塞同一零件的其他面。
        if (items.length > 1 && (items.length > 32 || items.some (item => item.face.loops.length > 8))) {
            const centers = new Box3 ();
            for (const item of items) centers.expandByPoint (item.center);
            const span = centers.getSize (new Vector3 ());
            const axis = span.x > span.y && span.x > span.z ? 'x' : span.y > span.z ? 'y' : 'z';
            items.sort ((a, b) => a.center[axis] - b.center[axis]);
            const mid = Math.floor (items.length / 2);
            this.Split (items.slice (0, mid));
            this.Split (items.slice (mid));
            return;
        }
        const faces = items.map (item => item.face);
        this.regions.push ({
            ids: faces.map (face => face.id), contextId: faces[0].contextId,
            view: {
                min: box.min.toArray (), max: box.max.toArray (), estimate,
                matrix: faces[0].world.elements, color: faces[0].color,
                ranges: faces.map (face => [face.first, face.end])
            }
        });
    }

    Read (index, limit)
    {
        const {ids, contextId} = this.regions[index];
        const file = DetailFile (this.records, ids, contextId, this.lastId, limit);
        if (!file || file.byteLength * 80 > limit) return null;
        const bytes = new Uint8Array (file.byteLength);
        file.readInto (0, bytes.length, 0, bytes);
        return {bytes, count: ids.length};
    }
}
