//////////////////////////////////////////////////////////////////////////
//Desc:  按包关系读取 3MF 构建树，并将部件内的几何和表面属性写入查看器模型。
import { ModelArchive } from '../io/modelarchive.js';
import { strFromU8 } from 'fflate';
import { Coord2D } from '../geometry/coord2d.js';
import { Coord3D } from '../geometry/coord3d.js';
import { Matrix } from '../geometry/matrix.js';
import { Transformation } from '../geometry/transformation.js';
import { HexStringToRGBAColor, RGBColor } from '../model/color.js';
import { PhongMaterial, PhysicalMaterial, TextureMap } from '../model/material.js';
import { Mesh } from '../model/mesh.js';
import { Node } from '../model/node.js';
import { Triangle } from '../model/triangle.js';
import { Unit } from '../model/unit.js';
import { LevelSetMesh } from './3mfimplicit.js';
import { DisplaceMesh } from './3mfdisplacement.js';
import { AddBeamLattice } from './3mfbeamlattice.js';
import { LoadExternalLibrary } from './importerutils.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  取得指定类型的直接子元素，兼容未绑定命名空间的显示属性前缀。
//Params: [IN] parent XML 父节点
//        [IN] name 元素本地名
//Result: 按文档顺序排列的元素
function Children (parent, name)
{
    return Array.from (parent.children).filter (child => child.localName === name || child.localName.endsWith (':' + name));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解析由 XML 空白分隔的资源索引、权重或矩阵。
//Params: [IN] value 属性值，缺失时视为空列表
//Result: 数值列表
function Numbers (value)
{
    return value?.trim () ? value.trim ().split (/\s+/).map (Number) : [];
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 3MF 的三列仿射变换补齐为齐次矩阵。
//Params: [IN] value 构建项或组件的 transform 属性
//Result: 局部变换，非法矩阵抛出导入错误
function ReadTransform (value)
{
    const t = Numbers (value);
    if (t.length !== 12 || !t.every (Number.isFinite)) {
        throw new Error ('3MF 变换矩阵无效：' + value);
    }
    return new Transformation (new Matrix ([
        t[0], t[1], t[2], 0, t[3], t[4], t[5], 0,
        t[6], t[7], t[8], 0, t[9], t[10], t[11], 1
    ]));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按实际参与配比的基材混合显示色。
//Params: [IN] bases 按 matindices 排列的基材
//        [IN] values 当前配方的权重
//Result: 混合后的 RGBA 颜色
function CompositeColor (bases, values)
{
    const weights = bases.map ((base, i) => values[i] ?? 0);
    const total = weights.reduce ((sum, weight) => sum + weight, 0);
    const color = {};
    for (const channel of ['r', 'g', 'b', 'a']) {
        // 规范要求配方全零时均分，缺失的权重按零计，多余的权重不参与归一化。
        const sum = bases.reduce ((value, base, i) => value + base[channel] * (total ? weights[i] : 1), 0);
        color[channel] = Math.round (sum / (total || bases.length));
    }
    return color;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为当前部件解析可由三角形索引的颜色、纹理和多层属性。
//Params: [IN] resources 仅属于本部件的资源表
//        [IN] readTexture 按当前部件路径读取纹理的函数
//Result: 属性组 ID 到各层定义和索引表的映射
function ReadProperties (resources, readTexture)
{
    const properties = new Map ();
    for (const [id, group] of resources) {
        const kind = group.localName;
        if (kind === 'basematerials' || kind === 'colorgroup') {
            const base = kind === 'basematerials';
            const colors = Children (group, base ? 'base' : 'color').map ((item, i) => {
                const value = item.getAttribute (base ? 'displaycolor' : 'color');
                const color = HexStringToRGBAColor (value?.slice (1) ?? '');
                if (!color) return null;
                const displayId = item.getAttribute ('displaypropertiesid') ?? group.getAttribute ('displaypropertiesid');
                const display = resources.get (displayId);
                const metal = display && Children (display, 'pbmetallic')[i];
                return {...color, name : item.getAttribute ('name') ?? '', metal};
            });
            properties.set (id, {kind, colors});
        } else if (kind === 'texture2dgroup') {
            const image = resources.get (group.getAttribute ('texid'));
            const map = image && readTexture (image);
            if (!map) continue;
            const uvs = Children (group, 'tex2coord').map (uv => new Coord2D (
                Number (uv.getAttribute ('u')), Number (uv.getAttribute ('v'))
            ));
            properties.set (id, {kind, map, uvs});
        }
    }
    for (const [id, group] of resources) {
        if (group.localName !== 'compositematerials') continue;
        const base = properties.get (group.getAttribute ('matid'));
        const bases = Numbers (group.getAttribute ('matindices')).map (i => base?.colors?.[i]);
        if (!bases.length || !bases.every (Boolean)) continue;
        const colors = Children (group, 'composite').map (item => CompositeColor (bases, Numbers (item.getAttribute ('values'))));
        properties.set (id, {kind : group.localName, colors});
    }
    for (const [id, group] of resources) {
        if (group.localName !== 'multiproperties') continue;
        const methods = group.getAttribute ('blendmethods')?.trim ().split (/\s+/);
        const indices = Children (group, 'multi').map (item => Numbers (item.getAttribute ('pindices')));
        const layers = Numbers (group.getAttribute ('pids')).map ((pid, i) => ({
            group : properties.get (String (pid)), column : i, method : methods?.[i - 1] === 'multiply' ? 'multiply' : 'mix'
        }));
        properties.set (id, {indices, layers});
    }
    return properties;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解析每个顶点的属性引用，保留独立的颜色和纹理坐标索引。
//Params: [IN/OUT] part 部件内的属性及材质缓存
//        [IN/OUT] mesh 接收顶点属性的网格
//        [IN/OUT] triangle 要绑定材质的三角形
//        [IN] pid 属性组 ID
//        [IN] indices 三个顶点的属性索引
//        [IN/OUT] model 接收材质的模型
function ApplyProperties (part, mesh, triangle, pid, indices, model)
{
    const property = part.properties.get (pid);
    if (!property) return;
    const layers = property.layers ?? [{group : property}];
    const surface = [];
    let base = null;
    let opacity = 1;
    let vertexAlpha = false;
    let textureCount = 0;
    let key = pid;
    for (const {group, column, method} of layers) {
        // 无法显示的扩展层不改变三角形归属；其余可用层仍按原列号读取。
        if (!group) continue;
        const ids = property.indices ? indices.map (i => property.indices[i]?.[column] ?? 0) : indices;
        if (group.map) {
            if (textureCount >= 4 || !ids.every (i => group.uvs[i])) continue;
            const channel = textureCount === 0 ? '' : String (textureCount);
            triangle['SetTextureUV' + channel + 's'] (...ids.map (i => mesh['AddTextureUV' + channel] (group.uvs[i])));
            surface.push ({map : group.map, method, channel : textureCount++});
            key += '/t' + column;
        } else if (group.colors) {
            const colors = ids.map (i => group.colors[i]);
            if (!colors.every (Boolean)) continue;
            if (group.kind === 'basematerials') {
                base = colors[0];
                key += '/b' + ids[0];
                surface.push ({base : true, method});
                opacity = base.a / 255;
            } else {
                // 同一面的透明度相同时交给材质，渐变及叠层必须在插值后才计算透明度。
                const uniform = !property.layers && colors.every (c => c.a === colors[0].a);
                if (uniform) opacity = colors[0].a / 255;
                triangle.SetVertexColors (...colors.map (c =>
                    mesh.AddVertexColor (new RGBColor (c.r, c.g, c.b), uniform ? 1 : c.a / 255)));
                surface.push ({vertex : true, method});
                key += '/v' + column;
                vertexAlpha = colors.some (c => c.a < 255);
            }
        }
    }
    if (!surface.length) return;
    // 不透明底色上的 mix 不会降低不透明度，保留深度写入以免背面覆盖正面。
    const transparent = opacity < 1 || (surface.length === 1 ? vertexAlpha :
        !base && surface.some (layer => layer.method === 'multiply' && (layer.map || (layer.vertex && vertexAlpha))));
    key += '/' + opacity + '/' + transparent;
    if (!part.materials.has (key)) {
        const material = base?.metal ? new PhysicalMaterial () : new PhongMaterial ();
        if (base?.metal) {
            material.metalness = Number (base.metal.getAttribute ('metallicness'));
            material.roughness = Number (base.metal.getAttribute ('roughness'));
        }
        material.name = base?.name ?? '';
        material.color = base ? new RGBColor (base.r, base.g, base.b) : new RGBColor (255, 255, 255);
        material.opacity = opacity;
        material.transparent = transparent;
        material.diffuseMap = surface.find (layer => layer.map)?.map ?? null;
        if (surface.length > 1) {
            material.layers3mf = surface;
            material.multiplyDiffuseMap = true;
        }
        part.materials.set (key, model.AddMaterial (material));
    }
    triangle.SetMaterial (part.materials.get (key));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  逐面读取几何及对象默认属性，不按材质重复复制整张网格。
//Params: [IN/OUT] part 模型部件
//        [IN] object 对象资源
//        [IN] geometry 网格 XML
//        [IN/OUT] model 接收网格和材质的模型
//Result: 尚未加入场景的网格，无三角面时返回 null
async function ReadMesh (part, object, geometry, model)
{
    const mesh = new Mesh ();
    mesh.SetName (object.getAttribute ('name') ?? '');
    const vertices = geometry.getElementsByTagNameNS ('*', 'vertex');
    for (const vertex of vertices) {
        mesh.AddVertex (new Coord3D (Number (vertex.getAttribute ('x')), Number (vertex.getAttribute ('y')), Number (vertex.getAttribute ('z'))));
    }
    const pid = object.getAttribute ('pid');
    const index = object.getAttribute ('pindex');
    for (const face of geometry.getElementsByTagNameNS ('*', 'triangle')) {
        const triangle = new Triangle (Number (face.getAttribute ('v1')), Number (face.getAttribute ('v2')), Number (face.getAttribute ('v3')));
        const group = face.getAttribute ('pid') ?? pid;
        if (group !== null) {
            const first = Number (face.getAttribute ('p1') ?? index);
            ApplyProperties (part, mesh, triangle, group, [
                first, Number (face.getAttribute ('p2') ?? first), Number (face.getAttribute ('p3') ?? first)
            ], model);
        }
        mesh.AddTriangle (triangle);
    }
    // 布尔操作数与构建项共用此入口，先在对象坐标中完成位移再应用各自的变换。
    if (geometry.localName === 'displacementmesh' && mesh.TriangleCount ()) await DisplaceMesh (part, geometry, mesh);
    const lattice = Children (geometry, 'beamlattice')[0];
    if (lattice) AddBeamLattice (part, object, geometry, lattice, mesh, model, ApplyProperties);
    return mesh.TriangleCount () ? mesh : null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在布尔对象自身坐标中合并操作数，避免把被裁掉的面也挂入显示树。
//Params: [IN] part 当前模型部件
//        [IN] shape 布尔表达式，首项与后续项可以分别带变换
//        [IN/OUT] model 接收操作数的显示属性
//        [IN/OUT] active 当前递归链上的组件和布尔表达式，防止循环引用
//Result: 只含运算结果的网格，空交集返回 null
async function BooleanMesh (part, shape, model, active, readPart)
{
    if (active.has (shape)) throw new Error ('3MF 布尔对象循环引用');
    active.add (shape);
    const operation = shape.getAttribute ('operation');
    let result = null;
    let displaced = false;
    let lattice = false;
    for (const ref of [shape, ...Children (shape, 'boolean')]) {
        const refPath = ref.getAttribute ('path') ??
            ref.getAttributeNS ('http://schemas.microsoft.com/3dmanufacturing/production/2015/06', 'path') ??
            ref.getAttribute ('p:path');
        const targetPart = refPath ? readPart (part.reference (refPath, '3dmodel')) : part;
        const object = targetPart.resources.get (ref.getAttribute ('objectid'));
        const geometry = object && (Children (object, 'mesh')[0] ?? Children (object, 'displacementmesh')[0]);
        const nested = object && Children (object, 'booleanshape')[0];
        // 内层结果位于所引用对象自身的坐标系，外层变换只对完成运算的结果施加一次。
        const mesh = nested ? await BooleanMesh (targetPart, nested, model, active, readPart) :
            geometry && await ReadMesh (targetPart, object, geometry, model);
        if (!mesh && !nested) throw new Error ('3MF 布尔操作数缺少网格');
        const transform = ref.hasAttribute ('transform') ? ReadTransform (ref.getAttribute ('transform')) : new Transformation ();
        const reversed = transform.GetMatrix ().Determinant () < 0;
        const positions = [], indices = [];
        mesh?.EnumerateVertices (vertex => {
            const p = transform.TransformCoord3D (vertex);
            positions.push (p.x, p.y, p.z);
        });
        for (let i = 0; mesh && i < mesh.TriangleCount (); ++i) {
            const {v0, v1, v2} = mesh.GetTriangle (i);
            indices.push (v0, reversed ? v2 : v1, reversed ? v1 : v2);
        }
        displaced ||= geometry?.localName === 'displacementmesh' || Boolean (mesh?.hasDisplacement);
        lattice ||= Boolean (mesh?.hasBeamLattice);
        const operand = {positions, indices};
        if (!result || (!result.indices.length && operation === 'union')) result = operand;
        else if (result.indices.length && indices.length) {
            if (operation === 'union' && lattice) {
                // 梁格在节点处由多根梁体与球帽交叠构成，直接合并不改变并集外观且避免流形内核报错。
                const offset = result.positions.length / 3;
                for (let i = 0; i < positions.length; ++i) result.positions.push (positions[i]);
                for (let i = 0; i < indices.length; ++i) result.indices.push (indices[i] + offset);
            } else {
                // 位移细分后相邻斜面不能近似合并。修复容差与布尔内核的顶点焊接精度一致。
                const options = displaced ? {exactTriangles : true, tol : 1e-9} : undefined;
                result = globalThis.geokernel.webifcBool (operation, result, operand, options);
            }
        } else if (operation === 'intersection') result = {positions : [], indices : []};
    }
    active.delete (shape);
    if (!result.indices.length) return null;
    const mesh = new Mesh ();
    mesh.hasDisplacement = displaced;
    mesh.hasBeamLattice = lattice;
    const {positions, indices} = result;
    for (let i = 0; i < positions.length; i += 3) {
        mesh.AddVertex (new Coord3D (positions[i], positions[i + 1], positions[i + 2]));
    }
    for (let i = 0; i < indices.length; i += 3) {
        mesh.AddTriangle (new Triangle (indices[i], indices[i + 1], indices[i + 2]));
    }
    return mesh;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从主模型构建项递归实例化包内对象，跨部件时同步切换资源表。
//Params: [IN] content 3MF 文件缓冲区
//        [IN/OUT] model 接收装配、网格、材质与单位的模型
export async function Load3mf (content, model)
{
    const zip = ModelArchive (content);
    const names = new Map (Object.keys (zip).map (name => [name.toLowerCase (), name]));
    const parts = new Map ();
    const active = new Set ();

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将 OPC 引用相对来源部件解析，优先使用包内原始大小写。
    //Params: [IN] source 来源部件名，包根传空字符串
    //        [IN] target 绝对或相对引用
    //Result: ZIP 条目名，目标不存在时返回 undefined
    function Resolve (source, target)
    {
        const path = target.startsWith ('/') ? [] : source.split ('/').slice (0, -1);
        for (const segment of target.split ('/')) {
            if (!segment || segment === '.') continue;
            if (segment === '..') path.pop ();
            else path.push (segment);
        }
        const name = path.join ('/');
        return Object.hasOwn (zip, name) ? name : names.get (name.toLowerCase ());
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取指定来源部件的内部关系，保留文档顺序以确定主模型。
    //Params: [IN] source 来源部件名，包根传空字符串
    //Result: 关系类型与实际 ZIP 路径
    function Relationships (source)
    {
        const path = Resolve (source, '_rels/' + source.split ('/').pop () + '.rels');
        if (!path) return [];
        const doc = new DOMParser ().parseFromString (strFromU8 (zip[path]), 'application/xml');
        return Children (doc.documentElement, 'Relationship')
            .filter (rel => rel.getAttribute ('TargetMode') !== 'External')
            .map (rel => ({
                type : rel.getAttribute ('Type')?.split ('/').pop (),
                target : Resolve (source, rel.getAttribute ('Target'))
            }));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按需建立部件资源索引，避免把切片或未引用的替代模型当作构建对象。
    //Params: [IN] path 已解析的 ZIP 条目名
    //Result: 缓存的部件数据，部件缺失或无法解析时抛出导入错误
    function ReadPart (path)
    {
        if (parts.has (path)) return parts.get (path);
        if (!path) throw new Error ('3MF 找不到模型部件');
        const doc = new DOMParser ().parseFromString (strFromU8 (zip[path]), 'application/xml');
        const root = doc.documentElement;
        const resources = new Map ();
        const container = Children (root, 'resources')[0];
        if (!container) throw new Error ('3MF 无法读取模型资源：' + path);
        for (const child of container.children) {
            if (child.hasAttribute ('id')) resources.set (child.getAttribute ('id'), child);
        }
        const relations = Relationships (path);

        //////////////////////////////////////////////////////////////////////////
        //Desc:  匹配当前部件的内部引用，兼容省略关系的导出文件。
        //Params: [IN] target 部件属性中的路径
        //        [IN] type 所需关系类型
        //Result: 实际 ZIP 条目名，未找到时返回 undefined
        function Reference (target, type)
        {
            const name = Resolve (path, target);
            if (name || target.startsWith ('/')) return name;
            const absolute = Resolve ('', target);
            return relations.find (rel => rel.type === type && rel.target === absolute)?.target;
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  保留嵌入图片原始字节及各轴采样方式，由渲染器统一解码。
        //Params: [IN] image texture2d 资源
        //Result: 纹理，找不到包内图片时返回 null
        function ReadTexture (image)
        {
            const name = Reference (image.getAttribute ('path'), '3dtexture');
            if (!name) return null;
            const map = new TextureMap ();
            map.name = name.split ('/').pop ();
            map.mimeType = image.getAttribute ('contenttype');
            const bytes = zip[name];
            map.buffer = bytes.buffer.slice (bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            const modes = {wrap : 10497, mirror : 33648, clamp : 33071, none : 33071};
            map.wrapS = modes[image.getAttribute ('tilestyleu')] ?? 10497;
            map.wrapT = modes[image.getAttribute ('tilestylev')] ?? 10497;
            map.clipU = image.getAttribute ('tilestyleu') === 'none';
            map.clipV = image.getAttribute ('tilestylev') === 'none';
            const filter = image.getAttribute ('filter');
            if (filter === 'nearest') map.magFilter = map.minFilter = 9728;
            if (filter === 'linear') map.magFilter = map.minFilter = 9729;
            return map;
        }

        const properties = ReadProperties (resources, ReadTexture);
        const encrypted = new Set (relations.filter (rel => rel.type === 'encryptedfile' && rel.target).map (rel => rel.target));
        const part = {path, root, resources, properties, encrypted, readTexture : ReadTexture, reference : Reference, meshes : new Map (), materials : new Map ()};
        parts.set (path, part);
        return part;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按对象引用创建独立节点，同一部件中的重复实例共用网格。
    //Params: [IN/OUT] part 引用所在的部件
    //        [IN] ref 构建项或组件
    //        [IN/OUT] parent 父节点
    async function AddInstance (part, ref, parent)
    {
        const path = ref.getAttributeNS ('http://schemas.microsoft.com/3dmanufacturing/production/2015/06', 'path') ??
            ref.getAttribute ('p:path');
        if (path) {
            const target = part.reference (path, '3dmodel');
            // 只排除包关系明确标记的加密部件。明文损坏或引用丢失仍须报告解析失败。
            if (part.encrypted.has (target)) {
                model.hasEncryptedParts = true;
                return;
            }
            part = ReadPart (target);
        }
        const id = ref.getAttribute ('objectid');
        const object = part.resources.get (id);
        if (!object || active.has (object)) throw new Error ('3MF 对象引用无效：' + part.path + '#' + id);
        const node = new Node ();
        node.SetName (object.getAttribute ('name') ?? '');
        if (ref.hasAttribute ('transform')) node.SetTransformation (ReadTransform (ref.getAttribute ('transform')));
        parent.AddChildNode (node);
        const geometry = Children (object, 'mesh')[0] ?? Children (object, 'displacementmesh')[0];
        const shape = Children (object, 'booleanshape')[0];
        const levelset = Children (object, 'levelset')[0];
        if (geometry || shape || levelset) {
            if (!part.meshes.has (id)) {
                // 同一棵布尔树的操作数共用内核，普通网格无需加载。
                if (shape) await LoadExternalLibrary ('webifc');
                let mesh = levelset ? LevelSetMesh (part, object, levelset) :
                    geometry ? await ReadMesh (part, object, geometry, model) : await BooleanMesh (part, shape, model, active, ReadPart);
                // 梁格可由作者另附三角网格用于预览，引用的是同部件的对象编号。
                const display = geometry && Children (geometry, 'beamlattice')[0]?.getAttribute ('representationmesh');
                if (!mesh && display) {
                    const resource = part.resources.get (display);
                    const surface = resource && Children (resource, 'mesh')[0];
                    if (!surface) throw new Error ('3MF 梁格显示网格无效：' + display);
                    mesh = await ReadMesh (part, resource, surface, model);
                }
                part.meshes.set (id, mesh ? model.AddMesh (mesh) : null);
            }
            const index = part.meshes.get (id);
            if (index !== null) node.AddMeshIndex (index);
        }
        const components = Children (object, 'components')[0];
        if (components) {
            active.add (object);
            for (const child of Children (components, 'component')) await AddInstance (part, child, node);
            active.delete (object);
        }
    }

    const main = ReadPart (Relationships ('').find (rel => rel.type === '3dmodel')?.target);
    const units = {
        millimeter : Unit.Millimeter, centimeter : Unit.Centimeter, meter : Unit.Meter,
        micron : Unit.Micron, inch : Unit.Inch, foot : Unit.Foot
    };
    model.SetUnit (units[main.root.getAttribute ('unit') ?? 'millimeter'] ?? Unit.Unknown);
    const build = Children (main.root, 'build')[0];
    if (!build) throw new Error ('3MF 缺少构建清单');
    const items = Children (build, 'item');
    if (!items.length) throw new Error ('3MF 构建清单为空，没有指定要显示的对象。');
    for (const item of items) await AddInstance (main, item, model.GetRootNode ());
    if (model.hasEncryptedParts && !model.MeshCount ()) throw new Error ('3MF 模型部件已加密，没有可直接预览的几何数据。');

    // 部分旧导出器把所有显示色的保留字节写成零。仅整模都不可见时恢复不透明度。
    const materials = Array.from ({length : model.MaterialCount ()}, (_, i) => model.GetMaterial (i));
    if (materials.length && materials.every (material => material.opacity === 0)) {
        for (const material of materials) {
            material.opacity = 1;
            material.transparent = false;
        }
    }
}
