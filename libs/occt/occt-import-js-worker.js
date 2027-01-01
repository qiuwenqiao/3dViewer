//////////////////////////////////////////////////////////////////////////
//Desc:  在同一工作线程打开文件、准备几何和恢复样式，原件只交给文件层。
importScripts ('occt-import-js.js?v=8.0.2-6');

//////////////////////////////////////////////////////////////////////////
//Desc:  按格式装入所需的预处理逻辑。
//Params: [IN] format 内核格式名
//Result: 文件入口及本次导入使用的格式处理器。
async function loadReader (format)
{
    const phoenix = await import ('../../website/phoenix.js?v=17');
    const step = format === 'step' ? await import ('../../build/website_dev/step-worker.js?v=7') : null;
    const iges = format === 'iges' ? await import ('../../build/website_dev/iges-worker.js?v=2') : null;
    return {...phoenix, step, iges};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  让内核、几何与样式处理共用一个只读输入，异常时仍然关闭文件。
//Params: [IN] ev 主线程提交的格式、原始输入和网格精度
onmessage = async function (ev)
{
    let source = null;
    let reader = null;
    try {
        const {format, buffer, params, stepFiles} = ev.data;
        reader = await loadReader (format);
        const {openKernelSource, installWasmMemoryGuard, step, iges} = reader;
        installWasmMemoryGuard?.();
        const occt = await occtimportjs ({locateFile: path => path + '?v=8.0.2-6'});
        if (format === 'step' && stepFiles?.length) {
            postMessage (await readAssembly (occt, openKernelSource, step, stepFiles, params));
            return;
        }
        source = await openKernelSource (buffer, occt);
        let resume;
        // 主线程绘制完成并确认内存余量后才能启动同步的 OCCT 解析。
        const outline = ev.data.overview ? (lines, boundaryPairs) => {
            resume = new Promise (resolve => {
                self.onmessage = () => resolve ();
            });
            postMessage ({lines, overview: true, bytes: source.byteLength, boundaryPairs}, [lines.buffer]);
        } : null;
        const prepared = step?.PrepareStepGeometry (source, params, null, outline);
        if (resume) await resume;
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
        const raw = error?.message || String (error);
        const oom = reader?.isOutOfMemoryError?.(error);
        postMessage ({success: false, error: oom ? reader.OUT_OF_MEMORY_ERROR : raw});
    } finally {
        source?.close ();
    }
};

//////////////////////////////////////////////////////////////////////////
//Desc:  用会话白名单中的主件和零件建立只读虚拟文件。OCCT 处理嵌套装配及重复实例的坐标变换。
//Params: [IN] files 主件在前，引用按父文件和原始路径绑定到会话文件编号。
async function readAssembly (occt, openKernelSource, step, files, params)
{
    const paths = new Map (files.map ((file, i) => [file.id, 'model.part' + i + '.stp']));
    const parts = [];
    for (const file of files) {
        const aliases = new Map (file.refs.map (([path, id]) => [path, paths.get (id)]));
        const source = await openKernelSource (file.buffer, occt);
        try {
            parts.push (step.PrepareStepGeometry (source, params, aliases));
        } finally {
            source.close ();
        }
    }
    // withModelFile 在同步回调退出时卸载节点，因此所有零件必须覆盖主件的整个读取过程。
    const used = new Set ();
    function mount (i) {
        if (i === parts.length) {
            return occt.withModelFile (parts[0].file, 'step', path => occt.ReadFile ('step', path, params));
        }
        const part = parts[i].file;
        return occt.withModelFile ({
            byteLength: part.byteLength,
            readInto (...args) {
                used.add (i);
                part.readInto (...args);
            }
        }, 'part' + i + '.stp', () => mount (i + 1));
    }
    const result = mount (1);
    const missing = files.slice (1).filter ((_, i) => !used.has (i + 1));
    if (missing.length) throw new Error ('STEP 装配未能读取引用零件：' + missing.map (f => f.name).join ('、'));
    if (result.success) step.RestoreStepStyles (parts[0].styles, result);
    return result;
}
