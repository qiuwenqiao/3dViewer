//////////////////////////////////////////////////////////////////////////
//Desc:  读取 STL 的文本或二进制三角面。
import { Coord3D } from '../geometry/coord3d.js';
import { Direction } from '../geometry/geometry.js';
import { BinaryReader } from '../io/binaryreader.js';
import { ArrayBufferToUtf8String } from '../io/bufferutils.js';
import { RGBColor } from '../model/color.js';
import { Mesh } from '../model/mesh.js';
import { Triangle } from '../model/triangle.js';
import { ImporterBase } from './importerbase.js';
import { ColorToMaterialConverter, NameFromLine, ParametersFromLine, ReadLines, TriangulatePolygon } from './importerutils.js';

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
//Desc:  判断三角面的两个顶点是否完全重合，避免按固定容差丢弃小尺寸模型的短边。
//Params: [IN] a、b、c 三角面的三个顶点
//Result: 任意两点完全重合时返回 true
function HasRepeatedVertex (a, b, c)
{
    return (a.x === b.x && a.y === b.y && a.z === b.z) ||
        (b.x === c.x && b.y === c.y && b.z === c.z) ||
        (c.x === a.x && c.y === a.y && c.z === a.z);
}

export class ImporterStl extends ImporterBase
{
    constructor ()
    {
        super ();
    }

    CanImportExtension (extension)
    {
        return extension === 'stl';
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
            let textContent = ArrayBufferToUtf8String (fileContent);
            ReadLines (textContent, (line) => {
                if (!this.WasError ()) {
                    this.ProcessLine (line);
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
    ProcessLine (line)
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
            } else if (points.length === 3 && HasRepeatedVertex (...points)) {
                return;
            } else {
                // 有些文本文件把整块多边形写入一个 facet。按轮廓剖分，不能只取前三个顶点。
                const start = this.mesh.VertexCount ();
                for (const point of points) this.mesh.AddVertex (point);
                if (points.length === 3) {
                    this.mesh.AddTriangle (new Triangle (start, start + 1, start + 2));
                } else {
                    for (const [a, b, c] of TriangulatePolygon (points)) {
                        this.mesh.AddTriangle (new Triangle (start + a, start + b, start + c));
                    }
                }
            }
            return;
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按顶点顺序读取二进制 STL 三角面，保留 Magics 扩展的整体材质与逐面颜色。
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

        // 属性字并不一定代表颜色。只有文件头明确给出 COLOR= 和完整 RGBA 时才按 Magics 解释。
        const header = new Uint8Array (fileContent, 0, 80);
        const text = String.fromCharCode (...header);
        const marker = text.indexOf ('COLOR=');
        const color = marker >= 0 && marker + 10 <= header.length ? header.subarray (marker + 6, marker + 10) : null;
        // MATERIAL= 紧跟 RGBA，部分导出器省略分隔逗号。必须在文件头内读全三个 RGBA。
        const offset = marker + 10 + (text[marker + 10] === ',' ? 1 : 0);
        const reflection = color && text.startsWith ('MATERIAL=', offset) && offset + 21 <= header.length
            ? header.subarray (offset + 9, offset + 21) : null;
        const diffuse = reflection || color;
        const materials = color ? new ColorToMaterialConverter (this.model) : null;
        let reader = new BinaryReader (fileContent, true);
        reader.Skip (80);
        let triangleCount = reader.ReadUnsignedInteger32 ();
        // 整体色全零且所有面都自带颜色时，将未引用的整体色视为占位，避免整模不可见。
        // 先核实整份文件，避免后面的面引用全透明整体色时误改前面的透明度。
        let alpha = color?.[3];
        if (color && !reflection && color.every (value => value === 0)) {
            const data = new DataView (fileContent);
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
            const a = ReadVertex (reader);
            const b = ReadVertex (reader);
            const c = ReadVertex (reader);
            const attribute = reader.ReadUnsignedInteger16 ();
            // 消耗整条记录后再跳过退化面，既不留下孤立顶点，也不让后续面色错位。
            if (HasRepeatedVertex (a, b, c)) continue;
            const triangle = new Triangle (this.mesh.AddVertex (a), this.mesh.AddVertex (b), this.mesh.AddVertex (c));
            if (color) {
                // 最高位为 1 时沿用整体漫反射色，否则由低到高为 R、G、B 各五位。
                if (attribute & 0x8000) {
                    triangle.SetMaterial (materials.GetMaterialIndex (diffuse[0], diffuse[1], diffuse[2], alpha));
                } else {
                    const r = Math.round ((attribute & 31) * 255 / 31);
                    const g = Math.round (((attribute >> 5) & 31) * 255 / 31);
                    const b = Math.round (((attribute >> 10) & 31) * 255 / 31);
                    triangle.SetMaterial (materials.GetMaterialIndex (r, g, b, alpha));
                }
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
