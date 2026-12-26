export class Triangle
{
    constructor (v0, v1, v2)
    {
        this.v0 = v0;
        this.v1 = v1;
        this.v2 = v2;

        this.c0 = null;
        this.c1 = null;
        this.c2 = null;

        this.n0 = null;
        this.n1 = null;
        this.n2 = null;

        this.t0 = null;
        this.t1 = null;
        this.t2 = null;

        this.u0 = null;
        this.u1 = null;
        this.u2 = null;

        this.u10 = null;
        this.u11 = null;
        this.u12 = null;

        this.u20 = null;
        this.u21 = null;
        this.u22 = null;

        this.u30 = null;
        this.u31 = null;
        this.u32 = null;

        this.mat = null;
        this.variantMaterials = null;
        this.curve = null;
    }

    HasVertices ()
    {
        return this.v0 !== null && this.v1 !== null && this.v2 !== null;
    }

    HasVertexColors ()
    {
        return this.c0 !== null && this.c1 !== null && this.c2 !== null;
    }

    HasNormals ()
    {
        return this.n0 !== null && this.n1 !== null && this.n2 !== null;
    }

    HasTangents ()
    {
        return this.t0 !== null && this.t1 !== null && this.t2 !== null;
    }

    HasTextureUVs ()
    {
        return this.u0 !== null && this.u1 !== null && this.u2 !== null;
    }

    HasTextureUV1s ()
    {
        return this.u10 !== null && this.u11 !== null && this.u12 !== null;
    }

    HasTextureUV2s ()
    {
        return this.u20 !== null && this.u21 !== null && this.u22 !== null;
    }

    HasTextureUV3s ()
    {
        return this.u30 !== null && this.u31 !== null && this.u32 !== null;
    }

    SetVertices (v0, v1, v2)
    {
        this.v0 = v0;
        this.v1 = v1;
        this.v2 = v2;
        return this;
    }

    SetVertexColors (c0, c1, c2)
    {
        this.c0 = c0;
        this.c1 = c1;
        this.c2 = c2;
        return this;
    }

    SetNormals (n0, n1, n2)
    {
        this.n0 = n0;
        this.n1 = n1;
        this.n2 = n2;
        return this;
    }

    SetTangents (t0, t1, t2)
    {
        this.t0 = t0;
        this.t1 = t1;
        this.t2 = t2;
        return this;
    }

    SetTextureUVs (u0, u1, u2)
    {
        this.u0 = u0;
        this.u1 = u1;
        this.u2 = u2;
        return this;
    }

    SetTextureUV1s (u0, u1, u2)
    {
        this.u10 = u0;
        this.u11 = u1;
        this.u12 = u2;
        return this;
    }

    SetTextureUV2s (u0, u1, u2)
    {
        this.u20 = u0;
        this.u21 = u1;
        this.u22 = u2;
        return this;
    }

    SetTextureUV3s (u0, u1, u2)
    {
        this.u30 = u0;
        this.u31 = u1;
        this.u32 = u2;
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

    SetCurve (curve)
    {
        this.curve = curve;
        return this;
    }

    Clone ()
    {
        let cloned = new Triangle (this.v0, this.v1, this.v2);
        cloned.SetVertexColors (this.c0, this.c1, this.c2);
        cloned.SetNormals (this.n0, this.n1, this.n2);
        cloned.SetTangents (this.t0, this.t1, this.t2);
        cloned.SetTextureUVs (this.u0, this.u1, this.u2);
        cloned.SetTextureUV1s (this.u10, this.u11, this.u12);
        cloned.SetTextureUV2s (this.u20, this.u21, this.u22);
        cloned.SetTextureUV3s (this.u30, this.u31, this.u32);
        cloned.SetMaterial (this.mat);
        if (this.variantMaterials !== null) {
            cloned.SetVariantMaterials ({ ...this.variantMaterials });
        }
        cloned.SetCurve (this.curve);
        return cloned;
    }
}
