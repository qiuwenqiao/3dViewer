//////////////////////////////////////////////////////////////////////////
//Desc:  导入 glTF 和 GLB 场景、材质、节点和动画。
import { Coord2D } from '../geometry/coord2d.js';
import { ArrayToCoord3D, Coord3D } from '../geometry/coord3d.js';
import { Coord4D } from '../geometry/coord4d.js';
import { Direction } from '../geometry/geometry.js';
import { Matrix } from '../geometry/matrix.js';
import { ArrayToQuaternion } from '../geometry/quaternion.js';
import { Transformation } from '../geometry/transformation.js';
import { BinaryReader } from '../io/binaryreader.js';
import { ReadJson } from '../io/modeljson.js';
import { ArrayBufferToUtf8String, Base64DataURIToArrayBuffer, GetFileExtensionFromMimeType } from '../io/bufferutils.js';
import { RGBColor, ColorComponentFromFloat, RGBColorFromFloatComponents, LinearToSRGB } from '../model/color.js';
import { Line } from '../model/line.js';
import { PhysicalMaterial, TextureMap } from '../model/material.js';
import { Mesh } from '../model/mesh.js';
import { Node } from '../model/node.js';
import { Property, PropertyGroup, PropertyType } from '../model/property.js';
import { Triangle } from '../model/triangle.js';
import { ImporterBase } from './importerbase.js';
import { Loc, FLoc } from '../core/localization.js';
import { LoadExternalLibrary } from './importerutils.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

const GltfComponentType =
{
    BYTE : 5120,
    UNSIGNED_BYTE : 5121,
    SHORT : 5122,
    UNSIGNED_SHORT : 5123,
    UNSIGNED_INT : 5125,
    FLOAT : 5126
};

const GltfDataType =
{
    SCALAR : 0,
    VEC2 : 1,
    VEC3 : 2,
    VEC4 : 3,
    MAT2 : 4,
    MAT3 : 5,
    MAT4 : 6
};

const GltfRenderMode =
{
    POINTS : 0,
    LINES : 1,
    LINE_LOOP : 2,
    LINE_STRIP : 3,
    TRIANGLES : 4,
    TRIANGLE_STRIP : 5,
    TRIANGLE_FAN : 6
};

const GltfConstants =
{
    GLTF_STRING : 0x46546C67,
    JSON_CHUNK_TYPE : 0x4E4F534A,
    BINARY_CHUNK_TYPE : 0x004E4942
};

function Clamp01 (v)
{
    return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v);
}

function SniffImageMimeType (buffer)
{
    if (!buffer || buffer.byteLength < 12) {
        return null;
    }
    let bytes = new Uint8Array (buffer, 0, Math.min (12, buffer.byteLength));
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
        return 'image/png';
    }
    if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
        return 'image/jpeg';
    }
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
        return 'image/webp';
    }
    if (bytes[0] === 0xAB && bytes[1] === 0x4B && bytes[2] === 0x54 && bytes[3] === 0x58 &&
        bytes[4] === 0x20 && bytes[5] === 0x32 && bytes[6] === 0x30 && bytes[7] === 0xBB) {
        return 'image/ktx2';
    }
    return null;
}

function ParseVersion (versionStr)
{
    if (typeof versionStr !== 'string') {
        return null;
    }
    let match = /^(\d+)\.(\d+)/.exec (versionStr.trim ());
    if (!match) {
        return null;
    }
    return {
        major : parseInt (match[1], 10),
        minor : parseInt (match[2], 10)
    };
}

export function ConvertSpecGlossFactorsToMetalRough (diffuseFactor, specularFactor, glossinessFactor)
{
    const dielectricSpecular = 0.04;
    const epsilon = 1e-6;

    let dr = diffuseFactor[0];
    let dg = diffuseFactor[1];
    let db = diffuseFactor[2];
    let da = diffuseFactor.length > 3 ? diffuseFactor[3] : 1.0;

    let sr = specularFactor[0];
    let sg = specularFactor[1];
    let sb = specularFactor[2];

    let oneMinusSpecularStrength = 1.0 - Math.max (sr, sg, sb);
    let diffuseBrightness = Math.sqrt (0.299 * dr * dr + 0.587 * dg * dg + 0.114 * db * db);
    let specularBrightness = Math.sqrt (0.299 * sr * sr + 0.587 * sg * sg + 0.114 * sb * sb);

    let metallic = 0.0;
    if (specularBrightness >= dielectricSpecular) {
        let a = dielectricSpecular;
        let b = diffuseBrightness * oneMinusSpecularStrength / (1.0 - dielectricSpecular) + specularBrightness - 2.0 * dielectricSpecular;
        let c = dielectricSpecular - specularBrightness;
        let d = Math.max (b * b - 4.0 * a * c, 0.0);
        metallic = Clamp01 ((-b + Math.sqrt (d)) / (2.0 * a));
    }

    let diffuseScale = oneMinusSpecularStrength / (1.0 - dielectricSpecular) / Math.max (1.0 - metallic, epsilon);
    let invMetallic = 1.0 / Math.max (metallic, epsilon);
    let metalLerp = metallic * metallic;

    let baseR = Clamp01 ((dr * diffuseScale) * (1.0 - metalLerp) + ((sr - dielectricSpecular * (1.0 - metallic)) * invMetallic) * metalLerp);
    let baseG = Clamp01 ((dg * diffuseScale) * (1.0 - metalLerp) + ((sg - dielectricSpecular * (1.0 - metallic)) * invMetallic) * metalLerp);
    let baseB = Clamp01 ((db * diffuseScale) * (1.0 - metalLerp) + ((sb - dielectricSpecular * (1.0 - metallic)) * invMetallic) * metalLerp);

    return {
        baseColor : [baseR, baseG, baseB, da],
        metalness : metallic,
        roughness : Clamp01 (1.0 - glossinessFactor)
    };
}

function GetGltfColor (color)
{
    return RGBColorFromFloatComponents (
        LinearToSRGB (color[0]),
        LinearToSRGB (color[1]),
        LinearToSRGB (color[2])
    );
}

function GetGltfVertexColor (color, componentType)
{
    function NormalizeComponent (component, componentType)
    {
        let normalized = component;
        if (componentType === GltfComponentType.UNSIGNED_BYTE) {
            normalized /= 255.0;
        } else if (componentType === GltfComponentType.UNSIGNED_SHORT) {
            normalized /= 65535.0;
        }
        return Clamp01 (normalized);
    }

    let rgb = new RGBColor (
        ColorComponentFromFloat (LinearToSRGB (NormalizeComponent (color[0], componentType))),
        ColorComponentFromFloat (LinearToSRGB (NormalizeComponent (color[1], componentType))),
        ColorComponentFromFloat (LinearToSRGB (NormalizeComponent (color[2], componentType)))
    );
    let alpha = color.length > 3 ? NormalizeComponent (color[3], componentType) : 1.0;
    return { rgb, alpha };
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按逻辑范围读取 GLB 块或外部缓冲，先验证边界再向底层请求数据。
//Params: [IN] source 普通字节或范围读取接口，[IN] offset 相对偏移，[IN] length 请求长度
//Result: 返回请求的字节，越界时终止导入。
function ReadRange (source, offset, length)
{
    if (!Number.isSafeInteger (offset) || !Number.isSafeInteger (length) ||
        offset < 0 || length < 0 || length > source.byteLength - offset) {
        throw new RangeError ('Invalid glTF buffer range.');
    }
    return source.readAt ? source.readAt (offset, length) : source.slice (offset, offset + length);
}

class GltfBufferReader
{
    constructor (buffer)
    {
        this.reader = buffer !== null ? new BinaryReader (buffer, true) : null;
        this.componentType = null;
        this.dataType = null;
        this.byteStride = null;
        this.dataCount = null;
        this.normalized = false;
        this.sparseReader = null;
    }

    SetNormalized (normalized)
    {
        this.normalized = Boolean (normalized);
        if (this.sparseReader !== null && this.sparseReader.valueReader !== null) {
            this.sparseReader.valueReader.SetNormalized (this.normalized);
        }
    }

    SetComponentType (componentType)
    {
        this.componentType = componentType;
    }

    SetDataType (dataType)
    {
        if (dataType === 'SCALAR') {
            this.dataType = GltfDataType.SCALAR;
        } else if (dataType === 'VEC2') {
            this.dataType = GltfDataType.VEC2;
        } else if (dataType === 'VEC3') {
            this.dataType = GltfDataType.VEC3;
        } else if (dataType === 'VEC4') {
            this.dataType = GltfDataType.VEC4;
        } else if (dataType === 'MAT2') {
            this.dataType = GltfDataType.MAT2;
        } else if (dataType === 'MAT3') {
            this.dataType = GltfDataType.MAT3;
        } else if (dataType === 'MAT4') {
            this.dataType = GltfDataType.MAT4;
        }
    }

    GetComponentCount ()
    {
        if (this.dataType === GltfDataType.SCALAR) return 1;
        if (this.dataType === GltfDataType.VEC2) return 2;
        if (this.dataType === GltfDataType.VEC3) return 3;
        if (this.dataType === GltfDataType.VEC4) return 4;
        if (this.dataType === GltfDataType.MAT2) return 4;
        if (this.dataType === GltfDataType.MAT3) return 9;
        if (this.dataType === GltfDataType.MAT4) return 16;
        return 0;
    }

    SetByteStride (byteStride)
    {
        this.byteStride = byteStride;
    }

    SetDataCount (dataCount)
    {
        this.dataCount = dataCount;
    }

    SetSparseReader (indexReader, valueReader)
    {
        this.sparseReader = {
            indexReader : indexReader,
            valueReader : valueReader
        };
    }

    ReadArrayBuffer (byteLength)
    {
        return this.reader.ReadArrayBuffer (byteLength);
    }

    GetDataCount ()
    {
        return this.dataCount;
    }

    ReadData ()
    {
        if (this.dataType === null) {
            return null;
        }
        if (this.reader === null) {
            if (this.dataType === GltfDataType.SCALAR) {
                return 0;
            } else if (this.dataType === GltfDataType.VEC2) {
                return new Coord2D (0.0, 0.0);
            } else if (this.dataType === GltfDataType.VEC3) {
                return new Coord3D (0.0, 0.0, 0.0);
            } else if (this.dataType === GltfDataType.VEC4) {
                return new Coord4D (0.0, 0.0, 0.0, 0.0);
            } else if (this.dataType === GltfDataType.MAT2) {
                return [1, 0, 0, 1];
            } else if (this.dataType === GltfDataType.MAT3) {
                return [1, 0, 0, 0, 1, 0, 0, 0, 1];
            } else if (this.dataType === GltfDataType.MAT4) {
                return new Matrix ().CreateIdentity ();
            }
            return null;
        }
        if (this.dataType === GltfDataType.SCALAR) {
            let data = this.ReadComponent ();
            this.SkipBytesByStride (1);
            return data;
        } else if (this.dataType === GltfDataType.VEC2) {
            let x = this.ReadComponent ();
            let y = this.ReadComponent ();
            this.SkipBytesByStride (2);
            return new Coord2D (x, y);
        } else if (this.dataType === GltfDataType.VEC3) {
            let x = this.ReadComponent ();
            let y = this.ReadComponent ();
            let z = this.ReadComponent ();
            this.SkipBytesByStride (3);
            return new Coord3D (x, y, z);
        } else if (this.dataType === GltfDataType.VEC4) {
            let x = this.ReadComponent ();
            let y = this.ReadComponent ();
            let z = this.ReadComponent ();
            let w = this.ReadComponent ();
            this.SkipBytesByStride (4);
            return new Coord4D (x, y, z, w);
        } else if (this.dataType === GltfDataType.MAT2) {
            // glTF 2.0 §3.6.2.4: matrix columns are padded to 4-byte boundaries
            let compSize = this.GetComponentSize ();
            let colStride = Math.ceil ((2 * compSize) / 4) * 4;
            let colPad = colStride - 2 * compSize;
            let values = new Array (4);
            for (let c = 0; c < 2; c++) {
                values[c * 2] = this.ReadComponent ();
                values[c * 2 + 1] = this.ReadComponent ();
                if (colPad > 0) this.reader.Skip (colPad);
            }
            if (this.byteStride !== null) {
                this.reader.Skip (this.byteStride - colStride * 2);
            }
            return values;
        } else if (this.dataType === GltfDataType.MAT3) {
            let compSize = this.GetComponentSize ();
            let colStride = Math.ceil ((3 * compSize) / 4) * 4;
            let colPad = colStride - 3 * compSize;
            let values = new Array (9);
            for (let c = 0; c < 3; c++) {
                values[c * 3] = this.ReadComponent ();
                values[c * 3 + 1] = this.ReadComponent ();
                values[c * 3 + 2] = this.ReadComponent ();
                if (colPad > 0) this.reader.Skip (colPad);
            }
            if (this.byteStride !== null) {
                this.reader.Skip (this.byteStride - colStride * 3);
            }
            return values;
        } else if (this.dataType === GltfDataType.MAT4) {
            let values = new Array (16);
            for (let i = 0; i < 16; i++) {
                values[i] = this.ReadComponent ();
            }
            this.SkipBytesByStride (16);
            return new Matrix (values);
        }
        return null;
    }

    EnumerateData (onData)
    {
        if (this.sparseReader === null) {
            for (let i = 0; i < this.dataCount; i++) {
                onData (this.ReadData ());
            }
        } else {
            let sparseData = [];
            for (let i = 0; i < this.sparseReader.indexReader.GetDataCount (); i++) {
                let index = this.sparseReader.indexReader.ReadData ();
                let value = this.sparseReader.valueReader.ReadData ();
                sparseData.push ({
                    index : index,
                    value : value
                });
            }
            let sparseIndex = 0;
            for (let i = 0; i < this.dataCount; i++) {
                let data = this.ReadData ();
                if (sparseIndex < sparseData.length && sparseData[sparseIndex].index === i) {
                    onData (sparseData[sparseIndex].value);
                    sparseIndex += 1;
                } else {
                    onData (data);
                }
            }
        }
    }

    SkipBytes (bytes)
    {
        if (this.reader !== null && bytes > 0) {
            this.reader.Skip (bytes);
        }
    }

    ReadComponent ()
    {
        if (this.componentType === null || this.reader === null) {
            return null;
        }
        let value = null;
        if (this.componentType === GltfComponentType.BYTE) {
            value = this.reader.ReadCharacter8 ();
            if (this.normalized) {
                value = Math.max (value / 127.0, -1.0);
            }
        } else if (this.componentType === GltfComponentType.UNSIGNED_BYTE) {
            value = this.reader.ReadUnsignedCharacter8 ();
            if (this.normalized) {
                value = value / 255.0;
            }
        } else if (this.componentType === GltfComponentType.SHORT) {
            value = this.reader.ReadInteger16 ();
            if (this.normalized) {
                value = Math.max (value / 32767.0, -1.0);
            }
        } else if (this.componentType === GltfComponentType.UNSIGNED_SHORT) {
            value = this.reader.ReadUnsignedInteger16 ();
            if (this.normalized) {
                value = value / 65535.0;
            }
        } else if (this.componentType === GltfComponentType.UNSIGNED_INT) {
            value = this.reader.ReadUnsignedInteger32 ();
        } else if (this.componentType === GltfComponentType.FLOAT) {
            value = this.reader.ReadFloat32 ();
        }
        return value;
    }

    SkipBytesByStride (componentCount)
    {
        if (this.byteStride === null) {
            return;
        }
        let readBytes = componentCount * this.GetComponentSize ();
        if (this.byteStride > readBytes) {
            this.reader.Skip (this.byteStride - readBytes);
        }
    }

    GetComponentSize ()
    {
        if (this.componentType === GltfComponentType.BYTE) {
            return 1;
        } else if (this.componentType === GltfComponentType.UNSIGNED_BYTE) {
            return 1;
        } else if (this.componentType === GltfComponentType.SHORT) {
            return 2;
        } else if (this.componentType === GltfComponentType.UNSIGNED_SHORT) {
            return 2;
        } else if (this.componentType === GltfComponentType.UNSIGNED_INT) {
            return 4;
        } else if (this.componentType === GltfComponentType.FLOAT) {
            return 4;
        }
        return 0;
    }
}

class GltfExtensions
{
    constructor ()
    {
        this.supportedExtensions = [
            'KHR_draco_mesh_compression',
            'EXT_meshopt_compression',
            'KHR_mesh_quantization',
            'EXT_mesh_gpu_instancing',
            'KHR_texture_transform',
            'EXT_texture_webp',
            'KHR_texture_basisu',
            'KHR_materials_pbrSpecularGlossiness',
            'KHR_materials_unlit',
            'KHR_materials_clearcoat',
            'KHR_materials_transmission',
            'KHR_materials_ior',
            'KHR_materials_volume',
            'KHR_materials_specular',
            'KHR_materials_sheen',
            'KHR_materials_iridescence',
            'KHR_materials_anisotropy',
            'KHR_materials_dispersion',
            'KHR_materials_emissive_strength',
            'KHR_materials_diffuse_transmission',
            'KHR_materials_scatter',
            'KHR_materials_variants',
            'KHR_lights_punctual',
            'KHR_node_visibility',
            'KHR_animation_pointer',
            'KHR_xmp_json_ld'
        ];
        this.draco = null;
        this.meshoptReady = false;
    }

    LoadLibraries (gltf, callbacks)
    {
        let required = Array.isArray (gltf.extensionsRequired) ? gltf.extensionsRequired : [];
        let used = Array.isArray (gltf.extensionsUsed) ? gltf.extensionsUsed : [];
        let allExts = new Set ([...required, ...used]);

        let tasks = [];
        if (this.draco === null && allExts.has ('KHR_draco_mesh_compression')) {
            tasks.push (
                LoadExternalLibrary ('draco3d').then (() => {
                    return DracoDecoderModule ().then ((draco) => {
                        this.draco = draco;
                    });
                }).catch (() => {
                    if (required.indexOf ('KHR_draco_mesh_compression') !== -1) {
                        throw new Error (Loc ('Failed to load draco decoder.'));
                    }
                })
            );
        }
        if (!this.meshoptReady && allExts.has ('EXT_meshopt_compression')) {
            tasks.push (
                MeshoptDecoder.ready.then (() => {
                    this.meshoptReady = true;
                }).catch (() => {
                    if (required.indexOf ('EXT_meshopt_compression') !== -1) {
                        throw new Error (Loc ('Failed to load meshopt decoder.'));
                    }
                })
            );
        }

        if (tasks.length === 0) {
            callbacks.onSuccess ();
            return;
        }
        Promise.all (tasks).then (() => {
            callbacks.onSuccess ();
        }).catch ((err) => {
            callbacks.onError (err?.message || Loc ('Failed to load extension library.'));
        });
    }

    GetUnsupportedExtensions (extensionsRequired)
    {
        let unsupportedExtensions = [];
        if (extensionsRequired === undefined) {
            return unsupportedExtensions;
        }
        for (let i = 0; i < extensionsRequired.length; i++) {
            let requiredExtension = extensionsRequired[i];
            if (this.supportedExtensions.indexOf (requiredExtension) === -1) {
                unsupportedExtensions.push (requiredExtension);
            }
        }
        return unsupportedExtensions;
    }

    ProcessMaterial (gltfMaterial, material, importTextureFn)
    {
        if (gltfMaterial.extensions === undefined) {
            return null;
        }
        let exts = gltfMaterial.extensions;

        if (exts.KHR_materials_unlit !== undefined) {
            material.unlit = true;
        }

        if (exts.KHR_materials_emissive_strength !== undefined) {
            let strength = exts.KHR_materials_emissive_strength.emissiveStrength;
            if (strength !== undefined) {
                material.emissiveIntensity = strength;
            }
        }

        let khrClearcoat = exts.KHR_materials_clearcoat;
        if (khrClearcoat !== undefined) {
            material.clearcoat = khrClearcoat.clearcoatFactor ?? 0.0;
            if (khrClearcoat.clearcoatTexture !== undefined) {
                material.clearcoatMap = importTextureFn (khrClearcoat.clearcoatTexture);
            }
            material.clearcoatRoughness = khrClearcoat.clearcoatRoughnessFactor ?? 0.0;
            if (khrClearcoat.clearcoatRoughnessTexture !== undefined) {
                material.clearcoatRoughnessMap = importTextureFn (khrClearcoat.clearcoatRoughnessTexture);
            }
            if (khrClearcoat.clearcoatNormalTexture !== undefined) {
                material.clearcoatNormalMap = importTextureFn (khrClearcoat.clearcoatNormalTexture);
                material.clearcoatNormalScale = khrClearcoat.clearcoatNormalTexture.scale ?? 1.0;
            }
        }

        let khrTransmission = exts.KHR_materials_transmission;
        if (khrTransmission !== undefined) {
            material.transmission = khrTransmission.transmissionFactor ?? 0.0;
            if (khrTransmission.transmissionTexture !== undefined) {
                material.transmissionMap = importTextureFn (khrTransmission.transmissionTexture);
            }
        }

        let khrIor = exts.KHR_materials_ior;
        if (khrIor !== undefined && khrIor.ior !== undefined) {
            material.ior = khrIor.ior;
        }

        let khrVolume = exts.KHR_materials_volume;
        if (khrVolume !== undefined) {
            material.thickness = khrVolume.thicknessFactor ?? 0.0;
            if (khrVolume.thicknessTexture !== undefined) {
                material.thicknessMap = importTextureFn (khrVolume.thicknessTexture);
            }
            material.attenuationDistance = khrVolume.attenuationDistance ?? Infinity;
            if (Array.isArray (khrVolume.attenuationColor)) {
                material.attenuationColor = GetGltfColor (khrVolume.attenuationColor);
            }
        }

        let khrSpecular = exts.KHR_materials_specular;
        if (khrSpecular !== undefined) {
            material.specularIntensity = khrSpecular.specularFactor ?? 1.0;
            if (khrSpecular.specularTexture !== undefined) {
                material.specularIntensityMap = importTextureFn (khrSpecular.specularTexture);
            }
            if (Array.isArray (khrSpecular.specularColorFactor)) {
                material.specularColor = GetGltfColor (khrSpecular.specularColorFactor);
                material.specularColorFactor = [
                    Math.max (0.0, khrSpecular.specularColorFactor[0] ?? 1.0),
                    Math.max (0.0, khrSpecular.specularColorFactor[1] ?? 1.0),
                    Math.max (0.0, khrSpecular.specularColorFactor[2] ?? 1.0)
                ];
            }
            if (khrSpecular.specularColorTexture !== undefined) {
                material.specularColorMap = importTextureFn (khrSpecular.specularColorTexture);
            }
        }

        let khrSheen = exts.KHR_materials_sheen;
        if (khrSheen !== undefined) {
            let hasSheenColor = false;
            if (Array.isArray (khrSheen.sheenColorFactor)) {
                material.sheenColor = GetGltfColor (khrSheen.sheenColorFactor);
                if (khrSheen.sheenColorFactor[0] > 0 || khrSheen.sheenColorFactor[1] > 0 || khrSheen.sheenColorFactor[2] > 0) {
                    hasSheenColor = true;
                }
            }
            if (khrSheen.sheenColorTexture !== undefined) {
                material.sheenColorMap = importTextureFn (khrSheen.sheenColorTexture);
                hasSheenColor = true;
            }
            material.sheen = hasSheenColor ? 1.0 : 0.0;
            material.sheenRoughness = khrSheen.sheenRoughnessFactor ?? 0.0;
            if (khrSheen.sheenRoughnessTexture !== undefined) {
                material.sheenRoughnessMap = importTextureFn (khrSheen.sheenRoughnessTexture);
            }
        }

        let khrIridescence = exts.KHR_materials_iridescence;
        if (khrIridescence !== undefined) {
            material.iridescence = khrIridescence.iridescenceFactor ?? 0.0;
            if (khrIridescence.iridescenceTexture !== undefined) {
                material.iridescenceMap = importTextureFn (khrIridescence.iridescenceTexture);
            }
            material.iridescenceIOR = khrIridescence.iridescenceIor ?? 1.3;
            material.iridescenceThicknessMinimum = khrIridescence.iridescenceThicknessMinimum ?? 100.0;
            material.iridescenceThicknessMaximum = khrIridescence.iridescenceThicknessMaximum ?? 400.0;
            if (khrIridescence.iridescenceThicknessTexture !== undefined) {
                material.iridescenceThicknessMap = importTextureFn (khrIridescence.iridescenceThicknessTexture);
            }
        }

        let khrAnisotropy = exts.KHR_materials_anisotropy;
        if (khrAnisotropy !== undefined) {
            material.anisotropy = khrAnisotropy.anisotropyStrength ?? 0.0;
            material.anisotropyRotation = khrAnisotropy.anisotropyRotation ?? 0.0;
            if (khrAnisotropy.anisotropyTexture !== undefined) {
                material.anisotropyMap = importTextureFn (khrAnisotropy.anisotropyTexture);
            }
        }

        let khrDispersion = exts.KHR_materials_dispersion;
        if (khrDispersion !== undefined && khrDispersion.dispersion !== undefined) {
            material.dispersion = khrDispersion.dispersion;
        }

        let khrDiffuseTransmission = exts.KHR_materials_diffuse_transmission;
        if (khrDiffuseTransmission !== undefined) {
            material.diffuseTransmission = khrDiffuseTransmission.diffuseTransmissionFactor ?? 0.0;
            if (khrDiffuseTransmission.diffuseTransmissionTexture !== undefined) {
                material.diffuseTransmissionMap = importTextureFn (khrDiffuseTransmission.diffuseTransmissionTexture);
            }
            if (Array.isArray (khrDiffuseTransmission.diffuseTransmissionColorFactor)) {
                material.diffuseTransmissionColor = GetGltfColor (khrDiffuseTransmission.diffuseTransmissionColorFactor);
            }
            if (khrDiffuseTransmission.diffuseTransmissionColorTexture !== undefined) {
                material.diffuseTransmissionColorMap = importTextureFn (khrDiffuseTransmission.diffuseTransmissionColorTexture);
            }
        }

        let khrScatter = exts.KHR_materials_scatter;
        if (khrScatter !== undefined) {
            let colorFactor = Array.isArray (khrScatter.multiscatterColorFactor)
                ? khrScatter.multiscatterColorFactor
                : (Array.isArray (khrScatter.multiscatterColor) ? khrScatter.multiscatterColor : null);
            if (colorFactor !== null) {
                material.scatterColor = GetGltfColor (colorFactor);
            }
            if (khrScatter.multiscatterColorTexture !== undefined) {
                material.scatterColorMap = importTextureFn (khrScatter.multiscatterColorTexture);
            }
            if (khrScatter.scatterStrengthFactor !== undefined) {
                material.scatterStrength = khrScatter.scatterStrengthFactor;
            } else if (colorFactor !== null || khrScatter.multiscatterColorTexture !== undefined) {
                material.scatterStrength = 1.0;
            }
            if (khrScatter.scatterStrengthTexture !== undefined) {
                material.scatterStrengthMap = importTextureFn (khrScatter.scatterStrengthTexture);
            }
            material.scatterDistance = khrScatter.scatterDistance ?? 0.0;
            material.scatterAnisotropy = khrScatter.scatterAnisotropy ?? 0.0;
        }

        let khrSpecularGlossiness = exts.KHR_materials_pbrSpecularGlossiness;
        if (khrSpecularGlossiness !== undefined) {
            let diffuseFactor = khrSpecularGlossiness.diffuseFactor ?? [1.0, 1.0, 1.0, 1.0];
            let specularFactor = khrSpecularGlossiness.specularFactor ?? [1.0, 1.0, 1.0];
            let glossinessFactor = khrSpecularGlossiness.glossinessFactor ?? 1.0;
            let diffuseMap = importTextureFn (khrSpecularGlossiness.diffuseTexture);
            let specGlossMap = importTextureFn (khrSpecularGlossiness.specularGlossinessTexture);

            let converted = ConvertSpecGlossFactorsToMetalRough (diffuseFactor, specularFactor, glossinessFactor);
            if (gltfMaterial.alphaMode === 'BLEND' || gltfMaterial.alphaMode === 'MASK') {
                material.opacity = diffuseFactor.length > 3 ? diffuseFactor[3] : 1.0;
            } else {
                material.opacity = 1.0;
            }

            let maxSpec = Math.max (specularFactor[0], specularFactor[1], specularFactor[2]);
            if (specGlossMap !== null || (diffuseMap !== null && maxSpec > 0.04)) {
                material.color = GetGltfColor (converted.baseColor);
                material.metalness = converted.metalness;
                material.roughness = converted.roughness;
                material.diffuseMap = diffuseMap;
                material.multiplyDiffuseMap = (diffuseMap !== null);
                material.specGlossParams = {
                    diffuseFactor : diffuseFactor.slice (),
                    specularFactor : specularFactor.slice (),
                    glossinessFactor : glossinessFactor,
                    diffuseMap : diffuseMap,
                    specularGlossinessMap : specGlossMap
                };
            } else if (diffuseMap !== null) {
                material.color = GetGltfColor (diffuseFactor);
                material.diffuseMap = diffuseMap;
                material.multiplyDiffuseMap = true;
                material.metalness = 0.0;
                material.roughness = Clamp01 (1.0 - glossinessFactor);
            } else {
                material.color = GetGltfColor (converted.baseColor);
                material.metalness = converted.metalness;
                material.roughness = converted.roughness;
            }
        }

        return null;
    }

    ProcessTexture (gltfTexture, texture)
    {
        if (gltfTexture.extensions === undefined) {
            return;
        }
        let khrTextureTransform = gltfTexture.extensions.KHR_texture_transform;
        if (khrTextureTransform !== undefined) {
            if (khrTextureTransform.offset !== undefined) {
                texture.offset.x = khrTextureTransform.offset[0];
                texture.offset.y = khrTextureTransform.offset[1];
            }
            if (khrTextureTransform.scale !== undefined) {
                texture.scale.x = khrTextureTransform.scale[0];
                texture.scale.y = khrTextureTransform.scale[1];
            }
            if (khrTextureTransform.rotation !== undefined) {
                texture.rotation = khrTextureTransform.rotation;
            }
            if (khrTextureTransform.texCoord !== undefined) {
                texture.texCoord = khrTextureTransform.texCoord;
            }
        }
    }

    ProcessPrimitive (importer, gltf, primitive, mesh, skinChunks = null, variantMaterials = null, materialIndex = null)
    {
        function EnumerateComponents (draco, decoder, dracoMesh, attributeId, processor)
        {
            let attribute = decoder.GetAttributeByUniqueId (dracoMesh, attributeId);
            let numComponents = attribute.num_components ();
            let numPoints = dracoMesh.num_points ();
            let numValues = numPoints * numComponents;
            let dataSize = numValues * 4;
            let attributePtr = draco._malloc (dataSize);
            decoder.GetAttributeDataArrayForAllPoints (dracoMesh, attribute, draco.DT_FLOAT32, dataSize, attributePtr);
            let attributeArray = new Float32Array (draco.HEAPF32.buffer, attributePtr, numValues).slice ();
            if (numComponents === 2) {
                for (let i = 0; i < attributeArray.length; i += 2) {
                    processor (new Coord2D (
                        attributeArray[i + 0],
                        attributeArray[i + 1]
                    ));
                }
            } else if (numComponents === 3) {
                for (let i = 0; i < attributeArray.length; i += 3) {
                    processor (new Coord3D (
                        attributeArray[i + 0],
                        attributeArray[i + 1],
                        attributeArray[i + 2]
                    ));
                }
            } else if (numComponents === 4) {
                for (let i = 0; i < attributeArray.length; i += 4) {
                    processor (new Coord4D (
                        attributeArray[i + 0],
                        attributeArray[i + 1],
                        attributeArray[i + 2],
                        attributeArray[i + 3]
                    ));
                }
            }
            draco._free (attributePtr);
        }

        if (this.draco === null) {
            return false;
        }

        if (primitive.extensions === undefined || primitive.extensions.KHR_draco_mesh_compression === undefined) {
            return false;
        }

        let decoder = new this.draco.Decoder ();
        let decoderBuffer = new this.draco.DecoderBuffer ();

        let extensionParams = primitive.extensions.KHR_draco_mesh_compression;
        let compressedBufferView = gltf.bufferViews[extensionParams.bufferView];
        let compressedReader = importer.GetReaderFromBufferView (compressedBufferView, extensionParams.bufferView);
        let compressedArrayBuffer = compressedReader.ReadArrayBuffer (compressedBufferView.byteLength);
        decoderBuffer.Init (new Int8Array (compressedArrayBuffer), compressedArrayBuffer.byteLength);
        let geometryType = decoder.GetEncodedGeometryType (decoderBuffer);
        if (geometryType !== this.draco.TRIANGULAR_MESH) {
            this.draco.destroy (decoderBuffer);
            this.draco.destroy (decoder);
            return true;
        }

        let dracoMesh = new this.draco.Mesh ();
        let decodingStatus = decoder.DecodeBufferToMesh (decoderBuffer, dracoMesh);
        if (!decodingStatus.ok ()) {
            this.draco.destroy (dracoMesh);
            this.draco.destroy (decoderBuffer);
            this.draco.destroy (decoder);
            return true;
        }

        let attrs = extensionParams.attributes || {};
        let hasVertices = (attrs.POSITION !== undefined);
        let hasVertexColors = (attrs.COLOR_0 !== undefined);
        let hasNormals = (attrs.NORMAL !== undefined);
        let hasTangents = (attrs.TANGENT !== undefined);
        let hasUVs = (attrs.TEXCOORD_0 !== undefined);
        let hasUV1s = (attrs.TEXCOORD_1 !== undefined);
        let hasUV2s = (attrs.TEXCOORD_2 !== undefined);
        let hasUV3s = (attrs.TEXCOORD_3 !== undefined);

        if (!hasVertices) {
            this.draco.destroy (dracoMesh);
            this.draco.destroy (decoderBuffer);
            this.draco.destroy (decoder);
            return true;
        }

        let vertexOffset = mesh.VertexCount ();
        let vertexColorOffset = mesh.VertexColorCount ();
        let normalOffset = mesh.NormalCount ();
        let tangentOffset = mesh.TangentCount ();
        let uvOffset = mesh.TextureUVCount ();
        let uv1Offset = mesh.TextureUV1Count ();
        let uv2Offset = mesh.TextureUV2Count ();
        let uv3Offset = mesh.TextureUV3Count ();

        EnumerateComponents (this.draco, decoder, dracoMesh, attrs.POSITION, (vertex) => {
            mesh.AddVertex (vertex);
        });
        let vertexCount = mesh.VertexCount () - vertexOffset;

        if (hasVertexColors) {
            let colorAttribute = decoder.GetAttributeByUniqueId (dracoMesh, attrs.COLOR_0);
            let isNormalizedInt = colorAttribute.normalized ();
            let dracoDataType = colorAttribute.data_type ();
            let numComponents = colorAttribute.num_components ();
            // Draco's GetAttributeDataArrayForAllPoints(..., DT_FLOAT32) already normalizes
            // integer attributes flagged as normalized() into [0, 1]; only scale raw integer
            // channels that Draco returned unnormalized.
            let scale = 1.0;
            if (!isNormalizedInt) {
                if (dracoDataType === this.draco.DT_UINT8) {
                    scale = 1.0 / 255.0;
                } else if (dracoDataType === this.draco.DT_UINT16) {
                    scale = 1.0 / 65535.0;
                }
            }
            EnumerateComponents (this.draco, decoder, dracoMesh, attrs.COLOR_0, (vcol) => {
                let comps = numComponents === 4
                    ? [vcol.x * scale, vcol.y * scale, vcol.z * scale, vcol.w * scale]
                    : [vcol.x * scale, vcol.y * scale, vcol.z * scale];
                let parsed = GetGltfVertexColor (comps, GltfComponentType.FLOAT);
                mesh.AddVertexColor (parsed.rgb, parsed.alpha);
            });
            if (mesh.VertexColorCount () - vertexColorOffset !== vertexCount) {
                hasVertexColors = false;
            }
        }

        if (hasNormals) {
            EnumerateComponents (this.draco, decoder, dracoMesh, attrs.NORMAL, (normal) => {
                mesh.AddNormal (normal);
            });
        }

        if (hasTangents) {
            EnumerateComponents (this.draco, decoder, dracoMesh, attrs.TANGENT, (tangent) => {
                mesh.AddTangent (tangent);
            });
            if (mesh.TangentCount () - tangentOffset !== vertexCount) {
                hasTangents = false;
            }
        }

        if (hasUVs) {
            EnumerateComponents (this.draco, decoder, dracoMesh, attrs.TEXCOORD_0, (uv) => {
                mesh.AddTextureUV (uv);
            });
        }

        if (hasUV1s) {
            EnumerateComponents (this.draco, decoder, dracoMesh, attrs.TEXCOORD_1, (uv) => {
                mesh.AddTextureUV1 (uv);
            });
        }

        if (hasUV2s) {
            EnumerateComponents (this.draco, decoder, dracoMesh, attrs.TEXCOORD_2, (uv) => {
                mesh.AddTextureUV2 (uv);
            });
        }

        if (hasUV3s) {
            EnumerateComponents (this.draco, decoder, dracoMesh, attrs.TEXCOORD_3, (uv) => {
                mesh.AddTextureUV3 (uv);
            });
        }

        if (skinChunks !== null && attrs.JOINTS_0 !== undefined && attrs.WEIGHTS_0 !== undefined) {
            let jArr = [];
            let wArr = [];
            EnumerateComponents (this.draco, decoder, dracoMesh, attrs.JOINTS_0, (d) => jArr.push ([d.x, d.y, d.z, d.w]));
            EnumerateComponents (this.draco, decoder, dracoMesh, attrs.WEIGHTS_0, (d) => wArr.push ([d.x, d.y, d.z, d.w]));
            if (jArr.length >= vertexCount && wArr.length >= vertexCount) {
                let indices = new Uint16Array (vertexCount * 4);
                let weights = new Float32Array (vertexCount * 4);
                for (let i = 0; i < vertexCount; i++) {
                    let base = i * 4;
                    let sum = wArr[i][0] + wArr[i][1] + wArr[i][2] + wArr[i][3];
                    let inv = sum > 1e-9 ? (1.0 / sum) : 0.0;
                    for (let k = 0; k < 4; k++) {
                        indices[base + k] = Math.round (jArr[i][k]);
                        weights[base + k] = wArr[i][k] * inv;
                    }
                }
                skinChunks.push ({ vertexOffset, indices, weights });
            }
        }

        let faceCount = dracoMesh.num_faces ();
        let indexCount = faceCount * 3;
        let indexDataSize = indexCount * 4;
        let indexDataPtr = this.draco._malloc (indexDataSize);
        decoder.GetTrianglesUInt32Array (dracoMesh, indexDataSize, indexDataPtr);
        let indexArray = new Uint32Array (this.draco.HEAPU32.buffer, indexDataPtr, indexCount).slice ();
        for (let i = 0; i < indexArray.length; i += 3) {
            let v0 = indexArray[i];
            let v1 = indexArray[i + 1];
            let v2 = indexArray[i + 2];
            importer.AddTriangle (
                materialIndex, mesh, v0, v1, v2,
                hasVertexColors, hasNormals, hasUVs,
                vertexOffset, vertexColorOffset, normalOffset, uvOffset,
                hasUV1s, uv1Offset, null, hasTangents, tangentOffset,
                hasUV2s, uv2Offset, hasUV3s, uv3Offset, variantMaterials
            );
        }
        this.draco._free (indexDataPtr);
        this.draco.destroy (dracoMesh);
        this.draco.destroy (decoderBuffer);
        this.draco.destroy (decoder);

        return true;
    }
}

export class ImporterGltf extends ImporterBase
{
    constructor ()
    {
        super ();
        this.gltfExtensions = new GltfExtensions ();
    }

    CanImportExtension (extension)
    {
        return extension === 'gltf' || extension === 'glb';
    }

    GetUpDirection ()
    {
        return Direction.Y;
    }

    ClearContent ()
    {
        this.bufferContents = null;
        this.decodedBufferViews = null;
        this.imageIndexToTextureParams = null;
        this.importedMeshMap = null;
        this.gltfNodeIndexToModelNode = null;
        this.skinJointNodeIndices = null;
        this.animatedMorphNodeIndices = null;
        this.referencedNodeIndices = null;
        this.pendingSkinBindings = null;
        this.defaultGltfMaterialIndex = null;
    }

    ResetContent ()
    {
        this.bufferContents = [];
        this.decodedBufferViews = new Map ();
        this.imageIndexToTextureParams = new Map ();
        this.importedMeshMap = new Map ();
        this.gltfNodeIndexToModelNode = new Map ();
        this.skinJointNodeIndices = new Set ();
        this.animatedMorphNodeIndices = new Set ();
        this.referencedNodeIndices = new Set ();
        this.pendingSkinBindings = [];
        this.defaultGltfMaterialIndex = null;
    }

    ImportContent (fileContent, onFinish)
    {
        if (this.extension === 'gltf') {
            this.ProcessGltf (fileContent, onFinish);
        } else if (this.extension === 'glb') {
            this.ProcessBinaryGltf (fileContent, onFinish);
        }
    }

    ValidateAsset (gltf)
    {
        if (!gltf || !gltf.asset) {
            this.SetError (Loc ('Invalid glTF file.'));
            return false;
        }
        let ver = ParseVersion (gltf.asset.version);
        if (ver === null || ver.major !== 2) {
            this.SetError (Loc ('Invalid glTF version.'));
            return false;
        }
        if (gltf.asset.minVersion !== undefined) {
            let minVer = ParseVersion (gltf.asset.minVersion);
            if (minVer === null || minVer.major > 2 || (minVer.major === 2 && minVer.minor > 0)) {
                this.SetError (Loc ('Invalid glTF version.'));
                return false;
            }
        }
        return true;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取并检查声明的外部及内嵌缓冲区。
    //Params: [IN] gltf 场景描述
    //        [IN] startIndex 首个待加载的缓冲区索引
    //Result: 缓冲区完整时为 true
    LoadExternalBuffers (gltf, startIndex)
    {
        if (!Array.isArray (gltf.buffers)) {
            return true;
        }
        for (let i = startIndex; i < gltf.buffers.length; i++) {
            let gltfBuffer = gltf.buffers[i];
            if (gltfBuffer.uri === undefined) {
                // EXT_meshopt_compression allows fallback buffer without uri
                if (gltfBuffer.extensions?.EXT_meshopt_compression?.fallback) {
                    this.bufferContents[i] = null;
                    continue;
                }
                if (this.bufferContents[i] !== undefined) {
                    continue;
                }
                this.SetError (Loc ('One of the requested buffers is missing.'));
                return false;
            }
            let buffer = null;
            let base64Buffer = Base64DataURIToArrayBuffer (gltfBuffer.uri);
            if (base64Buffer !== null) {
                buffer = base64Buffer.buffer;
            } else {
                let fileBuffer = this.callbacks.getFileBuffer (gltfBuffer.uri, true);
                if (fileBuffer !== null) {
                    buffer = fileBuffer;
                }
            }
            if (buffer === null) {
                this.SetError (Loc ('One of the requested buffers is missing.'));
                return false;
            }
            if (buffer.byteLength < gltfBuffer.byteLength) {
                this.SetError ('Incomplete glTF buffer.');
                return false;
            }
            this.bufferContents[i] = buffer;
        }
        return true;
    }

    ProcessGltf (fileContent, onFinish)
    {
        let gltf = null;
        try {
            gltf = ReadJson (fileContent);
        } catch {
            this.SetError (Loc ('Invalid glTF file.'));
            onFinish ();
            return;
        }
        if (!this.ValidateAsset (gltf)) {
            onFinish ();
            return;
        }
        if (!this.LoadExternalBuffers (gltf, 0)) {
            onFinish ();
            return;
        }
        this.ProcessMainFile (gltf, onFinish);
    }

    ProcessBinaryGltf (fileContent, onFinish)
    {
        //////////////////////////////////////////////////////////////////////////
        //Desc:  仅读取块头和首个 JSON 块，二进制块保留原文件中的范围。
        //Params: [IN] offset 块头偏移，[IN] maxEnd GLB 声明的结束偏移
        //Result: 返回块类型、内容范围及下一位置，超出声明范围时返回 null。
        function ReadChunk (offset, maxEnd)
        {
            const header = new BinaryReader (ReadRange (fileContent, offset, 8), true);
            const length = header.ReadUnsignedInteger32 ();
            const type = header.ReadUnsignedInteger32 ();
            const start = offset + 8;
            if (length > maxEnd - start) {
                return null;
            }
            return { type, start, length, end : start + length };
        }

        if (fileContent.byteLength < 12) {
            this.SetError (Loc ('Invalid glTF file.'));
            onFinish ();
            return;
        }

        let reader = new BinaryReader (ReadRange (fileContent, 0, 12), true);
        let magic = reader.ReadUnsignedInteger32 ();
        if (magic !== GltfConstants.GLTF_STRING) {
            this.SetError (Loc ('Invalid glTF file.'));
            onFinish ();
            return;
        }
        let version = reader.ReadUnsignedInteger32 ();
        if (version !== 2) {
            this.SetError (Loc ('Invalid glTF version.'));
            onFinish ();
            return;
        }
        let length = reader.ReadUnsignedInteger32 ();
        if (length < 12 || length > fileContent.byteLength) {
            this.SetError (Loc ('Invalid glTF file.'));
            onFinish ();
            return;
        }

        let gltfTextContent = null;
        let chunkIndex = 0;
        let offset = reader.GetPosition ();
        while (offset + 8 <= length) {
            let chunk = ReadChunk (offset, length);
            if (chunk === null) {
                this.SetError (Loc ('Invalid glTF file.'));
                onFinish ();
                return;
            }
            if (chunkIndex === 0) {
                if (chunk.type !== GltfConstants.JSON_CHUNK_TYPE) {
                    this.SetError (Loc ('Invalid glTF file.'));
                    onFinish ();
                    return;
                }
                gltfTextContent = ArrayBufferToUtf8String (ReadRange (fileContent, chunk.start, chunk.length));
            } else if (chunk.type === GltfConstants.BINARY_CHUNK_TYPE && this.bufferContents.length === 0) {
                if (fileContent.readAt) {
                    this.bufferContents.push ({
                        byteLength : chunk.length,
                        readAt : (start, size) => ReadRange (fileContent, chunk.start + start, size)
                    });
                } else {
                    this.bufferContents.push (fileContent.slice (chunk.start, chunk.end));
                }
            }
            // Per GLB spec §4.4.2, unknown chunk types must be safely ignored.
            offset = chunk.end;
            chunkIndex += 1;
        }

        if (gltfTextContent === null) {
            this.SetError (Loc ('Invalid glTF file.'));
            onFinish ();
            return;
        }

        let gltf = null;
        try {
            gltf = JSON.parse (gltfTextContent);
        } catch {
            this.SetError (Loc ('Invalid glTF file.'));
            onFinish ();
            return;
        }
        if (!this.ValidateAsset (gltf)) {
            onFinish ();
            return;
        }
        // Load any additional external or data-URI buffers (or buffer 0 when no BIN chunk exists)
        let startIndex = this.bufferContents.length > 0 ? 1 : 0;
        if (!this.LoadExternalBuffers (gltf, startIndex)) {
            onFinish ();
            return;
        }
        this.ProcessMainFile (gltf, onFinish);
    }

    DecodeMeshoptBufferViews (gltf)
    {
        if (!Array.isArray (gltf.bufferViews) || !this.gltfExtensions.meshoptReady) {
            return;
        }
        for (let i = 0; i < gltf.bufferViews.length; i++) {
            let bv = gltf.bufferViews[i];
            let ext = bv?.extensions?.EXT_meshopt_compression;
            if (!ext) {
                continue;
            }
            let srcBuffer = this.bufferContents[ext.buffer];
            if (!srcBuffer) {
                continue;
            }
            let srcOffset = ext.byteOffset || 0;
            let srcBytes = srcBuffer.readAt
                ? new Uint8Array (ReadRange (srcBuffer, srcOffset, ext.byteLength))
                : new Uint8Array (srcBuffer, srcOffset, ext.byteLength);
            let outBytes = new Uint8Array (ext.count * ext.byteStride);
            MeshoptDecoder.decodeGltfBuffer (
                outBytes,
                ext.count,
                ext.byteStride,
                srcBytes,
                ext.mode,
                ext.filter || 'NONE'
            );
            this.decodedBufferViews.set (i, outBytes.buffer);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  在扩展库就绪后解析场景，异步失败也通知加载方。
    //Params: [IN] gltf 场景描述
    //        [IN] onFinish 完成回调
    ProcessMainFile (gltf, onFinish)
    {
        let unsupportedExtensions = this.gltfExtensions.GetUnsupportedExtensions (gltf.extensionsRequired);
        if (unsupportedExtensions.length > 0) {
            this.SetError (FLoc ('Unsupported extension: {0}.', unsupportedExtensions.join (', ')));
            onFinish ();
            return;
        }

        this.gltfExtensions.LoadLibraries (gltf, {
            onSuccess : () => {
                try {
                    this.DecodeMeshoptBufferViews (gltf);
                    this.ImportModel (gltf);
                } catch (error) {
                    this.SetError (error.message);
                }
                onFinish ();
            },
            onError : (message) => {
                this.SetError (message);
                onFinish ();
            }
        });
    }

    ImportXmpProperties (gltf, modelObject, gltfObject)
    {
        let packetIndex = gltfObject?.extensions?.KHR_xmp_json_ld?.packet;
        if (packetIndex === undefined || packetIndex === null) {
            return;
        }
        let packets = gltf.extensions?.KHR_xmp_json_ld?.packets;
        if (!Array.isArray (packets) || !packets[packetIndex]) {
            return;
        }
        let packet = packets[packetIndex];
        let propertyGroup = new PropertyGroup (Loc ('XMP Metadata'));
        for (let key in packet) {
            if (!Object.prototype.hasOwnProperty.call (packet, key) || key === '@context') {
                continue;
            }
            let val = packet[key];
            let strVal = null;
            if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
                strVal = String (val);
            } else if (val && typeof val === 'object') {
                if (typeof val['@value'] === 'string') {
                    strVal = val['@value'];
                } else if (Array.isArray (val['@list'])) {
                    strVal = val['@list'].map ((item) => (typeof item === 'object' && item !== null ? (item['@value'] ?? JSON.stringify (item)) : String (item))).join (', ');
                } else if (Array.isArray (val['@set'])) {
                    strVal = val['@set'].map ((item) => (typeof item === 'object' && item !== null ? (item['@value'] ?? JSON.stringify (item)) : String (item))).join (', ');
                } else {
                    strVal = JSON.stringify (val);
                }
            }
            if (strVal !== null && strVal.length > 0) {
                propertyGroup.AddProperty (new Property (PropertyType.Text, key, strVal));
            }
        }
        if (propertyGroup.PropertyCount () > 0) {
            modelObject.AddPropertyGroup (propertyGroup);
        }
    }

    GetDefaultGltfMaterialIndex ()
    {
        if (this.defaultGltfMaterialIndex === null) {
            let mat = new PhysicalMaterial ();
            mat.name = 'Default';
            mat.color = GetGltfColor ([1.0, 1.0, 1.0]);
            mat.metalness = 1.0;
            mat.roughness = 1.0;
            mat.doubleSided = false;
            mat.opacity = 1.0;
            mat.transparent = false;
            this.defaultGltfMaterialIndex = this.model.AddMaterial (mat);
        }
        return this.defaultGltfMaterialIndex;
    }

    ImportLights (gltf)
    {
        let lights = gltf.extensions?.KHR_lights_punctual?.lights;
        if (!Array.isArray (lights)) {
            return;
        }
        for (let gltfLight of lights) {
            let type = gltfLight.type || 'point';
            let color = Array.isArray (gltfLight.color) ? gltfLight.color.slice (0, 3) : [1.0, 1.0, 1.0];
            let intensity = gltfLight.intensity !== undefined ? gltfLight.intensity : 1.0;
            let range = gltfLight.range !== undefined ? gltfLight.range : Infinity;
            let spot = null;
            if (type === 'spot') {
                spot = {
                    innerConeAngle : gltfLight.spot?.innerConeAngle ?? 0.0,
                    outerConeAngle : gltfLight.spot?.outerConeAngle ?? (Math.PI / 4.0)
                };
            }
            this.model.AddLight ({
                name : gltfLight.name || '',
                type : type,
                color : color,
                intensity : intensity,
                range : range,
                spot : spot
            });
        }
    }

    ImportCameras (gltf)
    {
        if (!Array.isArray (gltf.cameras)) {
            return;
        }
        for (let gltfCam of gltf.cameras) {
            let type = gltfCam.type || 'perspective';
            let camDef = {
                name : gltfCam.name || '',
                type : type,
                perspective : gltfCam.perspective ? {
                    aspectRatio : gltfCam.perspective.aspectRatio ?? null,
                    yfov : gltfCam.perspective.yfov ?? (Math.PI / 4.0),
                    znear : gltfCam.perspective.znear ?? 0.01,
                    zfar : gltfCam.perspective.zfar ?? Infinity
                } : null,
                orthographic : gltfCam.orthographic ? {
                    xmag : gltfCam.orthographic.xmag ?? 1.0,
                    ymag : gltfCam.orthographic.ymag ?? 1.0,
                    znear : gltfCam.orthographic.znear ?? 0.01,
                    zfar : gltfCam.orthographic.zfar ?? 1000.0
                } : null
            };
            this.model.AddCamera (camDef);
        }
    }

    ImportMaterialVariants (gltf)
    {
        let variants = gltf.extensions?.KHR_materials_variants?.variants;
        if (!Array.isArray (variants)) {
            return;
        }
        for (let i = 0; i < variants.length; i++) {
            this.model.AddMaterialVariant ({
                index : i,
                name : variants[i]?.name || ('Variant_' + i)
            });
        }
    }

    ImportModel (gltf)
    {
        let materials = gltf.materials;
        if (materials !== undefined) {
            for (let material of materials) {
                this.ImportMaterial (gltf, material);
            }
        }

        this.ImportLights (gltf);
        this.ImportCameras (gltf);
        this.ImportMaterialVariants (gltf);

        this.ImportProperties (this.model, gltf.asset, Loc ('Asset properties'));
        this.ImportXmpProperties (gltf, this.model, gltf.asset);
        this.ImportXmpProperties (gltf, this.model, gltf);

        if (gltf.scenes !== undefined && gltf.scenes.length > 0) {
            let defaultSceneIndex = gltf.scene ?? 0;
            this.model.SetScenes (
                gltf.scenes.map ((s, idx) => ({ index : idx, name : s.name || ('Scene_' + idx) })),
                defaultSceneIndex
            );
            this.ImportScene (gltf);
            this.ImportAnimations (gltf);
        } else if (gltf.meshes !== undefined) {
            let rootNode = this.model.GetRootNode ();
            for (let i = 0; i < gltf.meshes.length; i++) {
                let meshIndex = this.GetOrImportMesh (gltf, i);
                rootNode.AddMeshIndex (meshIndex);
            }
        }
    }

    GetOrImportMesh (gltf, gltfMeshIndex, keepSkinAttributes = false)
    {
        let cacheKey = keepSkinAttributes ? ('skin_' + gltfMeshIndex) : gltfMeshIndex;
        if (!this.importedMeshMap.has (cacheKey)) {
            let modelMeshIndex = this.ImportMesh (gltf, gltf.meshes[gltfMeshIndex], null, false, keepSkinAttributes);
            this.importedMeshMap.set (cacheKey, modelMeshIndex);
        }
        return this.importedMeshMap.get (cacheKey);
    }

    ImportProperties (modelObject, gltfObject, propertyGroupName)
    {
        if (gltfObject === undefined || gltfObject === null) {
            return;
        }

        let propertyGroup = new PropertyGroup (propertyGroupName);
        for (let propertyName in gltfObject) {
            if (Object.prototype.hasOwnProperty.call (gltfObject, propertyName)) {
                let property = null;
                let propertyValue = gltfObject[propertyName];
                if (typeof propertyValue === 'string') {
                    property = new Property (PropertyType.Text, propertyName, propertyValue);
                } else if (typeof propertyValue === 'number') {
                    if (Number.isInteger (propertyValue)) {
                        property = new Property (PropertyType.Integer, propertyName, propertyValue);
                    } else {
                        property = new Property (PropertyType.Number, propertyName, propertyValue);
                    }
                }
                if (property !== null) {
                    propertyGroup.AddProperty (property);
                }
            }
        }

        if (propertyGroup.PropertyCount () === 0) {
            return;
        }

        modelObject.AddPropertyGroup (propertyGroup);
    }

    GetDefaultScene (gltf)
    {
        let defaultSceneIndex = gltf.scene || 0;
        if (defaultSceneIndex >= gltf.scenes.length) {
            return null;
        }
        return gltf.scenes[defaultSceneIndex];
    }

    ImportMaterial (gltf, gltfMaterial)
    {
        let material = new PhysicalMaterial ();
        if (gltfMaterial.name !== undefined) {
            material.name = gltfMaterial.name;
        }
        material.doubleSided = Boolean (gltfMaterial.doubleSided);

        material.color = GetGltfColor ([1.0, 1.0, 1.0]);
        material.metalness = 1.0;
        material.roughness = 1.0;
        let baseColorAlpha = 1.0;
        if (gltfMaterial.pbrMetallicRoughness !== undefined) {
            let baseColor = gltfMaterial.pbrMetallicRoughness.baseColorFactor;
            if (baseColor !== undefined) {
                material.color = GetGltfColor (baseColor);
                if (baseColor.length > 3) {
                    baseColorAlpha = baseColor[3];
                }
            }
            let metallicFactor = gltfMaterial.pbrMetallicRoughness.metallicFactor;
            if (metallicFactor !== undefined) {
                material.metalness = metallicFactor;
            }
            let roughnessFactor = gltfMaterial.pbrMetallicRoughness.roughnessFactor;
            if (roughnessFactor !== undefined) {
                material.roughness = roughnessFactor;
            }

            material.diffuseMap = this.ImportTexture (gltf, gltfMaterial.pbrMetallicRoughness.baseColorTexture);
            material.metalnessMap = this.ImportTexture (gltf, gltfMaterial.pbrMetallicRoughness.metallicRoughnessTexture);
            if (material.diffuseMap !== null) {
                material.multiplyDiffuseMap = true;
            }
        }

        let emissiveColor = gltfMaterial.emissiveFactor;
        if (emissiveColor !== undefined) {
            material.emissive = GetGltfColor (emissiveColor);
        }
        if (gltfMaterial.normalTexture !== undefined) {
            material.normalMap = this.ImportTexture (gltf, gltfMaterial.normalTexture);
            if (gltfMaterial.normalTexture.scale !== undefined) {
                material.normalScale = gltfMaterial.normalTexture.scale;
            }
        }
        material.emissiveMap = this.ImportTexture (gltf, gltfMaterial.emissiveTexture);
        if (gltfMaterial.occlusionTexture !== undefined) {
            material.aoMap = this.ImportTexture (gltf, gltfMaterial.occlusionTexture);
            if (gltfMaterial.occlusionTexture.strength !== undefined) {
                material.aoMapIntensity = gltfMaterial.occlusionTexture.strength;
            }
        }

        let alphaMode = gltfMaterial.alphaMode || 'OPAQUE';
        if (alphaMode === 'BLEND') {
            material.transparent = true;
            material.opacity = baseColorAlpha;
        } else if (alphaMode === 'MASK') {
            // glTF 2.0 §3.9.4: MASK 材质通过 alphaCutoff 的片元必须以完全不透明输出，不得启用 alpha 混合
            material.transparent = false;
            material.opacity = baseColorAlpha;
            material.alphaTest = gltfMaterial.alphaCutoff ?? 0.5;
        } else {
            // glTF 2.0 §3.9.4: OPAQUE 材质必须忽略 alpha 值，输出完全不透明
            material.transparent = false;
            material.opacity = 1.0;
        }

        let newMaterial = this.gltfExtensions.ProcessMaterial (gltfMaterial, material, (textureRef) => {
            return this.ImportTexture (gltf, textureRef);
        });
        if (newMaterial !== null) {
            material = newMaterial;
        }
        this.model.AddMaterial (material);
    }

    ImportTexture (gltf, gltfTextureRef)
    {
        if (gltfTextureRef === undefined || gltfTextureRef === null) {
            return null;
        }

        let gltfTexture = gltf.textures?.[gltfTextureRef.index];
        if (!gltfTexture) {
            return null;
        }
        let gltfImageIndex =
            gltfTexture.extensions?.KHR_texture_basisu?.source ??
            gltfTexture.extensions?.EXT_texture_webp?.source ??
            gltfTexture.source;
        if (gltfImageIndex === undefined || !gltf.images?.[gltfImageIndex]) {
            return null;
        }
        let gltfImage = gltf.images[gltfImageIndex];

        let texture = new TextureMap ();
        let textureParams = null;
        if (this.imageIndexToTextureParams.has (gltfImageIndex)) {
            textureParams = this.imageIndexToTextureParams.get (gltfImageIndex);
        } else {
            textureParams = {
                name : null,
                mimeType : null,
                buffer : null
            };
            let textureIndexString = gltfImageIndex.toString ();
            if (gltfImage.uri !== undefined) {
                let base64Buffer = Base64DataURIToArrayBuffer (gltfImage.uri);
                if (base64Buffer !== null) {
                    let mime = base64Buffer.mimeType || SniffImageMimeType (base64Buffer.buffer) || 'image/png';
                    textureParams.name = 'Embedded_' + textureIndexString + '.' + GetFileExtensionFromMimeType (mime);
                    textureParams.mimeType = mime;
                    textureParams.buffer = base64Buffer.buffer;
                } else {
                    let textureBuffer = this.callbacks.getFileBuffer (gltfImage.uri);
                    let mime = gltfImage.mimeType || SniffImageMimeType (textureBuffer);
                    textureParams.name = gltfImage.uri;
                    textureParams.mimeType = mime;
                    textureParams.buffer = textureBuffer;
                }
            } else if (gltfImage.bufferView !== undefined) {
                let bufferView = gltf.bufferViews[gltfImage.bufferView];
                let reader = this.GetReaderFromBufferView (bufferView, gltfImage.bufferView);
                if (reader !== null) {
                    let buffer = reader.ReadArrayBuffer (bufferView.byteLength);
                    let mime = gltfImage.mimeType || SniffImageMimeType (buffer) || 'image/png';
                    textureParams.name = 'Binary_' + textureIndexString + '.' + GetFileExtensionFromMimeType (mime);
                    textureParams.mimeType = mime;
                    textureParams.buffer = buffer;
                }
            }
            this.imageIndexToTextureParams.set (gltfImageIndex, textureParams);
        }

        texture.name = textureParams.name;
        texture.mimeType = textureParams.mimeType;
        texture.buffer = textureParams.buffer;
        texture.flipY = false;
        texture.texCoord = gltfTextureRef.texCoord ?? 0;
        if (gltfTexture.sampler !== undefined && gltf.samplers !== undefined) {
            let sampler = gltf.samplers[gltfTexture.sampler];
            if (sampler !== undefined) {
                texture.wrapS = sampler.wrapS ?? 10497;
                texture.wrapT = sampler.wrapT ?? 10497;
                texture.magFilter = sampler.magFilter ?? null;
                texture.minFilter = sampler.minFilter ?? null;
            }
        }

        this.gltfExtensions.ProcessTexture (gltfTextureRef, texture);
        return texture;
    }

    ImportMesh (gltf, gltfMesh, overrideWeights = null, keepDynamicMorph = false, keepSkinAttributes = false)
    {
        let mesh = new Mesh ();

        let meshIndex = this.model.AddMesh (mesh);
        if (gltfMesh.name !== undefined) {
            mesh.SetName (gltfMesh.name);
        }

        let activeWeights = overrideWeights !== null ? overrideWeights : (gltfMesh.weights || null);
        let morphTargetCount = 0;
        if (keepDynamicMorph) {
            for (let primitive of gltfMesh.primitives) {
                if (Array.isArray (primitive.targets) && primitive.targets.length > morphTargetCount) {
                    morphTargetCount = primitive.targets.length;
                }
            }
        }
        let dynamicMorphChunks = morphTargetCount > 0 ? [] : null;
        let skinChunks = keepSkinAttributes ? [] : null;

        for (let i = 0; i < gltfMesh.primitives.length; i++) {
            let primitive = gltfMesh.primitives[i];
            this.ImportPrimitive (gltf, primitive, mesh, activeWeights, dynamicMorphChunks, skinChunks);
        }

        if (skinChunks !== null && skinChunks.length > 0 && mesh.VertexCount () > 0) {
            let totalVerts = mesh.VertexCount ();
            let skinIndices = new Uint16Array (totalVerts * 4);
            let skinWeights = new Float32Array (totalVerts * 4);
            for (let chunk of skinChunks) {
                skinIndices.set (chunk.indices, chunk.vertexOffset * 4);
                skinWeights.set (chunk.weights, chunk.vertexOffset * 4);
            }
            mesh.SetSkinData (skinIndices, skinWeights);
        }

        if (dynamicMorphChunks !== null && morphTargetCount > 0 && mesh.VertexCount () > 0) {
            let totalVerts = mesh.VertexCount ();
            let totalNormals = mesh.NormalCount ();
            let totalTangents = mesh.TangentCount ();
            let hasAnyNormalDeltas = dynamicMorphChunks.some ((c) => c.hasNormalDeltas);
            let hasAnyTangentDeltas = dynamicMorphChunks.some ((c) => c.hasTangentDeltas);
            let packedTargets = [];
            for (let tIdx = 0; tIdx < morphTargetCount; tIdx++) {
                let posArr = new Float32Array (totalVerts * 3);
                let normArr = (hasAnyNormalDeltas && totalNormals > 0) ? new Float32Array (totalNormals * 3) : null;
                let tanArr = (hasAnyTangentDeltas && totalTangents > 0) ? new Float32Array (totalTangents * 3) : null;
                for (let chunk of dynamicMorphChunks) {
                    let tData = chunk.targets[tIdx];
                    if (!tData) {
                        continue;
                    }
                    if (tData.positions) {
                        posArr.set (tData.positions, chunk.vertexOffset * 3);
                    }
                    if (normArr !== null && tData.normals && chunk.hasNormals) {
                        normArr.set (tData.normals, chunk.normalOffset * 3);
                    }
                    if (tanArr !== null && tData.tangents && chunk.hasTangents) {
                        tanArr.set (tData.tangents, chunk.tangentOffset * 3);
                    }
                }
                packedTargets.push ({
                    positions : posArr,
                    normals : normArr,
                    tangents : tanArr
                });
            }
            let initialWeights = new Array (morphTargetCount).fill (0.0);
            if (Array.isArray (activeWeights)) {
                for (let k = 0; k < Math.min (morphTargetCount, activeWeights.length); k++) {
                    initialWeights[k] = activeWeights[k] || 0.0;
                }
            }
            mesh.SetMorphTargets (packedTargets, initialWeights);
        }

        this.ImportProperties (mesh, gltfMesh.extras, Loc ('Mesh properties'));
        this.ImportXmpProperties (gltf, mesh, gltfMesh);
        return meshIndex;
    }

    ExtractPrimitiveVariantMaterials (primitive)
    {
        let mappings = primitive?.extensions?.KHR_materials_variants?.mappings;
        if (!Array.isArray (mappings) || mappings.length === 0) {
            return null;
        }
        let variantMap = {};
        for (let mapping of mappings) {
            if (mapping.material === undefined || !Array.isArray (mapping.variants)) {
                continue;
            }
            for (let vIdx of mapping.variants) {
                variantMap[vIdx] = mapping.material;
            }
        }
        return Object.keys (variantMap).length > 0 ? variantMap : null;
    }

    ImportPrimitive (gltf, primitive, mesh, morphWeights = null, dynamicMorphChunks = null, skinChunks = null)
    {
        function HasAttribute (gltf, primitive, attributeName)
        {
            if (!primitive.attributes) {
                return false;
            }
            let accessorIndex = primitive.attributes[attributeName];
            if (accessorIndex === undefined) {
                return false;
            }
            let accessor = gltf.accessors?.[accessorIndex];
            if (accessor === undefined || accessor.count === 0) {
                return false;
            }
            return true;
        }

        let materialIndex = primitive.material !== undefined ? primitive.material : this.GetDefaultGltfMaterialIndex ();
        let variantMaterials = this.ExtractPrimitiveVariantMaterials (primitive);

        if (this.gltfExtensions.ProcessPrimitive (this, gltf, primitive, mesh, skinChunks, variantMaterials, materialIndex)) {
            return;
        }

        if (primitive.attributes === undefined) {
            return;
        }

        let hasVertices = HasAttribute (gltf, primitive, 'POSITION');
        let hasVertexColors = HasAttribute (gltf, primitive, 'COLOR_0');
        let hasNormals = HasAttribute (gltf, primitive, 'NORMAL');
        let hasTangents = HasAttribute (gltf, primitive, 'TANGENT');
        let hasUVs = HasAttribute (gltf, primitive, 'TEXCOORD_0');
        let hasUV1s = HasAttribute (gltf, primitive, 'TEXCOORD_1');
        let hasUV2s = HasAttribute (gltf, primitive, 'TEXCOORD_2');
        let hasUV3s = HasAttribute (gltf, primitive, 'TEXCOORD_3');
        let hasIndices = (primitive.indices !== undefined);

        let mode = primitive.mode !== undefined ? primitive.mode : GltfRenderMode.TRIANGLES;

        let vertexOffset = mesh.VertexCount ();
        let vertexColorOffset = mesh.VertexColorCount ();
        let normalOffset = mesh.NormalCount ();
        let tangentOffset = mesh.TangentCount ();
        let uvOffset = mesh.TextureUVCount ();
        let uv1Offset = mesh.TextureUV1Count ();
        let uv2Offset = mesh.TextureUV2Count ();
        let uv3Offset = mesh.TextureUV3Count ();

        if (hasVertices) {
            let accessor = gltf.accessors[primitive.attributes.POSITION];
            let reader = this.GetReaderFromAccessor (gltf, accessor);
            if (reader === null) {
                return;
            }
            reader.EnumerateData ((data) => {
                mesh.AddVertex (data);
            });
        } else {
            return;
        }

        let vertexCount = mesh.VertexCount () - vertexOffset;
        let morphedPositionsWithoutTargetNormals = false;
        let hadSmoothNormals = hasNormals;
        let bakeStaticMorph = (dynamicMorphChunks === null);

        if (bakeStaticMorph && Array.isArray (primitive.targets) && Array.isArray (morphWeights)) {
            for (let tIdx = 0; tIdx < primitive.targets.length; tIdx++) {
                let weight = morphWeights[tIdx] || 0.0;
                if (Math.abs (weight) < 1e-9) {
                    continue;
                }
                let target = primitive.targets[tIdx];
                if (target.POSITION !== undefined) {
                    let tPosReader = this.GetReaderFromAccessor (gltf, gltf.accessors[target.POSITION]);
                    if (tPosReader !== null) {
                        let localIdx = 0;
                        tPosReader.EnumerateData ((delta) => {
                            if (localIdx < vertexCount) {
                                let v = mesh.GetVertex (vertexOffset + localIdx);
                                v.x += delta.x * weight;
                                v.y += delta.y * weight;
                                v.z += delta.z * weight;
                            }
                            localIdx += 1;
                        });
                        if (target.NORMAL === undefined) {
                            morphedPositionsWithoutTargetNormals = true;
                        }
                    }
                }
            }
        }

        if (hasVertexColors) {
            let accessor = gltf.accessors[primitive.attributes.COLOR_0];
            let reader = this.GetReaderFromAccessor (gltf, accessor);
            if (reader === null) {
                return;
            }
            if (reader.componentType !== GltfComponentType.FLOAT) {
                reader.SetNormalized (true);
            }
            let isVec4 = (accessor.type === 'VEC4');
            reader.EnumerateData ((data) => {
                let comps = isVec4 ? [data.x, data.y, data.z, data.w] : [data.x, data.y, data.z];
                let parsed = GetGltfVertexColor (comps, GltfComponentType.FLOAT);
                mesh.AddVertexColor (parsed.rgb, parsed.alpha);
            });
            if (mesh.VertexColorCount () - vertexColorOffset !== vertexCount) {
                hasVertexColors = false;
            }
        }

        let vertexIndices = [];
        if (hasIndices) {
            let accessor = gltf.accessors[primitive.indices];
            let reader = this.GetReaderFromAccessor (gltf, accessor);
            if (reader === null) {
                return;
            }
            reader.EnumerateData ((data) => {
                vertexIndices.push (data);
            });
        } else {
            for (let i = 0; i < vertexCount; i++) {
                vertexIndices.push (i);
            }
        }

        if (mode === GltfRenderMode.POINTS) {
            let ptVerts = [];
            let ptColors = hasVertexColors ? [] : null;
            for (let idx of vertexIndices) {
                ptVerts.push (vertexOffset + idx);
                if (ptColors !== null) {
                    ptColors.push (vertexColorOffset + idx);
                }
            }
            if (ptVerts.length > 0) {
                mesh.AddPointSet ({
                    vertices : ptVerts,
                    colors : ptColors,
                    mat : materialIndex,
                    variantMaterials : variantMaterials
                });
            }
            return;
        }

        if (mode === GltfRenderMode.LINES || mode === GltfRenderMode.LINE_LOOP || mode === GltfRenderMode.LINE_STRIP) {
            const pushLine = (localIndices) => {
                if (localIndices.length < 2) {
                    return;
                }
                let verts = localIndices.map ((idx) => vertexOffset + idx);
                let line = new Line (verts);
                line.SetMaterial (materialIndex);
                if (hasVertexColors) {
                    line.SetVertexColors (localIndices.map ((idx) => vertexColorOffset + idx));
                }
                if (variantMaterials !== null) {
                    line.SetVariantMaterials (variantMaterials);
                }
                mesh.AddLine (line);
            };
            if (mode === GltfRenderMode.LINES) {
                for (let i = 0; i + 1 < vertexIndices.length; i += 2) {
                    pushLine ([vertexIndices[i], vertexIndices[i + 1]]);
                }
            } else if (mode === GltfRenderMode.LINE_STRIP) {
                pushLine (vertexIndices);
            } else if (mode === GltfRenderMode.LINE_LOOP && vertexIndices.length >= 2) {
                pushLine ([...vertexIndices, vertexIndices[0]]);
            }
            return;
        }

        if (mode !== GltfRenderMode.TRIANGLES && mode !== GltfRenderMode.TRIANGLE_STRIP && mode !== GltfRenderMode.TRIANGLE_FAN) {
            return;
        }

        if (morphedPositionsWithoutTargetNormals) {
            hasNormals = false;
            hasTangents = false;
        }

        if (hasNormals) {
            let accessor = gltf.accessors[primitive.attributes.NORMAL];
            let reader = this.GetReaderFromAccessor (gltf, accessor);
            if (reader === null) {
                return;
            }
            reader.EnumerateData ((data) => {
                mesh.AddNormal (data);
            });
            if (mesh.NormalCount () - normalOffset !== vertexCount) {
                hasNormals = false;
            } else if (bakeStaticMorph && Array.isArray (primitive.targets) && Array.isArray (morphWeights)) {
                let morphedNormal = false;
                for (let tIdx = 0; tIdx < primitive.targets.length; tIdx++) {
                    let weight = morphWeights[tIdx] || 0.0;
                    let target = primitive.targets[tIdx];
                    if (Math.abs (weight) >= 1e-9 && target.NORMAL !== undefined) {
                        let tNormReader = this.GetReaderFromAccessor (gltf, gltf.accessors[target.NORMAL]);
                        if (tNormReader !== null) {
                            let localIdx = 0;
                            tNormReader.EnumerateData ((delta) => {
                                if (localIdx < vertexCount) {
                                    let n = mesh.GetNormal (normalOffset + localIdx);
                                    n.x += delta.x * weight;
                                    n.y += delta.y * weight;
                                    n.z += delta.z * weight;
                                }
                                localIdx += 1;
                            });
                            morphedNormal = true;
                        }
                    }
                }
                if (morphedNormal) {
                    for (let i = 0; i < vertexCount; i++) {
                        mesh.GetNormal (normalOffset + i).Normalize ();
                    }
                }
            }
        }

        if (hasTangents) {
            let accessor = gltf.accessors[primitive.attributes.TANGENT];
            let reader = this.GetReaderFromAccessor (gltf, accessor);
            if (reader === null) {
                hasTangents = false;
            } else {
                reader.EnumerateData ((data) => {
                    mesh.AddTangent (data);
                });
                if (mesh.TangentCount () - tangentOffset !== vertexCount) {
                    hasTangents = false;
                } else if (bakeStaticMorph && Array.isArray (primitive.targets) && Array.isArray (morphWeights)) {
                    let morphedTangent = false;
                    for (let tIdx = 0; tIdx < primitive.targets.length; tIdx++) {
                        let weight = morphWeights[tIdx] || 0.0;
                        let target = primitive.targets[tIdx];
                        if (Math.abs (weight) >= 1e-9 && target.TANGENT !== undefined) {
                            let tTanReader = this.GetReaderFromAccessor (gltf, gltf.accessors[target.TANGENT]);
                            if (tTanReader !== null) {
                                let localIdx = 0;
                                tTanReader.EnumerateData ((delta) => {
                                    if (localIdx < vertexCount) {
                                        let t = mesh.GetTangent (tangentOffset + localIdx);
                                        t.x += delta.x * weight;
                                        t.y += delta.y * weight;
                                        t.z += delta.z * weight;
                                    }
                                    localIdx += 1;
                                });
                                morphedTangent = true;
                            }
                        }
                    }
                    if (morphedTangent) {
                        for (let i = 0; i < vertexCount; i++) {
                            let t = mesh.GetTangent (tangentOffset + i);
                            let len = Math.hypot (t.x, t.y, t.z);
                            if (len > 1e-9) {
                                t.x /= len;
                                t.y /= len;
                                t.z /= len;
                            }
                        }
                    }
                }
            }
        }

        if (!bakeStaticMorph && Array.isArray (primitive.targets) && primitive.targets.length > 0) {
            let targets = [];
            let hasNormalDeltas = false;
            let hasTangentDeltas = false;
            for (let tIdx = 0; tIdx < primitive.targets.length; tIdx++) {
                let target = primitive.targets[tIdx];
                let posArr = null;
                let normArr = null;
                let tanArr = null;
                if (target.POSITION !== undefined && gltf.accessors?.[target.POSITION] !== undefined) {
                    let tPosReader = this.GetReaderFromAccessor (gltf, gltf.accessors[target.POSITION]);
                    if (tPosReader !== null) {
                        posArr = new Float32Array (vertexCount * 3);
                        let localIdx = 0;
                        tPosReader.EnumerateData ((delta) => {
                            if (localIdx < vertexCount) {
                                posArr[localIdx * 3] = delta.x;
                                posArr[localIdx * 3 + 1] = delta.y;
                                posArr[localIdx * 3 + 2] = delta.z;
                            }
                            localIdx += 1;
                        });
                    }
                }
                if (hasNormals && target.NORMAL !== undefined && gltf.accessors?.[target.NORMAL] !== undefined) {
                    let tNormReader = this.GetReaderFromAccessor (gltf, gltf.accessors[target.NORMAL]);
                    if (tNormReader !== null) {
                        normArr = new Float32Array (vertexCount * 3);
                        let localIdx = 0;
                        tNormReader.EnumerateData ((delta) => {
                            if (localIdx < vertexCount) {
                                normArr[localIdx * 3] = delta.x;
                                normArr[localIdx * 3 + 1] = delta.y;
                                normArr[localIdx * 3 + 2] = delta.z;
                            }
                            localIdx += 1;
                        });
                        hasNormalDeltas = true;
                    }
                }
                if (hasTangents && target.TANGENT !== undefined && gltf.accessors?.[target.TANGENT] !== undefined) {
                    let tTanReader = this.GetReaderFromAccessor (gltf, gltf.accessors[target.TANGENT]);
                    if (tTanReader !== null) {
                        tanArr = new Float32Array (vertexCount * 3);
                        let localIdx = 0;
                        tTanReader.EnumerateData ((delta) => {
                            if (localIdx < vertexCount) {
                                tanArr[localIdx * 3] = delta.x;
                                tanArr[localIdx * 3 + 1] = delta.y;
                                tanArr[localIdx * 3 + 2] = delta.z;
                            }
                            localIdx += 1;
                        });
                        hasTangentDeltas = true;
                    }
                }
                targets.push ({ positions : posArr, normals : normArr, tangents : tanArr });
            }
            dynamicMorphChunks.push ({
                vertexOffset : vertexOffset,
                normalOffset : normalOffset,
                tangentOffset : tangentOffset,
                hasNormals : hasNormals,
                hasTangents : hasTangents,
                hasNormalDeltas : hasNormalDeltas,
                hasTangentDeltas : hasTangentDeltas,
                targets : targets
            });
        }

        if (skinChunks !== null && HasAttribute (gltf, primitive, 'JOINTS_0') && HasAttribute (gltf, primitive, 'WEIGHTS_0')) {
            let skinChunk = this.ReadPrimitiveSkinAttributes (gltf, primitive, vertexCount);
            if (skinChunk !== null) {
                skinChunk.vertexOffset = vertexOffset;
                skinChunks.push (skinChunk);
            }
        }

        if (hasUVs) {
            let accessor = gltf.accessors[primitive.attributes.TEXCOORD_0];
            let reader = this.GetReaderFromAccessor (gltf, accessor);
            if (reader === null) {
                return;
            }
            reader.EnumerateData ((data) => {
                mesh.AddTextureUV (data);
            });
            if (mesh.TextureUVCount () - uvOffset !== vertexCount) {
                hasUVs = false;
            }
        }

        if (hasUV1s) {
            let accessor = gltf.accessors[primitive.attributes.TEXCOORD_1];
            let reader = this.GetReaderFromAccessor (gltf, accessor);
            if (reader === null) {
                return;
            }
            reader.EnumerateData ((data) => {
                mesh.AddTextureUV1 (data);
            });
            if (mesh.TextureUV1Count () - uv1Offset !== vertexCount) {
                hasUV1s = false;
            }
        }

        if (hasUV2s) {
            let accessor = gltf.accessors[primitive.attributes.TEXCOORD_2];
            let reader = this.GetReaderFromAccessor (gltf, accessor);
            if (reader !== null) {
                reader.EnumerateData ((data) => {
                    mesh.AddTextureUV2 (data);
                });
                if (mesh.TextureUV2Count () - uv2Offset !== vertexCount) {
                    hasUV2s = false;
                }
            } else {
                hasUV2s = false;
            }
        }

        if (hasUV3s) {
            let accessor = gltf.accessors[primitive.attributes.TEXCOORD_3];
            let reader = this.GetReaderFromAccessor (gltf, accessor);
            if (reader !== null) {
                reader.EnumerateData ((data) => {
                    mesh.AddTextureUV3 (data);
                });
                if (mesh.TextureUV3Count () - uv3Offset !== vertexCount) {
                    hasUV3s = false;
                }
            } else {
                hasUV3s = false;
            }
        }

        let curveGroup = (morphedPositionsWithoutTargetNormals && hadSmoothNormals) ? 1 : null;

        if (mode === GltfRenderMode.TRIANGLES) {
            for (let i = 0; i + 2 < vertexIndices.length; i += 3) {
                let v0 = vertexIndices[i];
                let v1 = vertexIndices[i + 1];
                let v2 = vertexIndices[i + 2];
                this.AddTriangle (
                    materialIndex, mesh, v0, v1, v2,
                    hasVertexColors, hasNormals, hasUVs,
                    vertexOffset, vertexColorOffset, normalOffset, uvOffset,
                    hasUV1s, uv1Offset, curveGroup, hasTangents, tangentOffset,
                    hasUV2s, uv2Offset, hasUV3s, uv3Offset, variantMaterials
                );
            }
        } else if (mode === GltfRenderMode.TRIANGLE_STRIP) {
            for (let i = 0; i < vertexIndices.length - 2; i++) {
                let v0 = vertexIndices[i];
                let v1 = vertexIndices[i + 1];
                let v2 = vertexIndices[i + 2];
                if (i % 2 === 1) {
                    let tmp = v1;
                    v1 = v2;
                    v2 = tmp;
                }
                this.AddTriangle (
                    materialIndex, mesh, v0, v1, v2,
                    hasVertexColors, hasNormals, hasUVs,
                    vertexOffset, vertexColorOffset, normalOffset, uvOffset,
                    hasUV1s, uv1Offset, curveGroup, hasTangents, tangentOffset,
                    hasUV2s, uv2Offset, hasUV3s, uv3Offset, variantMaterials
                );
            }
        } else if (mode === GltfRenderMode.TRIANGLE_FAN) {
            for (let i = 1; i < vertexIndices.length - 1; i++) {
                let v0 = vertexIndices[0];
                let v1 = vertexIndices[i];
                let v2 = vertexIndices[i + 1];
                this.AddTriangle (
                    materialIndex, mesh, v0, v1, v2,
                    hasVertexColors, hasNormals, hasUVs,
                    vertexOffset, vertexColorOffset, normalOffset, uvOffset,
                    hasUV1s, uv1Offset, curveGroup, hasTangents, tangentOffset,
                    hasUV2s, uv2Offset, hasUV3s, uv3Offset, variantMaterials
                );
            }
        }
    }

    AddTriangle (
        materialIndex, mesh, v0, v1, v2,
        hasVertexColors, hasNormals, hasUVs,
        vertexOffset, vertexColorOffset, normalOffset, uvOffset,
        hasUV1s = false, uv1Offset = 0, curveGroup = null,
        hasTangents = false, tangentOffset = 0,
        hasUV2s = false, uv2Offset = 0,
        hasUV3s = false, uv3Offset = 0,
        variantMaterials = null
    )
    {
        let triangle = new Triangle (
            vertexOffset + v0,
            vertexOffset + v1,
            vertexOffset + v2
        );
        if (hasVertexColors) {
            triangle.SetVertexColors (
                vertexColorOffset + v0,
                vertexColorOffset + v1,
                vertexColorOffset + v2
            );
        }
        if (hasNormals) {
            triangle.SetNormals (
                normalOffset + v0,
                normalOffset + v1,
                normalOffset + v2
            );
        }
        if (hasTangents) {
            triangle.SetTangents (
                tangentOffset + v0,
                tangentOffset + v1,
                tangentOffset + v2
            );
        }
        if (hasUVs) {
            triangle.SetTextureUVs (
                uvOffset + v0,
                uvOffset + v1,
                uvOffset + v2
            );
        }
        if (hasUV1s) {
            triangle.SetTextureUV1s (
                uv1Offset + v0,
                uv1Offset + v1,
                uv1Offset + v2
            );
        }
        if (hasUV2s) {
            triangle.SetTextureUV2s (
                uv2Offset + v0,
                uv2Offset + v1,
                uv2Offset + v2
            );
        }
        if (hasUV3s) {
            triangle.SetTextureUV3s (
                uv3Offset + v0,
                uv3Offset + v1,
                uv3Offset + v2
            );
        }
        if (materialIndex !== undefined && materialIndex !== null) {
            triangle.mat = materialIndex;
        }
        if (variantMaterials !== null) {
            triangle.SetVariantMaterials (variantMaterials);
        }
        if (curveGroup !== null) {
            triangle.SetCurve (curveGroup);
        }
        mesh.AddTriangle (triangle);
    }

    GetGltfNodeLocalMatrix (gltfNode)
    {
        let matrix = new Matrix ().CreateIdentity ();
        if (gltfNode.matrix !== undefined) {
            matrix.Set (gltfNode.matrix);
        } else {
            let translation = gltfNode.translation !== undefined ? gltfNode.translation : [0.0, 0.0, 0.0];
            let rotation = gltfNode.rotation !== undefined ? gltfNode.rotation : [0.0, 0.0, 0.0, 1.0];
            let scale = gltfNode.scale !== undefined ? gltfNode.scale : [1.0, 1.0, 1.0];
            matrix.ComposeTRS (
                ArrayToCoord3D (translation),
                ArrayToQuaternion (rotation),
                ArrayToCoord3D (scale)
            );
        }
        return matrix;
    }

    ReadPrimitiveSkinAttributes (gltf, primitive, vertexCount)
    {
        const readSet = (jName, wName) => {
            let jIdx = primitive.attributes[jName];
            let wIdx = primitive.attributes[wName];
            if (jIdx === undefined || wIdx === undefined) {
                return null;
            }
            let jAccessor = gltf.accessors?.[jIdx];
            let wAccessor = gltf.accessors?.[wIdx];
            if (!jAccessor || !wAccessor) {
                return null;
            }
            let jReader = this.GetReaderFromAccessor (gltf, jAccessor);
            let wReader = this.GetReaderFromAccessor (gltf, wAccessor);
            if (jReader === null || wReader === null) {
                return null;
            }
            jReader.SetNormalized (false);
            if (wAccessor.componentType !== GltfComponentType.FLOAT) {
                wReader.SetNormalized (true);
            }
            let joints = [];
            let weights = [];
            jReader.EnumerateData ((d) => joints.push ([d.x, d.y, d.z, d.w]));
            wReader.EnumerateData ((d) => weights.push ([d.x, d.y, d.z, d.w]));
            if (joints.length < vertexCount || weights.length < vertexCount) {
                return null;
            }
            return { joints, weights };
        };

        let sets = [];
        for (let s = 0; ; s++) {
            let setData = readSet ('JOINTS_' + s, 'WEIGHTS_' + s);
            if (setData === null) {
                break;
            }
            sets.push (setData);
        }
        if (sets.length === 0) {
            return null;
        }
        let indices = new Uint16Array (vertexCount * 4);
        let weights = new Float32Array (vertexCount * 4);

        for (let i = 0; i < vertexCount; i++) {
            let base = i * 4;
            if (sets.length === 1) {
                let j0 = sets[0].joints[i];
                let w0 = sets[0].weights[i];
                let sum = w0[0] + w0[1] + w0[2] + w0[3];
                let inv = sum > 1e-9 ? (1.0 / sum) : 0.0;
                for (let k = 0; k < 4; k++) {
                    indices[base + k] = j0[k];
                    weights[base + k] = w0[k] * inv;
                }
            } else {
                let pairs = [];
                for (let s = 0; s < sets.length; s++) {
                    let js = sets[s].joints[i];
                    let ws = sets[s].weights[i];
                    for (let k = 0; k < 4; k++) {
                        pairs.push ([js[k], ws[k]]);
                    }
                }
                pairs.sort ((a, b) => b[1] - a[1]);
                let sum = pairs[0][1] + pairs[1][1] + pairs[2][1] + pairs[3][1];
                let inv = sum > 1e-9 ? (1.0 / sum) : 0.0;
                for (let k = 0; k < 4; k++) {
                    indices[base + k] = pairs[k][0];
                    weights[base + k] = pairs[k][1] * inv;
                }
            }
        }
        return { indices, weights };
    }

    ReadSkinInverseBindMatrices (gltf, skin)
    {
        let ibms = [];
        if (skin.inverseBindMatrices !== undefined && gltf.accessors?.[skin.inverseBindMatrices] !== undefined) {
            let reader = this.GetReaderFromAccessor (gltf, gltf.accessors[skin.inverseBindMatrices]);
            if (reader !== null) {
                reader.EnumerateData ((m) => ibms.push (m.Get ().slice ()));
            }
        }
        let identity = new Matrix ().CreateIdentity ().Get ();
        let result = [];
        for (let k = 0; k < skin.joints.length; k++) {
            result.push (ibms[k] || identity.slice ());
        }
        return result;
    }

    ImportScene (gltf)
    {
        let scene = this.GetDefaultScene (gltf);
        if (scene === null) {
            return;
        }

        if (Array.isArray (gltf.skins)) {
            for (let skin of gltf.skins) {
                if (Array.isArray (skin.joints)) {
                    for (let jIdx of skin.joints) {
                        this.skinJointNodeIndices.add (jIdx);
                    }
                }
            }
        }
        if (Array.isArray (gltf.animations)) {
            for (let anim of gltf.animations) {
                if (!Array.isArray (anim.channels)) {
                    continue;
                }
                for (let ch of anim.channels) {
                    if (ch?.target?.node !== undefined) {
                        this.referencedNodeIndices.add (ch.target.node);
                        if (ch.target.path === 'weights') {
                            this.animatedMorphNodeIndices.add (ch.target.node);
                        }
                    }
                    let ptr = ch?.target?.extensions?.KHR_animation_pointer?.pointer;
                    if (typeof ptr === 'string') {
                        let m = /^\/nodes\/(\d+)(\/|$)/.exec (ptr);
                        if (m) {
                            let nIdx = parseInt (m[1], 10);
                            this.referencedNodeIndices.add (nIdx);
                            if (ptr.endsWith ('/weights')) {
                                this.animatedMorphNodeIndices.add (nIdx);
                            }
                        }
                    }
                }
            }
        }

        let rootNode = this.model.GetRootNode ();
        if (Array.isArray (scene.nodes)) {
            for (let nodeIndex of scene.nodes) {
                let gltfNode = gltf.nodes?.[nodeIndex];
                if (gltfNode) {
                    this.ImportNode (gltf, gltfNode, rootNode, nodeIndex);
                }
            }
        }

        // 兜底补挂未被 scene.nodes 引用但被 skin.joints 引用的孤立骨骼节点
        for (let jointNodeIndex of this.skinJointNodeIndices) {
            if (!this.gltfNodeIndexToModelNode.has (jointNodeIndex) && gltf.nodes?.[jointNodeIndex]) {
                this.ImportNode (gltf, gltf.nodes[jointNodeIndex], rootNode, jointNodeIndex);
            }
        }

        for (let binding of this.pendingSkinBindings) {
            let gltfSkin = gltf.skins?.[binding.gltfSkinIndex];
            if (!gltfSkin || !Array.isArray (gltfSkin.joints) || gltfSkin.joints.length === 0) {
                continue;
            }
            let jointNodeIds = [];
            let allResolved = true;
            for (let jIdx of gltfSkin.joints) {
                let jointNode = this.gltfNodeIndexToModelNode.get (jIdx);
                if (!jointNode) {
                    allResolved = false;
                    break;
                }
                jointNodeIds.push (jointNode.GetId ());
            }
            if (!allResolved) {
                continue;
            }
            binding.modelNode.SetSkin ({
                jointNodeIds : jointNodeIds,
                inverseBindMatrices : this.ReadSkinInverseBindMatrices (gltf, gltfSkin)
            });
        }

        this.ImportProperties (this.model, scene.extras, Loc ('Scene properties'));
        this.ImportXmpProperties (gltf, this.model, scene);
    }

    ImportAnimations (gltf)
    {
        if (!Array.isArray (gltf.animations) || gltf.animations.length === 0) {
            return;
        }
        for (let animIndex = 0; animIndex < gltf.animations.length; animIndex++) {
            let gltfAnim = gltf.animations[animIndex];
            if (!Array.isArray (gltfAnim.channels) || !Array.isArray (gltfAnim.samplers)) {
                continue;
            }
            let tracks = [];
            for (let channel of gltfAnim.channels) {
                if (!channel || !channel.target || channel.sampler === undefined) {
                    continue;
                }
                let path = channel.target.path;
                let pointer = channel.target.extensions?.KHR_animation_pointer?.pointer || null;
                let isPointer = (path === 'pointer' && typeof pointer === 'string');

                if (!isPointer && (channel.target.node === undefined || (path !== 'translation' && path !== 'rotation' && path !== 'scale' && path !== 'weights'))) {
                    continue;
                }

                let targetNode = null;
                if (!isPointer) {
                    targetNode = this.gltfNodeIndexToModelNode.get (channel.target.node);
                    if (targetNode === undefined) {
                        continue;
                    }
                }

                let sampler = gltfAnim.samplers[channel.sampler];
                if (!sampler || sampler.input === undefined || sampler.output === undefined) {
                    continue;
                }
                let inputAccessor = gltf.accessors?.[sampler.input];
                let outputAccessor = gltf.accessors?.[sampler.output];
                if (!inputAccessor || !outputAccessor || inputAccessor.count === 0) {
                    continue;
                }
                let inputReader = this.GetReaderFromAccessor (gltf, inputAccessor);
                let outputReader = this.GetReaderFromAccessor (gltf, outputAccessor);
                if (inputReader === null || outputReader === null) {
                    continue;
                }
                // glTF 2.0 规范：整数类型的动画输出采样值按 normalized 解码（布尔指针除外）
                let isBooleanPointer = isPointer && pointer.endsWith ('/visible');
                if (outputAccessor.componentType !== GltfComponentType.FLOAT && !isBooleanPointer) {
                    outputReader.SetNormalized (true);
                }

                let times = new Float32Array (inputAccessor.count);
                let tIdx = 0;
                inputReader.EnumerateData ((t) => {
                    times[tIdx++] = t;
                });

                let interpolation = sampler.interpolation || 'LINEAR';
                if (interpolation !== 'LINEAR' && interpolation !== 'STEP' && interpolation !== 'CUBICSPLINE') {
                    interpolation = 'LINEAR';
                }

                if (isPointer) {
                    let compCount = outputReader.GetComponentCount ();
                    if (compCount === 0) {
                        continue;
                    }
                    let expectedSamples = interpolation === 'CUBICSPLINE' ? (times.length * 3) : times.length;
                    let isWeightsPtr = pointer.endsWith ('/weights');
                    let sampleCount = isWeightsPtr ? outputAccessor.count : Math.min (expectedSamples, outputAccessor.count);
                    if (outputAccessor.count < expectedSamples) {
                        continue;
                    }
                    let values = new Float32Array (sampleCount * compCount);
                    let idx = 0;
                    outputReader.EnumerateData ((d) => {
                        if (idx >= sampleCount) {
                            return;
                        }
                        let base = idx * compCount;
                        if (compCount === 1) {
                            values[base] = d;
                        } else if (compCount === 2) {
                            values[base] = d.x;
                            values[base + 1] = d.y;
                        } else if (compCount === 3) {
                            values[base] = d.x;
                            values[base + 1] = d.y;
                            values[base + 2] = d.z;
                        } else if (compCount === 4) {
                            let x = d.x, y = d.y, z = d.z, w = d.w;
                            if (pointer.endsWith ('/rotation')) {
                                let isKeyframeValue = (interpolation !== 'CUBICSPLINE') || (idx % 3 === 1);
                                if (isKeyframeValue) {
                                    let len = Math.hypot (x, y, z, w);
                                    if (len > 1e-9) {
                                        x /= len; y /= len; z /= len; w /= len;
                                    } else {
                                        x = 0.0; y = 0.0; z = 0.0; w = 1.0;
                                    }
                                }
                            }
                            values[base] = x;
                            values[base + 1] = y;
                            values[base + 2] = z;
                            values[base + 3] = w;
                        }
                        idx += 1;
                    });

                    let resolvedNodeId = null;
                    let nodeMatch = /^\/nodes\/(\d+)\//.exec (pointer);
                    if (nodeMatch) {
                        let modelNode = this.gltfNodeIndexToModelNode.get (parseInt (nodeMatch[1], 10));
                        if (modelNode) {
                            resolvedNodeId = modelNode.GetId ();
                        }
                    }

                    tracks.push ({
                        path : 'pointer',
                        pointer : pointer,
                        nodeId : resolvedNodeId,
                        valueSize : isWeightsPtr ? (outputAccessor.count / expectedSamples) : compCount,
                        interpolation : interpolation,
                        times : times,
                        values : values
                    });
                    continue;
                }

                if (path === 'weights') {
                    let divisor = interpolation === 'CUBICSPLINE' ? (times.length * 3) : times.length;
                    if (divisor === 0 || outputAccessor.count < divisor || outputAccessor.count % divisor !== 0) {
                        continue;
                    }
                    let values = new Float32Array (outputAccessor.count);
                    let wIdx = 0;
                    outputReader.EnumerateData ((w) => {
                        values[wIdx++] = w;
                    });
                    tracks.push ({
                        nodeId : targetNode.GetId (),
                        path : path,
                        interpolation : interpolation,
                        times : times,
                        values : values
                    });
                    continue;
                }

                let stride = (path === 'rotation') ? 4 : 3;
                let expectedCount = interpolation === 'CUBICSPLINE' ? times.length * 3 : times.length;
                if (outputAccessor.count < expectedCount) {
                    continue;
                }

                let values = new Float32Array (expectedCount * stride);
                let vIdx = 0;
                outputReader.EnumerateData ((d) => {
                    if (vIdx >= expectedCount) {
                        return;
                    }
                    let base = vIdx * stride;
                    if (stride === 4) {
                        let x = d.x, y = d.y, z = d.z, w = d.w;
                        let isKeyframeValue = (interpolation !== 'CUBICSPLINE') || (vIdx % 3 === 1);
                        if (isKeyframeValue) {
                            let len = Math.hypot (x, y, z, w);
                            if (len > 1e-9) {
                                x /= len;
                                y /= len;
                                z /= len;
                                w /= len;
                            } else {
                                x = 0.0;
                                y = 0.0;
                                z = 0.0;
                                w = 1.0;
                            }
                        }
                        values[base] = x;
                        values[base + 1] = y;
                        values[base + 2] = z;
                        values[base + 3] = w;
                    } else {
                        values[base] = d.x;
                        values[base + 1] = d.y;
                        values[base + 2] = d.z;
                    }
                    vIdx += 1;
                });

                tracks.push ({
                    nodeId : targetNode.GetId (),
                    path : path,
                    interpolation : interpolation,
                    times : times,
                    values : values
                });
            }

            if (tracks.length > 0) {
                this.model.AddAnimation ({
                    name : gltfAnim.name || ('Animation_' + animIndex),
                    tracks : tracks
                });
            }
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  建立节点并保留实例属性，避免写入共享几何。
    //Params: [IN] gltf 场景描述
    //        [IN] gltfNode 当前节点描述
    //        [IN/OUT] parentNode 接收子节点的父节点
    //        [IN] gltfNodeIndex 原始节点索引，缺省为 null
    ImportNode (gltf, gltfNode, parentNode, gltfNodeIndex = null)
    {
        let isJoint = (gltfNodeIndex !== null && gltfNodeIndex !== undefined && this.skinJointNodeIndices.has (gltfNodeIndex));
        let isReferenced = (gltfNodeIndex !== null && gltfNodeIndex !== undefined && this.referencedNodeIndices.has (gltfNodeIndex));
        let lightIndex = gltfNode.extensions?.KHR_lights_punctual?.light ?? null;
        let cameraIndex = gltfNode.camera !== undefined ? gltfNode.camera : null;

        if (gltfNode.children === undefined && gltfNode.mesh === undefined && !isJoint && !isReferenced && lightIndex === null && cameraIndex === null) {
            return;
        }

        let node = new Node ();
        if (gltfNode.name !== undefined) {
            node.SetName (gltfNode.name);
        }
        if (isJoint) {
            node.SetIsJoint (true);
        }
        if (isReferenced) {
            node.SetKeepInHierarchy (true);
        }
        if (gltfNode.extensions?.KHR_node_visibility?.visible !== undefined) {
            node.SetVisible (gltfNode.extensions.KHR_node_visibility.visible);
        }
        if (lightIndex !== null) {
            node.SetLightIndex (lightIndex);
        }
        if (cameraIndex !== null) {
            node.SetCameraIndex (cameraIndex);
        }

        node.SetTransformation (new Transformation (this.GetGltfNodeLocalMatrix (gltfNode)));
        if (gltfNode.matrix === undefined && (gltfNode.translation !== undefined || gltfNode.rotation !== undefined || gltfNode.scale !== undefined)) {
            node.SetTRS (
                gltfNode.translation !== undefined ? gltfNode.translation.slice (0, 3) : [0.0, 0.0, 0.0],
                gltfNode.rotation !== undefined ? gltfNode.rotation.slice (0, 4) : [0.0, 0.0, 0.0, 1.0],
                gltfNode.scale !== undefined ? gltfNode.scale.slice (0, 3) : [1.0, 1.0, 1.0]
            );
        }
        parentNode.AddChildNode (node);
        if (gltfNodeIndex !== null && gltfNodeIndex !== undefined) {
            this.gltfNodeIndexToModelNode.set (gltfNodeIndex, node);
        }

        if (gltfNode.children !== undefined) {
            for (let childIndex of gltfNode.children) {
                let childGltfNode = gltf.nodes?.[childIndex];
                if (childGltfNode) {
                    this.ImportNode (gltf, childGltfNode, node, childIndex);
                }
            }
        }

        if (gltfNode.mesh !== undefined) {
            let gltfMesh = gltf.meshes[gltfNode.mesh];
            let hasSkin = (gltfNode.skin !== undefined && gltf.skins !== undefined && gltf.skins[gltfNode.skin] !== undefined);
            let keepDynamicMorph = (gltfNodeIndex !== null && gltfNodeIndex !== undefined && this.animatedMorphNodeIndices.has (gltfNodeIndex));

            let targetMeshIndex;
            if (keepDynamicMorph && gltfMesh !== undefined) {
                targetMeshIndex = this.ImportMesh (gltf, gltfMesh, gltfNode.weights || null, true, hasSkin);
            } else if (Array.isArray (gltfNode.weights) && gltfMesh !== undefined) {
                targetMeshIndex = this.ImportMesh (gltf, gltfMesh, gltfNode.weights, false, hasSkin);
            } else {
                targetMeshIndex = this.GetOrImportMesh (gltf, gltfNode.mesh, hasSkin);
            }
            this.ImportProperties (node, gltfNode.extras, Loc ('Node properties'));
            this.ImportXmpProperties (gltf, node, gltfNode);

            if (hasSkin) {
                node.AddMeshIndex (targetMeshIndex);
                this.pendingSkinBindings.push ({
                    modelNode : node,
                    gltfSkinIndex : gltfNode.skin
                });
                return;
            }

            let instExt = gltfNode.extensions?.EXT_mesh_gpu_instancing;
            if (instExt !== undefined && instExt.attributes !== undefined) {
                let attrs = instExt.attributes;
                let translations = [];
                let rotations = [];
                let scales = [];
                if (attrs.TRANSLATION !== undefined) {
                    let r = this.GetReaderFromAccessor (gltf, gltf.accessors[attrs.TRANSLATION]);
                    if (r !== null) r.EnumerateData (d => translations.push ([d.x, d.y, d.z]));
                }
                if (attrs.ROTATION !== undefined) {
                    let r = this.GetReaderFromAccessor (gltf, gltf.accessors[attrs.ROTATION]);
                    if (r !== null) r.EnumerateData (d => rotations.push ([d.x, d.y, d.z, d.w]));
                }
                if (attrs.SCALE !== undefined) {
                    let r = this.GetReaderFromAccessor (gltf, gltf.accessors[attrs.SCALE]);
                    if (r !== null) r.EnumerateData (d => scales.push ([d.x, d.y, d.z]));
                }
                let instCount = Math.max (translations.length, rotations.length, scales.length);
                for (let k = 0; k < instCount; k++) {
                    let instNode = new Node ();
                    let instMat = new Matrix ().CreateIdentity ();
                    instMat.ComposeTRS (
                        ArrayToCoord3D (translations[k] || [0.0, 0.0, 0.0]),
                        ArrayToQuaternion (rotations[k] || [0.0, 0.0, 0.0, 1.0]),
                        ArrayToCoord3D (scales[k] || [1.0, 1.0, 1.0])
                    );
                    instNode.SetTransformation (new Transformation (instMat));
                    node.CloneProperties (instNode);
                    instNode.AddMeshIndex (targetMeshIndex);
                    node.AddChildNode (instNode);
                }
            } else {
                node.AddMeshIndex (targetMeshIndex);
            }
        }
    }

    GetReaderFromBufferView (bufferView, bufferViewIndex = null)
    {
        if (bufferViewIndex !== null && this.decodedBufferViews.has (bufferViewIndex)) {
            let decoded = this.decodedBufferViews.get (bufferViewIndex);
            let reader = new GltfBufferReader (decoded);
            let byteStride = bufferView.byteStride;
            if (byteStride !== undefined && byteStride !== 0) {
                reader.SetByteStride (byteStride);
            }
            return reader;
        }

        let bufferIndex = bufferView.buffer || 0;
        let buffer = this.bufferContents[bufferIndex];
        if (buffer === undefined || buffer === null) {
            return null;
        }

        let offset = bufferView.byteOffset || 0;
        if (buffer.readAt) {
            buffer = ReadRange (buffer, offset, bufferView.byteLength);
            offset = 0;
        }
        let reader = new GltfBufferReader (buffer);
        reader.SkipBytes (offset);
        let byteStride = bufferView.byteStride;
        if (byteStride !== undefined && byteStride !== 0) {
            reader.SetByteStride (byteStride);
        }

        return reader;
    }

    GetReaderFromAccessor (gltf, accessor)
    {
        let reader = null;
        if (accessor.bufferView === undefined) {
            reader = new GltfBufferReader (null);
        } else {
            let bufferView = gltf.bufferViews[accessor.bufferView];
            reader = this.GetReaderFromBufferView (bufferView, accessor.bufferView);
            if (reader === null) {
                return null;
            }
            reader.SkipBytes (accessor.byteOffset || 0);
        }

        reader.SetComponentType (accessor.componentType);
        reader.SetDataType (accessor.type);
        reader.SetDataCount (accessor.count);
        reader.SetNormalized (Boolean (accessor.normalized));

        if (accessor.sparse !== undefined) {
            let indexReader = this.GetReaderFromSparseAccessor (
                gltf, accessor.sparse.indices, accessor.sparse.indices.componentType, 'SCALAR', accessor.sparse.count, false
            );
            let valueReader = this.GetReaderFromSparseAccessor (
                gltf, accessor.sparse.values, accessor.componentType, accessor.type, accessor.sparse.count, Boolean (accessor.normalized)
            );
            if (indexReader !== null && valueReader !== null) {
                reader.SetSparseReader (indexReader, valueReader);
            }
        }
        return reader;
    }

    GetReaderFromSparseAccessor (gltf, sparseAccessor, componentType, type, count, normalized = false)
    {
        if (sparseAccessor.bufferView === undefined) {
            return null;
        }

        let bufferView = gltf.bufferViews[sparseAccessor.bufferView];
        let reader = this.GetReaderFromBufferView (bufferView, sparseAccessor.bufferView);
        if (reader === null) {
            return null;
        }
        // Per glTF 2.0 §3.6.2.3, sparse indices/values are tightly packed.
        reader.SetByteStride (null);
        reader.SetComponentType (componentType);
        reader.SetDataType (type);
        reader.SetDataCount (count);
        reader.SetNormalized (normalized);
        reader.SkipBytes (sparseAccessor.byteOffset || 0);
        return reader;
    }
}
