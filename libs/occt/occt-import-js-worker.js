//////////////////////////////////////////////////////////////////////////
//Desc:  在同一工作线程打开文件、准备几何和恢复样式，原件只交给文件层。
importScripts ('occt-import-js.js?v=8.0.2-6');

//////////////////////////////////////////////////////////////////////////
//Desc:  按格式装入所需的预处理逻辑。
//Params: [IN] format 内核格式名
//Result: 文件入口及本次导入使用的格式处理器。
async function loadReader (format)
{
    const {openKernelSource} = await import ('../../website/phoenix.js?v=13');
    const step = format === 'step' ? await import ('../../build/website_dev/step-worker.js?v=2') : null;
    const iges = format === 'iges' ? await import ('../../build/website_dev/iges-worker.js?v=2') : null;
    return {openKernelSource, step, iges};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  让内核、几何与样式处理共用一个只读输入，异常时仍然关闭文件。
//Params: [IN] ev 主线程提交的格式、原始输入和网格精度
onmessage = async function (ev)
{
    let source = null;
    try {
        const {format, buffer, params} = ev.data;
        const [occt, {openKernelSource, step, iges}] = await Promise.all ([
            occtimportjs ({locateFile: path => path + '?v=8.0.2-6'}), loadReader (format)
        ]);
        source = await openKernelSource (buffer, occt);
        const prepared = step?.PrepareStepGeometry (source, params);
        const {file: directory, strips} = iges?.PrepareIges (source, params) || {};

        //////////////////////////////////////////////////////////////////////////
        //Desc:  STEP 直接消费已修正的实体索引。IGES 两批网格各自使用目录修正表。
        //Params: [IN] corrections IGES 偏移修正表，其他格式省略，[IN] options 网格参数
        //Result: 当前批次的 OCCT 网格化结果。
        function parse (corrections, options)
        {
            const patches = corrections ? [...corrections].sort ((a, b) => a[0] - b[0]) : [];
            return occt.withModelFile (prepared?.file ?? directory?.file ?? source, format, path => occt.ReadFile (format, path, options), patches);
        }

        const result = parse (directory?.input, params);
        if (prepared && result.success) step.RestoreStepStyles (prepared.styles, result);
        if (result.success && strips?.buffer) {
            const fine = parse (strips.buffer, {...params, ...strips.params});
            if (!fine.success || fine.meshes.length !== strips.indices.length) {
                throw new Error ('IGES 窄带修剪面网格化失败');
            }
            // OCCT 会为另一批遗留的边界生成无网格的 WIRE 节点，节点序号不能当作面序号。
            const nodes = result.root.children.filter (node => node.meshes.length);
            const fineNodes = fine.root.children.filter (node => node.meshes.length);
            for (const [i, index] of strips.indices.entries ()) {
                result.meshes.splice (index, 0, fine.meshes[i]);
                nodes.splice (index, 0, fineNodes[i]);
            }
            result.root.children = nodes;
            nodes.forEach ((node, i) => { node.meshes[0] = i; });
        }
        if (directory) {
            if (result.success) iges.ApplyIgesDirectory (directory, result);
            result.curves = [];
            iges.VisitIgesCurves (directory, (points, rgb, isPoint) => {
                result.curves.push ({points, rgb, isPoint});
            });
        }
        postMessage (result);
    } catch (error) {
        postMessage ({success: false, error: error?.message || String (error)});
    } finally {
        source?.close ();
    }
};
