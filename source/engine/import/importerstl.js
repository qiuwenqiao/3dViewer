//////////////////////////////////////////////////////////////////////////
//Desc:  读取 STL 的文本或二进制三角面。
import { Coord3D } from '../geometry/coord3d.js';
import { Direction } from '../geometry/geometry.js';
import { BinaryReader } from '../io/binaryreader.js';
import { ArrayBufferToUtf8String } from '../io/bufferutils.js';
import { Mesh } from '../model/mesh.js';
import { Triangle } from '../model/triangle.js';
import { ImporterBase } from './importerbase.js';
import { ColorToMaterialConverter, NameFromLine, ParametersFromLine, ReadLines, TriangulatePolygon } from './importerutils.js';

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

        let keyword = parameters[0];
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
            if (parameters.length >= 4) {
                this.facetVertices.push (new Coord3D (
                    parseFloat (parameters[1]),
                    parseFloat (parameters[2]),
                    parseFloat (parameters[3])
                ));
            }
            return;
        }

        if (keyword === 'endfacet' && this.facetVertices !== null) {
            const points = this.facetVertices;
            if (points.length < 3) {
                this.SetError ('Incomplete STL facet.');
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
            this.facetVertices = null;
            return;
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按顶点顺序读取二进制 STL 三角面，保留 Magics 扩展的整体颜色与逐面颜色。
    //Params: [IN] fileContent 已按面数校验长度的 STL 缓冲区
    ProcessBinary (fileContent)
    {
        function ReadVector (reader)
        {
            let coord = new Coord3D ();
            coord.x = reader.ReadFloat32 ();
            coord.y = reader.ReadFloat32 ();
            coord.z = reader.ReadFloat32 ();
            return coord;
        }

        function AddVertex (mesh, reader)
        {
            let coord = ReadVector (reader);
            return mesh.AddVertex (coord);
        }

        // 属性字并不一定代表颜色。只有文件头明确给出 COLOR= 和完整 RGBA 时才按 Magics 解释。
        const header = new Uint8Array (fileContent, 0, 80);
        const marker = String.fromCharCode (...header).indexOf ('COLOR=');
        const color = marker >= 0 && marker + 10 <= header.length ? header.subarray (marker + 6, marker + 10) : null;
        const materials = color ? new ColorToMaterialConverter (this.model) : null;
        let reader = new BinaryReader (fileContent, true);
        reader.Skip (80);
        let triangleCount = reader.ReadUnsignedInteger32 ();
        for (let i = 0; i < triangleCount; i++) {
            // 跳过法线的三个 float32 分量，与文本 STL 一样按顶点绕序生成法线。
            reader.Skip (12);
            let v0 = AddVertex (this.mesh, reader);
            let v1 = AddVertex (this.mesh, reader);
            let v2 = AddVertex (this.mesh, reader);
            const attribute = reader.ReadUnsignedInteger16 ();
            const triangle = new Triangle (v0, v1, v2);
            if (color) {
                // 最高位为 1 时沿用整体色，否则由低到高为 R、G、B 各五位，透明度仍取文件头。
                if (attribute & 0x8000) {
                    triangle.SetMaterial (materials.GetMaterialIndex (...color));
                } else {
                    const r = Math.round ((attribute & 31) * 255 / 31);
                    const g = Math.round (((attribute >> 5) & 31) * 255 / 31);
                    const b = Math.round (((attribute >> 10) & 31) * 255 / 31);
                    triangle.SetMaterial (materials.GetMaterialIndex (r, g, b, color[3]));
                }
            }
            this.mesh.AddTriangle (triangle);
        }
    }
}
