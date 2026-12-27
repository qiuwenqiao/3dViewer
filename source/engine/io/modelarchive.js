//////////////////////////////////////////////////////////////////////////
//Desc:  依据 ZIP 中央目录定位 3MF、FCStd 和 AMF 所引用的部件，未打开的成员不解密。
import { Inflate, strFromU8, unzipSync } from 'fflate';
import { ReadBytes } from './rangeinput.js';

const crcTable = Uint32Array.from ({ length : 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    return value;
});

//////////////////////////////////////////////////////////////////////////
//Desc:  读取定长记录，并检查 ZIP 记录签名。
//Params: [IN] source 文件句柄，[IN] at 偏移，[IN] length 记录长度，[IN] signature 记录签名
//Result: 记录视图，长度或签名异常时中止导入。
function Header (source, at, length, signature)
{
    const bytes = ReadBytes (source, at, length);
    const view = new DataView (bytes.buffer, bytes.byteOffset, length);
    if (view.getUint32 (0, true) !== signature) throw new Error ('模型压缩包目录损坏');
    return view;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从末尾定位包含可选注释的真实目录结束记录。
//Params: [IN] source 输入文件
//Result: 中央目录起点、长度和成员数，拒绝分卷文件。
function Directory (source)
{
    const end = source.byteLength - 22;
    for (let pos = end; pos >= Math.max (0, end - 65535);) {
        const start = Math.max (0, end - 65535, pos === end ? end : pos - 511);
        const bytes = ReadBytes (source, start, pos - start + 22);
        const view = new DataView (bytes.buffer, bytes.byteOffset, bytes.length);
        for (let i = pos - start; i >= 0; i--) {
            if (view.getUint32 (i, true) !== 0x06054b50 || view.getUint16 (i + 20, true) !== end - start - i) continue;
            if (view.getUint32 (i + 4, true) !== 0 || view.getUint16 (i + 8, true) !== view.getUint16 (i + 10, true)) {
                throw new Error ('不支持分卷模型压缩包');
            }
            const count = view.getUint16 (i + 10, true);
            const size = view.getUint32 (i + 12, true);
            const offset = view.getUint32 (i + 16, true);
            if (count !== 65535 && size !== 0xffffffff && offset !== 0xffffffff) return { count, size, offset };
            const locator = Header (source, start + i - 20, 20, 0x07064b50);
            const zip64 = Header (source, Number (locator.getBigUint64 (8, true)), 56, 0x06064b50);
            if (zip64.getBigUint64 (16, true) !== 0n) throw new Error ('不支持分卷模型压缩包');
            return {
                count : Number (zip64.getBigUint64 (32, true)),
                size : Number (zip64.getBigUint64 (40, true)),
                offset : Number (zip64.getBigUint64 (48, true))
            };
        }
        pos = start - 1;
    }
    throw new Error ('找不到模型压缩包目录');
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 ZIP64 扩展字段的规定顺序替换溢出的大小和偏移。
//Params: [IN] bytes 扩展字段，[IN/OUT] entry 成员位置与大小
function ReadExtended (bytes, entry)
{
    const view = new DataView (bytes.buffer, bytes.byteOffset, bytes.length);
    for (let at = 0; at + 4 <= bytes.length;) {
        const size = view.getUint16 (at + 2, true);
        if (view.getUint16 (at, true) === 1) {
            const end = at + 4 + size;
            at += 4;
            for (const key of ['size', 'compressed', 'offset']) {
                if (entry[key] !== 0xffffffff) continue;
                if (at + 8 > end) throw new Error ('ZIP64 字段不完整');
                entry[key] = Number (view.getBigUint64 (at, true));
                at += 8;
            }
            return;
        }
        at += 4 + size;
    }
    throw new Error ('缺少 ZIP64 扩展字段');
}

//////////////////////////////////////////////////////////////////////////
//Desc:  逐块解压单个被引用的成员，核对名称、长度和校验和。
//Params: [IN] source 输入文件，[IN] entry 部件元数据，[IN] limit 中央目录起点
//Result: 当前部件的内容，损坏时中止解析。
function OpenMember (source, entry, limit)
{
    const local = Header (source, entry.offset, 30, 0x04034b50);
    const nameSize = local.getUint16 (26, true);
    const start = entry.offset + 30 + nameSize + local.getUint16 (28, true);
    if (start + entry.compressed > limit || local.getUint16 (8, true) !== entry.method ||
        (local.getUint16 (6, true) & 1) || (entry.flags & 1) || ![0, 8].includes (entry.method) ||
        strFromU8 (ReadBytes (source, entry.offset + 30, nameSize), !(entry.flags & 2048)) !== entry.name) {
        throw new Error ('无效或不支持的模型压缩成员');
    }
    // 先按实际解压进度收集输出，避免直接按损坏的声明长度分配内存。
    const chunks = [];
    let written = 0, crc = -1;
    const accept = bytes => {
        written += bytes.length;
        if (written > entry.size) throw new Error ('模型压缩成员超出声明长度');
        for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
        chunks.push (bytes);
    };
    const inflater = entry.method === 8 ? new Inflate (accept) : null;
    for (let i = 0; i < entry.compressed;) {
        const n = Math.min (16384, entry.compressed - i);
        const bytes = ReadBytes (source, start + i, n);
        i += n;
        if (inflater) inflater.push (bytes, i === entry.compressed);
        else accept (bytes);
    }
    if (written !== entry.size || ((~crc) >>> 0) !== entry.crc) throw new Error ('模型压缩成员校验失败');
    if (chunks.length === 1) return chunks[0];
    const result = new Uint8Array (written);
    let pos = 0;
    for (const chunk of chunks) {
        result.set (chunk, pos);
        pos += chunk.length;
    }
    return result;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  建立按名称访问的只读目录，取值才读取成员，重复访问重新解密。
//Params: [IN] source 模型压缩包
//Result: 保持原导入器按名称查找和枚举的行为，不在目录中保存成员正文。
export function ModelArchive (source)
{
    if (!source.readAt) return unzipSync (new Uint8Array (source));
    const { offset, size, count } = Directory (source);
    if (offset + size > source.byteLength || count > size / 46) throw new Error ('模型压缩包目录越界');
    let pos = offset;
    const files = Object.create (null);
    for (let i = 0; i < count; i++) {
        const header = Header (source, pos, 46, 0x02014b50);
        const nameSize = header.getUint16 (28, true);
        const extraSize = header.getUint16 (30, true);
        const flags = header.getUint16 (8, true);
        const entry = {
            flags, method : header.getUint16 (10, true), crc : header.getUint32 (16, true),
            compressed : header.getUint32 (20, true), size : header.getUint32 (24, true),
            offset : header.getUint32 (42, true),
            name : strFromU8 (ReadBytes (source, pos + 46, nameSize), !(flags & 2048))
        };
        if ([entry.compressed, entry.size, entry.offset].includes (0xffffffff)) {
            ReadExtended (ReadBytes (source, pos + 46 + nameSize, extraSize), entry);
        }
        pos += 46 + nameSize + extraSize + header.getUint16 (32, true);
        if (pos > offset + size) throw new Error ('模型压缩包目录不完整');
        Object.defineProperty (files, entry.name, {
            enumerable : true, configurable : true, get : () => OpenMember (source, entry, offset)
        });
    }
    return files;
}
