//////////////////////////////////////////////////////////////////////////
//Desc:  计算模型的表面积与有向体积。
import { CrossVector3D, DotVector3D, SubCoord3D } from '../geometry/coord3d.js';
import { Model } from './model.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  计算三维三角面的面积。
//Params: [IN] v0、v1、v2 三个顶点的模型坐标
//Result: 模型单位的平方，重合或共线时为零
//Note:  极薄面用半周长减去最长边时会丢失有效高度，直接按两条边的叉积求面积。
export function GetTriangleArea (v0, v1, v2)
{
    const normal = CrossVector3D (SubCoord3D (v1, v0), SubCoord3D (v2, v0));
    return 0.5 * Math.hypot (normal.x, normal.y, normal.z);
}

export function GetTetrahedronSignedVolume (v0, v1, v2)
{
    return DotVector3D (v0, CrossVector3D (v1, v2)) / 6.0;
}

export function CalculateVolume (object3D)
{
    if (object3D instanceof Model) {
        let volume = 0.0;
        object3D.EnumerateMeshInstances ((meshInstance) => {
            volume += CalculateVolume (meshInstance);
        });
        return volume;
    } else {
        let volume = 0.0;
        object3D.EnumerateTriangleVertices ((v0, v1, v2) => {
            volume += GetTetrahedronSignedVolume (v0, v1, v2);
        });
        return volume;
    }
}

export function CalculateSurfaceArea (object3D)
{
    let surface = 0.0;
    object3D.EnumerateTriangleVertices ((v0, v1, v2) => {
        surface += GetTriangleArea (v0, v1, v2);
    });
    return surface;
}
