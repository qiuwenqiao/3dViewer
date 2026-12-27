//////////////////////////////////////////////////////////////////////////
//Desc:  读取 STL 的文本或二进制三角面。
import { Coord3D } from '../geometry/coord3d.js';
import { Direction } from '../geometry/geometry.js';
import { BinaryReader } from '../io/binaryreader.js';
import { ReadBytes, ReadModelLines } from '../io/rangeinput.js';
import { RGBColor } from '../model/color.js';
import { Mesh } from '../model/mesh.js';
import { GetTriangleArea } from '../model/quantities.js';
import { Triangle } from '../model/triangle.js';
import { ImporterBase } from './importerbase.js';
import { ColorToMaterialConverter, NameFromLine, ParametersFromLine, TriangulatePolygon } from './importerutils.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  阻止非法坐标进入包围盒、法线和面积计算。
//Params: [IN] x、y、z 文件坐标
//Result: 三维顶点，非有限坐标抛出导入错误
function CreateStlVertex (x, y, z)
{
    if (!Number.isFinite (x) || !Number.isFinite (y) || !Number.isFinite (z)) {
        throw new Error ('Invalid STL vertex.');
    }
    return new Coord3D (x, y, z);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按轮廓记录面，防止重复外壳增加面积、体积或半透明层数。
//Params: [IN/OUT] seen 当前实体已接收的面
//        [IN] points 文件顺序的面顶点
//        [IN] attribute 二进制面的原始属性字，文本面没有属性
//Result: 同一实体已有同向、同属性的相同面时返回 true
function IsDuplicateFacet (seen, points, attribute = 0)
{
    // 循环移动起点不改变绕序。反向面和不同属性的共面图元可能表示不同表面，不能合并。
    const vertices = points.map (p => p.x + ',' + p.y + ',' + p.z);
    let first = 0;
    for (let i = 1; i < vertices.length; i++) {
        if (vertices[i] < vertices[first]) first = i;
    }
    let key = String (attribute);
    for (let i = 0; i < vertices.length; i++) {
        key += ';' + vertices[(first + i) % vertices.length];
    }
    if (seen.has (key)) return true;
    seen.add (key);
    return false;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在没有 Magics 颜色声明时识别 VisCAM / SolidView 的有效面色。
//Params: [IN] header 二进制文件头文本
//        [IN] attributes 按入网顺序保留的有效面属性字
//Result: 明确标注格式或存在多种有效面色时返回 true
function HasVisCamColors (header, attributes)
{
    if (/\b(?:VisCAM|SolidView)\b/i.test (header)) return true;
    // 普通 STL 也会整份填入同一个属性字，如 0xffff。仅靠一个高位置位值无法判定色彩约定。
    let first = null;
    for (const attribute of attributes) {
        if (!(attribute & 0x8000)) continue;
        if (first !== null && first !== attribute) return true;
        first = attribute;
    }
    return false;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  识别没有整体色声明、直接保存逐面 RGB555 的 STL。
//Params: [IN] header 原始的 80 字节文件头
//        [IN] attributes 按入网顺序保留的有效面属性字
//Result: 文件头全零、所有面有非零低位属性且存在多种取值时才推断为面色
//Note:  没有显式扩展标记时，不能把统一的填充值或混用的普通属性当成颜色。
function HasImplicitFacetColors (header, attributes)
{
    if (!header.every (byte => byte === 0)) return false;
    let multiple = false;
    for (const attribute of attributes) {
        if (attribute === 0 || (attribute & 0x8000)) return false;
        if (attribute !== attributes[0]) multiple = true;
    }
    return multiple;
}

export class ImporterStl extends ImporterBase
{
    constructor ()
    {
        super ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  识别 STL 文件和显式标记文本或二进制的扩展名，实际编码仍按内容判断。
    //Params: [IN] extension 不含点的小写扩展名
    //Result: 可交由本导入器处理时返回 true
    CanImportExtension (extension)
    {
        return extension === 'stl' || extension === 'stla' || extension === 'stlb';
    }

    GetUpDirection ()
    {
        return Direction.Z;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  释放当前网格和未结束面的顶点。
    ClearContent ()
    {
        this.mesh = null;
        this.facetVertices = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  创建首个实体的网格，兼容没有 solid 声明的文本文件。
    ResetContent ()
    {
        this.mesh = new Mesh ();
        this.model.AddMeshToRootNode (this.mesh);
        this.facetVertices = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  解析并检查末尾是否存在未结束的面。
    //Params: [IN] fileContent STL 数据
    //        [IN] onFinish 解析结束通知
    ImportContent (fileContent, onFinish)
    {
        if (this.IsBinaryStlFile (fileContent)) {
            this.ProcessBinary (fileContent);
        } else {
            const seen = new Set ();
            ReadModelLines (fileContent, (line) => {
                if (!this.WasError ()) {
                    this.ProcessLine (line, seen);
                }
            });
            if (this.facetVertices !== null) {
                this.SetError ('Incomplete STL facet.');
            }
        }
        onFinish ();
    }

    IsBinaryStlFile (fileContent)
    {
        let byteLength = fileContent.byteLength;
        if (byteLength < 84) {
            return false;
        }

        let reader = new BinaryReader (fileContent, true);
        reader.Skip (80);

        let triangleCount = reader.ReadUnsignedInteger32 ();
        if (byteLength !== triangleCount * 50 + 84) {
            return false;
        }

        return true;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  解析文本 STL 的面和顶点。
    //Params: [IN] line 当前行
    //        [IN/OUT] seen 同一实体内已接收的面，切换实体时重置
    ProcessLine (line, seen)
    {
        if (line[0] === '#') return;
        const parameters = ParametersFromLine (line, '#');
        // 实体名可以包含空格甚至 facet、vertex 等关键字，必须保留整行名称。
        if (parameters[0].toLowerCase () === 'solid') {
            if (this.facetVertices !== null) {
                this.SetError ('Incomplete STL facet.');
                return;
            }
            if (this.mesh.TriangleCount () > 0) {
                this.mesh = new Mesh ();
                this.model.AddMeshToRootNode (this.mesh);
                seen.clear ();
            }
            this.mesh.SetName (NameFromLine (line, parameters[0].length, '#'));
            return;
        }

        // 紧凑写法可把多个顶点、面结束标志和下一面写在同一行，按出现顺序消费。
        for (let i = 0; i < parameters.length; i++) {
            const keyword = parameters[i].toLowerCase ();
            if (keyword === 'facet' || keyword === 'endsolid') {
                if (this.facetVertices !== null) {
                    this.SetError ('Incomplete STL facet.');
                    return;
                }
                if (keyword === 'endsolid') return;
                // 文件中的法线可能反向或偏斜，由模型整理阶段按顶点绕序计算。
                this.facetVertices = [];
            } else if (keyword === 'vertex' && this.facetVertices !== null) {
                this.facetVertices.push (CreateStlVertex (
                    Number (parameters[i + 1]), Number (parameters[i + 2]), Number (parameters[i + 3])
                ));
                i += 3;
            } else if (keyword === 'endfacet' && this.facetVertices !== null) {
                this.FinishFacet (seen);
                if (this.WasError ()) return;
            }
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  结束当前文本面，校验轮廓并将有效三角面写入所属实体。
    //Params: [IN/OUT] seen 当前实体已接收的轮廓
    FinishFacet (seen)
    {
        const points = this.facetVertices;
        this.facetVertices = null;
        if (points.length < 3) {
            this.SetError ('Incomplete STL facet.');
        } else if (points.length === 3 && GetTriangleArea (...points) === 0) {
            return;
        } else if (!IsDuplicateFacet (seen, points)) {
            if (points.length === 3) {
                const start = this.mesh.VertexCount ();
                for (const point of points) this.mesh.AddVertex (point);
                this.mesh.AddTriangle (new Triangle (start, start + 1, start + 2));
            } else {
                // 文本 facet 也可能是多边形。只写入有效三角面引用的顶点，避免孤立点扩大取景范围。
                const indices = [];
                for (const [a, b, c] of TriangulatePolygon (points)) {
                    if (GetTriangleArea (points[a], points[b], points[c]) === 0) continue;
                    for (const i of [a, b, c]) {
                        indices[i] ??= this.mesh.AddVertex (points[i]);
                    }
                    this.mesh.AddTriangle (new Triangle (indices[a], indices[b], indices[c]));
                }
            }
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取二进制三角面，仅使用有效面的属性判定颜色和透明度。
    //Params: [IN] fileContent 已按面数校验长度的 STL 缓冲区
    ProcessBinary (fileContent)
    {
        //////////////////////////////////////////////////////////////////////////
        //Desc:  读取二进制 STL 面记录中的一个顶点。
        //Params: [IN/OUT] reader 位于顶点首字节的小端读取器
        //Result: 已校验的三维顶点
        function ReadVertex (reader)
        {
            return CreateStlVertex (reader.ReadFloat32 (), reader.ReadFloat32 (), reader.ReadFloat32 ());
        }

        const seen = new Set ();
        const reader = new BinaryReader (fileContent, true);
        reader.Skip (80);
        const triangleCount = reader.ReadUnsignedInteger32 ();
        const attributes = new Uint16Array (triangleCount);
        for (let i = 0; i < triangleCount; i++) {
            // 跳过法线的三个 float32 分量，与文本 STL 一样按顶点绕序生成法线。
            reader.Skip (12);
            const record = fileContent.readAt ? new BinaryReader (reader.ReadArrayBuffer (38), true) : reader;
            const a = ReadVertex (record);
            const b = ReadVertex (record);
            const c = ReadVertex (record);
            const attribute = record.ReadUnsignedInteger16 ();
            // 消耗整条记录后再跳过退化面，既不留下孤立顶点，也不让后续面色错位。
            if (GetTriangleArea (a, b, c) === 0 || IsDuplicateFacet (seen, [a, b, c], attribute)) continue;
            const triangle = new Triangle (this.mesh.AddVertex (a), this.mesh.AddVertex (b), this.mesh.AddVertex (c));
            attributes[this.mesh.TriangleCount ()] = attribute;
            this.mesh.AddTriangle (triangle);
        }
        // 被丢弃的面不能参与格式判别，也不能让未使用的全透明占位色遮掉整个模型。
        const header = ReadBytes (fileContent, 0, 80);
        this.ApplyFacetColors (header, attributes.subarray (0, this.mesh.TriangleCount ()));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  根据文件头和实际保留的面色约定设置二进制 STL 材质。
    //Params: [IN] header 原始的 80 字节文件头
    //        [IN] attributes 与网格三角面一一对应的属性字
    ApplyFacetColors (header, attributes)
    {
        // 两种扩展的红蓝通道及最高位含义相反，完整的 COLOR=RGBA 声明优先。
        const text = String.fromCharCode (...header);
        const marker = text.indexOf ('COLOR=');
        const color = marker >= 0 && marker + 10 <= header.length ? header.subarray (marker + 6, marker + 10) : null;
        // MATERIAL= 紧跟 RGBA，部分导出器省略分隔逗号。必须在文件头内读全三个 RGBA。
        const offset = marker + 10 + (text[marker + 10] === ',' ? 1 : 0);
        const reflection = color && text.startsWith ('MATERIAL=', offset) && offset + 21 <= header.length
            ? header.subarray (offset + 9, offset + 21) : null;
        const diffuse = reflection || color;
        const visCam = !color && HasVisCamColors (text, attributes);
        if (!color && !visCam && !HasImplicitFacetColors (header, attributes)) return;
        const materials = new ColorToMaterialConverter (this.model);
        let alpha = color?.[3];
        // 未被任何有效面引用的全零整体色是占位符，保留显式引用时的零透明度。
        if (color && !reflection && color.every (value => value === 0) &&
            !attributes.some (attribute => attribute & 0x8000)) {
            alpha = 255;
        }
        for (let i = 0; i < attributes.length; i++) {
            const triangle = this.mesh.GetTriangle (i);
            const attribute = attributes[i];
            const highBit = attribute & 0x8000;
            if (color && highBit) {
                triangle.SetMaterial (materials.GetMaterialIndex (diffuse[0], diffuse[1], diffuse[2], alpha));
            } else if (!visCam || highBit) {
                // VisCAM 高位置位才有面色，未置位的面沿用查看器默认材质。
                const low = Math.round ((attribute & 31) * 255 / 31);
                const green = Math.round (((attribute >> 5) & 31) * 255 / 31);
                const high = Math.round (((attribute >> 10) & 31) * 255 / 31);
                triangle.SetMaterial (materials.GetMaterialIndex (visCam ? high : low, green, visCam ? low : high, alpha));
            }
        }
        if (reflection) {
            // 逐面色只替换漫反射色。扩展未指定光泽度时沿用 Three.js 的 Phong 默认指数 30。
            for (let i = 0; i < this.model.MaterialCount (); i++) {
                const material = this.model.GetMaterial (i);
                material.specular = new RGBColor (reflection[4], reflection[5], reflection[6]);
                material.shininess = 0.3;
                material.ambient = new RGBColor (reflection[8], reflection[9], reflection[10]);
                material.useAmbientColor = true;
            }
        }
    }
}
