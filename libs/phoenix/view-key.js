//////////////////////////////////////////////////////////////////////////
//Desc:  核对 SWZ 预览封装并请求当前 WASM 实例的授权。只传输公钥、密文和封装密钥。

//////////////////////////////////////////////////////////////////////////
//Desc:  判断是否为受控模型或图纸，保留原有本地文件入口。
//Params: [IN] bytes 模型或图纸输入
//Result: 有版本化的 SWZ 封装标记时为真。
export function requiresSource(bytes) {
  if (bytes.length < 8) return false;
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  return /^SWZPHX0[123]$/.test(magic) || magic === 'SWZ3DS01' || magic === 'SWZ3DP01';
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按原始长度计入模型或图纸与外部参照预算，不将文件头算作模型或图纸。
//Params: [IN] bytes 本地原图、受控密文或前缀，[IN] total 完整文件字节数
//Result: 原图字节数，封装不完整时拒绝。
export function logicalSize(bytes, total = bytes.length) {
  if (!requiresSource(bytes)) return total;
  if (bytes[3] === 0x33) {
    if (bytes[5] !== 0x53 || bytes.length < 64) throw new Error('缺少文件会话信息');
    const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true);
    const count = Math.ceil(size / 65536);
    if (!size || size > 500 * 1024 * 1024 || total < 128 + count * 25 || total > 128 + size + count * 24)
      throw new Error('文件分块长度不符');
    return size;
  }
  if (bytes.length < 64 || total < 576) throw new Error('预览模型或图纸头部不完整');
  const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true);
  if (bytes[7] === 0x33) {
    if (!n || n > 500 * 1024 * 1024 || total <= 576 || total > 64 + 16 * 1024 * 1024 + n + Math.floor(n / 128) + 1024)
      throw new Error('压缩图纸长度不符');
    return n;
  }
  if (bytes[7] === 0x32) {
    const count = Math.ceil(n / (256 * 1024));
    if (!n || n > 500 * 1024 * 1024 || total < 576 + count * 5 || total > 64 + 16 * 1024 * 1024 + n + count * 4)
      throw new Error('压缩图纸长度不符');
    return n;
  }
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
  return logicalSize(new Uint8Array(await file.slice(0, 64).arrayBuffer()), file.size);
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
  logicalSize(bytes);
  const sid = hex(bytes.subarray(12, 28));
  const id = new DataView(bytes.buffer, bytes.byteOffset).getUint32(28, true);
  const key = new Key();
  try {
    const path = '/api/view-sessions/' + sid + (id === 0xffffffff ? '/glb' : '/files/f' + id);
    if (bytes[3] === 0x33) {
      const csrf = hex(bytes.subarray(32, 48)).replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
      const response = await fetch(path + '/grant', {
        method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'same-origin',
        headers: {
          'X-SWZ-Model-Format': 'SWZ3DP01', 'X-SWZ-Model-Pack': hex(bytes.subarray(72, 88)),
          'X-SWZ-CAD-Key': hex(key.public_key()),
          ...(bytes[52] ? {'X-CSRF-Token': csrf} : {}),
        },
      });
      if (response.status !== 200) throw new Error('文件授权已失效或没有权限，请重新打开');
      const sealed = new Uint8Array(await response.arrayBuffer());
      const expires = Number(response.headers.get('X-SWZ-Expires'));
      if (sealed.length !== 80 || !Number.isSafeInteger(expires) || expires <= Date.now() / 1000)
        throw new Error('文件授权格式或有效期无效');
      const grant = new Uint8Array(88);
      new DataView(grant.buffer).setBigUint64(0, BigInt(expires), true);
      grant.set(sealed, 8);
      return {key, grant};
    }
    const response = await fetch(path, {
      cache: 'no-store', redirect: 'error', credentials: 'same-origin',
      headers: {
        'X-SWZ-CAD-Key': hex(key.public_key()),
        ...(bytes[7] === 0x32 ? { 'X-SWZ-CAD-Compression': 'zstd-block-v1' } : {}),
        ...(bytes[7] === 0x33 ? { 'X-SWZ-CAD-Compression': 'zstd-frame-v1' } : {}),
      },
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

//////////////////////////////////////////////////////////////////////////
//Desc:  在目标解析实例内打开文件，每次重新向 RustSwz 申请授权，普通数据保留直接读取路径。
//Params: [IN] bytes 文件输入，[IN] module 当前解析器的 WASM 绑定
//Result: 普通输入返回 null，范围读取器交给调用者消费或释放，授权错误原样传播。
export async function openSource(bytes, module) {
  if (!requiresSource(bytes)) return null;
  const {key, grant} = await requestGrant(bytes, module.ViewKey);
  return new module.FileSource(bytes, key, grant);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为已有两种 ABI 的解析器选择输入方式。回调接管文件句柄，异常时也要释放。
//Params: [IN] bytes 缓存，[IN] module 当前实例，[IN] local 字节入口，[IN] ranged 文件入口
//Result: 当前导入的结果。打开失败与解析失败分开报告。
export async function readFile(bytes, module, local, ranged) {
    let source;
    try {
        source = await openSource(bytes, module);
    } catch (cause) {
        throw new FileOpenError(cause instanceof Error ? cause.message : String(cause), {cause});
    }
    return source ? ranged(source) : local(bytes);
}

export class FileOpenError extends Error {}

//////////////////////////////////////////////////////////////////////////
//Desc:  关联文件出错时只允许普通可选引用降级为缺件，受控文件必须整组失败。
//Params: [IN] bytes 引用原始输入，[IN] error 引用读取或解析错误
export function checkOptionalFile(bytes, error) {
    if (error instanceof FileOpenError || requiresSource(bytes)) throw error;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  打开同一模型的受控文件，全部授权后才允许解析，普通文件直接透传。
//Params: [IN] files 主文件和伴随文件，[IN] loadModule 按需加载范围读取绑定
//        [IN] kernelBuffer 由内核接管的原始主文件，其他格式省略
//Result: 返回本次导入的读取和清理接口，纯明文时返回 null。
export async function openModelFiles(files, loadModule, kernelBuffer = null) {
    const buffers = new Set(files.map(file => file.content).filter(buffer =>
        buffer && requiresSource(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 8)))));
    // 主文件在真正消费它的内核中统一打开，页面只管理其余文件。
    buffers.delete(kernelBuffer);
    if (!buffers.size) return null;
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
        if (buffers.size) {
            const {default: init, ViewKey, PhoenixFile} = await loadModule();
            await init();
            for (const buffer of buffers) {
                const data = new Uint8Array(buffer);
                const byteLength = logicalSize(data);
                const {key, grant} = await requestGrant(data, ViewKey);
                const handle = new PhoenixFile(data, key, grant);
                opened.set(buffer, {byteLength, handle, sourceBuffer: buffer, readAt: (offset, length) => handle.read_at(offset, length).buffer});
            }
        }
        return {read, close};
    } catch (error) {
        close();
        throw error;
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  让普通和受控模型共用当前解析实例的只读文件接口。
//Params: [IN] input 输入字节或已有的范围读取器，[IN] module 本次解析使用的内核
//Result: 调用者负责关闭返回句柄，借用的外部读取器保留原有所有权。
export async function openKernelSource(input, module) {
    if (input.readAt) return {byteLength: input.byteLength, readAt: input.readAt.bind(input), close() {}};
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    return module.openKernelFile(bytes, requiresSource(bytes) ? requestGrant : null);
}

export const OUT_OF_MEMORY_ERROR = '可用内存不足，无法打开此文件。';

const trackedWasmMemories = new Set();
let wasmGuardInstalled = false;

//////////////////////////////////////////////////////////////////////////
//Desc:  统计仍存活的 WASM 实例导出的最大线性内存，仅供诊断。
export function lastWasmMemoryBytes() {
    let max = 0;
    for (const ref of trackedWasmMemories) {
        const memory = ref.deref();
        if (memory) max = Math.max(max, memory.buffer.byteLength);
        else trackedWasmMemories.delete(ref);
    }
    return max;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  堆大小、越界和 unreachable 都不能说明分配失败。兼容旧调用方传入的堆大小。
export function isOutOfMemoryError(error) {
    const msg = String(error?.message ?? error ?? '');
    return /内存不足|内存预算不足|超出内存预算|内存分配失败/.test(msg) ||
        /\b(out of memory|not enough memory|bad_alloc|cannot enlarge memory|maximum memory size exceeded)\b/i.test(msg) ||
        /\b(memory|array buffer|arraybuffer|heap) allocation( of \d+ bytes)? failed\b/i.test(msg);
}

function attachMemoryInstance(result) {
    if (typeof WeakRef === 'undefined') return result;
    const instance = result.instance ?? result;
    for (const memory of Object.values(instance.exports)) {
        if (memory instanceof WebAssembly.Memory) {
            trackedWasmMemories.add(new WeakRef(memory));
        }
    }
    return result;
}

function wrapWasmImports(imports) {
    if (!imports || typeof imports !== 'object') return imports;
    let wrapped;
    // 只覆盖 Emscripten 扩容入口，保留原导入表及其只读属性。
    for (const [name, {value: ns}] of Object.entries(Object.getOwnPropertyDescriptors(imports))) {
        if (!ns || typeof ns !== 'object') continue;
        let overrides;
        for (const [key, {value: fn}] of Object.entries(Object.getOwnPropertyDescriptors(ns))) {
            if (typeof fn !== 'function' || fn.length !== 1) continue;
            const source = Function.prototype.toString.call(fn);
            if (!/\bgrowMemory\s*\(/.test(source) || !/\bgetHeapMax\s*\(/.test(source)) continue;
            const guarded = requestedSize => {
                const grown = fn(requestedSize);
                if (grown === false || grown === 0) throw new RangeError(OUT_OF_MEMORY_ERROR);
                return grown;
            };
            overrides ??= Object.create(ns);
            Object.defineProperty(overrides, key, {value: guarded});
        }
        if (overrides) {
            wrapped ??= Object.create(imports);
            Object.defineProperty(wrapped, name, {value: overrides});
        }
    }
    return wrapped ?? imports;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  不人为设限，允许内核尽最大可能使用设备可用内存；仅在浏览器实际扩容失败时
//       干净抛出 JS 异常，避免 C++ 空指针解引用误报文件损坏。
export function installWasmMemoryGuard() {
    if (wasmGuardInstalled || typeof WebAssembly === 'undefined') return;
    wasmGuardInstalled = true;
    const rawInstantiate = WebAssembly.instantiate.bind(WebAssembly);
    WebAssembly.instantiate = (source, imports) =>
        rawInstantiate(source, wrapWasmImports(imports)).then(attachMemoryInstance);
    if (typeof WebAssembly.instantiateStreaming === 'function') {
        const rawStreaming = WebAssembly.instantiateStreaming.bind(WebAssembly);
        WebAssembly.instantiateStreaming = (source, imports) =>
            rawStreaming(source, wrapWasmImports(imports)).then(attachMemoryInstance);
    }
}
