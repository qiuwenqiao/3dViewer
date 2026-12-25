import { Coord2D } from '../geometry/coord2d.js';
import { ArrayToCoord3D, Coord3D } from '../geometry/coord3d.js';
import { Coord4D } from '../geometry/coord4d.js';
import { Direction } from '../geometry/geometry.js';
import { Matrix } from '../geometry/matrix.js';
import { ArrayToQuaternion } from '../geometry/quaternion.js';
import { Transformation } from '../geometry/transformation.js';
import { BinaryReader } from '../io/binaryreader.js';
import { ArrayBufferToUtf8String, Base64DataURIToArrayBuffer, GetFileExtensionFromMimeType } from '../io/bufferutils.js';
import { RGBColor, ColorComponentFromFloat, RGBColorFromFloatComponents, LinearToSRGB, SRGBToLinear } from '../model/color.js';
import { PhysicalMaterial, TextureMap } from '../model/material.js';
import { Mesh } from '../model/mesh.js';
import { Node } from '../model/node.js';
import { Property, PropertyGroup, PropertyType } from '../model/property.js';
import { Triangle } from '../model/triangle.js';
import { ImporterBase } from './importerbase.js';
import { Loc, FLoc } from '../core/localization.js';
import { LoadExternalLibrary } from './importerutils.js';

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
    MAT3  : 5,
    MAT4  : 6
};

const GltfRenderMode =
{
    POINTS : 0,
    LINES : 1,
    LINE_LOOP : 2,
    LINE_STRIP : 3,
    TRIANGLES : 4,
    TRIANGLE_STRIP  : 5,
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
    function GetColorComponent (component, componentType)
    {
        let normalized = component;
        if (componentType === GltfComponentType.UNSIGNED_BYTE) {
            normalized /= 255.0;
        } else if (componentType === GltfComponentType.UNSIGNED_SHORT) {
            normalized /= 65535.0;
        }
        return ColorComponentFromFloat (LinearToSRGB (normalized));
    }

    return new RGBColor (
        GetColorComponent (color[0], componentType),
        GetColorComponent (color[1], componentType),
        GetColorComponent (color[2], componentType)
    );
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
        if (this.reader !== null) {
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
        this.reader.Skip (this.byteStride - readBytes);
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
            'KHR_materials_pbrSpecularGlossiness',
            'KHR_materials_unlit',
            'KHR_materials_clearcoat',
            'KHR_materials_transmission',
            'KHR_materials_ior',
            'KHR_texture_transform',
            'KHR_mesh_quantization',
            'EXT_mesh_gpu_instancing',
        ];
        this.draco = null;
    }

    LoadLibraries (extensionsRequired, callbacks)
    {
        if (extensionsRequired === undefined) {
            callbacks.onSuccess ();
            return;
        }
        if (this.draco === null && extensionsRequired.indexOf ('KHR_draco_mesh_compression') !== -1) {
			LoadExternalLibrary ('draco3d').then (() => {
                DracoDecoderModule ().then ((draco) => {
                    this.draco = draco;
                    callbacks.onSuccess ();
                });
            }).catch (() => {
                callbacks.onError (Loc ('Failed to load draco decoder.'));
            });
        } else {
            callbacks.onSuccess ();
        }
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

    ProcessMaterial (gltfMaterial, material, imporTextureFn)
    {
        if (gltfMaterial.extensions === undefined) {
            return null;
        }

        if (gltfMaterial.extensions.KHR_materials_unlit !== undefined) {
            material.unlit = true;
        }

        let khrClearcoat = gltfMaterial.extensions.KHR_materials_clearcoat;
        if (khrClearcoat !== undefined) {
            material.clearcoat = khrClearcoat.clearcoatFactor ?? 0.0;
            if (khrClearcoat.clearcoatTexture !== undefined) {
                material.clearcoatMap = imporTextureFn (khrClearcoat.clearcoatTexture);
            }
            material.clearcoatRoughness = khrClearcoat.clearcoatRoughnessFactor ?? 0.0;
            if (khrClearcoat.clearcoatRoughnessTexture !== undefined) {
                material.clearcoatRoughnessMap = imporTextureFn (khrClearcoat.clearcoatRoughnessTexture);
            }
            if (khrClearcoat.clearcoatNormalTexture !== undefined) {
                material.clearcoatNormalMap = imporTextureFn (khrClearcoat.clearcoatNormalTexture);
                material.clearcoatNormalScale = khrClearcoat.clearcoatNormalTexture.scale ?? 1.0;
            }
        }

        let khrTransmission = gltfMaterial.extensions.KHR_materials_transmission;
        if (khrTransmission !== undefined) {
            material.transmission = khrTransmission.transmissionFactor ?? 0.0;
            if (khrTransmission.transmissionTexture !== undefined) {
                material.transmissionMap = imporTextureFn (khrTransmission.transmissionTexture);
            }
        }

        let khrIor = gltfMaterial.extensions.KHR_materials_ior;
        if (khrIor !== undefined && khrIor.ior !== undefined) {
            material.ior = khrIor.ior;
        }

        let khrSpecularGlossiness = gltfMaterial.extensions.KHR_materials_pbrSpecularGlossiness;
        if (khrSpecularGlossiness !== undefined) {
            let diffuseFactor = khrSpecularGlossiness.diffuseFactor ?? [1.0, 1.0, 1.0, 1.0];
            let specularFactor = khrSpecularGlossiness.specularFactor ?? [1.0, 1.0, 1.0];
            let glossinessFactor = khrSpecularGlossiness.glossinessFactor ?? 1.0;
            let diffuseMap = imporTextureFn (khrSpecularGlossiness.diffuseTexture);
            let specGlossMap = imporTextureFn (khrSpecularGlossiness.specularGlossinessTexture);

            let converted = ConvertSpecGlossFactorsToMetalRough (diffuseFactor, specularFactor, glossinessFactor);
            material.opacity = diffuseFactor.length > 3 ? diffuseFactor[3] : 1.0;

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

    ProcessPrimitive (importer, gltf, primitive, mesh)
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
        let compressedReader = importer.GetReaderFromBufferView (compressedBufferView);
        let compressedArrayBuffer = compressedReader.ReadArrayBuffer (compressedBufferView.byteLength);
        decoderBuffer.Init (new Int8Array (compressedArrayBuffer), compressedArrayBuffer.byteLength);
        let geometryType = decoder.GetEncodedGeometryType (decoderBuffer);
        if (geometryType !== this.draco.TRIANGULAR_MESH) {
            return true;
        }

        let dracoMesh = new this.draco.Mesh ();
        let decodingStatus = decoder.DecodeBufferToMesh (decoderBuffer, dracoMesh);
        if (!decodingStatus.ok ()) {
            return true;
        }

        let hasVertices = (extensionParams.attributes.POSITION !== undefined);
        let hasVertexColors = (extensionParams.attributes.COLOR_0 !== undefined);
        let hasNormals = (extensionParams.attributes.NORMAL !== undefined);
        let hasTangents = (extensionParams.attributes.TANGENT !== undefined);
        let hasUVs = (extensionParams.attributes.TEXCOORD_0 !== undefined);
        let hasUV1s = (extensionParams.attributes.TEXCOORD_1 !== undefined);

        if (!hasVertices) {
            return true;
        }

        let vertexOffset = mesh.VertexCount ();
        let vertexColorOffset = mesh.VertexColorCount ();
        let normalOffset = mesh.NormalCount ();
        let tangentOffset = mesh.TangentCount ();
        let uvOffset = mesh.TextureUVCount ();
        let uv1Offset = mesh.TextureUV1Count ();

        EnumerateComponents (this.draco, decoder, dracoMesh, extensionParams.attributes.POSITION, (vertex) => {
            mesh.AddVertex (vertex);
        });

        if (hasVertexColors) {
            let colorAttribute = decoder.GetAttributeByUniqueId (dracoMesh, extensionParams.attributes.COLOR_0);
            let isNormalizedInt = colorAttribute.normalized ();
            let dracoDataType = colorAttribute.data_type ();
            let scale = 1.0;
            if (isNormalizedInt) {
                if (dracoDataType === draco.DT_UINT8) {
                    scale = 1.0 / 255.0;
                } else if (dracoDataType === draco.DT_UINT16) {
                    scale = 1.0 / 65535.0;
                }
            }
            EnumerateComponents (this.draco, decoder, dracoMesh, extensionParams.attributes.COLOR_0, (vcol) => {
                mesh.AddVertexColor (GetGltfVertexColor ([vcol.x * scale, vcol.y * scale, vcol.z * scale], GltfComponentType.FLOAT));
            });
            if (mesh.VertexColorCount () - vertexColorOffset !== (mesh.VertexCount () - vertexOffset)) {
                hasVertexColors = false;
            }
        }

        if (hasNormals) {
            EnumerateComponents (this.draco, decoder, dracoMesh, extensionParams.attributes.NORMAL, (normal) => {
                mesh.AddNormal (normal);
            });
        }

        if (hasTangents) {
            EnumerateComponents (this.draco, decoder, dracoMesh, extensionParams.attributes.TANGENT, (tangent) => {
                mesh.AddTangent (tangent);
            });
            if (mesh.TangentCount () - tangentOffset !== (mesh.VertexCount () - vertexOffset)) {
                hasTangents = false;
            }
        }

        if (hasUVs) {
            EnumerateComponents (this.draco, decoder, dracoMesh, extensionParams.attributes.TEXCOORD_0, (uv) => {
                mesh.AddTextureUV (uv);
            });
        }

        if (hasUV1s) {
            EnumerateComponents (this.draco, decoder, dracoMesh, extensionParams.attributes.TEXCOORD_1, (uv) => {
                mesh.AddTextureUV1 (uv);
            });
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
            importer.AddTriangle (primitive, mesh, v0, v1, v2, hasVertexColors, hasNormals, hasUVs, vertexOffset, vertexColorOffset, normalOffset, uvOffset, hasUV1s, uv1Offset, null, hasTangents, tangentOffset);
        }
        this.draco._free (indexDataPtr);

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
        this.imageIndexToTextureParams = null;
        this.importedMeshMap = null;
        this.gltfNodeIndexToModelNode = null;
        this.skinJointNodeIndices = null;
        this.animatedMorphNodeIndices = null;
        this.pendingSkinBindings = null;
    }

    ResetContent ()
    {
        this.bufferContents = [];
        this.imageIndexToTextureParams = new Map ();
        this.importedMeshMap = new Map ();
        this.gltfNodeIndexToModelNode = new Map ();
        this.skinJointNodeIndices = new Set ();
        this.animatedMorphNodeIndices = new Set ();
        this.pendingSkinBindings = [];
    }

    ImportContent (fileContent, onFinish)
    {
        if (this.extension === 'gltf') {
            this.ProcessGltf (fileContent, onFinish);
        } else if (this.extension === 'glb') {
            this.ProcessBinaryGltf (fileContent, onFinish);
        }
    }

    ProcessGltf (fileContent, onFinish)
    {
        let textContent = ArrayBufferToUtf8String (fileContent);
        let gltf = JSON.parse (textContent);
        if (gltf.asset.version !== '2.0') {
            this.SetError (Loc ('Invalid glTF version.'));
            onFinish ();
            return;
        }

        for (let i = 0; i < gltf.buffers.length; i++) {
            let buffer = null;
            let gltfBuffer = gltf.buffers[i];
            let base64Buffer = Base64DataURIToArrayBuffer (gltfBuffer.uri);
            if (base64Buffer !== null) {
                buffer = base64Buffer.buffer;
            } else {
                let fileBuffer = this.callbacks.getFileBuffer (gltfBuffer.uri);
                if (fileBuffer !== null) {
                    buffer = fileBuffer;
                }
            }
            if (buffer === null) {
                this.SetError (Loc ('One of the requested buffers is missing.'));
                onFinish ();
                return;
            }
            this.bufferContents.push (buffer);
        }

        this.ProcessMainFile (gltf, onFinish);
    }

    ProcessBinaryGltf (fileContent, onFinish)
    {
        function ReadChunk (reader)
        {
            let length = reader.ReadUnsignedInteger32 ();
            let type = reader.ReadUnsignedInteger32 ();
            let buffer = reader.ReadArrayBuffer (length);
            return {
                type : type,
                buffer : buffer
            };
        }

        let reader = new BinaryReader (fileContent, true);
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
        if (length !== reader.GetByteLength ()) {
            this.SetError (Loc ('Invalid glTF file.'));
            onFinish ();
            return;
        }

        let gltfTextContent = null;
        while (!reader.End ()) {
            let chunk = ReadChunk (reader);
            if (chunk.type === GltfConstants.JSON_CHUNK_TYPE) {
                gltfTextContent = ArrayBufferToUtf8String (chunk.buffer);
            } else if (chunk.type === GltfConstants.BINARY_CHUNK_TYPE) {
                this.bufferContents.push (chunk.buffer);
            }
        }

        if (gltfTextContent !== null) {
            let gltf = JSON.parse (gltfTextContent);
            this.ProcessMainFile (gltf, onFinish);
        }
    }

    ProcessMainFile (gltf, onFinish)
    {
        let unsupportedExtensions = this.gltfExtensions.GetUnsupportedExtensions (gltf.extensionsRequired);
        if (unsupportedExtensions.length > 0) {
            this.SetError (FLoc ('Unsupported extension: {0}.', unsupportedExtensions.join (', ')));
            onFinish ();
            return;
        }

        this.gltfExtensions.LoadLibraries (gltf.extensionsRequired, {
            onSuccess : () => {
                this.ImportModel (gltf);
                onFinish ();
            },
            onError : (message) => {
                this.SetError (message);
                onFinish ();
            }
        });
    }

    ImportModel (gltf)
    {
        let materials = gltf.materials;
        if (materials !== undefined) {
            for (let material of materials) {
                this.ImportMaterial (gltf, material);
            }
        }

        this.ImportProperties (this.model, gltf.asset, Loc ('Asset properties'));
        if (gltf.scenes !== undefined && gltf.scenes.length > 0) {
            this.ImportScene (gltf);
            this.ImportAnimations (gltf);
        } else if (gltf.meshes !== undefined) {
            for (let i = 0; i < gltf.meshes.length; i++) {
                this.GetOrImportMesh (gltf, i);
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
        if (gltfMaterial.pbrMetallicRoughness !== undefined) {
            let baseColor = gltfMaterial.pbrMetallicRoughness.baseColorFactor;
            if (baseColor !== undefined) {
                material.color = GetGltfColor (baseColor);
                material.opacity = baseColor[3];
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

        let alphaMode = gltfMaterial.alphaMode;
        if (alphaMode !== undefined) {
            if (alphaMode === 'BLEND') {
                material.transparent = true;
            } else if (alphaMode === 'MASK') {
                // glTF 2.0 §3.9.4: MASK 材质通过 alphaCutoff 的片元必须以完全不透明输出，不得启用 alpha 混合
                material.transparent = false;
                material.alphaTest = gltfMaterial.alphaCutoff ?? 0.5;
            }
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

        let texture = new TextureMap ();
        let gltfTexture = gltf.textures[gltfTextureRef.index];
        let gltfImageIndex = gltfTexture.source;
        let gltfImage = gltf.images[gltfImageIndex];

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
                    textureParams.name = 'Embedded_' + textureIndexString + '.' + GetFileExtensionFromMimeType (base64Buffer.mimeType);
                    textureParams.mimeType = base64Buffer.mimeType;
                    textureParams.buffer = base64Buffer.buffer;
                } else {
                    let textureBuffer = this.callbacks.getFileBuffer (gltfImage.uri);
                    textureParams.name = gltfImage.uri;
                    textureParams.buffer = textureBuffer;
                }
            } else if (gltfImage.bufferView !== undefined) {
                let bufferView = gltf.bufferViews[gltfImage.bufferView];
                let reader = this.GetReaderFromBufferView (bufferView);
                if (reader !== null) {
                    let buffer = reader.ReadArrayBuffer (bufferView.byteLength);
                    textureParams.name = 'Binary_' + textureIndexString + '.' + GetFileExtensionFromMimeType (gltfImage.mimeType);
                    textureParams.mimeType = gltfImage.mimeType;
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
            let hasAnyNormalDeltas = dynamicMorphChunks.some ((c) => c.hasNormalDeltas);
            let packedTargets = [];
            for (let tIdx = 0; tIdx < morphTargetCount; tIdx++) {
                let posArr = new Float32Array (totalVerts * 3);
                let normArr = (hasAnyNormalDeltas && totalNormals > 0) ? new Float32Array (totalNormals * 3) : null;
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
                }
                packedTargets.push ({
                    positions : posArr,
                    normals : normArr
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
        return meshIndex;
    }

    ImportPrimitive (gltf, primitive, mesh, morphWeights = null, dynamicMorphChunks = null, skinChunks = null)
    {
        function HasAttribute (gltf, primitive, attributeName)
        {
            let accessorIndex = primitive.attributes[attributeName];
            if (accessorIndex === undefined) {
                return false;
            }
            let accessor = gltf.accessors[accessorIndex];
            if (accessor === undefined || accessor.count === 0) {
                return false;
            }
            return true;
        }

        if (this.gltfExtensions.ProcessPrimitive (this, gltf, primitive, mesh)) {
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
        let hasIndices = (primitive.indices !== undefined);

        let mode = GltfRenderMode.TRIANGLES;
        if (primitive.mode !== undefined) {
            mode = primitive.mode;
        }
        if (mode !== GltfRenderMode.TRIANGLES && mode !== GltfRenderMode.TRIANGLE_STRIP && mode !== GltfRenderMode.TRIANGLE_FAN) {
            return;
        }

        let vertexOffset = mesh.VertexCount ();
        let vertexColorOffset = mesh.VertexColorCount ();
        let normalOffset = mesh.NormalCount ();
        let tangentOffset = mesh.TangentCount ();
        let uvOffset = mesh.TextureUVCount ();
        let uv1Offset = mesh.TextureUV1Count ();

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
            reader.SetNormalized (false);
            let compType = reader.componentType;
            reader.EnumerateData ((data) => {
                let color = GetGltfVertexColor ([data.x, data.y, data.z], compType);
                mesh.AddVertexColor (color);
            });
            if (mesh.VertexColorCount () - vertexColorOffset !== vertexCount) {
                hasVertexColors = false;
            }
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
            for (let tIdx = 0; tIdx < primitive.targets.length; tIdx++) {
                let target = primitive.targets[tIdx];
                let posArr = null;
                let normArr = null;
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
                targets.push ({ positions : posArr, normals : normArr });
            }
            dynamicMorphChunks.push ({
                vertexOffset : vertexOffset,
                normalOffset : normalOffset,
                hasNormals : hasNormals,
                hasNormalDeltas : hasNormalDeltas,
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
            let primitiveVertexCount = mesh.VertexCount () - vertexOffset;
            for (let i = 0; i < primitiveVertexCount; i++) {
                vertexIndices.push (i);
            }
        }

        let curveGroup = (morphedPositionsWithoutTargetNormals && hadSmoothNormals) ? 1 : null;

        if (mode === GltfRenderMode.TRIANGLES) {
            for (let i = 0; i < vertexIndices.length; i += 3) {
                let v0 = vertexIndices[i];
                let v1 = vertexIndices[i + 1];
                let v2 = vertexIndices[i + 2];
                this.AddTriangle (primitive, mesh, v0, v1, v2, hasVertexColors, hasNormals, hasUVs, vertexOffset, vertexColorOffset, normalOffset, uvOffset, hasUV1s, uv1Offset, curveGroup, hasTangents, tangentOffset);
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
                this.AddTriangle (primitive, mesh, v0, v1, v2, hasVertexColors, hasNormals, hasUVs, vertexOffset, vertexColorOffset, normalOffset, uvOffset, hasUV1s, uv1Offset, curveGroup, hasTangents, tangentOffset);
            }
        } else if (mode === GltfRenderMode.TRIANGLE_FAN) {
            for (let i = 1; i < vertexIndices.length - 1; i++) {
                let v0 = vertexIndices[0];
                let v1 = vertexIndices[i];
                let v2 = vertexIndices[i + 1];
                this.AddTriangle (primitive, mesh, v0, v1, v2, hasVertexColors, hasNormals, hasUVs, vertexOffset, vertexColorOffset, normalOffset, uvOffset, hasUV1s, uv1Offset, curveGroup, hasTangents, tangentOffset);
            }
        }
    }

    AddTriangle (primitive, mesh, v0, v1, v2, hasVertexColors, hasNormals, hasUVs, vertexOffset, vertexColorOffset, normalOffset, uvOffset, hasUV1s = false, uv1Offset = 0, curveGroup = null, hasTangents = false, tangentOffset = 0)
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
        if (primitive.material !== undefined) {
            triangle.mat = primitive.material;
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

        let set0 = readSet ('JOINTS_0', 'WEIGHTS_0');
        if (set0 === null) {
            return null;
        }
        let set1 = readSet ('JOINTS_1', 'WEIGHTS_1');
        let indices = new Uint16Array (vertexCount * 4);
        let weights = new Float32Array (vertexCount * 4);

        for (let i = 0; i < vertexCount; i++) {
            let base = i * 4;
            let j0 = set0.joints[i];
            let w0 = set0.weights[i];
            if (set1 === null) {
                let sum = w0[0] + w0[1] + w0[2] + w0[3];
                let inv = sum > 1e-9 ? (1.0 / sum) : 0.0;
                for (let k = 0; k < 4; k++) {
                    indices[base + k] = j0[k];
                    weights[base + k] = w0[k] * inv;
                }
            } else {
                let j1 = set1.joints[i];
                let w1 = set1.weights[i];
                let pairs = [
                    [j0[0], w0[0]], [j0[1], w0[1]], [j0[2], w0[2]], [j0[3], w0[3]],
                    [j1[0], w1[0]], [j1[1], w1[1]], [j1[2], w1[2]], [j1[3], w1[3]]
                ];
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
                    if (ch?.target?.path === 'weights' && ch.target.node !== undefined) {
                        this.animatedMorphNodeIndices.add (ch.target.node);
                    }
                }
            }
        }

        let rootNode = this.model.GetRootNode ();
        for (let nodeIndex of scene.nodes) {
            let gltfNode = gltf.nodes[nodeIndex];
            this.ImportNode (gltf, gltfNode, rootNode, nodeIndex);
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
                if (!channel || !channel.target || channel.target.node === undefined || channel.sampler === undefined) {
                    continue;
                }
                let path = channel.target.path;
                if (path !== 'translation' && path !== 'rotation' && path !== 'scale' && path !== 'weights') {
                    continue;
                }
                let targetNode = this.gltfNodeIndexToModelNode.get (channel.target.node);
                if (targetNode === undefined) {
                    continue;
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
                // glTF 2.0 规范：整数类型的动画输出采样值按 normalized 解码
                if (outputAccessor.componentType !== GltfComponentType.FLOAT) {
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
                        // CUBICSPLINE 的切线分量（索引 mod 3 !== 1）不可归一化，仅单位化关键帧四元数值本身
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

    ImportNode (gltf, gltfNode, parentNode, gltfNodeIndex = null)
    {
        let isJoint = (gltfNodeIndex !== null && gltfNodeIndex !== undefined && this.skinJointNodeIndices.has (gltfNodeIndex));
        if (gltfNode.children === undefined && gltfNode.mesh === undefined && !isJoint) {
            return;
        }

        let node = new Node ();
        if (gltfNode.name !== undefined) {
            node.SetName (gltfNode.name);
        }
        if (isJoint) {
            node.SetIsJoint (true);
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
                let childGltfNode = gltf.nodes[childIndex];
                this.ImportNode (gltf, childGltfNode, node, childIndex);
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
            let mesh = this.model.GetMesh (targetMeshIndex);
            this.ImportProperties (mesh, gltfNode.extras, Loc ('Node properties'));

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
                    instNode.AddMeshIndex (targetMeshIndex);
                    node.AddChildNode (instNode);
                }
            } else {
                node.AddMeshIndex (targetMeshIndex);
            }
        }
    }

    GetReaderFromBufferView (bufferView)
    {
        let bufferIndex = bufferView.buffer || 0;
        let buffer = this.bufferContents[bufferIndex];
        if (buffer === undefined || buffer === null) {
            return null;
        }

        let reader = new GltfBufferReader (buffer);
        reader.SkipBytes (bufferView.byteOffset || 0);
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
            reader = this.GetReaderFromBufferView (bufferView);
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
            let indexReader = this.GetReaderFromSparseAccessor (gltf, accessor.sparse.indices, accessor.sparse.indices.componentType, 'SCALAR', accessor.sparse.count);
            let valueReader = this.GetReaderFromSparseAccessor (gltf, accessor.sparse.values, accessor.componentType, accessor.type, accessor.sparse.count);
            if (indexReader !== null && valueReader !== null) {
                reader.SetSparseReader (indexReader, valueReader);
            }
        }
        return reader;
    }

    GetReaderFromSparseAccessor (gltf, sparseAccessor, componentType, type, count)
    {
        if (sparseAccessor.bufferView === undefined) {
            return null;
        }

        let bufferView = gltf.bufferViews[sparseAccessor.bufferView];
        let reader = this.GetReaderFromBufferView (bufferView);
        if (reader === null) {
            return null;
        }

        reader.SetComponentType (componentType);
        reader.SetDataType (type);
        reader.SetDataCount (count);
        reader.SkipBytes (sparseAccessor.byteOffset || 0);
        return reader;
    }
}
