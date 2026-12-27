//////////////////////////////////////////////////////////////////////////
//Desc:  读取 STL 的文本或二进制三角面。
import { Coord3D } from '../geometry/coord3d.js';
import { Direction } from '../geometry/geometry.js';
import { BinaryReader } from '../io/binaryreader.js';
import { BinaryView, ReadBytes, ReadModelLines } from '../io/rangeinput.js';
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
//        [IN] data 已校验长度的完整 STL 数据
//Result: 明确标注格式或存在多种有效面色时返回 true
function HasVisCamColors (header, data)
{
    if (/\b(?:VisCAM|SolidView)\b/i.test (header)) return true;
    // 普通 STL 也会整份填入同一个属性字，如 0xffff。仅靠一个高位置位值无法判定色彩约定。
    let first = null;
    for (let offset = 84 + 48; offset < data.byteLength; offset += 50) {
        const attribute = data.getUint16 (offset, true);
        if (!(attribute & 0x8000)) continue;
        if (first !== null && first !== attribute) return true;
        first = attribute;
    }
    return false;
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
        if (line[0] === '#') {
            return;
        }

        let parameters = ParametersFromLine (line, '#');
        if (parameters.length === 0) {
            return;
        }

        // 部分导出器在同一个面内混用大小写。只规范关键字，保留实体名原文。
        const keyword = parameters[0].toLowerCase ();
        // 新的面或实体不能覆盖尚未结束的轮廓，否则截断文件也会报告导入成功。
        if (this.facetVertices !== null && (keyword === 'facet' || keyword === 'solid' || keyword === 'endsolid')) {
            this.SetError ('Incomplete STL facet.');
            return;
        }
        if (keyword === 'solid') {
            // 同一文件可以依次声明多个实体，后面的名称不能覆盖已读入的部件。
            if (this.mesh.TriangleCount () > 0) {
                this.mesh = new Mesh ();
                this.model.AddMeshToRootNode (this.mesh);
                seen.clear ();
            }
            this.mesh.SetName (NameFromLine (line, keyword.length, '#'));
            return;
        }

        if (keyword === 'facet') {
            // 文件法线可能反向或偏斜，留给模型整理阶段按顶点绕序计算面法线。
            this.facetVertices = [];
            return;
        }

        if (keyword === 'vertex' && this.facetVertices !== null) {
            this.facetVertices.push (CreateStlVertex (
                Number (parameters[1]), Number (parameters[2]), Number (parameters[3])
            ));
            return;
        }

        if (keyword === 'endfacet' && this.facetVertices !== null) {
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
            return;
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取二进制三角面，区分 Magics 的整体材质与 VisCAM 的逐面颜色。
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

        // 两种扩展的红蓝通道及最高位含义相反，完整的 COLOR=RGBA 声明优先。
        const header = ReadBytes (fileContent, 0, 80);
        const text = String.fromCharCode (...header);
        const marker = text.indexOf ('COLOR=');
        const color = marker >= 0 && marker + 10 <= header.length ? header.subarray (marker + 6, marker + 10) : null;
        // MATERIAL= 紧跟 RGBA，部分导出器省略分隔逗号。必须在文件头内读全三个 RGBA。
        const offset = marker + 10 + (text[marker + 10] === ',' ? 1 : 0);
        const reflection = color && text.startsWith ('MATERIAL=', offset) && offset + 21 <= header.length
            ? header.subarray (offset + 9, offset + 21) : null;
        const diffuse = reflection || color;
        const data = BinaryView (fileContent);
        const visCam = !color && HasVisCamColors (text, data);
        const materials = color || visCam ? new ColorToMaterialConverter (this.model) : null;
        const seen = new Set ();
        let reader = new BinaryReader (fileContent, true);
        reader.Skip (80);
        let triangleCount = reader.ReadUnsignedInteger32 ();
        // 整体色全零且所有面都自带颜色时，将未引用的整体色视为占位，避免整模不可见。
        // 先核实整份文件，避免后面的面引用全透明整体色时误改前面的透明度。
        let alpha = color?.[3];
        if (color && !reflection && color.every (value => value === 0)) {
            alpha = 255;
            for (let i = 0; i < triangleCount; i++) {
                if (data.getUint16 (84 + i * 50 + 48, true) & 0x8000) {
                    alpha = 0;
                    break;
                }
            }
        }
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
            const highBit = attribute & 0x8000;
            if (color && highBit) {
                triangle.SetMaterial (materials.GetMaterialIndex (diffuse[0], diffuse[1], diffuse[2], alpha));
            } else if (color || (visCam && highBit)) {
                // VisCAM 高位置位才有面色，未置位的面沿用查看器默认材质。
                const low = Math.round ((attribute & 31) * 255 / 31);
                const green = Math.round (((attribute >> 5) & 31) * 255 / 31);
                const high = Math.round (((attribute >> 10) & 31) * 255 / 31);
                triangle.SetMaterial (materials.GetMaterialIndex (visCam ? high : low, green, visCam ? low : high, alpha));
            }
            this.mesh.AddTriangle (triangle);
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
