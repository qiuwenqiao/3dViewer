//////////////////////////////////////////////////////////////////////////
//Desc:  增量解析受控 glTF 和 BIM 的 JSON，按标记构建对象，避免保留整份源文本。
import { TextChunks } from './rangeinput.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  按需产生 JSON 结构符、字符串及数值，字符串转义和数值格式由原生解析器校验。
//Params: [IN] source 受控文件
//Result: 依次产生原始标记，遇到未闭合字符串时抛错。
function * Tokens (source)
{
    let token = '', quoted = false, escape = false;
    for (const chunk of TextChunks (source)) {
        let start = 0;
        for (let pos = 0; pos < chunk.length; pos++) {
            const c = chunk[pos];
            if (quoted) {
                if (escape) escape = false;
                else if (c === '\\') escape = true;
                else if (c === '"') {
                    quoted = false;
                    yield token + chunk.slice (start, pos + 1);
                    token = '';
                    start = pos + 1;
                }
            } else if (' \r\n\t{}[]:,"'.includes (c)) {
                if (token || pos !== start) yield token + chunk.slice (start, pos);
                token = '';
                quoted = c === '"';
                start = quoted ? pos : pos + 1;
                if ('{}[]:,'.includes (c)) yield c;
            }
        }
        token += chunk.slice (start);
    }
    if (quoted) throw new SyntaxError ('JSON 字符串不完整');
    if (token) yield token;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在解析器消费标记时驱动文件读取，保留 JSON.parse 的重复键和特殊属性名行为。
//Params: [IN] source 文件缓冲或读取接口
//Result: 已构建的 JSON 值，结构异常或存在多余内容时抛错。
export function ReadJson (source)
{
    if (!source.readAt) return JSON.parse (new TextDecoder ().decode (source));
    const tokens = Tokens (source);
    const next = () => tokens.next ().value;

    //////////////////////////////////////////////////////////////////////////
    //Desc:  递归消费单个值，包括其直接子项和闭合符号。
    //Params: [IN] first 首个标记
    //Result: 完整的对象、数组或标量。
    function Value (first)
    {
        if (first !== '{' && first !== '[') return JSON.parse (first);
        const object = first === '{';
        const result = object ? {} : [];
        const close = object ? '}' : ']';
        let current = next ();
        if (current === close) return result;
        for (;;) {
            if (object) {
                if (!current?.startsWith ('"') || next () !== ':') throw new SyntaxError ('无效的 JSON 属性');
                const key = JSON.parse (current);
                Object.defineProperty (result, key, {
                    value : Value (next ()), configurable : true, enumerable : true, writable : true
                });
            } else {
                result.push (Value (current));
            }
            const separator = next ();
            if (separator === close) return result;
            if (separator !== ',') throw new SyntaxError ('无效的 JSON 分隔符');
            current = next ();
        }
    }

    const result = Value (next ());
    if (next () !== undefined) throw new SyntaxError ('JSON 存在多余内容');
    return result;
}
