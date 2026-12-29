//////////////////////////////////////////////////////////////////////////
//Desc:  为模型导入器统一读取本地字节和受控文件，文件层不保留读出的明文。

const exchangeDecoder = new TextDecoder ('latin1');

//////////////////////////////////////////////////////////////////////////
//Desc:  以单字节字符保留 STEP、IGES 记录的原始编码，避免按字节展开大批函数参数。
//Params: [IN] bytes 本次读取的记录片段
//Result: 每个字符的数值等于对应原始字节。
export function ExchangeText (bytes)
{
    const text = exchangeDecoder.decode (bytes);
    // 浏览器按 Windows-1252 解释 latin1，仅对被映射到高位的字符回退。
    return /[^\x00-\xff]/.test (text) ? String.fromCharCode (...bytes) : text;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取一个已知长度的字段或记录，拒绝超出文件的声明。
//Params: [IN] source 文件或范围句柄，[IN] offset 字节偏移，[IN] length 字节数
//Result: 精确长度的字节视图。本地文件借用原缓冲，受控文件只分配本次请求。
export function ReadBytes (source, offset, length)
{
    if (!Number.isSafeInteger (offset) || !Number.isSafeInteger (length) ||
        offset < 0 || length < 0 || length > source.byteLength - offset) {
        throw new RangeError ('模型数据范围越界');
    }
    if (!source.readAt) {
        return ArrayBuffer.isView (source)
            ? new Uint8Array (source.buffer, source.byteOffset + offset, length)
            : new Uint8Array (source, offset, length);
    }
    const bytes = new Uint8Array (source.readAt (offset, length));
    if (bytes.byteLength !== length) throw new Error ('模型数据读取不完整');
    return bytes;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 DataView 的标量操作映射到相同的字节范围，跳过字段不产生读取。
//Params: [IN] source 文件缓冲或范围句柄
//Result: 支持模型所用标量方法的数据视图。
export function BinaryView (source)
{
    if (!source.readAt) return new DataView (source);
    const view = { byteLength : source.byteLength };
    for (const [type, size] of Object.entries ({
        Int8 : 1, Uint8 : 1, Int16 : 2, Uint16 : 2, Int32 : 4, Uint32 : 4, Float32 : 4, Float64 : 8
    })) {
        const method = 'get' + type;
        view[method] = (offset, littleEndian) => {
            const bytes = ReadBytes (source, offset, size);
            return new DataView (bytes.buffer, bytes.byteOffset, size)[method] (0, littleEndian);
        };
    }
    return view;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  增量解码 UTF-8，保留跨区间的半个字符，不将输入拼成整份文本。
//Params: [IN] source 文件输入，[IN] offset 首个字节偏移
//Result: 依次产生文本片段。
export function * TextChunks (source, offset = 0)
{
    const decoder = new TextDecoder ();
    while (offset < source.byteLength) {
        // 首次单独识别 BOM，后续从正文位置连续读取。
        const size = Math.min (offset === 0 ? 3 : 16384, source.byteLength - offset);
        const data = ReadBytes (source, offset, size);
        offset += size;
        const text = decoder.decode (data, { stream : true });
        if (source.readAt) data.fill (0);
        if (text.length) yield text;
    }
    const last = decoder.decode ();
    if (last.length) yield last;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  以 CR、LF 或 CRLF 分行，保留跨解码片段的未完行。
//Params: [IN] source 输入，[IN] offset 正文起点
//Result: 依次产生原始行，不含换行符。
export function * TextLines (source, offset = 0)
{
    let tail = '';
    let cr = false;
    for (let text of TextChunks (source, offset)) {
        if (cr && text.startsWith ('\n')) text = text.slice (1);
        cr = text.endsWith ('\r');
        const lines = text.split (/\r\n?|\n/);
        lines[0] = tail + lines[0];
        tail = lines.pop ();
        yield * lines;
    }
    if (tail) yield tail;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  顺序处理 OBJ、MTL、OFF 和 STL 的非空行。
//Params: [IN] source 文件输入，[IN] onLine 当前行的解析回调
export function ReadModelLines (source, onLine)
{
    for (const line of TextLines (source)) {
        const value = line.trim ();
        if (value) onLine (value);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 PLY 行提供字段，保留整行注释的原有识别规则。
//Params: [IN] source 文件输入，[IN] offset 正文起点
//Result: 顺序产生标量或注释匹配项。
export function * PlyTokens (source, offset)
{
    for (const line of TextLines (source, offset)) {
        yield * line.matchAll (/^[ \t]*comment\b[^\r\n]*|\S+/g);
    }
}
