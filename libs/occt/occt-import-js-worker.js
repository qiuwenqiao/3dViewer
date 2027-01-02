//////////////////////////////////////////////////////////////////////////
//Desc:  在同一工作线程打开文件、准备几何和恢复样式，原件只交给文件层。
importScripts ('occt-import-js.js?v=8.0.2-9');

//////////////////////////////////////////////////////////////////////////
//Desc:  按格式装入所需的预处理逻辑。
//Params: [IN] format 内核格式名
//Result: 文件入口及本次导入使用的格式处理器。
async function loadReader (format)
{
    const phoenix = await import ('../../website/phoenix.js?v=18');
    const step = format === 'step' ? await import ('../../build/website_dev/step-worker.js?v=9') : null;
    const iges = format === 'iges' ? await import ('../../build/website_dev/iges-worker.js?v=3') : null;
    return {...phoenix, step, iges};
}

// 局部网格在独立短生命周期的工作线程生成。移开视野时可立即终止同步剖分，
// 释放整块 WASM 线性内存，主读取器仍然持有原来的授权和记录。
function parseRegion (occt, {bytes, params, count, limit})
{
    const grow = WebAssembly.Memory.prototype.grow;
    // 仅约束本次局部工作线程，扩容请求由 Emscripten 负责重试。
    WebAssembly.Memory.prototype.grow = function (pages) {
        if (this.buffer.byteLength + pages * 65536 > limit) throw new RangeError ('局部网格超出内存预算');
        return grow.call (this, pages);
    };
    let result;
    try {
        result = occt.withModelFile (bytes, 'step', path => occt.ReadFile ('step', path, params));
    } finally {
        WebAssembly.Memory.prototype.grow = grow;
        bytes.fill (0);
    }
    let faces = 0, size = 0;
    const transfer = [], meshes = [];
    for (const mesh of result.meshes || []) {
        const {position, normal} = mesh.attributes;
        size += 4 * (position.array.length + (normal?.array.length || 0) + mesh.index.array.length);
        if (size > limit) throw Error ('局部网格超出内存预算');
        if (!mesh.index.array.length) continue;
        faces += mesh.brep_faces.filter (f => f.last >= f.first).length;
        const part = {position: new Float32Array (position.array), index: new Uint32Array (mesh.index.array)};
        if (normal) part.normal = new Float32Array (normal.array);
        meshes.push (part);
        for (const array of Object.values (part)) transfer.push (array.buffer);
    }
    if (!result.success || faces !== count) throw Error ('局部网格面数不完整');
    postMessage ({meshes}, transfer);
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
        const occt = await occtimportjs ({locateFile: path => path + '?v=8.0.2-9'});
        if (ev.data.region) {
            parseRegion (occt, ev.data);
            return;
        }
        if (format === 'step' && stepFiles?.length) {
            postMessage (await readAssembly (occt, openKernelSource, step, stepFiles, params));
            return;
        }
        source = await openKernelSource (buffer, occt);
        let preview, resume, detail, budget;
        // 每级提交后由主线程确认已经显示且有空间构建下一级。完整解析只执行一次。
        function present (geometry, {estimate, heapEstimate}, transfer, local = null) {
            const ready = new Promise (resolve => {
                let regions, child;
                self.onmessage = ({data}) => {
                    child?.terminate ();
                    child = null;
                    if (data.resume) {
                        regions = null;
                        self.onmessage = null;
                        resolve ();
                        return;
                    }
                    if (!local || data.cancelRegion) return;
                    const {index, limit} = data;
                    const fail = message => postMessage ({region: true, index, error: message});
                    try {
                        if (data.plan) {
                            regions = local.Regions ();
                            postMessage ({region: true, plan: regions.regions.map (r => r.view)});
                            return;
                        }
                        const input = regions.Read (index, limit - reader.lastWasmMemoryBytes ());
                        if (!input) {
                            fail ('局部模型超出内存预算');
                            return;
                        }
                        const job = new Worker (self.location.href);
                        child = job;
                        job.onmessage = ({data: result}) => {
                            if (child !== job) return;
                            job.terminate ();
                            child = null;
                            if (result.error) return fail (result.error);
                            const transfer = result.meshes.flatMap (mesh => Object.values (mesh).map (a => a.buffer));
                            postMessage ({region: true, index, meshes: result.meshes}, transfer);
                        };
                        job.onerror = event => {
                            event.preventDefault ();
                            if (child !== job) return;
                            job.terminate ();
                            child = null;
                            fail (event.message || '局部解析线程失败');
                        };
                        job.postMessage ({...input, params, limit, region: true}, [input.bytes.buffer]);
                    } catch (error) {
                        fail (error.message);
                    }
                };
            });
            const region = local ? {
                minimum: reader.lastWasmMemoryBytes (),
                indexBytes: local.records.length * 64 + local.faces.length * 256,
                cache: buffer instanceof ArrayBuffer && !reader.requiresSource (new Uint8Array (buffer, 0, Math.min (8, buffer.byteLength)))
            } : null;
            postMessage ({overview: true, geometry, estimate, heapEstimate, region}, transfer);
            return ready;
        }
        const outline = ev.data.overview ? (lines, boundaryPairs, topology) => {
            // OCCT 工作集与导出的网格会同时存在。密集孔面每对边界额外预估 2 KiB，
            // 主线程的 JS 堆只计算文件和网格。内核返回后再按实际三角面数复查。
            const bytes = source.byteLength, mesh = lines.byteLength * 128;
            detail = {estimate: bytes * 80 + boundaryPairs * 2048 + mesh, heapEstimate: bytes + mesh};
            preview = topology.faces.length ? topology : null;
            budget = preview ? preview.Budget (false) : detail;
            resume = present ({lines}, budget, preview ? [] : [lines.buffer]);
        } : null;
        const prepared = step?.PrepareStepGeometry (source, params, null, outline);
        if (resume) await resume;
        while (preview) {
            const geometry = preview.Build (prepared.styles, budget);
            if (geometry) geometry.level = budget.medium ? 'medium' : 'coarse';
            const local = geometry ? preview : null;
            if (budget.medium || !preview.canRefine) preview = null;
            budget = preview ? preview.Budget (true) : detail;
            await present (geometry, budget, geometry ? [geometry.triangles.buffer, geometry.colors.buffer] : [], local);
        }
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
