//////////////////////////////////////////////////////////////////////////
//Desc:  为一次三维导入管理受控文件的读取句柄，文件列表始终保存原始输入。
import {drawingSize, protectedDrawing, requestGrant} from '../libs/phoenix/preview-key.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  打开同一模型的受控文件，全部授权后才允许解析，普通文件直接透传。
//Params: [IN] files 主文件和伴随文件
//Result: 返回本次导入的读取和清理接口，纯明文时返回 null。
export async function openInput(files) {
    const buffers = new Set(files.map(file => file.content).filter(buffer =>
        buffer && protectedDrawing(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 8)))));
    if (!buffers.size) return null;
    const {default: init, PreviewKey, PhoenixFile} = await import('../libs/phoenix/cad_input.js');
    await init();
    const opened = new Map();

    //////////////////////////////////////////////////////////////////////////
    //Desc:  导入成功、解析错误或授权失败时，清理临时输入和密钥上下文。
    function close() {
        for (const source of opened.values()) source.handle.free();
        opened.clear();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  文件列表保留密文，受控解析器只拿到范围接口，普通文件直接透传。
    //Params: [IN] buffer 文件列表中的原始输入
    //Result: 已授权的读取句柄或普通文件。
    function read(buffer) {
        return opened.get(buffer) ?? buffer;
    }

    try {
        for (const buffer of buffers) {
            const data = new Uint8Array(buffer);
            const byteLength = drawingSize(data);
            const {key, grant} = await requestGrant(data, PreviewKey);
            const handle = new PhoenixFile(data, key, grant);
            opened.set(buffer, {byteLength, handle, ciphertext: buffer, readAt: (offset, length) => handle.read_at(offset, length).buffer});
        }
        return {read, close};
    } catch (error) {
        close();
        throw error;
    }
}
