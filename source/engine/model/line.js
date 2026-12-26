export class Line
{
    constructor (vertices)
    {
        this.vertices = vertices;
        this.vertexColors = null;
        this.mat = null;
        this.variantMaterials = null;
    }

    HasVertices ()
    {
        return this.vertices !== null && this.vertices.length >= 2;
    }

    GetVertices ()
    {
        return this.vertices;
    }

    HasVertexColors ()
    {
        return this.vertexColors !== null && this.vertexColors.length === this.vertices.length;
    }

    GetVertexColors ()
    {
        return this.vertexColors;
    }

    SetVertexColors (vertexColors)
    {
        this.vertexColors = vertexColors;
        return this;
    }

    SetVariantMaterials (variantMaterials)
    {
        this.variantMaterials = variantMaterials;
        return this;
    }

    SetMaterial (mat)
    {
        this.mat = mat;
        return this;
    }

    SegmentCount ()
    {
        if (this.vertices === null) {
            return 0;
        }
        return this.vertices.length - 1;
    }

    Clone ()
    {
        let cloned = new Line ([...this.vertices]);
        if (this.vertexColors !== null) {
            cloned.SetVertexColors ([...this.vertexColors]);
        }
        cloned.SetMaterial (this.mat);
        if (this.variantMaterials !== null) {
            cloned.SetVariantMaterials ({ ...this.variantMaterials });
        }
        return cloned;
    }
}
