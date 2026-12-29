//////////////////////////////////////////////////////////////////////////
//Desc:  顺序解析 STEP 交换记录，以实体索引向 OCCT 提供可定位的输入，不回读原文件。
import { ExchangeText } from '../io/rangeinput.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  按记录分隔符切分交换文件，跨块保留未结束的字符串和注释。
//Params: [IN] source 普通或受控文件的范围句柄
//Result: 顺序产生实体编号、实体内容及头尾控制语句，保留原始名称编码。
export function * StepRecords (source)
{
    let pending = '', quoted = false, comment = false, scanned = 0;
    for (let at = 0; at < source.byteLength;) {
        const count = Math.min (source.byteLength - at, at === 0 ? 32 : 16384);
        const part = new Uint8Array (source.readAt (at, count));
        at += count;
        try {
            if (part.length !== count) throw Error ('STEP 读取不完整');
            // 每个字符对应一个字节。产品名可能不是 UTF-8，传给内核时不重编码。
            pending += ExchangeText (part);
        } finally {
            part.fill (0);
        }
        let start = 0;
        for (; scanned < pending.length; scanned++) {
            const ch = pending[scanned];
            if ((ch === '/' || ch === '*') && scanned + 1 === pending.length && at < source.byteLength) break;
            if (comment) {
                if (ch === '*' && pending[scanned + 1] === '/') {
                    comment = false;
                    scanned++;
                }
            } else if (ch === "'") {
                quoted = !quoted;
            } else if (!quoted && ch === '/' && pending[scanned + 1] === '*') {
                comment = true;
                scanned++;
            } else if (!quoted && ch === ';') {
                const line = pending.slice (start, scanned).trim ();
                start = scanned + 1;
                const match = /^(?:\/\*[\s\S]*?\*\/\s*)*(#\d+)\s*=\s*/.exec (line);
                if (match) {
                    yield { id: match[1], value: line.slice (match[0].length) };
                } else {
                    yield { id: null, value: line };
                }
            }
        }
        pending = pending.slice (start);
        scanned -= start;
    }
    if (pending.trim ()) yield { id: null, value: pending, tail: true };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将修正后的实体顺序映射为只读文件，直接按 OCCT 的目标地址和区间输出。
//Params: [IN] records 已解析的实体和控制语句，顺序与交换文件一致
//        [IN] indexStyle 建立区间索引时同步登记实体样式的回调
//Result: 供本次 OCCT 解析使用的虚拟文件，不拼接整份文件或持有原文件句柄。
export function StepFile (records, indexStyle)
{
    let byteLength = 0;
    const ends = new Uint32Array (records.length);
    for (let i = 0; i < records.length; ++i) {
        const entry = records[i];
        indexStyle (entry);
        byteLength += (entry.id ? entry.id.length + 1 : 0) + entry.value.length + (entry.tail ? 0 : 2);
        if (byteLength > 0xffffffff) throw Error ('STEP 实体数据超出内核地址范围');
        ends[i] = byteLength;
    }
    return {
        byteLength,
        //////////////////////////////////////////////////////////////////////////
        //Desc:  根据记录结束位置定位，跨记录读取时仅生成本次触及的语句。
        //Params: [IN] at 逻辑偏移，[IN] length 字节数，[IN] ptr 内核目标地址，[OUT] heap 当前内核内存
        readInto (at, length, ptr, heap) {
            if (at < 0 || length < 0 || at + length > byteLength) throw Error ('STEP 读取越界');
            let lo = 0, hi = ends.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (ends[mid] <= at) lo = mid + 1;
                else hi = mid;
            }
            for (let i = lo; length > 0; ++i) {
                const { id, value, tail } = records[i];
                const text = (id ? id + '=' : '') + value + (tail ? '' : ';\n');
                const start = at - (i ? ends[i - 1] : 0);
                const n = Math.min (length, text.length - start);
                for (let j = 0; j < n; ++j) heap[ptr++] = text.charCodeAt (start + j);
                at += n;
                length -= n;
            }
        }
    };
}
