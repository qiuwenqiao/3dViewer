import { ModelObject3D } from './object.js';

export class Mesh extends ModelObject3D
{
    constructor ()
    {
        super ();
        this.vertices = [];
        this.vertexColors = [];
        this.normals = [];
        this.tangents = [];
        this.uvs = [];
        this.uvs1 = [];
        this.lines = [];
        this.triangles = [];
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

    AddVertexColor (color)
    {
        this.vertexColors.push (color);
        return this.vertexColors.length - 1;
    }

    SetVertexColor (index, color)
    {
        this.vertexColors[index] = color;
    }

    GetVertexColor (index)
    {
        return this.vertexColors[index];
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

    Clone ()
    {
        let cloned = new Mesh ();

        cloned.SetName (this.GetName ());
        this.CloneProperties (cloned);

        for (let i = 0; i < this.VertexCount (); i++) {
            let vertex = this.GetVertex (i);
            cloned.AddVertex (vertex.Clone ());
        }

        for (let i = 0; i < this.VertexColorCount (); i++) {
            let color = this.GetVertexColor (i);
            cloned.AddVertexColor (color.Clone ());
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

        for (let i = 0; i < this.LineCount (); i++) {
            let line = this.GetLine (i);
            cloned.AddLine (line.Clone ());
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
                normals : t.normals ? new Float32Array (t.normals) : null
            }));
            let clonedWeights = this.morphWeights ? this.morphWeights.slice () : null;
            cloned.SetMorphTargets (clonedTargets, clonedWeights);
        }

        return cloned;
    }
}
