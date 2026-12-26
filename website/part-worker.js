//////////////////////////////////////////////////////////////////////////
//Desc:  按需加载零件解码模块，将可渲染的网格交给查看器主线程。

import init, {decode} from '../libs/part/swz_part_viewer.js?v=3';

//////////////////////////////////////////////////////////////////////////
//Desc:  每个工作线程只处理一个零件，导入结束后由查看器释放线程和 WASM 内存。
//Params: [IN] data 零件的扩展名和原始字节
self.onmessage = async ({data}) => {
    try {
        const response = await fetch(new URL('../libs/part/swz_part_viewer_bg.wasm.gz?v=3', import.meta.url));
        if (!response.ok) {
            throw new Error('零件解析器加载失败，HTTP ' + response.status);
        }
        // 若服务器已标明 gzip，浏览器会自动解压；普通静态资源由工作线程解压。
        const bytes = response.headers.get('Content-Encoding') === 'gzip' ? response.body
            : response.body.pipeThrough(new DecompressionStream('gzip'));
        const module = new Response(bytes, {headers: {'Content-Type': 'application/wasm'}});
        await init({module_or_path: module});
        const mesh = decode(data.extension, new Uint8Array(data.content));
        const {positions, normals, indices, color_ranges: colorRanges, color_values: colorValues, solid, warning} = mesh;
        const {thread_ranges: threadRanges, thread_v: threadV} = mesh;
        mesh.free();
        self.postMessage({positions, normals, indices, colorRanges, colorValues, threadRanges, threadV, solid, warning},
            [positions.buffer, normals.buffer, indices.buffer, colorRanges.buffer, colorValues.buffer,
                threadRanges.buffer, threadV.buffer]);
    } catch (error) {
        console.error(error);
        // 避免把零件中的字段作为 HTML 显示，原文件中的字段只输出到控制台。
        self.postMessage({error: '无法解析该零件，请检查文件版本和内容。'});
    }
};
