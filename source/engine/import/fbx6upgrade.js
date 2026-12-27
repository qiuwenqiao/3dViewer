//////////////////////////////////////////////////////////////////////////
//Desc:  将 FBX 6.x（ASCII 与二进制）节点树升级为 FBXTreeParser 可直接消费的 FBX 7.x 结构。
import { BinaryView, ReadBytes, TextChunks } from '../io/rangeinput.js';
import { unzipSync } from 'fflate';

//////////////////////////////////////////////////////////////////////////
//Desc:  将 FBX 6 的对象名统一为 "Class::Name" 形式，兼容二进制的 "\x00\x01" 倒序写法。
//Params: [IN] raw 原始对象名字符串
//Result: 统一后的键名与去掉类型前缀的显示名
function CanonicalKey (raw)
{
    const text = String (raw ?? '');
    const sep = text.indexOf ('\x00\x01');
    if (sep >= 0) {
        const name = text.slice (0, sep);
        const cls = text.slice (sep + 2);
        return { key : cls + '::' + name, name, cls };
    }
    const colon = text.indexOf ('::');
    if (colon >= 0) {
        return { key : text, name : text.slice (colon + 2), cls : text.slice (0, colon) };
    }
    return { key : text, name : text, cls : '' };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取二进制 FBX 6.x 的单个属性值。
//Params: [IN] dv 数据视图
//        [IN/OUT] state 当前字节偏移与解码器
//Result: 解码后的 JavaScript 值
function ReadBinaryProp (dv, state)
{
    const type = String.fromCharCode (dv.getUint8 (state.offset++));
    switch (type) {
        case 'B':
        case 'C':
            return (dv.getUint8 (state.offset++) & 1) === 1;
        case 'Z':
            return dv.getUint8 (state.offset++);
        case 'Y': {
            const v = dv.getInt16 (state.offset, true);
            state.offset += 2;
            return v;
        }
        case 'I': {
            const v = dv.getInt32 (state.offset, true);
            state.offset += 4;
            return v;
        }
        case 'F': {
            const v = dv.getFloat32 (state.offset, true);
            state.offset += 4;
            return v;
        }
        case 'D': {
            const v = dv.getFloat64 (state.offset, true);
            state.offset += 8;
            return v;
        }
        case 'L': {
            const lo = dv.getUint32 (state.offset, true);
            const hi = dv.getInt32 (state.offset + 4, true);
            state.offset += 8;
            return hi * 4294967296 + lo;
        }
        case 'S':
        case 'R': {
            const len = dv.getUint32 (state.offset, true);
            state.offset += 4;
            const slice = ReadBytes (state.buffer, state.offset, len);
            state.offset += len;
            return type === 'S' ? state.decoder.decode (slice) : slice.slice ().buffer;
        }
        case 'b':
        case 'c':
        case 'd':
        case 'f':
        case 'i':
        case 'l': {
            const arrLen = dv.getUint32 (state.offset, true);
            const enc = dv.getUint32 (state.offset + 4, true);
            const compLen = dv.getUint32 (state.offset + 8, true);
            state.offset += 12;
            const elemSize = { b : 1, c : 1, i : 4, f : 4, d : 8, l : 8 }[type];
            let raw;
            if (enc === 1) {
                raw = unzipSync (ReadBytes (state.buffer, state.offset, compLen));
                state.offset += compLen;
            } else {
                const byteLen = arrLen * elemSize;
                raw = ReadBytes (state.buffer, state.offset, byteLen);
                state.offset += byteLen;
            }
            const sub = new DataView (raw.buffer, raw.byteOffset, raw.byteLength);
            const out = new Array (arrLen);
            for (let i = 0; i < arrLen; ++i) {
                if (type === 'd') out[i] = sub.getFloat64 (i * 8, true);
                else if (type === 'f') out[i] = sub.getFloat32 (i * 4, true);
                else if (type === 'i') out[i] = sub.getInt32 (i * 4, true);
                else if (type === 'l') out[i] = sub.getInt32 (i * 8 + 4, true) * 4294967296 + sub.getUint32 (i * 8, true);
                else out[i] = (sub.getUint8 (i) & 1) === 1;
            }
            return out;
        }
        default:
            throw new Error ('FBX 6 二进制属性类型未知：' + type);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  递归读取二进制 FBX 6.x 节点树。
//Params: [IN] buffer 二进制文件缓冲区
//Result: 顶层节点列表
function ReadBinary6Nodes (buffer)
{
    const dv = BinaryView (buffer);
    const state = { buffer, offset : 27, decoder : new TextDecoder () };
    const endLimit = buffer.byteLength - 13;

    function readNode ()
    {
        if (state.offset + 13 > buffer.byteLength) return null;
        const endOffset = dv.getUint32 (state.offset, true);
        const numProps = dv.getUint32 (state.offset + 4, true);
        const propListLen = dv.getUint32 (state.offset + 8, true);
        const nameLen = dv.getUint8 (state.offset + 12);
        state.offset += 13;
        const name = state.decoder.decode (ReadBytes (buffer, state.offset, nameLen));
        state.offset += nameLen;
        if (endOffset === 0) return null;
        const propEnd = state.offset + propListLen;
        const props = new Array (numProps);
        for (let i = 0; i < numProps; ++i) props[i] = ReadBinaryProp (dv, state);
        state.offset = propEnd;
        const children = [];
        while (state.offset < endOffset) {
            const child = readNode ();
            if (!child) break;
            children.push (child);
        }
        state.offset = endOffset;
        return { name, props, children };
    }

    const roots = [];
    while (state.offset < endLimit) {
        const node = readNode ();
        if (!node) break;
        roots.push (node);
    }
    return roots;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解析 ASCII FBX 6.x 节点树，支持跨行逗号数组、转义引号与块嵌套。
//Params: [IN] text FBX 6 文本内容
//Result: 顶层节点列表
function ReadAscii6Nodes (text)
{
    let pos = 0;
    const chunks = text.readAt ? TextChunks (text) : null;
    if (chunks) text = '';

    //////////////////////////////////////////////////////////////////////////
    //Desc:  保留当前词法单元跨段的部分，耗尽当前片段后再向输入取数。
    //Result: 游标处有可读字符时为真。
    function available ()
    {
        if (pos < text.length) return true;
        if (!chunks) return false;
        const next = chunks.next ();
        if (next.done) return false;
        text += next.value;
        return pos < text.length;
    }

    function skipWS ()
    {
        while (available ()) {
            const ch = text.charCodeAt (pos);
            if (ch === 59) { // ';' 注释到行尾
                while (available () && text.charCodeAt (pos) !== 10) ++pos;
            } else if (ch <= 32) {
                ++pos;
            } else {
                break;
            }
        }
    }

    function readIdent ()
    {
        const start = pos;
        while (available ()) {
            const ch = text.charCodeAt (pos);
            if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95) ++pos;
            else break;
        }
        return text.slice (start, pos);
    }

    function readValue ()
    {
        skipWS ();
        if (!available ()) return undefined;
        const ch = text.charCodeAt (pos);
        if (ch === 34) { // '"'
            ++pos;
            const start = pos;
            while (available () && text.charCodeAt (pos) !== 34) ++pos;
            const value = text.slice (start, pos);
            if (available ()) ++pos;
            return value;
        }
        const start = pos;
        while (available ()) {
            const c = text.charCodeAt (pos);
            if (c === 44 || c === 123 || c === 125 || c === 59 || c <= 32) break;
            ++pos;
        }
        const token = text.slice (start, pos);
        if (!token) return undefined;
        if (token === 'T') return true;
        if (token === 'F') return false;
        const num = Number (token);
        return Number.isFinite (num) ? num : token;
    }

    function parseList (stopAtClose)
    {
        const nodes = [];
        while (true) {
            skipWS ();
            if (!available ()) break;
            if (text.charCodeAt (pos) === 125) { // '}'
                if (stopAtClose) ++pos;
                break;
            }
            const name = readIdent ();
            if (!name) {
                ++pos;
                continue;
            }
            skipWS ();
            if (text.charCodeAt (pos) !== 58) continue; // ':'
            ++pos;
            const props = [];
            let children = [];
            while (true) {
                skipWS ();
                if (!available ()) break;
                const ch = text.charCodeAt (pos);
                if (ch === 123) { // '{'
                    ++pos;
                    children = parseList (true);
                    break;
                }
                if (ch === 125) break;
                // 若下一个非空白标识符后紧跟冒号，说明当前属性行已结束，进入下一个兄弟节点。
                if (chunks && pos >= 16384) {
                    text = text.slice (pos);
                    pos = 0;
                }
                const saved = pos;
                const maybeName = readIdent ();
                if (maybeName) {
                    skipWS ();
                    if (text.charCodeAt (pos) === 58) {
                        pos = saved;
                        break;
                    }
                    pos = saved;
                }
                const val = readValue ();
                if (val === undefined) break;
                props.push (val);
                skipWS ();
                if (available () && text.charCodeAt (pos) === 44) { // ','
                    ++pos;
                    continue;
                }
                if (available () && text.charCodeAt (pos) === 123) {
                    ++pos;
                    children = parseList (true);
                }
                break;
            }
            nodes.push ({ name, props, children });
        }
        return nodes;
    }

    return parseList (false);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 Properties60 子节点列表展开为 FBX 7 风格的属性字典。
//Params: [IN] node 含 Properties60 子节点的 AST 节点
//        [IN/OUT] target 接收属性的目标对象
function ApplyProperties60 (node, target)
{
    for (const child of node.children) {
        if (child.name !== 'Properties60' && child.name !== 'Properties70') continue;
        const is60 = child.name === 'Properties60';
        for (const prop of child.children) {
            if (prop.name !== 'Property' && prop.name !== 'P') continue;
            const p = prop.props;
            if (p.length < 3) continue;
            let propName = String (p[0]);
            let propType = String (p[1]);
            const valOffset = is60 ? 3 : 4;
            const flag = is60 ? String (p[2] ?? '') : String (p[3] ?? '');
            const type2 = is60 ? '' : String (p[2] ?? '');
            if (propName.startsWith ('Lcl ')) propName = propName.replace ('Lcl ', 'Lcl_');
            if (propType.startsWith ('Lcl ')) propType = propType.replace ('Lcl ', 'Lcl_');
            let value;
            if (propType === 'Color' || propType === 'ColorRGB' || propType === 'Vector' ||
                propType === 'Vector3D' || propType.startsWith ('Lcl_')) {
                value = [Number (p[valOffset] ?? 0), Number (p[valOffset + 1] ?? 0), Number (p[valOffset + 2] ?? 0)];
            } else if (propType === 'ColorAndAlpha' || propType === 'Vector4D') {
                value = [Number (p[valOffset] ?? 0), Number (p[valOffset + 1] ?? 0), Number (p[valOffset + 2] ?? 0), Number (p[valOffset + 3] ?? 1)];
            } else if (propType === 'int' || propType === 'enum' || propType === 'bool' ||
                propType === 'double' || propType === 'Number' || propType === 'Float' ||
                propType === 'FieldOfView' || propType === 'ULongLong') {
                value = Number (p[valOffset] ?? 0);
            } else {
                value = p[valOffset];
            }
            target[propName] = { type : propType, type2, flag, value };
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从 AST 子节点读取扁平数值数组，兼容二进制标量列表与内嵌数组。
//Params: [IN] node AST 节点
//Result: 扁平数值数组
function FlatNumbers (node)
{
    if (node.props.length === 1 && Array.isArray (node.props[0])) return node.props[0];
    if (node.props.length) return node.props.map (Number);
    const aChild = node.children.find (c => c.name === 'a');
    if (aChild) return FlatNumbers (aChild);
    return [];
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 LayerElement* 节点转换为 FBXTreeParser 预期的图层对象。
//Params: [IN] node LayerElement AST 节点
//Result: 规范化后的图层对象
function ConvertLayerElement (node)
{
    const out = { name : node.name };
    const arrayNames = new Set ([
        'Normals', 'NormalsIndex', 'UV', 'UVIndex', 'Colors', 'ColorIndex',
        'Materials', 'Textures', 'Tangents', 'Binormals'
    ]);
    for (const child of node.children) {
        if (arrayNames.has (child.name)) {
            out[child.name] = { a : FlatNumbers (child) };
        } else if (child.props.length === 1) {
            out[child.name] = child.props[0];
        }
    }
    return out;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将统一 AST 升级为与 FBX 7.x 兼容的 FBXTree 对象。
//Params: [IN] roots 顶层 AST 节点数组
//Result: 可直接传给 FBXTreeParser 的树结构
function UpgradeFbx6Nodes (roots)
{
    const tree = { Objects : {}, Connections : { connections : [] } };
    let nextId = 1;
    const keyToIds = new Map ();
    const idToGeo = new Map ();
    const deformerIds = new Set ();

    function registerKey (raw, id)
    {
        const { key } = CanonicalKey (raw);
        if (!keyToIds.has (key)) keyToIds.set (key, []);
        keyToIds.get (key).push (id);
    }

    function resolveKey (raw)
    {
        const { key } = CanonicalKey (raw);
        if (key === 'Model::Scene' || key === 'Scene') return 0;
        const ids = keyToIds.get (key);
        return ids ? ids[0] : null;
    }

    const objectsNode = roots.find (n => n.name === 'Objects');
    const globalNode = roots.find (n => n.name === 'GlobalSettings') ??
        objectsNode?.children.find (n => n.name === 'GlobalSettings');
    if (globalNode) {
        tree.GlobalSettings = {};
        ApplyProperties60 (globalNode, tree.GlobalSettings);
    }

    const rawPoses = [];
    for (const obj of objectsNode?.children ?? []) {
        if (obj.name === 'GlobalSettings' || obj.name === 'SceneInfo') continue;
        const rawName = obj.props[0] ?? '';
        const { name : attrName } = CanonicalKey (rawName);
        const attrType = String (obj.props[1] ?? '');

        if (obj.name === 'Model') {
            const modelId = nextId++;
            registerKey (rawName, modelId);
            const model = {
                id : modelId,
                name : 'Model',
                attrName,
                attrType : attrType === 'Limb' ? 'LimbNode' : attrType
            };
            ApplyProperties60 (obj, model);
            tree.Objects.Model ??= {};
            tree.Objects.Model[modelId] = model;

            // FBX 6 将网格几何直接内嵌在 Model 节点中，提取为独立的 Geometry 节点并建立 OO 连接。
            const vertNode = obj.children.find (c => c.name === 'Vertices');
            const idxNode = obj.children.find (c => c.name === 'PolygonVertexIndex');
            if (vertNode && idxNode) {
                const geoId = nextId++;
                idToGeo.set (modelId, geoId);
                const geo = {
                    id : geoId,
                    name : 'Geometry',
                    attrName,
                    attrType : 'Mesh',
                    Vertices : { a : FlatNumbers (vertNode) },
                    PolygonVertexIndex : { a : FlatNumbers (idxNode) }
                };
                for (const child of obj.children) {
                    if (child.name.startsWith ('LayerElement')) {
                        const layerIdx = Number (child.props[0] ?? 0);
                        geo[child.name] ??= {};
                        geo[child.name][layerIdx] = ConvertLayerElement (child);
                    }
                }
                tree.Objects.Geometry ??= {};
                tree.Objects.Geometry[geoId] = geo;
                tree.Connections.connections.push ([geoId, modelId]);
            } else if (attrType === 'NurbsCurve' || attrType === 'NurbsSurface') {
                const pointsNode = obj.children.find (c => c.name === 'Points');
                if (pointsNode) {
                    const geoId = nextId++;
                    idToGeo.set (modelId, geoId);
                    const geo = {
                        id : geoId,
                        name : 'Geometry',
                        attrName,
                        attrType,
                        Points : { a : FlatNumbers (pointsNode) }
                    };
                    for (const child of obj.children) {
                        if (child.name === 'Order' && child.props.length) geo.Order = Number (child.props[0]);
                        else if (child.name === 'NurbsSurfaceOrder') geo.NurbsSurfaceOrder = FlatNumbers (child);
                        else if (child.name === 'Dimensions') geo.Dimensions = FlatNumbers (child);
                        else if (child.name === 'Form') {
                            geo.Form = child.props.length > 1 ? child.props.map (String) : String (child.props[0] ?? 'Open');
                        } else if (child.name === 'KnotVector' || child.name === 'KnotVectorU' || child.name === 'KnotVectorV') {
                            geo[child.name] = { a : FlatNumbers (child) };
                        }
                    }
                    tree.Objects.Geometry ??= {};
                    tree.Objects.Geometry[geoId] = geo;
                    tree.Connections.connections.push ([geoId, modelId]);
                }
            }
        } else if (obj.name === 'Geometry') {
            const geoId = nextId++;
            registerKey (rawName, geoId);
            const geo = { id : geoId, name : 'Geometry', attrName, attrType };
            for (const child of obj.children) {
                if (child.name === 'Vertices' || child.name === 'PolygonVertexIndex' ||
                    child.name === 'Points' || child.name === 'KnotVector' ||
                    child.name === 'KnotVectorU' || child.name === 'KnotVectorV') {
                    geo[child.name] = { a : FlatNumbers (child) };
                } else if (child.name === 'Order' && child.props.length) {
                    geo.Order = Number (child.props[0]);
                } else if (child.name === 'NurbsSurfaceOrder' || child.name === 'Dimensions') {
                    geo[child.name] = FlatNumbers (child);
                } else if (child.name === 'Form') {
                    geo.Form = child.props.length > 1 ? child.props.map (String) : String (child.props[0] ?? 'Open');
                } else if (child.name.startsWith ('LayerElement')) {
                    const layerIdx = Number (child.props[0] ?? 0);
                    geo[child.name] ??= {};
                    geo[child.name][layerIdx] = ConvertLayerElement (child);
                }
            }
            tree.Objects.Geometry ??= {};
            tree.Objects.Geometry[geoId] = geo;
        } else if (obj.name === 'Material') {
            const matId = nextId++;
            registerKey (rawName, matId);
            const mat = { id : matId, name : 'Material', attrName, attrType };
            ApplyProperties60 (obj, mat);
            for (const child of obj.children) {
                if (child.name === 'ShadingModel' && child.props.length) mat.ShadingModel = String (child.props[0]);
            }
            mat.ShadingModel ??= 'phong';
            tree.Objects.Material ??= {};
            tree.Objects.Material[matId] = mat;
        } else if (obj.name === 'Texture') {
            const texId = nextId++;
            registerKey (rawName, texId);
            const tex = { id : texId, name : 'Texture', attrName, attrType };
            ApplyProperties60 (obj, tex);
            for (const child of obj.children) {
                if (child.name === 'FileName' && child.props.length) tex.FileName = String (child.props[0]);
                else if (child.name === 'RelativeFilename' && child.props.length) tex.RelativeFilename = String (child.props[0]);
                else if (child.name === 'ModelUVTranslation' && child.props.length >= 2) {
                    tex.ModelUVTranslation = { value : [Number (child.props[0]), Number (child.props[1])] };
                } else if (child.name === 'ModelUVScaling' && child.props.length >= 2) {
                    tex.ModelUVScaling = { value : [Number (child.props[0]), Number (child.props[1])] };
                }
            }
            tree.Objects.Texture ??= {};
            tree.Objects.Texture[texId] = tex;
        } else if (obj.name === 'Video') {
            const vidId = nextId++;
            registerKey (rawName, vidId);
            const vid = { id : vidId, name : 'Video', attrName, attrType };
            ApplyProperties60 (obj, vid);
            for (const child of obj.children) {
                if (child.name === 'Filename' || child.name === 'FileName') vid.Filename = String (child.props[0] ?? '');
                else if (child.name === 'RelativeFilename') vid.RelativeFilename = String (child.props[0] ?? '');
                else if (child.name === 'Content' && child.props.length) {
                    vid.Content = child.props.length === 1 ? child.props[0] : child.props.join ('');
                }
            }
            tree.Objects.Video ??= {};
            tree.Objects.Video[vidId] = vid;
        } else if (obj.name === 'Deformer') {
            const defId = nextId++;
            registerKey (rawName, defId);
            deformerIds.add (defId);
            const def = { id : defId, name : 'Deformer', attrName, attrType };
            for (const child of obj.children) {
                if (child.name === 'Indexes' || child.name === 'Weights' ||
                    child.name === 'Transform' || child.name === 'TransformLink') {
                    def[child.name] = { a : FlatNumbers (child) };
                } else if (child.name === 'Mode' && child.props.length) {
                    def.Mode = String (child.props[0]);
                }
            }
            tree.Objects.Deformer ??= {};
            tree.Objects.Deformer[defId] = def;
        } else if (obj.name === 'Pose') {
            rawPoses.push ({ rawName, attrName, attrType, obj });
        }
    }

    for (const { rawName, attrName, attrType, obj } of rawPoses) {
        const poseId = nextId++;
        registerKey (rawName, poseId);
        const poseNodes = [];
        for (const child of obj.children) {
            if (child.name !== 'PoseNode') continue;
            const nodeChild = child.children.find (c => c.name === 'Node');
            const matChild = child.children.find (c => c.name === 'Matrix');
            const targetId = nodeChild ? resolveKey (nodeChild.props[0]) : null;
            if (targetId !== null && matChild) {
                poseNodes.push ({ Node : targetId, Matrix : { a : FlatNumbers (matChild) } });
            }
        }
        tree.Objects.Pose ??= {};
        tree.Objects.Pose[poseId] = {
            id : poseId, name : 'Pose', attrName, attrType,
            NbPoseNodes : poseNodes.length, PoseNode : poseNodes
        };
    }

    const connNode = roots.find (n => n.name === 'Connections');
    const seenEdges = new Set ();
    for (const c of connNode?.children ?? []) {
        if (c.name !== 'Connect' && c.name !== 'C') continue;
        const kind = String (c.props[0] ?? 'OO');
        const fromId = resolveKey (c.props[1]);
        let toId = resolveKey (c.props[2]);
        if (fromId === null || toId === null) continue;
        // FBX 6 将 Skin/BlendShape 连到 Model，升级到 FBX 7 后改连到对应的 Geometry 节点。
        if (deformerIds.has (fromId) && idToGeo.has (toId)) {
            toId = idToGeo.get (toId);
        }
        const rel = kind === 'OP' && c.props[3] !== undefined ? String (c.props[3]) : undefined;
        const edgeKey = `${fromId}->${toId}/${rel ?? ''}`;
        if (seenEdges.has (edgeKey)) continue;
        seenEdges.add (edgeKey);
        tree.Connections.connections.push (rel !== undefined ? [fromId, toId, rel] : [fromId, toId]);
    }

    return tree;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解析二进制 FBX 6.x 缓冲区并升级为 FBXTree。
//Params: [IN] buffer 二进制 FBX 缓冲区
//Result: FBXTree 结构
export function ParseFbx6Binary (buffer)
{
    return UpgradeFbx6Nodes (ReadBinary6Nodes (buffer));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解析 ASCII FBX 6.x 文本并升级为 FBXTree。
//Params: [IN] text ASCII FBX 文本
//Result: FBXTree 结构
export function ParseFbx6Ascii (text)
{
    return UpgradeFbx6Nodes (ReadAscii6Nodes (text));
}
