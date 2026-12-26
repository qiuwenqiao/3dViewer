//////////////////////////////////////////////////////////////////////////
//Desc:  按装配节点的世界变换访问共享网格实例。

import { TransformMesh } from './meshutils.js';
import { ModelObject3D } from './object.js';

export class MeshInstanceId
{
    constructor (nodeId, meshIndex)
    {
        this.nodeId = nodeId;
        this.meshIndex = meshIndex;
    }

    IsEqual (rhs)
    {
        return this.nodeId === rhs.nodeId && this.meshIndex === rhs.meshIndex;
    }

    GetKey ()
    {
        return this.nodeId.toString () + ':' + this.meshIndex.toString ();
    }
}

export class MeshInstance extends ModelObject3D
{
    constructor (id, node, mesh)
    {
        super ();
        this.id = id;
        this.node = node;
        this.mesh = mesh;
    }

    GetId ()
    {
        return this.id;
    }

    GetTransformation ()
    {
        return this.node.GetWorldTransformation ();
    }

    GetMesh ()
    {
        return this.mesh;
    }

    VertexCount ()
    {
        return this.mesh.VertexCount ();
    }

    VertexColorCount ()
    {
        return this.mesh.VertexColorCount ();
    }

    NormalCount ()
    {
        return this.mesh.NormalCount ();
    }

    TextureUVCount ()
    {
        return this.mesh.TextureUVCount ();
    }

    LineCount ()
    {
        return this.mesh.LineCount ();
    }

    LineSegmentCount ()
    {
        return this.mesh.LineSegmentCount ();
    }

    PointSetCount ()
    {
        return this.mesh.PointSetCount ();
    }

    PointCount ()
    {
        return this.mesh.PointCount ();
    }

    TriangleCount ()
    {
        return this.mesh.TriangleCount ();
    }

    EnumerateVertices (onVertex)
    {
        let transformation = this.node.GetWorldTransformation ();
        if (transformation.IsIdentity ()) {
            this.mesh.EnumerateVertices (onVertex);
        } else {
            this.mesh.EnumerateVertices ((vertex) => {
                const transformed = transformation.TransformCoord3D (vertex);
                onVertex (transformed);
            });
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按世界坐标中的面朝向枚举顶点索引。
    //Params: [IN] onTriangleVertexIndices 接收每个三角形的三个索引
    EnumerateTriangleVertexIndices (onTriangleVertexIndices)
    {
        if (this.GetTransformation ().GetMatrix ().Determinant () < 0) {
            this.mesh.EnumerateTriangleVertexIndices ((a, b, c) => onTriangleVertexIndices (a, c, b));
        } else {
            this.mesh.EnumerateTriangleVertexIndices (onTriangleVertexIndices);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按原网格的内外朝向枚举世界坐标顶点。
    //Params: [IN] onTriangleVertices 接收每个面的三个顶点
    //Note:  镜像实例只在枚举时调换绕序，不修改其他实例共享的网格。
    EnumerateTriangleVertices (onTriangleVertices)
    {
        let transformation = this.node.GetWorldTransformation ();
        if (transformation.IsIdentity ()) {
            this.mesh.EnumerateTriangleVertices (onTriangleVertices);
        } else {
            const mirrored = transformation.GetMatrix ().Determinant () < 0;
            this.mesh.EnumerateTriangleVertices ((v0, v1, v2) => {
                const v0Transformed = transformation.TransformCoord3D (v0);
                const v1Transformed = transformation.TransformCoord3D (v1);
                const v2Transformed = transformation.TransformCoord3D (v2);
                if (mirrored) {
                    onTriangleVertices (v0Transformed, v2Transformed, v1Transformed);
                } else {
                    onTriangleVertices (v0Transformed, v1Transformed, v2Transformed);
                }
            });
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  统计共享网格属性和本节点的实例属性。
    //Result: 两类属性组的总数
    PropertyGroupCount ()
    {
        return this.mesh.PropertyGroupCount () + this.node.PropertyGroupCount ();
    }

    AddPropertyGroup (propertyGroup)
    {
        return this.mesh.AddPropertyGroup (propertyGroup);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按共享网格属性在前、实例属性在后的顺序查找属性组。
    //Params: [IN] index 从零开始的属性组索引
    //Result: 对应属性组，越界时为 undefined
    GetPropertyGroup (index)
    {
        const shared = this.mesh.PropertyGroupCount ();
        return index < shared ? this.mesh.GetPropertyGroup (index) : this.node.GetPropertyGroup (index - shared);
    }

    GetTransformedMesh ()
    {
        let transformation = this.node.GetWorldTransformation ();
        let transformed = this.mesh.Clone ();
        TransformMesh (transformed, transformation);
        return transformed;
    }
}
