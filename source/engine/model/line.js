//////////////////////////////////////////////////////////////////////////
//Desc:  表示共享网格顶点的折线及其材质、顶点色与标注方向。
export class Line
{
    //////////////////////////////////////////////////////////////////////////
    //Desc:  初始化折线，普通线条不受标注平面的朝向限制。
    //Params: [IN] vertices 顺序连接的网格顶点下标
    constructor (vertices)
    {
        this.vertices = vertices;
        this.planeNormal = null;
        this.chainDash = 0;
        this.phantom = false;
        this.pixelWidth = 1;
        this.weldRadius = 0;
        this.table = 0;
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

    //////////////////////////////////////////////////////////////////////////
    //Desc:  复制折线以及中心线样式、明细表分组和随视角显隐的标注方向。
    //Result: 使用相同网格顶点下标的独立折线
    Clone ()
    {
        let cloned = new Line ([...this.vertices]);
        cloned.chainDash = this.chainDash;
        cloned.phantom = this.phantom;
        cloned.pixelWidth = this.pixelWidth;
        cloned.weldRadius = this.weldRadius;
        cloned.table = this.table;
        if (this.planeNormal !== null) {
            cloned.planeNormal = [...this.planeNormal];
        }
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
