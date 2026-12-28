//////////////////////////////////////////////////////////////////////////
//Desc:  保存模型顶点、面、折线、标注和其他几何属性。
import { ModelObject3D } from './object.js';

export class Mesh extends ModelObject3D
{
    //////////////////////////////////////////////////////////////////////////
    //Desc:  初始化尚未填入几何数据和标注的网格。
    constructor ()
    {
        super ();
        this.vertices = [];
        this.vertexColors = [];
        this.vertexColorAlphas = [];
        this.hasVertexColorAlpha = false;
        this.normals = [];
        this.tangents = [];
        this.uvs = [];
        this.uvs1 = [];
        this.uvs2 = [];
        this.uvs3 = [];
        this.lines = [];
        this.labels = [];
        this.screenImages = [];
        this.arrows = [];
        this.markers = [];
        this.points = [];
        this.triangles = [];
        this.renderOrder = 0;
        this.skinIndices = null;
        this.skinWeights = null;
        this.morphTargets = null;
        this.morphWeights = null;
    }

    HasSkinData ()
    {
        return this.skinIndices !== null && this.skinWeights !== null && this.skinIndices.length >= this.vertices.length * 4;
    }

    SetSkinData (skinIndices, skinWeights)
    {
        this.skinIndices = skinIndices;
        this.skinWeights = skinWeights;
    }

    GetSkinIndices ()
    {
        return this.skinIndices;
    }

    GetSkinWeights ()
    {
        return this.skinWeights;
    }

    HasMorphTargets ()
    {
        return Array.isArray (this.morphTargets) && this.morphTargets.length > 0;
    }

    SetMorphTargets (morphTargets, morphWeights)
    {
        this.morphTargets = morphTargets;
        this.morphWeights = morphWeights;
    }

    GetMorphTargets ()
    {
        return this.morphTargets;
    }

    GetMorphWeights ()
    {
        return this.morphWeights;
    }

    VertexCount ()
    {
        return this.vertices.length;
    }

    VertexColorCount ()
    {
        return this.vertexColors.length;
    }

    NormalCount ()
    {
        return this.normals.length;
    }

    TangentCount ()
    {
        return this.tangents.length;
    }

    TextureUVCount ()
    {
        return this.uvs.length;
    }

    TextureUV1Count ()
    {
        return this.uvs1.length;
    }

    TextureUV2Count ()
    {
        return this.uvs2.length;
    }

    TextureUV3Count ()
    {
        return this.uvs3.length;
    }

    HasVertexColorAlpha ()
    {
        return this.hasVertexColorAlpha;
    }

    PointSetCount ()
    {
        return this.points.length;
    }

    PointCount ()
    {
        let count = 0;
        for (let ps of this.points) {
            count += ps.vertices.length;
        }
        return count;
    }

    LineCount ()
    {
        return this.lines.length;
    }

    LineSegmentCount ()
    {
        let lineSegmentCount = 0;
        for (let line of this.lines) {
            lineSegmentCount += line.SegmentCount ();
        }
        return lineSegmentCount;
    }

    TriangleCount ()
    {
        return this.triangles.length;
    }

    AddVertex (vertex)
    {
        this.vertices.push (vertex);
        return this.vertices.length - 1;
    }

    SetVertex (index, vertex)
    {
        this.vertices[index] = vertex;
    }

    GetVertex (index)
    {
        return this.vertices[index];
    }

    AddVertexColor (color, alpha = 1.0)
    {
        this.vertexColors.push (color);
        this.vertexColorAlphas.push (alpha);
        if (alpha < 1.0 - 1e-6) {
            this.hasVertexColorAlpha = true;
        }
        return this.vertexColors.length - 1;
    }

    SetVertexColor (index, color, alpha = 1.0)
    {
        this.vertexColors[index] = color;
        this.vertexColorAlphas[index] = alpha;
        if (alpha < 1.0 - 1e-6) {
            this.hasVertexColorAlpha = true;
        }
    }

    GetVertexColor (index)
    {
        return this.vertexColors[index];
    }

    GetVertexColorAlpha (index)
    {
        return index < this.vertexColorAlphas.length ? this.vertexColorAlphas[index] : 1.0;
    }

    AddNormal (normal)
    {
        this.normals.push (normal);
        return this.normals.length - 1;
    }

SetNormal (index, normal)
    {
        this.normals[index] = normal;
    }

    GetNormal (index)
    {
        return this.normals[index];
    }

    AddTangent (tangent)
    {
        this.tangents.push (tangent);
        return this.tangents.length - 1;
    }

    SetTangent (index, tangent)
    {
        this.tangents[index] = tangent;
    }

    GetTangent (index)
    {
        return this.tangents[index];
    }

    AddTextureUV (uv)
    {
        this.uvs.push (uv);
        return this.uvs.length - 1;
    }

    SetTextureUV (index, uv)
    {
        this.uvs[index] = uv;
    }

    GetTextureUV (index)
    {
        return this.uvs[index];
    }

    AddTextureUV1 (uv)
    {
        this.uvs1.push (uv);
        return this.uvs1.length - 1;
    }

    SetTextureUV1 (index, uv)
    {
        this.uvs1[index] = uv;
    }

    GetTextureUV1 (index)
    {
        return this.uvs1[index];
    }

    AddTextureUV2 (uv)
    {
        this.uvs2.push (uv);
        return this.uvs2.length - 1;
    }

    SetTextureUV2 (index, uv)
    {
        this.uvs2[index] = uv;
    }

    GetTextureUV2 (index)
    {
        return this.uvs2[index];
    }

    AddTextureUV3 (uv)
    {
        this.uvs3.push (uv);
        return this.uvs3.length - 1;
    }

    SetTextureUV3 (index, uv)
    {
        this.uvs3[index] = uv;
    }

    GetTextureUV3 (index)
    {
        return this.uvs3[index];
    }

    AddPointSet (pointSet)
    {
        this.points.push (pointSet);
        return this.points.length - 1;
    }

    GetPointSet (index)
    {
        return this.points[index];
    }

    AddLine (line)
    {
        this.lines.push (line);
        return this.lines.length - 1;
    }

    GetLine (index)
    {
        return this.lines[index];
    }

    AddTriangle (triangle)
    {
        this.triangles.push (triangle);
        return this.triangles.length - 1;
    }

    GetTriangle (index)
    {
        return this.triangles[index];
    }

    EnumerateVertices (onVertex)
    {
        for (const vertex of this.vertices) {
            onVertex (vertex);
        }
    }

    EnumerateTriangleVertexIndices (onTriangleVertexIndices)
    {
        for (const triangle of this.triangles) {
            onTriangleVertexIndices (triangle.v0, triangle.v1, triangle.v2);
        }
    }

    EnumerateTriangleVertices (onTriangleVertices)
    {
        for (const triangle of this.triangles) {
            let v0 = this.vertices[triangle.v0];
            let v1 = this.vertices[triangle.v1];
            let v2 = this.vertices[triangle.v2];
            onTriangleVertices (v0, v1, v2);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  复制几何及随网格显示的标注。
    //Result: 可独立变换的网格副本
    Clone ()
    {
        let cloned = new Mesh ();
        cloned.renderOrder = this.renderOrder;
        cloned.screenImages = this.screenImages.map (image => ({map : image.map, rect : image.rect.slice ()}));
        cloned.labels = this.labels.map (label => ({...label, frame : label.frame.slice ()}));
        cloned.markers = this.markers.map (marker => ({...marker}));
        cloned.arrows = this.arrows.map (arrow => ({...arrow, vertices : [...arrow.vertices]}));

        cloned.SetName (this.GetName ());
        this.CloneProperties (cloned);

        for (let i = 0; i < this.VertexCount (); i++) {
            let vertex = this.GetVertex (i);
            cloned.AddVertex (vertex.Clone ());
        }

        for (let i = 0; i < this.VertexColorCount (); i++) {
            let color = this.GetVertexColor (i);
            cloned.AddVertexColor (color.Clone (), this.GetVertexColorAlpha (i));
        }

        for (let i = 0; i < this.NormalCount (); i++) {
            let normal = this.GetNormal (i);
            cloned.AddNormal (normal.Clone ());
        }

        for (let i = 0; i < this.TangentCount (); i++) {
            let tangent = this.GetTangent (i);
            cloned.AddTangent (tangent.Clone ());
        }

        for (let i = 0; i < this.TextureUVCount (); i++) {
            let uv = this.GetTextureUV (i);
            cloned.AddTextureUV (uv.Clone ());
        }

        for (let i = 0; i < this.TextureUV1Count (); i++) {
            let uv1 = this.GetTextureUV1 (i);
            cloned.AddTextureUV1 (uv1.Clone ());
        }

        for (let i = 0; i < this.TextureUV2Count (); i++) {
            let uv2 = this.GetTextureUV2 (i);
            cloned.AddTextureUV2 (uv2.Clone ());
        }

        for (let i = 0; i < this.TextureUV3Count (); i++) {
            let uv3 = this.GetTextureUV3 (i);
            cloned.AddTextureUV3 (uv3.Clone ());
        }

        for (let i = 0; i < this.LineCount (); i++) {
            let line = this.GetLine (i);
            cloned.AddLine (line.Clone ());
        }

        for (let i = 0; i < this.PointSetCount (); i++) {
            let ps = this.GetPointSet (i);
            cloned.AddPointSet ({
                vertices : [...ps.vertices],
                colors : ps.colors ? [...ps.colors] : null,
                mat : ps.mat,
                variantMaterials : ps.variantMaterials ? { ...ps.variantMaterials } : null
            });
        }

        for (let i = 0; i < this.TriangleCount (); i++) {
            let triangle = this.GetTriangle (i);
            cloned.AddTriangle (triangle.Clone ());
        }

        if (this.skinIndices !== null && this.skinWeights !== null) {
            cloned.SetSkinData (new Uint16Array (this.skinIndices), new Float32Array (this.skinWeights));
        }

        if (this.morphTargets !== null) {
            let clonedTargets = this.morphTargets.map ((t) => ({
                positions : t.positions ? new Float32Array (t.positions) : null,
                normals : t.normals ? new Float32Array (t.normals) : null,
                tangents : t.tangents ? new Float32Array (t.tangents) : null
            }));
            let clonedWeights = this.morphWeights ? this.morphWeights.slice () : null;
            cloned.SetMorphTargets (clonedTargets, clonedWeights);
        }

        return cloned;
    }
}
