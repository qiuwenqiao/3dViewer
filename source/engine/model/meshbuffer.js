//////////////////////////////////////////////////////////////////////////
//Desc:  按材质整理索引网格，保留各角点独立的法线、颜色和纹理坐标。

import { Coord2D, CoordIsEqual2D } from '../geometry/coord2d.js';
import { CoordIsEqual3D } from '../geometry/coord3d.js';
import { RGBColor, RGBColorIsEqual } from './color.js';

export class MeshPrimitiveBuffer
{
    //////////////////////////////////////////////////////////////////////////
    //Desc:  初始化单个材质的索引、属性及四套 UV 缓冲区。
    constructor ()
    {
        this.indices = [];
        this.vertices = [];
        this.colors = [];
        this.normals = [];
        this.colorSize = 3;
        this.uvs = [];
        this.uvSets = [this.uvs, [], [], []];
        this.material = null;
    }

    GetBounds ()
    {
        let min = [Infinity, Infinity, Infinity];
        let max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < this.vertices.length / 3; i++) {
            for (let j = 0; j < 3; j++) {
                min[j] = Math.min (min[j], this.vertices[i * 3 + j]);
                max[j] = Math.max (max[j], this.vertices[i * 3 + j]);
            }
        }
        return {
            min : min,
            max : max
        };
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  计算当前图元全部属性的二进制长度。
    //Params: [IN] indexTypeSize 每个索引占用的字节数
    //        [IN] numberTypeSize 每个属性分量占用的字节数
    //Result: 索引和属性的总字节数
    GetByteLength (indexTypeSize, numberTypeSize)
    {
        let indexCount = this.indices.length;
        let numberCount = this.vertices.length + this.colors.length + this.normals.length;
        for (const uvs of this.uvSets) {
            numberCount += uvs.length;
        }
        return indexCount * indexTypeSize + numberCount * numberTypeSize;
    }
}

export class MeshBuffer
{
    constructor ()
    {
        this.primitives = [];
    }

    PrimitiveCount ()
    {
        return this.primitives.length;
    }

    GetPrimitive (index)
    {
        return this.primitives[index];
    }

    GetByteLength (indexTypeSize, numberTypeSize)
    {
        let byteLength = 0;
        for (let i = 0; i < this.primitives.length; i++) {
            let primitive = this.primitives[i];
            byteLength += primitive.GetByteLength (indexTypeSize, numberTypeSize);
        }
        return byteLength;
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  转换三角网格，仅复用角点属性完全兼容的顶点。
//Params: [IN] mesh 原始网格
//Result: 分材质缓冲区，没有三角形时返回 null
export function ConvertMeshToMeshBuffer (mesh)
{
    function AddVertexToPrimitiveBuffer (mesh, indices, primitiveBuffer, meshVertexToPrimitiveVertices)
    {
        //////////////////////////////////////////////////////////////////////////
        //Desc:  获取面角颜色，缺色时用白色保持材质乘积不变。
        //Params: [IN] mesh 源网格
        //        [IN] colorIndex 颜色索引，无颜色时为 null
        //        [IN] forceColors 是否必须填充颜色通道
        //Result: 顶点颜色，无需填充且无色时返回 null
        function GetColorOrDefault (mesh, colorIndex, forceColors)
        {
            if (colorIndex !== null) {
                return mesh.GetVertexColor (colorIndex);
            } else if (forceColors) {
                return new RGBColor (255, 255, 255);
            } else {
                return null;
            }
        }

        function GetUVOrDefault (mesh, uvIndex, forceUVs)
        {
            if (uvIndex !== null) {
                return mesh.GetTextureUV (uvIndex);
            } else if (forceUVs) {
                return new Coord2D (0.0, 0.0);
            } else {
                return null;
            }
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  写入顶点及颜色、透明度和纹理坐标。
        //Params: [IN] mesh 源网格
        //        [IN] indices 角点的各属性索引
        //        [IN/OUT] primitiveBuffer 当前材质的输出缓冲区
        //Result: 后续查重所需的顶点信息
        function AddVertex (mesh, indices, primitiveBuffer)
        {
            let forceColors = mesh.VertexColorCount () > 0;
            let forceUVs = mesh.TextureUVCount () > 0;

            let vertex = mesh.GetVertex (indices.vertex);
            let normal = mesh.GetNormal (indices.normal);

            let primitiveVertexIndex = primitiveBuffer.vertices.length / 3;
            primitiveBuffer.indices.push (primitiveVertexIndex);
            primitiveBuffer.vertices.push (vertex.x, vertex.y, vertex.z);

            let color = GetColorOrDefault (mesh, indices.color, forceColors);
            const alpha = indices.color === null ? 1.0 : mesh.GetVertexColorAlpha (indices.color);
            if (color !== null) {
                primitiveBuffer.colors.push (color.r / 255.0, color.g / 255.0, color.b / 255.0);
                if (primitiveBuffer.colorSize === 4) {
                    primitiveBuffer.colors.push (alpha);
                }
            }

            primitiveBuffer.normals.push (normal.x, normal.y, normal.z);

            let uv = GetUVOrDefault (mesh, indices.uv, forceUVs);
            if (uv !== null) {
                primitiveBuffer.uvs.push (uv.x, uv.y);
            }

            // 同一图元各属性的顶点数必须相同，未指定附加通道的角点沿用查看器的零坐标。
            for (const channel of extraChannels) {
                const index = indices[channel.key];
                const coord = index === null ? null : channel.values[index];
                primitiveBuffer.uvSets[channel.index].push (coord === null ? 0 : coord.x, coord === null ? 0 : coord.y);
            }

            return {
                index : primitiveVertexIndex,
                alpha : alpha,
                uv1 : indices.uv1,
                uv2 : indices.uv2,
                uv3 : indices.uv3,
                color : color,
                normal : normal,
                uv : uv
            };
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  检查同位置顶点能否合并，避免覆盖 UV 接缝或不同透明度。
        //Params: [IN] mesh 源网格
        //        [IN] primitiveVertices 同位置的已输出顶点
        //        [IN] indices 待匹配角点的属性索引
        //Result: 可复用的顶点，未命中时返回 null
        function FindMatchingPrimitiveVertex (mesh, primitiveVertices, indices)
        {
            function IsEqualColor (mesh, colorIndex, existingColor)
            {
                if (existingColor === null && colorIndex === null) {
                    return true;
                }
                let color = GetColorOrDefault (mesh, colorIndex, true);
                return RGBColorIsEqual (existingColor, color);
            }

            function IsEqualNormal (mesh, normalIndex, existingNormal)
            {
                let normal = mesh.GetNormal (normalIndex);
                return CoordIsEqual3D (existingNormal, normal);
            }

            function IsEqualUV (mesh, uvIndex, existingUv)
            {
                if (existingUv === null && uvIndex === null) {
                    return true;
                }
                let uv = GetUVOrDefault (mesh, uvIndex, true);
                return CoordIsEqual2D (existingUv, uv);
            }

            for (let i = 0; i < primitiveVertices.length; i++) {
                let primitiveVertex = primitiveVertices[i];
                let equalColor = IsEqualColor (mesh, indices.color, primitiveVertex.color);
                let equalNormal = IsEqualNormal (mesh, indices.normal, primitiveVertex.normal);
                let equalUv = IsEqualUV (mesh, indices.uv, primitiveVertex.uv);
                const alpha = indices.color === null ? 1.0 : mesh.GetVertexColorAlpha (indices.color);
                if (equalColor && equalNormal && equalUv && primitiveVertex.alpha === alpha &&
                    primitiveVertex.uv1 === indices.uv1 && primitiveVertex.uv2 === indices.uv2 && primitiveVertex.uv3 === indices.uv3) {
                    return primitiveVertex;
                }
            }
            return null;
        }

        if (meshVertexToPrimitiveVertices.has (indices.vertex)) {
            let primitiveVertices = meshVertexToPrimitiveVertices.get (indices.vertex);
            let existingPrimitiveVertex = FindMatchingPrimitiveVertex (mesh, primitiveVertices, indices);
            if (existingPrimitiveVertex !== null) {
                primitiveBuffer.indices.push (existingPrimitiveVertex.index);
            } else {
                let primitiveVertex = AddVertex (mesh, indices, primitiveBuffer);
                primitiveVertices.push (primitiveVertex);
            }
        } else {
            let primitiveVertex = AddVertex (mesh, indices, primitiveBuffer);
            meshVertexToPrimitiveVertices.set (indices.vertex, [primitiveVertex]);
        }
    }

    const extraChannels = [
        { index : 1, key : 'uv1', values : mesh.uvs1 },
        { index : 2, key : 'uv2', values : mesh.uvs2 },
        { index : 3, key : 'uv3', values : mesh.uvs3 }
    ].filter (channel => channel.values.length > 0);
    let meshBuffer = new MeshBuffer ();

    let triangleCount = mesh.TriangleCount ();
    if (triangleCount === 0) {
        return null;
    }

    let triangleIndices = [];
    for (let i = 0; i < triangleCount; i++) {
        triangleIndices.push (i);
    }
    triangleIndices.sort ((a, b) => {
        let aTriangle = mesh.GetTriangle (a);
        let bTriangle = mesh.GetTriangle (b);
        return aTriangle.mat - bTriangle.mat;
    });

    let primitiveBuffer = null;
    let meshVertexToPrimitiveVertices = null;
    for (let i = 0; i < triangleIndices.length; i++) {
        let triangleIndex = triangleIndices[i];
        let triangle = mesh.GetTriangle (triangleIndex);
        if (primitiveBuffer === null || primitiveBuffer.material !== triangle.mat) {
            primitiveBuffer = new MeshPrimitiveBuffer ();
            primitiveBuffer.material = triangle.mat;
            primitiveBuffer.colorSize = mesh.HasVertexColorAlpha () ? 4 : 3;
            meshVertexToPrimitiveVertices = new Map ();
            meshBuffer.primitives.push (primitiveBuffer);
        }
        let v0Indices = {
            vertex : triangle.v0,
            color : triangle.c0,
            normal : triangle.n0,
            uv : triangle.u0,
            uv1 : triangle.u10,
            uv2 : triangle.u20,
            uv3 : triangle.u30
        };
        let v1Indices = {
            vertex : triangle.v1,
            color : triangle.c1,
            normal : triangle.n1,
            uv : triangle.u1,
            uv1 : triangle.u11,
            uv2 : triangle.u21,
            uv3 : triangle.u31
        };
        let v2Indices = {
            vertex : triangle.v2,
            color : triangle.c2,
            normal : triangle.n2,
            uv : triangle.u2,
            uv1 : triangle.u12,
            uv2 : triangle.u22,
            uv3 : triangle.u32
        };

        AddVertexToPrimitiveBuffer (mesh, v0Indices, primitiveBuffer, meshVertexToPrimitiveVertices);
        AddVertexToPrimitiveBuffer (mesh, v1Indices, primitiveBuffer, meshVertexToPrimitiveVertices);
        AddVertexToPrimitiveBuffer (mesh, v2Indices, primitiveBuffer, meshVertexToPrimitiveVertices);
    }

    return meshBuffer;
}
