//////////////////////////////////////////////////////////////////////////
//Desc:  定义查看器材质和纹理属性及其相等性判断。
import { Coord2D, CoordIsEqual2D } from '../geometry/coord2d.js';
import { IsEqual } from '../geometry/geometry.js';
import { RGBColor, RGBColorIsEqual } from './color.js';

export class TextureMap
{
    constructor ()
    {
        this.name = null;
        this.mimeType = null;
        this.buffer = null;
        this.offset = new Coord2D (0.0, 0.0);
        this.scale = new Coord2D (1.0, 1.0);
        this.rotation = 0.0; // radians
        this.texCoord = 0;
        this.wrapS = 10497; // REPEAT
        this.wrapT = 10497; // REPEAT
        this.magFilter = null;
        this.minFilter = null;
        this.flipY = true;
    }

    IsValid ()
    {
        return this.name !== null && this.buffer !== null;
    }

    HasTransformation ()
    {
        if (!CoordIsEqual2D (this.offset, new Coord2D (0.0, 0.0))) {
            return true;
        }
        if (!CoordIsEqual2D (this.scale, new Coord2D (1.0, 1.0))) {
            return true;
        }
        if (!IsEqual (this.rotation, 0.0)) {
            return true;
        }
        return false;
    }

    IsEqual (rhs)
    {
        if (this.name !== rhs.name) {
            return false;
        }
        if (this.mimeType !== rhs.mimeType) {
            return false;
        }
        if (!CoordIsEqual2D (this.offset, rhs.offset)) {
            return false;
        }
        if (!CoordIsEqual2D (this.scale, rhs.scale)) {
            return false;
        }
        if (!IsEqual (this.rotation, rhs.rotation)) {
            return false;
        }
        if (this.texCoord !== rhs.texCoord || this.wrapS !== rhs.wrapS || this.wrapT !== rhs.wrapT || this.magFilter !== rhs.magFilter || this.minFilter !== rhs.minFilter || this.flipY !== rhs.flipY) {
            return false;
        }
        return true;
    }
}

export function TextureMapIsEqual (aTex, bTex)
{
    if (aTex === null && bTex === null) {
        return true;
    } else if (aTex === null || bTex === null) {
        return false;
    }
    return aTex.IsEqual (bTex);
}

export const MaterialType =
{
    Phong : 1,
    Physical : 2
};

export const MaterialSource =
{
    Model : 1,
    DefaultFace : 2,
    DefaultLine : 3
};

export class MaterialBase
{
    constructor (type)
    {
        this.type = type;
        this.source = MaterialSource.Model;

        this.name = '';
        this.color = new RGBColor (0, 0, 0);

        this.vertexColors = false;
    }

    IsEqual (rhs)
    {
        if (this.type !== rhs.type) {
            return false;
        }
        if (this.source !== rhs.source) {
            return false;
        }
        if (this.name !== rhs.name) {
            return false;
        }
        if (!RGBColorIsEqual (this.color, rhs.color)) {
            return false;
        }
        if (this.vertexColors !== rhs.vertexColors) {
            return false;
        }
        return true;
    }
}

export class FaceMaterial extends MaterialBase
{
    constructor (type)
    {
        super (type);

        this.emissive = new RGBColor (0, 0, 0);
        this.emissiveIntensity = 1.0;

        this.opacity = 1.0; // 0.0 .. 1.0
        this.transparent = false;

        this.diffuseMap = null;
        this.bumpMap = null;
        this.normalMap = null;
        this.normalScale = 1.0;
        this.emissiveMap = null;
        this.aoMap = null;
        this.aoMapIntensity = 1.0;

        this.alphaTest = 0.0; // 0.0 .. 1.0
        this.multiplyDiffuseMap = false;
        this.doubleSided = true;
        this.unlit = false;
    }

    IsEqual (rhs)
    {
        if (!super.IsEqual (rhs)) {
            return false;
        }
        if (!RGBColorIsEqual (this.emissive, rhs.emissive)) {
            return false;
        }
        if (!IsEqual (this.emissiveIntensity, rhs.emissiveIntensity)) {
            return false;
        }
        if (!IsEqual (this.opacity, rhs.opacity)) {
            return false;
        }
        if (this.transparent !== rhs.transparent) {
            return false;
        }
        if (!TextureMapIsEqual (this.diffuseMap, rhs.diffuseMap)) {
            return false;
        }
        if (!TextureMapIsEqual (this.bumpMap, rhs.bumpMap)) {
            return false;
        }
        if (!TextureMapIsEqual (this.normalMap, rhs.normalMap)) {
            return false;
        }
        if (!IsEqual (this.normalScale, rhs.normalScale)) {
            return false;
        }
        if (!TextureMapIsEqual (this.emissiveMap, rhs.emissiveMap)) {
            return false;
        }
        if (!TextureMapIsEqual (this.aoMap, rhs.aoMap)) {
            return false;
        }
        if (!IsEqual (this.aoMapIntensity, rhs.aoMapIntensity)) {
            return false;
        }
        if (!IsEqual (this.alphaTest, rhs.alphaTest)) {
            return false;
        }
        if (this.multiplyDiffuseMap !== rhs.multiplyDiffuseMap) {
            return false;
        }
        if (this.doubleSided !== rhs.doubleSided || this.unlit !== rhs.unlit) {
            return false;
        }
        return true;
    }
}

export class PhongMaterial extends FaceMaterial
{
    //////////////////////////////////////////////////////////////////////////
    //Desc:  初始化 Phong 材质，默认使用漫反射色计算环境光。
    constructor ()
    {
        super (MaterialType.Phong);

        this.ambient = new RGBColor (0, 0, 0);
        this.useAmbientColor = false;
        this.alphaMap = null;
        this.specular = new RGBColor (0, 0, 0);
        this.shininess = 0.0; // 0.0 .. 1.0
        this.specularMap = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  比较影响 Phong 表面显示的属性和纹理。
    //Params: [IN] rhs 待比较材质
    //Result: 所有显示属性相同时返回 true
    IsEqual (rhs)
    {
        if (!super.IsEqual (rhs)) {
            return false;
        }
        if (this.useAmbientColor !== rhs.useAmbientColor || !TextureMapIsEqual (this.alphaMap, rhs.alphaMap) || !RGBColorIsEqual (this.ambient, rhs.ambient)) {
            return false;
        }
        if (!RGBColorIsEqual (this.specular, rhs.specular)) {
            return false;
        }
        if (!IsEqual (this.shininess, rhs.shininess)) {
            return false;
        }
        if (!TextureMapIsEqual (this.specularMap, rhs.specularMap)) {
            return false;
        }
        return true;
    }
}

export class PhysicalMaterial extends FaceMaterial
{
    constructor ()
    {
        super (MaterialType.Physical);

        this.metalness = 0.0; // 0.0 .. 1.0
        this.roughness = 1.0; // 0.0 .. 1.0
        this.metalnessMap = null;

        this.clearcoat = 0.0;
        this.clearcoatMap = null;
        this.clearcoatRoughness = 0.0;
        this.clearcoatRoughnessMap = null;
        this.clearcoatNormalMap = null;
        this.clearcoatNormalScale = 1.0;

        this.transmission = 0.0;
        this.transmissionMap = null;
        this.ior = 1.5;

        this.thickness = 0.0;
        this.thicknessMap = null;
        this.attenuationDistance = Infinity;
        this.attenuationColor = new RGBColor (255, 255, 255);

        this.specularIntensity = 1.0;
        this.specularIntensityMap = null;
        this.specularColor = new RGBColor (255, 255, 255);
        this.specularColorFactor = null;
        this.specularColorMap = null;

        this.sheen = 0.0;
        this.sheenColor = new RGBColor (0, 0, 0);
        this.sheenColorMap = null;
        this.sheenRoughness = 0.0;
        this.sheenRoughnessMap = null;

        this.iridescence = 0.0;
        this.iridescenceMap = null;
        this.iridescenceIOR = 1.3;
        this.iridescenceThicknessMinimum = 100.0;
        this.iridescenceThicknessMaximum = 400.0;
        this.iridescenceThicknessMap = null;

        this.anisotropy = 0.0;
        this.anisotropyRotation = 0.0;
        this.anisotropyMap = null;

        this.dispersion = 0.0;

        this.diffuseTransmission = 0.0;
        this.diffuseTransmissionMap = null;
        this.diffuseTransmissionColor = new RGBColor (255, 255, 255);
        this.diffuseTransmissionColorMap = null;

        this.scatterStrength = 0.0;
        this.scatterStrengthMap = null;
        this.scatterColor = null;
        this.scatterColorMap = null;
        this.scatterDistance = 0.0;
        this.scatterAnisotropy = 0.0;

        this.specGlossParams = null;
    }

    IsEqual (rhs)
    {
        function IsEqualNumOrInf (a, b)
        {
            if (a === b) {
                return true;
            }
            if (!Number.isFinite (a) || !Number.isFinite (b)) {
                return false;
            }
            return IsEqual (a, b);
        }

        if (!super.IsEqual (rhs)) {
            return false;
        }
        if (!IsEqual (this.metalness, rhs.metalness)) {
            return false;
        }
        if (!IsEqual (this.roughness, rhs.roughness)) {
            return false;
        }
        if (!TextureMapIsEqual (this.metalnessMap, rhs.metalnessMap)) {
            return false;
        }
        if (!IsEqual (this.clearcoat, rhs.clearcoat)) {
            return false;
        }
        if (!TextureMapIsEqual (this.clearcoatMap, rhs.clearcoatMap)) {
            return false;
        }
        if (!IsEqual (this.clearcoatRoughness, rhs.clearcoatRoughness)) {
            return false;
        }
        if (!TextureMapIsEqual (this.clearcoatRoughnessMap, rhs.clearcoatRoughnessMap)) {
            return false;
        }
        if (!TextureMapIsEqual (this.clearcoatNormalMap, rhs.clearcoatNormalMap)) {
            return false;
        }
        if (!IsEqual (this.clearcoatNormalScale, rhs.clearcoatNormalScale)) {
            return false;
        }
        if (!IsEqual (this.transmission, rhs.transmission)) {
            return false;
        }
        if (!TextureMapIsEqual (this.transmissionMap, rhs.transmissionMap)) {
            return false;
        }
        if (!IsEqual (this.ior, rhs.ior)) {
            return false;
        }
        if (!IsEqual (this.thickness, rhs.thickness)) {
            return false;
        }
        if (!TextureMapIsEqual (this.thicknessMap, rhs.thicknessMap)) {
            return false;
        }
        if (!IsEqualNumOrInf (this.attenuationDistance, rhs.attenuationDistance)) {
            return false;
        }
        if (!RGBColorIsEqual (this.attenuationColor, rhs.attenuationColor)) {
            return false;
        }
        if (!IsEqual (this.specularIntensity, rhs.specularIntensity)) {
            return false;
        }
        if (!TextureMapIsEqual (this.specularIntensityMap, rhs.specularIntensityMap)) {
            return false;
        }
        if (!RGBColorIsEqual (this.specularColor, rhs.specularColor)) {
            return false;
        }
        if ((this.specularColorFactor === null) !== (rhs.specularColorFactor === null)) {
            return false;
        }
        if (this.specularColorFactor !== null && (
            !IsEqual (this.specularColorFactor[0], rhs.specularColorFactor[0]) ||
            !IsEqual (this.specularColorFactor[1], rhs.specularColorFactor[1]) ||
            !IsEqual (this.specularColorFactor[2], rhs.specularColorFactor[2])
        )) {
            return false;
        }
        if (!TextureMapIsEqual (this.specularColorMap, rhs.specularColorMap)) {
            return false;
        }
        if (!IsEqual (this.sheen, rhs.sheen)) {
            return false;
        }
        if (!RGBColorIsEqual (this.sheenColor, rhs.sheenColor)) {
            return false;
        }
        if (!TextureMapIsEqual (this.sheenColorMap, rhs.sheenColorMap)) {
            return false;
        }
        if (!IsEqual (this.sheenRoughness, rhs.sheenRoughness)) {
            return false;
        }
        if (!TextureMapIsEqual (this.sheenRoughnessMap, rhs.sheenRoughnessMap)) {
            return false;
        }
        if (!IsEqual (this.iridescence, rhs.iridescence)) {
            return false;
        }
        if (!TextureMapIsEqual (this.iridescenceMap, rhs.iridescenceMap)) {
            return false;
        }
        if (!IsEqual (this.iridescenceIOR, rhs.iridescenceIOR)) {
            return false;
        }
        if (!IsEqual (this.iridescenceThicknessMinimum, rhs.iridescenceThicknessMinimum)) {
            return false;
        }
        if (!IsEqual (this.iridescenceThicknessMaximum, rhs.iridescenceThicknessMaximum)) {
            return false;
        }
        if (!TextureMapIsEqual (this.iridescenceThicknessMap, rhs.iridescenceThicknessMap)) {
            return false;
        }
        if (!IsEqual (this.anisotropy, rhs.anisotropy)) {
            return false;
        }
        if (!IsEqual (this.anisotropyRotation, rhs.anisotropyRotation)) {
            return false;
        }
        if (!TextureMapIsEqual (this.anisotropyMap, rhs.anisotropyMap)) {
            return false;
        }
        if (!IsEqual (this.dispersion, rhs.dispersion)) {
            return false;
        }
        if (!IsEqual (this.diffuseTransmission, rhs.diffuseTransmission)) {
            return false;
        }
        if (!TextureMapIsEqual (this.diffuseTransmissionMap, rhs.diffuseTransmissionMap)) {
            return false;
        }
        if (!RGBColorIsEqual (this.diffuseTransmissionColor, rhs.diffuseTransmissionColor)) {
            return false;
        }
        if (!TextureMapIsEqual (this.diffuseTransmissionColorMap, rhs.diffuseTransmissionColorMap)) {
            return false;
        }
        if (!IsEqual (this.scatterStrength, rhs.scatterStrength)) {
            return false;
        }
        if (!TextureMapIsEqual (this.scatterStrengthMap, rhs.scatterStrengthMap)) {
            return false;
        }
        if ((this.scatterColor === null) !== (rhs.scatterColor === null)) {
            return false;
        }
        if (this.scatterColor !== null && !RGBColorIsEqual (this.scatterColor, rhs.scatterColor)) {
            return false;
        }
        if (!TextureMapIsEqual (this.scatterColorMap, rhs.scatterColorMap)) {
            return false;
        }
        if (!IsEqual (this.scatterDistance, rhs.scatterDistance)) {
            return false;
        }
        if (!IsEqual (this.scatterAnisotropy, rhs.scatterAnisotropy)) {
            return false;
        }
        if (this.specGlossParams !== rhs.specGlossParams) {
            return false;
        }
        return true;
    }
}

export function TextureIsEqual (a, b)
{
    if (a.name !== b.name) {
        return false;
    }
    if (a.mimeType !== b.mimeType) {
        return false;
    }
    if (!CoordIsEqual2D (a.offset, b.offset)) {
        return false;
    }
    if (!CoordIsEqual2D (a.scale, b.scale)) {
        return false;
    }
    if (!IsEqual (a.rotation, b.rotation)) {
        return false;
    }
    return true;
}
