//////////////////////////////////////////////////////////////////////////
//Desc:  核对 SWZ 预览封装并请求当前 WASM 实例的授权。只传输公钥、密文和封装密钥。

//////////////////////////////////////////////////////////////////////////
//Desc:  判断是否为受控模型或图纸，保留原有本地文件入口。
//Params: [IN] bytes 模型或图纸输入
//Result: 有版本化的 SWZ 封装标记时为真。
export function protectedDrawing(bytes) {
  return bytes.length >= 8 && String.fromCharCode(...bytes.subarray(0, 8)) === 'SWZPHX01';
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按原始长度计入模型或图纸与外部参照预算，不将文件头算作模型或图纸。
//Params: [IN] bytes 本地原图、受控密文或前缀，[IN] total 完整文件字节数
//Result: 原图字节数，封装不完整时拒绝。
export function drawingSize(bytes, total = bytes.length) {
  if (!protectedDrawing(bytes)) return total;
  if (bytes.length < 64 || total < 576) throw new Error('预览模型或图纸头部不完整');
  const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true);
  if (!n || n > total - 576 || (total - 64 - n) % 512 !== 0 || total - 64 - n > 16 * 1024 * 1024)
    throw new Error('预览模型或图纸长度不符');
  return n;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  临界大小的模型或图纸先读短前缀，避免把凤凰卫士头长度计入解析器限制。
//Params: [IN] file 原件或宿主传入的密文文件
//Result: 返回逻辑大小，实际授权和长度由 WASM 再次校验。
export async function logicalFileSize(file) {
  if (!file.slice) return file.size;
  return drawingSize(new Uint8Array(await file.slice(0, 64).arrayBuffer()), file.size);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将二进制标识转换成请求头使用的十六进制形式。
//Params: [IN] bytes 公钥或会话标识
//Result: 小写十六进制字符串。
function hex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

//////////////////////////////////////////////////////////////////////////
//Desc:  通过原文件或转换后的 GLB 接口重新校验会话和预览权限，私钥留在 WASM 内。
//Params: [IN] bytes 包含会话和文件编号的密文，[IN] Key 目标解析器的密钥构造函数
//Result: 返回交由解析器消费的临时句柄和授权响应，拒绝或取消时释放临时密钥。
export async function requestGrant(bytes, Key) {
  drawingSize(bytes);
  const sid = hex(bytes.subarray(12, 28));
  const id = new DataView(bytes.buffer, bytes.byteOffset).getUint32(28, true);
  const key = new Key();
  try {
    const response = await fetch('/api/preview-sessions/' + sid + (id === 0xffffffff ? '/glb' : '/files/f' + id), {
      cache: 'no-store', redirect: 'error', credentials: 'same-origin',
      headers: { 'X-SWZ-CAD-Key': hex(key.public_key()) },
    });
    if (response.status !== 200) throw new Error('模型或图纸预览授权已失效或没有权限，请重新打开');
    const grant = new Uint8Array(await response.arrayBuffer());
    if (grant.length !== 72) throw new Error('模型或图纸预览授权格式无效');
    return { key, grant };
  } catch (error) {
    key.free();
    throw error;
  }
}
