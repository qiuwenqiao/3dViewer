//////////////////////////////////////////////////////////////////////////
//Desc:  读取 OBJ 网格及其引用的 MTL 材质和纹理。

import { Coord2D } from '../geometry/coord2d.js';
import { Coord3D } from '../geometry/coord3d.js';
import { Direction } from '../geometry/geometry.js';
import { ArrayBufferToUtf8String } from '../io/bufferutils.js';
import { Line } from '../model/line.js';
import { RGBColor, RGBColorFromFloatComponents } from '../model/color.js';
import { PhongMaterial, TextureMap } from '../model/material.js';
import { Mesh } from '../model/mesh.js';
import { Triangle } from '../model/triangle.js';
import { ImporterBase } from './importerbase.js';
import { TriangulatePolygon, NameFromLine, ParametersFromLine, ReadLines, UpdateMaterialTransparency } from './importerutils.js';

class ObjMeshConverter
{
    constructor (mesh)
    {
        this.mesh = mesh;
        this.globalToMeshVertices = new Map ();
        this.globalToMeshVertexColors = new Map ();
        this.globalToMeshNormals = new Map ();
        this.globalToMeshUvs = new Map ();
    }

    AddVertex (globalIndex, globalVertices)
    {
        return this.GetMeshIndex (globalIndex, globalVertices, this.globalToMeshVertices, (val) => {
            return this.mesh.AddVertex (new Coord3D (val.x, val.y, val.z));
        });
    }

    AddVertexColor (globalIndex, globalVertexColors)
    {
        return this.GetMeshIndex (globalIndex, globalVertexColors, this.globalToMeshVertexColors, (val) => {
            return this.mesh.AddVertexColor (new RGBColor (val.r, val.g, val.b));
        });
    }

    AddNormal (globalIndex, globalNormals)
    {
        return this.GetMeshIndex (globalIndex, globalNormals, this.globalToMeshNormals, (val) => {
            return this.mesh.AddNormal (new Coord3D (val.x, val.y, val.z));
        });
    }

    AddUV (globalIndex, globalUvs)
    {
        return this.GetMeshIndex (globalIndex, globalUvs, this.globalToMeshUvs, (val) => {
            return this.mesh.AddTextureUV (new Coord2D (val.x, val.y));
        });
    }

    AddLine (line)
    {
        this.mesh.AddLine (line);
    }

    AddTriangle (triangle)
    {
        this.mesh.AddTriangle (triangle);
    }

    GetMeshIndex (globalIndex, globalValueArray, globalToMeshIndices, valueAdderFunc)
    {
        if (isNaN (globalIndex) || globalIndex < 0 || globalIndex >= globalValueArray.length) {
            return null;
        }
        if (globalToMeshIndices.has (globalIndex)) {
            return globalToMeshIndices.get (globalIndex);
        } else {
            let globalValue = globalValueArray[globalIndex];
            let meshIndex = valueAdderFunc (globalValue);
            globalToMeshIndices.set (globalIndex, meshIndex);
            return meshIndex;
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将 OBJ 和 MTL 中的颜色分量限制在有效范围，避免非有限数污染整面插值。
//Params: [IN] value 原始色值
//        [IN] maximum 归一化颜色取 1，字节颜色取 255
//Result: 归一化分量，非有限值按零处理
function ColorFraction (value, maximum)
{
    return Number.isFinite (value) ? Math.max (0, Math.min (1, value / maximum)) : 0;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取 MTL 的归一化颜色。
//Params: [IN] r 红色分量文本
//        [IN] g 绿色分量文本
//        [IN] b 蓝色分量文本
//Result: 字节范围的材质颜色
function CreateColor (r, g, b)
{
    return RGBColorFromFloatComponents (
        ColorFraction (Number (r), 1),
        ColorFraction (Number (g), 1),
        ColorFraction (Number (b), 1)
    );
}

export class ImporterObj extends ImporterBase
{
    constructor ()
    {
        super ();
    }

    CanImportExtension (extension)
    {
        return extension === 'obj';
    }

    GetUpDirection ()
    {
        return Direction.Y;
    }

    ClearContent ()
    {
        this.globalVertices = null;
        this.globalVertexColors = null;
        this.globalNormals = null;
        this.globalUvs = null;

        this.currentMeshConverter = null;
        this.currentMaterial = null;
        this.currentMaterialIndex = null;

        this.meshNameToConverter = null;
        this.materialNameToIndex = null;
    }

    ResetContent ()
    {
        this.globalVertices = [];
        this.globalVertexColors = [];
        this.globalNormals = [];
        this.globalUvs = [];

        this.currentMeshConverter = null;
        this.currentMaterial = null;
        this.currentMaterialIndex = null;

        this.meshNameToConverter = new Map ();
        this.materialNameToIndex = new Map ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取 OBJ 并按整个文件的顶点色范围统一换算颜色。
    //Params: [IN] fileContent OBJ 文件缓冲区
    //        [IN] onFinish 解析完成回调
    ImportContent (fileContent, onFinish)
    {
        let textContent = ArrayBufferToUtf8String (fileContent);
        ReadLines (textContent, (line) => {
            if (!this.WasError ()) {
                this.ProcessLine (line);
            }
        });
        // 字节色中的 0 和 1 也可能出现在首个面，读完所有顶点后才能确定量程。
        if (this.globalVertexColors.length > 0) {
            const byteColors = this.globalVertexColors.some (color =>
                [color.r, color.g, color.b].some (v => Number.isInteger (v) && v > 1));
            const maximum = byteColors ? 255 : 1;
            for (const { mesh } of this.meshNameToConverter.values ()) {
                for (let i = 0; i < mesh.VertexColorCount (); i++) {
                    const color = mesh.GetVertexColor (i);
                    color.Set (
                        Math.round (255 * ColorFraction (color.r, maximum)),
                        Math.round (255 * ColorFraction (color.g, maximum)),
                        Math.round (255 * ColorFraction (color.b, maximum))
                    );
                }
            }
        }
        onFinish ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  解析 OBJ 或外部材质文件中的一行。
    //Params: [IN] line 原始文本行
    //        [IN] materialFile 当前 MTL 的引用路径，空字符串表示主文件
    ProcessLine (line, materialFile = '')
    {
        if (line[0] === '#') {
            return;
        }

        let parameters = ParametersFromLine (line, '#');
        if (parameters.length === 0) {
            return;
        }

        let keyword = parameters[0].toLowerCase ();
        parameters.shift ();

        if (this.ProcessMeshParameter (keyword, parameters, line)) {
            return;
        }

        if (this.ProcessMaterialParameter (keyword, parameters, line, materialFile)) {
            return;
        }
    }

    AddNewMesh (name)
    {
        if (this.meshNameToConverter.has (name)) {
            this.currentMeshConverter = this.meshNameToConverter.get (name);
        } else {
            let mesh = new Mesh ();
            mesh.SetName (name);
            this.model.AddMeshToRootNode (mesh);
            this.currentMeshConverter = new ObjMeshConverter (mesh);
            this.meshNameToConverter.set (name, this.currentMeshConverter);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  收集 OBJ 的几何数据和原始顶点色，并按当前分组建立图元。
    //Params: [IN] keyword OBJ 关键字
    //        [IN] parameters 命令参数
    //        [IN] line 包含组名或对象名的原始行
    //Result: 是否已处理该命令
    ProcessMeshParameter (keyword, parameters, line)
    {
        if (keyword === 'g' || keyword === 'o') {
            if (parameters.length === 0) {
                return true;
            }
            let name = NameFromLine (line, keyword.length, '#');
            this.AddNewMesh (name);
            return true;
        } else if (keyword === 'v') {
            if (parameters.length < 3) {
                return true;
            }
            this.globalVertices.push (new Coord3D (
                parseFloat (parameters[0]),
                parseFloat (parameters[1]),
                parseFloat (parameters[2])
            ));
            if (parameters.length >= 6) {
                this.globalVertexColors.push (new RGBColor (Number (parameters[3]), Number (parameters[4]), Number (parameters[5])));
            }
            return true;
        } else if (keyword === 'vn') {
            if (parameters.length < 3) {
                return true;
            }
            this.globalNormals.push (new Coord3D (
                parseFloat (parameters[0]),
                parseFloat (parameters[1]),
                parseFloat (parameters[2])
            ));
            return true;
        } else if (keyword === 'vt') {
            if (parameters.length < 2) {
                return true;
            }
            this.globalUvs.push (new Coord2D (
                parseFloat (parameters[0]),
                parseFloat (parameters[1])
            ));
            return true;
        } else if (keyword === 'l') {
            if (parameters.length < 2) {
                return true;
            }
            this.ProcessLineCommand (parameters);
            return true;
        } else if (keyword === 'f') {
            if (parameters.length < 3) {
                return true;
            }
            this.ProcessFaceCommand (parameters);
            return true;
        }

        return false;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  解析材质定义，并按 MTL 所在目录查找纹理。
    //Params: [IN] keyword 关键字
    //        [IN] parameters 参数列表
    //        [IN] line 原始文本行
    //        [IN] materialFile 当前 MTL 相对主文件的路径
    //Result: 已识别材质命令时返回 true
    ProcessMaterialParameter (keyword, parameters, line, materialFile)
    {
        function ExtractTextureParameters (parameters)
        {
            let textureParameters = new Map ();
            let lastParameter = null;
            for (let i = 0; i < parameters.length - 1; i++) {
                let parameter = parameters[i];
                if (parameter.startsWith ('-')) {
                    lastParameter = parameter;
                    textureParameters.set (lastParameter, []);
                    continue;
                }
                if (lastParameter !== null) {
                    textureParameters.get (lastParameter).push (parameter);
                }
            }
            return textureParameters;
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  按引用方目录读取纹理并保留其相对路径。
        //Params: [IN] parameters 纹理参数及路径
        //        [IN] callbacks 伴随文件读取回调
        //Result: 包含贴图数据及变换的纹理对象
        function CreateTexture (parameters, callbacks)
        {
            let texture = new TextureMap ();
            let textureName = parameters[parameters.length - 1];
            const separator = Math.max (materialFile.lastIndexOf ('/'), materialFile.lastIndexOf ('\\'));
            if (separator >= 0 && !/^(?:[a-z]:|[/\\])/i.test (textureName)) {
                textureName = materialFile.slice (0, separator + 1) + textureName;
            }
            let textureBuffer = callbacks.getFileBuffer (textureName);
            texture.name = textureName;
            texture.buffer = textureBuffer;

            let textureParameters = ExtractTextureParameters (parameters);
            if (textureParameters.has ('-o')) {
                let offsetParameters = textureParameters.get ('-o');
                if (offsetParameters.length > 0) {
                    texture.offset.x = parseFloat (offsetParameters[0]);
                }
                if (offsetParameters.length > 1) {
                    texture.offset.y = parseFloat (offsetParameters[1]);
                }
            }

            if (textureParameters.has ('-s')) {
                let scaleParameters = textureParameters.get ('-s');
                if (scaleParameters.length > 0) {
                    texture.scale.x = parseFloat (scaleParameters[0]);
                }
                if (scaleParameters.length > 1) {
                    texture.scale.y = parseFloat (scaleParameters[1]);
                }
            }

            return texture;
        }

        if (keyword === 'newmtl') {
            if (parameters.length === 0) {
                return true;
            }

            let material = new PhongMaterial ();
            let materialName = NameFromLine (line, keyword.length, '#');
            let materialIndex = this.model.AddMaterial (material);
            material.name = materialName;
            this.currentMaterial = material;
            this.materialNameToIndex.set (materialName, materialIndex);
            return true;
        } else if (keyword === 'usemtl') {
            if (parameters.length === 0) {
                return true;
            }

            let materialName = NameFromLine (line, keyword.length, '#');
            if (this.materialNameToIndex.has (materialName)) {
                this.currentMaterialIndex = this.materialNameToIndex.get (materialName);
            }
            return true;
        } else if (keyword === 'mtllib') {
            if (parameters.length === 0) {
                return true;
            }
            let fileName = NameFromLine (line, keyword.length, '#');
            let fileBuffer = this.callbacks.getFileBuffer (fileName);
            if (fileBuffer !== null) {
                let textContent = ArrayBufferToUtf8String (fileBuffer);
                ReadLines (textContent, (line) => {
                    if (!this.WasError ()) {
                        this.ProcessLine (line, fileName);
                    }
                });
            }
            return true;
        } else if (keyword === 'map_kd') {
            if (this.currentMaterial === null || parameters.length === 0) {
                return true;
            }
            this.currentMaterial.diffuseMap = CreateTexture (parameters, this.callbacks);
            UpdateMaterialTransparency (this.currentMaterial);
            return true;
        } else if (keyword === 'map_ks') {
            if (this.currentMaterial === null || parameters.length === 0) {
                return true;
            }
            this.currentMaterial.specularMap = CreateTexture (parameters, this.callbacks);
            return true;
        } else if (keyword === 'map_bump' || keyword === 'bump') {
            if (this.currentMaterial === null || parameters.length === 0) {
                return true;
            }
            this.currentMaterial.bumpMap = CreateTexture (parameters, this.callbacks);
            return true;
        } else if (keyword === 'ka') {
            if (this.currentMaterial === null || parameters.length < 3) {
                return true;
            }
            this.currentMaterial.ambient = CreateColor (parameters[0], parameters[1], parameters[2]);
            return true;
        } else if (keyword === 'kd') {
            if (this.currentMaterial === null || parameters.length < 3) {
                return true;
            }
            this.currentMaterial.color = CreateColor (parameters[0], parameters[1], parameters[2]);
            return true;
        } else if (keyword === 'ks') {
            if (this.currentMaterial === null || parameters.length < 3) {
                return true;
            }
            this.currentMaterial.specular = CreateColor (parameters[0], parameters[1], parameters[2]);
            return true;
        } else if (keyword === 'ns') {
            if (this.currentMaterial === null || parameters.length < 1) {
                return true;
            }
            this.currentMaterial.shininess = parseFloat (parameters[0]) / 1000.0;
            return true;
        } else if (keyword === 'tr') {
            if (this.currentMaterial === null || parameters.length < 1) {
                return true;
            }
            this.currentMaterial.opacity = 1.0 - parseFloat (parameters[0]);
            UpdateMaterialTransparency (this.currentMaterial);
            return true;
        } else if (keyword === 'd') {
            if (this.currentMaterial === null || parameters.length < 1) {
                return true;
            }
            this.currentMaterial.opacity = parseFloat (parameters[0]);
            UpdateMaterialTransparency (this.currentMaterial);
            return true;
        }

        return false;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  校验整条折线后再写入网格，避免坏索引留下孤立顶点或截断后续图元。
    //Params: [IN] parameters 按折线顺序排列的顶点引用
    ProcessLineCommand (parameters)
    {
        const indices = parameters.map (param => this.GetRelativeIndex (param.split ('/')[0], this.globalVertices.length));
        if (indices.includes (null)) {
            return;
        }
        if (this.currentMeshConverter === null) {
            this.AddNewMesh ('');
        }
        const vertices = indices.map (index => this.currentMeshConverter.AddVertex (index, this.globalVertices));
        const line = new Line (vertices);
        if (this.currentMaterialIndex !== null) {
            line.mat = this.currentMaterialIndex;
        }
        this.currentMeshConverter.AddLine (line);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  解析面角索引，按三角化后的原始面角映射颜色、法线和纹理坐标。
    //Params: [IN] parameters 面指令的索引组
    ProcessFaceCommand (parameters)
    {
        const vertices = [];
        const normals = [];
        const uvs = [];
        for (const parameter of parameters) {
            const [v, vt, vn] = parameter.split ('/');
            const index = this.GetRelativeIndex (v, this.globalVertices.length);
            // 位置无效会改变轮廓，必须在三角化前舍弃整条面指令。
            if (index === null) {
                return;
            }
            vertices.push (index);
            if (vt) {
                uvs.push (this.GetRelativeIndex (vt, this.globalUvs.length));
            }
            if (vn) {
                normals.push (this.GetRelativeIndex (vn, this.globalNormals.length));
            }
        }

        if (this.currentMeshConverter === null) {
            this.AddNewMesh ('');
        }
        // 可选属性按面独立校验。缺少法线时由模型整理阶段根据三角形绕序生成。
        const hasNormals = normals.length === vertices.length && !normals.includes (null);
        const hasUvs = uvs.length === vertices.length && !uvs.includes (null);
        const hasColors = this.globalVertices.length === this.globalVertexColors.length;
        const points = vertices.map (index => this.globalVertices[index]);
        const converter = this.currentMeshConverter;
        for (const [a, b, c] of TriangulatePolygon (points)) {
            const triangle = new Triangle (
                converter.AddVertex (vertices[a], this.globalVertices),
                converter.AddVertex (vertices[b], this.globalVertices),
                converter.AddVertex (vertices[c], this.globalVertices)
            );
            if (hasColors) {
                triangle.SetVertexColors (
                    converter.AddVertexColor (vertices[a], this.globalVertexColors),
                    converter.AddVertexColor (vertices[b], this.globalVertexColors),
                    converter.AddVertexColor (vertices[c], this.globalVertexColors)
                );
            }
            if (hasNormals) {
                triangle.SetNormals (
                    converter.AddNormal (normals[a], this.globalNormals),
                    converter.AddNormal (normals[b], this.globalNormals),
                    converter.AddNormal (normals[c], this.globalNormals)
                );
            }
            if (hasUvs) {
                triangle.SetTextureUVs (
                    converter.AddUV (uvs[a], this.globalUvs),
                    converter.AddUV (uvs[b], this.globalUvs),
                    converter.AddUV (uvs[c], this.globalUvs)
                );
            }
            if (this.currentMaterialIndex !== null) {
                triangle.mat = this.currentMaterialIndex;
            }
            converter.AddTriangle (triangle);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  以当前属性表为基准解析 OBJ 的正向或负向索引。
    //Params: [IN] token 面或线中的索引文本
    //        [IN] count 已读取的对应属性数量
    //Result: 从零开始的索引，非法、为零或越界时返回 null
    GetRelativeIndex (token, count)
    {
        const index = Number (token);
        if (!Number.isInteger (index) || index === 0 || index > count || index < -count) {
            return null;
        }
        return index > 0 ? index - 1 : count + index;
    }
}
