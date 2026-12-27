//////////////////////////////////////////////////////////////////////////
//Desc:  按 PLY 文件头描述的字段顺序读取文本和二进制网格。
import { Coord3D } from '../geometry/coord3d.js';
import { Direction } from '../geometry/geometry.js';
import { BinaryReader } from '../io/binaryreader.js';
import { ArrayBufferToUtf8String } from '../io/bufferutils.js';
import { RGBColor, IntegerToHexString } from '../model/color.js';
import { PhongMaterial } from '../model/material.js';
import { Mesh } from '../model/mesh.js';
import { Triangle } from '../model/triangle.js';
import { ImporterBase } from './importerbase.js';
import { ParametersFromLine, ReadLines, TriangulatePolygon, UpdateMaterialTransparency } from './importerutils.js';
import { Loc } from '../core/localization.js';

const PlyHeaderCheckResult =
{
    Ok : 1,
    NoVertices : 2,
    NoFaces : 3,
    UnknownError : 4
};

class PlyHeader
{
    constructor ()
    {
        this.format = null;
        this.elements = [];
    }

    SetFormat (format)
    {
        this.format = format;
    }

    AddElement (name, count)
    {
        this.elements.push ({
            name : name,
            count : count,
            format : []
        });
    }

    GetElements ()
    {
        return this.elements;
    }

    AddSingleFormat (elemType, name)
    {
        let lastElement = this.elements[this.elements.length - 1];
        lastElement.format.push ({
            name : name,
            isSingle : true,
            elemType : elemType
        });
    }

    AddListFormat (countType, elemType, name)
    {
        let lastElement = this.elements[this.elements.length - 1];
        lastElement.format.push ({
            name : name,
            isSingle : false,
            countType : countType,
            elemType : elemType
        });
    }

    GetElement (name)
    {
        for (let i = 0; i < this.elements.length; i++) {
            let element = this.elements[i];
            if (element.name === name) {
                return element;
            }
        }
        return null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  检查编码、坐标字段和可生成三角面的元素。
    //Result: 文件头检查结果
    Check ()
    {
        let vertex = this.GetElement ('vertex');
        if (!vertex || !vertex.count || !['x', 'y', 'z'].every (name => vertex.format.some (field => field.isSingle && field.name === name))) {
            return PlyHeaderCheckResult.NoVertices;
        }
        if (!['ascii', 'binary_little_endian', 'binary_big_endian'].includes (this.format)) {
            return PlyHeaderCheckResult.UnknownError;
        }
        if (!this.GetElement ('face')?.count && !this.GetElement ('tristrips')?.count) {
            return PlyHeaderCheckResult.NoFaces;
        }
        return PlyHeaderCheckResult.Ok;
    }
}

class PlyMaterialHandler
{
    constructor (model)
    {
        this.model = model;
        this.colorToMaterial = new Map ();
    }

    GetMaterialIndexByColor (color)
    {
        let materialName = 'Color ' +
            IntegerToHexString (color[0]) +
            IntegerToHexString (color[1]) +
            IntegerToHexString (color[2]) +
            IntegerToHexString (color[3]);

        if (this.colorToMaterial.has (materialName)) {
            return this.colorToMaterial.get (materialName);
        } else {
            let material = new PhongMaterial ();
            material.name = materialName;
            material.color = new RGBColor (color[0], color[1], color[2]);
            material.opacity = color[3] / 255.0;
            UpdateMaterialTransparency (material);
            let materialIndex = this.model.AddMaterial (material);
            this.colorToMaterial.set (materialName, materialIndex);
            return materialIndex;
        }
    }
}

export class ImporterPly extends ImporterBase
{
    constructor ()
    {
        super ();
    }

    CanImportExtension (extension)
    {
        return extension === 'ply';
    }

    GetUpDirection ()
    {
        return Direction.Y;
    }

    ClearContent ()
    {
        this.mesh = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  为当前 PLY 文件初始化网格和顶点透明材质索引。
    ResetContent ()
    {
        this.mesh = new Mesh ();
        this.model.AddMeshToRootNode (this.mesh);
        this.vertexAlphaMaterial = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按文件头的字节长度定位正文，再解码文本或读取二进制。
    //Params: [IN] fileContent PLY 文件缓冲区
    //        [IN] onFinish 解析完成通知
    ImportContent (fileContent, onFinish)
    {
        let headerString = this.GetHeaderContent (fileContent);
        let header = this.ReadHeader (headerString);
        let checkResult = header.Check ();
        if (checkResult === PlyHeaderCheckResult.Ok) {
            this.ReadContent (header, fileContent, headerString.length);
        } else {
            if (checkResult === PlyHeaderCheckResult.NoVertices) {
                this.SetError (Loc ('The model contains no vertices.'));
            } else if (checkResult === PlyHeaderCheckResult.NoFaces) {
                this.SetError (Loc ('The model contains no faces.'));
            } else {
                this.SetError (Loc ('Invalid header information.'));
            }
        }
        onFinish ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取到 end_header 所在行结束，保留原始换行符。
    //Params: [IN] fileContent PLY 文件缓冲区
    //Result: 每字节对应一个字符的文件头，长度即正文起始偏移
    GetHeaderContent (fileContent)
    {
        let headerContent = '';
        let bufferView = new Uint8Array (fileContent);
        let bufferIndex = 0;
        for (bufferIndex = 0; bufferIndex < fileContent.byteLength; bufferIndex++) {
            headerContent += String.fromCharCode (bufferView[bufferIndex]);
            if (headerContent.endsWith ('end_header')) {
                break;
            }
        }
        bufferIndex += 1;
        while (bufferIndex < fileContent.byteLength) {
            let char = String.fromCharCode (bufferView[bufferIndex]);
            headerContent += char;
            bufferIndex += 1;
            if (char === '\r') {
                // 纯 CR 文件的二进制正文也可能以 0x0A 开头，须先核对前面各行的换行方式。
                if (bufferView[bufferIndex] === 10 && headerContent.includes ('\n')) {
                    headerContent += '\n';
                }
                break;
            }
            if (char === '\n') {
                break;
            }
        }
        return headerContent;
    }

    ReadHeader (headerContent)
    {
        let header = new PlyHeader ();
        ReadLines (headerContent, (line) => {
            let parameters = ParametersFromLine (line, null);
            if (parameters.length === 0 || parameters[0] === 'comment') {
                return;
            }

            if (parameters[0] === 'ply') {
                return;
            } else if (parameters[0] === 'format' && parameters.length >= 2) {
                header.SetFormat (parameters[1]);
            } else if (parameters[0] === 'element' && parameters.length >= 3) {
                header.AddElement (parameters[1], parseInt (parameters[2], 10));
            } else if (parameters[0] === 'property' && parameters.length >= 3) {
                if (parameters[1] === 'list' && parameters.length >= 5) {
                    header.AddListFormat (parameters[2], parameters[3], parameters[4]);
                } else {
                    header.AddSingleFormat (parameters[1], parameters[2]);
                }
            }
        });

        return header;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  依次读取声明的标量和列表，按名称而非固定列号解释坐标、索引和颜色。
    //Params: [IN] header 已校验的文件头
    //        [IN] fileContent 文件缓冲区
    //        [IN] headerLength 正文起始字节偏移
    ReadContent (header, fileContent, headerLength)
    {
        let tokens = null;
        let reader = null;
        if (header.format === 'ascii') {
            const text = ArrayBufferToUtf8String (new Uint8Array (fileContent, headerLength));
            tokens = text.matchAll (/^[ \t]*comment\b[^\r\n]*|\S+/gm);
        } else {
            reader = new BinaryReader (fileContent, header.format === 'binary_little_endian');
            reader.Skip (headerLength);
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  消费一个标量，遇到截断或不支持的二进制类型时终止导入。
        //Params: [IN] type PLY 标量类型名
        //Result: 当前字段数值
        function ReadScalar (type)
        {
            if (tokens !== null) {
                let token = tokens.next ().value;
                while (token && token[0].trimStart ().startsWith ('comment')) {
                    token = tokens.next ().value;
                }
                if (!token || !Number.isFinite (Number (token[0]))) {
                    throw new Error ('Invalid PLY value.');
                }
                return Number (token[0]);
            }
            switch (type) {
                case 'char': case 'int8': return reader.ReadCharacter8 ();
                case 'uchar': case 'uint8': return reader.ReadUnsignedCharacter8 ();
                case 'short': case 'int16': return reader.ReadInteger16 ();
                case 'ushort': case 'uint16': return reader.ReadUnsignedInteger16 ();
                case 'int': case 'int32': return reader.ReadInteger32 ();
                case 'uint': case 'uint32': return reader.ReadUnsignedInteger32 ();
                case 'float': case 'float32': return reader.ReadFloat32 ();
                case 'double': case 'float64': case 'double64': return reader.ReadDouble64 ();
                default: throw new Error ('Unknown PLY type: ' + type);
            }
        }

        const materials = new PlyMaterialHandler (this.model);
        for (const element of header.GetElements ()) {
            const fields = Object.create (null);
            for (let i = 0; i < element.count; i++) {
                for (const field of element.format) {
                    if (field.isSingle) {
                        fields[field.name] = ReadScalar (field.elemType);
                    } else {
                        const count = ReadScalar (field.countType);
                        if (!Number.isInteger (count) || count < 0) {
                            throw new Error ('Invalid PLY list length.');
                        }
                        const list = [];
                        for (let j = 0; j < count; j++) {
                            list.push (ReadScalar (field.elemType));
                        }
                        fields[field.name] = list;
                    }
                }
                const hasColor = fields.red !== undefined && fields.green !== undefined && fields.blue !== undefined;
                const alpha = fields.alpha ?? 255;
                if (element.name === 'vertex') {
                    this.mesh.AddVertex (new Coord3D (fields.x, fields.y, fields.z));
                    if (hasColor) {
                        this.mesh.AddVertexColor (new RGBColor (fields.red, fields.green, fields.blue), alpha / 255);
                    }
                } else if (element.name === 'face' || element.name === 'tristrips') {
                    const indices = fields.vertex_indices ?? fields.vertex_index;
                    if (!Array.isArray (indices)) {
                        throw new Error ('Missing PLY vertex indices.');
                    }
                    const material = hasColor ? materials.GetMaterialIndexByColor ([fields.red, fields.green, fields.blue, alpha]) : null;
                    this.AddFaces (indices, element.name === 'tristrips', material);
                }
            }
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  展开多边形或三角条带，并将颜色关联到生成的三角形。
    //Params: [IN] indices 顶点索引，条带中 -1 表示重启
    //        [IN] strip 是否为三角条带
    //        [IN] material 面材质索引，null 表示优先使用顶点色
    AddFaces (indices, strip, material)
    {
        const triangles = [];
        if (strip) {
            let start = 0;
            for (let i = 0; i < indices.length; i++) {
                if (indices[i] === -1) {
                    start = i + 1;
                } else if (i - start >= 2) {
                    triangles.push ((i - start) % 2 === 0 ? [i - 2, i - 1, i] : [i - 2, i, i - 1]);
                }
            }
        }
        const faces = strip ? triangles : TriangulatePolygon (indices.map (index => this.mesh.GetVertex (index)));
        for (const [a, b, c] of faces) {
            const triangle = new Triangle (indices[a], indices[b], indices[c]);
            if (material !== null) {
                triangle.mat = material;
            } else if (this.mesh.VertexColorCount () > 0) {
                triangle.SetVertexColors (triangle.v0, triangle.v1, triangle.v2);
                // 默认面材质关闭混合，着色器会丢弃顶点 Alpha。只给引用了非不透明顶点的面
                // 开启混合，材质自身保持不透明度 1，避免与各顶点的渐变透明度重复相乘。
                if (this.mesh.HasVertexColorAlpha () &&
                    [triangle.c0, triangle.c1, triangle.c2].some (i => this.mesh.GetVertexColorAlpha (i) < 1)) {
                    if (this.vertexAlphaMaterial === null) {
                        const vertexMaterial = new PhongMaterial ();
                        vertexMaterial.transparent = true;
                        this.vertexAlphaMaterial = this.model.AddMaterial (vertexMaterial);
                    }
                    triangle.mat = this.vertexAlphaMaterial;
                }
            }
            this.mesh.AddTriangle (triangle);
        }
    }
}
