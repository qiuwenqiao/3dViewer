//////////////////////////////////////////////////////////////////////////
//Desc:  从受控 DAE/AMF 的 UTF-8 片段构造离线 XML 树，原始文件不进入 Blob。
import { TextChunks } from './rangeinput.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  找到跨区间标签的末尾，跳过引号中的大于号和注释内的标签。
//Params: [IN] text 当前片段，[IN] start 左尖括号位置
//Result: 标记结束后的下标，不完整时为 -1。
function MarkupEnd (text, start)
{
    const end = text.startsWith ('<!--', start) ? '-->' :
        text.startsWith ('<![CDATA[', start) ? ']]>' :
        text.startsWith ('<?', start) ? '?>' : null;
    if (end) {
        const at = text.indexOf (end, start + 2);
        return at < 0 ? -1 : at + end.length;
    }
    let quote = null;
    for (let pos = start + 1; pos < text.length; pos++) {
        const c = text[pos];
        if (quote) {
            if (c === quote) quote = null;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '>') return pos + 1;
    }
    return -1;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  由浏览器校验带属性的标签并解析实体引用，元素保留父级的命名空间。
//Params: [IN] source 受控文件
//Result: 供 Three.js 读取的 XML 文档，结构异常时停止导入。
export function ReadModelXml (source)
{
    const doc = document.implementation.createDocument (null, null);
    const parser = new DOMParser ();
    let parent = doc;
    const stack = [];
    let namespaces = '';
    const invalid = () => new SyntaxError ('模型 XML 格式错误');

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将文本节点加入当前元素，处理片段间的字符实体。
    //Params: [IN] value XML 字符数据
    function AppendText (value)
    {
        if (!value) return;
        if (parent === doc) {
            if (value.trim ()) throw invalid ();
            return;
        }
        if (value.includes ('&')) {
            const fragment = parser.parseFromString ('<r>' + value + '</r>', 'application/xml');
            if (fragment.querySelector ('parsererror')) throw invalid ();
            value = fragment.documentElement.textContent;
        }
        parent.appendChild (doc.createTextNode (value));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按开始和结束标签维护元素栈，禁止外部实体和文档类型声明。
    //Params: [IN] tag 已闭合的 XML 标记
    function Markup (tag)
    {
        if (tag.startsWith ('<?') || tag.startsWith ('<!--')) return;
        if (tag.startsWith ('<![CDATA[')) {
            parent.appendChild (doc.createCDATASection (tag.slice (9, -3)));
            return;
        }
        if (tag.startsWith ('<!')) throw invalid ();
        if (tag.startsWith ('</')) {
            if (parent === doc || parent.nodeName !== tag.slice (2, -1).trimEnd ()) throw invalid ();
            parent = parent.parentNode;
            namespaces = stack.pop ();
            return;
        }
        const empty = tag.endsWith ('/>');
        const simple = /^<([a-zA-Z_][\w.-]*)\/?>$/.exec (tag);
        let element;
        let inherited = namespaces;
        if (simple) {
            element = doc.createElementNS (parent.namespaceURI || null, simple[1]);
        } else {
            const single = empty ? tag : tag.slice (0, -1) + '/>';
            const parsed = parser.parseFromString ('<r' + namespaces + '>' + single + '</r>', 'application/xml');
            if (parsed.querySelector ('parsererror') || !parsed.documentElement.firstElementChild) throw invalid ();
            element = doc.importNode (parsed.documentElement.firstElementChild, false);
            if (tag.includes ('xmlns')) {
                const scope = new Map ();
                for (const node of [parsed.documentElement, element]) {
                    for (const attr of node.attributes) {
                        if (attr.name === 'xmlns' || attr.prefix === 'xmlns') scope.set (attr.name, attr.value);
                    }
                }
                inherited = Array.from (scope, ([name, url]) =>
                    ' ' + name + '="' + url.replaceAll ('&', '&amp;').replaceAll ('"', '&quot;').replaceAll ('<', '&lt;') + '"').join ('');
            }
        }
        parent.appendChild (element);
        if (!empty) {
            stack.push (namespaces);
            namespaces = inherited;
            parent = element;
        }
    }

    let tail = '';
    for (const chunk of TextChunks (source)) {
        const text = tail + chunk;
        let pos = 0;
        while (pos < text.length) {
            const start = text.indexOf ('<', pos);
            if (start < 0) {
                const last = text.lastIndexOf ('&');
                const stop = last >= pos && text.indexOf (';', last) === -1 ? last : text.length;
                AppendText (text.slice (pos, stop));
                pos = stop;
                break;
            }
            AppendText (text.slice (pos, start));
            pos = start;
            const end = MarkupEnd (text, start);
            if (end < 0) break;
            Markup (text.slice (start, end));
            pos = end;
        }
        tail = text.slice (pos);
    }
    if (tail || parent !== doc || !doc.documentElement) throw invalid ();
    return doc;
}
