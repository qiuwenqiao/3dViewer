//////////////////////////////////////////////////////////////////////////
//Desc:  计算网格法线并处理顶点变换和三角形朝向。

import { CrossVector3D, SubCoord3D } from '../geometry/coord3d.js';
import { Transformation } from '../geometry/transformation.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  判断网格是否缺少可显示的图元，保留只含质心标记的装配标注层。
//Params: [IN] mesh 原始网格或模型中的网格实例
//Result: 没有可显示的图元时返回 true。
export function IsEmptyMesh (mesh)
{
    return mesh.LineCount () === 0 && mesh.TriangleCount () === 0 && mesh.PointSetCount () === 0 && !(mesh.mesh ?? mesh).markers.length;
}

export function CalculateTriangleNormal (v0, v1, v2)
{
    let v = SubCoord3D (v1, v0);
    let w = SubCoord3D (v2, v0);
    let normal = CrossVector3D (v, w);
    normal.Normalize ();
    return normal;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将空间变换应用到网格，镜像时保持面朝向。
//Params: [IN/OUT] mesh 要原地变换的网格
//        [IN] transformation 顶点的仿射变换
export function TransformMesh (mesh, transformation)
{
    if (transformation.IsIdentity ()) {
        return;
    }

    for (let i = 0; i < mesh.VertexCount (); i++) {
        let vertex = mesh.GetVertex (i);
        let transformed = transformation.TransformCoord3D (vertex);
        vertex.x = transformed.x;
        vertex.y = transformed.y;
        vertex.z = transformed.z;
    }

    // 镜像改变坐标系手性，顶点绕序也要随之反转，才能与逆转置后的外法线一致。
    if (transformation.GetMatrix ().Determinant () < 0) {
        FlipMeshTrianglesOrientation (mesh);
    }

    if (mesh.NormalCount () > 0) {
        let normalMatrix = transformation.GetMatrix ().InvertTranspose ();
        if (normalMatrix !== null) {
            let normalTransformation = new Transformation (normalMatrix);
            for (let i = 0; i < mesh.NormalCount (); i++) {
                let normal = mesh.GetNormal (i);
                let transformed = normalTransformation.TransformCoord3D (normal);
                normal.x = transformed.x;
                normal.y = transformed.y;
                normal.z = transformed.z;
            }
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  反转网格的三角形绕序，保持每个角点的属性对应关系。
//Params: [IN/OUT] mesh 要翻转的网格
export function FlipMeshTrianglesOrientation (mesh)
{
    for (let i = 0; i < mesh.TriangleCount (); i++) {
        let triangle = mesh.GetTriangle (i);
        triangle.SetVertices (triangle.v0, triangle.v2, triangle.v1);
        triangle.SetVertexColors (triangle.c0, triangle.c2, triangle.c1);
        triangle.SetNormals (triangle.n0, triangle.n2, triangle.n1);
        triangle.SetTangents (triangle.t0, triangle.t2, triangle.t1);
        triangle.SetTextureUVs (triangle.u0, triangle.u2, triangle.u1);
        triangle.SetTextureUV1s (triangle.u10, triangle.u12, triangle.u11);
        triangle.SetTextureUV2s (triangle.u20, triangle.u22, triangle.u21);
        triangle.SetTextureUV3s (triangle.u30, triangle.u32, triangle.u31);
    }
}
