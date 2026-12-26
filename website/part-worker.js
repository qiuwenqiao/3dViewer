//////////////////////////////////////////////////////////////////////////
//Desc:  按需加载零件解码模块，将可渲染的网格交给查看器主线程。

import init, {decode, decode_assembly} from '../libs/part/swz_part_viewer.js?v=4';

//////////////////////////////////////////////////////////////////////////
//Desc:  将 WASM 局部网格转为可转交给主线程的数组。
//Params: [IN] mesh 工作线程拥有的网格，读取后释放
//        [OUT] buffers 本次导入要转移的缓冲区
//Result: 包含几何、外观和告警信息的网格
function readMesh(mesh, buffers) {
    const {positions, normals, indices, color_ranges: colorRanges, color_values: colorValues, solid, warning} = mesh;
    const {thread_ranges: threadRanges, thread_v: threadV} = mesh;
    mesh.free();
    buffers.push(positions.buffer, normals.buffer, indices.buffer, colorRanges.buffer, colorValues.buffer,
        threadRanges.buffer, threadV.buffer);
    return {positions, normals, indices, colorRanges, colorValues, threadRanges, threadV, solid, warning};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  优先使用保存时的组件网格，缺失时仅向本次打开的伴随文件请求零件。
//Params: [IN] content 装配原件
//        [OUT] buffers 网格缓冲区
//Result: 局部网格、实例与未解析组件提示
async function readAssembly(content, buffers) {
    const scene = decode_assembly(content);
    const meshes = [];
    const instances = [];
    const sources = new Map();
    let missing = 0;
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
                        part = decode('sldprt', new Uint8Array(bytes));
                    } catch (error) {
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
    scene.free();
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
        const response = await fetch(new URL('../libs/part/swz_part_viewer_bg.wasm.gz?v=4', import.meta.url));
        if (!response.ok) {
            throw new Error('零件解析器加载失败，HTTP ' + response.status);
        }
        // 若服务器已标明 gzip，浏览器会自动解压；普通静态资源由工作线程解压。
        const bytes = response.headers.get('Content-Encoding') === 'gzip' ? response.body
            : response.body.pipeThrough(new DecompressionStream('gzip'));
        const module = new Response(bytes, {headers: {'Content-Type': 'application/wasm'}});
        await init({module_or_path: module});
        const buffers = [];
        const content = new Uint8Array(data.content);
        const result = data.extension === 'sldasm' ? await readAssembly(content, buffers)
            : readMesh(decode(data.extension, content), buffers);
        self.postMessage(result, buffers);
    } catch (error) {
        console.error(error);
        // 避免把零件中的字段作为 HTML 显示，原文件中的字段只输出到控制台。
        self.postMessage({error: '无法解析该零件，请检查文件版本和内容。'});
    }
};
