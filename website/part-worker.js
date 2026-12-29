//////////////////////////////////////////////////////////////////////////
//Desc:  按需加载零件解码模块，将可渲染的网格交给查看器主线程。

import {protectedDrawing, requestGrant} from '../libs/phoenix/preview-key.js';

class AuthorizationError extends Error {}

//////////////////////////////////////////////////////////////////////////
//Desc:  在解析零件的同一 WASM 实例内消费文件授权，明文沿用原入口。
//Params: [IN] parser 当前格式的 WASM 绑定，[IN] extension 文件扩展名，[IN] content 当前文件字节
//Result: 返回装配场景或单件网格，授权失败时终止导入。
async function decodeFile(parser, extension, content) {
    const assembly = extension === 'sldasm';
    if (!protectedDrawing(content)) {
        return assembly ? parser.decode_assembly(content) : parser.decode(extension, content);
    }
    const {key, grant} = await requestGrant(content, parser.PreviewKey).catch(cause => {
        throw new AuthorizationError('零件或装配预览授权失败，请检查权限后重新打开。', {cause});
    });
    return assembly ? parser.decode_assembly_encrypted(content, key, grant)
        : parser.decode_encrypted(extension, content, key, grant);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 WASM 局部网格转为可转交给主线程的数组。
//Params: [IN] mesh 工作线程拥有的网格，读取后释放
//        [OUT] buffers 本次导入要转移的缓冲区
//Result: 包含三角面或独立草图折线、外观和告警信息的网格
function readMesh(mesh, buffers) {
    const {positions, normals, indices, color_ranges: colorRanges, color_values: colorValues, solid, display_opacity: displayOpacity, warning} = mesh;
    const {thread_ranges: threadRanges, thread_v: threadV, line_start: lineStart, line_ends: lineEnds,
        line_colors: lineColors, line_normals: lineNormals, line_styles: lineStyles, weld_radii: weldRadii} = mesh;
    // 标注含字符串和局部坐标，转成普通数据后再释放各自的 WASM 句柄。
    const labels = mesh.labels?.map(label => {
        const {text, font, bold, color, frame, baseline, pivot, pivot_normal: pivotNormal, table, natural_width: naturalWidth, view_axes: viewAxes, view_normal: viewNormal} = label;
        label.free();
        return {text, font, bold, color, frame, baseline, pivot, pivotNormal, table, naturalWidth, viewAxes, viewNormal};
    });
    const images = mesh.images?.map(image => {
        const {bytes, ranges, uv, screen_rect: screenRect} = image;
        image.free();
        buffers.push(bytes.buffer, ranges.buffer, uv.buffer);
        return {bytes, ranges, uv, screenRect};
    });
    mesh.free();
    buffers.push(positions.buffer, normals.buffer, indices.buffer, colorRanges.buffer, colorValues.buffer,
        threadRanges.buffer, threadV.buffer);
    if (lineEnds) buffers.push(lineEnds.buffer);
    if (lineColors) buffers.push(lineColors.buffer);
    if (lineNormals) buffers.push(lineNormals.buffer);
    if (lineStyles) buffers.push(lineStyles.buffer);
    if (weldRadii) buffers.push(weldRadii.buffer);
    return {positions, normals, indices, colorRanges, colorValues, threadRanges, threadV, solid, displayOpacity, warning, lineStart, lineEnds, lineColors, lineNormals, lineStyles, weldRadii, labels, images};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  优先使用保存时的组件网格，缺失时仅向本次打开的伴随文件请求零件。
//Params: [IN] parser 装配和引用零件共用的 SolidWorks 绑定，[IN] content 装配原件
//        [OUT] buffers 网格缓冲区
//Result: 局部网格、实例与未解析组件提示
async function readAssembly(parser, content, buffers) {
    const scene = await decodeFile(parser, 'sldasm', content);
    const meshes = [];
    const instances = [];
    const sources = new Map();
    let missing = 0;
    try {
        for (let item = scene.next_instance(); item; item = scene.next_instance()) {
            const {name, matrix, mesh, file} = item;
            item.free();
            const key = mesh ?? file;
            if (!sources.has(key)) {
                let part;
                if (mesh !== undefined) {
                    part = scene.take_mesh(mesh);
                } else {
                    const request = file.split(/[\\/]/).pop();
                    const bytes = await new Promise(resolve => {
                        self.addEventListener('message', event => resolve(event.data.content), {once: true});
                        self.postMessage({request});
                    });
                    if (bytes) {
                        try {
                            part = await decodeFile(parser, 'sldprt', new Uint8Array(bytes));
                        } catch (error) {
                            // 受控引用失败不能按普通缺件继续显示其余装配。
                            if (protectedDrawing(new Uint8Array(bytes))) throw error;
                            console.warn('装配引用的零件解析失败', request, error);
                        }
                    }
                }
                sources.set(key, part ? meshes.push(readMesh(part, buffers)) - 1 : null);
            }
            const index = sources.get(key);
            if (index === null) {
                missing++;
            } else {
                instances.push({name, matrix, index});
            }
        }
    } finally {
        scene.free();
    }
    if (!instances.length) {
        return {error: '装配体中没有可显示的三维网格，请检查零件引用或草图内容。'};
    }
    const warning = missing ? '有 ' + missing + ' 个组件缺少可用网格，请核对装配引用。'
        : meshes.find(m => m.warning)?.warning || '';
    return {meshes, instances, warning};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  每个工作线程只处理一个零件，导入结束后由查看器释放线程和 WASM 内存。
//Params: [IN] data 零件的扩展名和原始字节
self.onmessage = async ({data}) => {
    self.onmessage = null;
    try {
        // Worker 只加载当前主文件需要的解码器，授权密钥也由同一实例创建和消费。
        const name = data.extension === 'ipt' ? 'swz_inventor' : 'swz_solidworks';
        const parser = await import('../libs/part/' + name + '.js?v=8');
        const response = await fetch(new URL('../libs/part/' + name + '_bg.wasm.gz?v=8', import.meta.url));
        if (!response.ok) {
            throw new Error('零件解析器加载失败，HTTP ' + response.status);
        }
        // 若服务器已标明 gzip，浏览器会自动解压；普通静态资源由工作线程解压。
        const bytes = response.headers.get('Content-Encoding') === 'gzip' ? response.body
            : response.body.pipeThrough(new DecompressionStream('gzip'));
        const module = new Response(bytes, {headers: {'Content-Type': 'application/wasm'}});
        await parser.default({module_or_path: module});
        const buffers = [];
        const content = new Uint8Array(data.content);
        const result = data.extension === 'sldasm' ? await readAssembly(parser, content, buffers)
            : readMesh(await decodeFile(parser, data.extension, content), buffers);
        self.postMessage(result, buffers);
    } catch (error) {
        console.error(error);
        // 只透传固定的空零件提示，原文件中的字段仍只输出到控制台。
        if (error === '文件中没有可显示的三维零件或草图。') {
            self.postMessage({error});
            return;
        }
        self.postMessage({error: error instanceof AuthorizationError ? error.message
            : '无法解析该零件，请检查文件版本和内容。'});
    }
};
