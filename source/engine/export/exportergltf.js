//////////////////////////////////////////////////////////////////////////
//Desc:  将模型和材质输出为 glTF 或 GLB，保持属性缓冲区与访问器对应。

import { IsEqual } from '../geometry/geometry.js';
import { BinaryWriter } from '../io/binarywriter.js';
import { Utf8StringToArrayBuffer } from '../io/bufferutils.js';
import { FileFormat, GetFileExtension } from '../io/fileutils.js';
import { MeshInstanceId } from '../model/meshinstance.js';
import { RGBColor, RGBColorIsEqual, SRGBToLinear } from '../model/color.js';
import { MaterialType, TextureMap } from '../model/material.js';
import { ConvertMeshToMeshBuffer } from '../model/meshbuffer.js';
import { AddTextureFile, ExportedFile, ExporterBase } from './exporterbase.js';

const GltfComponentType =
{
    UNSIGNED_INT : 5125,
    FLOAT : 5126
};

const GltfBufferType =
{
    ARRAY_BUFFER : 34962,
    ELEMENT_ARRAY_BUFFER : 34963
};

const WHITE_RGB = new RGBColor (255, 255, 255);
const BLACK_RGB = new RGBColor (0, 0, 0);

function NormalizeImageMimeType (mimeType, extension)
{
    if (typeof mimeType === 'string' && mimeType.length > 0) {
        if (mimeType === 'image/jpg') {
            return 'image/jpeg';
        }
        return mimeType;
    }
    let ext = (extension || '').toLowerCase ();
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'ktx2') return 'image/ktx2';
    return 'image/png';
}

function AddExtensionUsed (mainJson, extensionName)
{
    if (mainJson.extensionsUsed === undefined) {
        mainJson.extensionsUsed = [];
    }
    if (mainJson.extensionsUsed.indexOf (extensionName) === -1) {
        mainJson.extensionsUsed.push (extensionName);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将点和线的顶点色写入 glTF 数组，透明度不参与颜色空间转换。
//Params: [IN] mesh 原始网格
//        [IN] index 颜色索引，null 表示使用白色
//        [IN/OUT] colors 目标颜色数组
function AppendVertexColor (mesh, index, colors)
{
    const color = index === null ? WHITE_RGB : mesh.GetVertexColor (index);
    colors.push (SRGBToLinear (color.r / 255.0), SRGBToLinear (color.g / 255.0), SRGBToLinear (color.b / 255.0));
    if (mesh.HasVertexColorAlpha ()) {
        colors.push (index === null ? 1.0 : mesh.GetVertexColorAlpha (index));
    }
}

export class ExporterGltf extends ExporterBase
{
    constructor ()
    {
        super ();
        this.components = {
            index : {
                type : GltfComponentType.UNSIGNED_INT,
                size : 4
            },
            number : {
                type : GltfComponentType.FLOAT,
                size : 4
            }
        };
    }

    CanExport (format, extension)
    {
        return (format === FileFormat.Text && extension === 'gltf') || (format === FileFormat.Binary && extension === 'glb');
    }

    ExportContent (exporterModel, format, files, onFinish)
    {
        if (format === FileFormat.Text) {
            this.ExportAsciiContent (exporterModel, files);
        } else if (format === FileFormat.Binary) {
            this.ExportBinaryContent (exporterModel, files);
        }
        onFinish ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  导出 glTF 主文档及互不覆盖的伴随资源。
    //Params: [IN] exporterModel 待导出模型
    //        [IN/OUT] files 输出文件列表
    ExportAsciiContent (exporterModel, files)
    {
        let gltfFile = new ExportedFile ('model.gltf');
        let binFile = new ExportedFile ('model.bin');
        files.push (gltfFile);
        files.push (binFile);

        let meshDataArr = this.GetMeshData (exporterModel);
        let mainBuffer = this.GetMainBuffer (meshDataArr);
        let mainJson = this.GetMainJson (exporterModel, meshDataArr);
        if (mainBuffer.byteLength > 0) {
            mainJson.buffers.push ({
                uri : binFile.GetName (),
                byteLength : mainBuffer.byteLength
            });
        }

        let fileNameToImageIndex = new Map ();
        let samplerKeyToIndex = new Map ();
        this.ExportMaterials (exporterModel, mainJson, (texture) => {
            const fileName = AddTextureFile (texture, files);
            let imageIndex;
            if (fileNameToImageIndex.has (fileName)) {
                imageIndex = fileNameToImageIndex.get (fileName);
            } else {
                imageIndex = mainJson.images.length;
                fileNameToImageIndex.set (fileName, imageIndex);
                mainJson.images.push ({
                    uri : encodeURIComponent (fileName)
                });
            }
            return this.CreateTextureEntry (mainJson, texture, imageIndex, samplerKeyToIndex);
        });

        gltfFile.SetTextContent (JSON.stringify (mainJson, null, 4));
        binFile.SetBufferContent (mainBuffer);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将场景及贴图写入 GLB，按图片缓冲区识别共享资源。
    //Params: [IN] exporterModel 待导出模型
    //        [IN/OUT] files 输出文件列表
    ExportBinaryContent (exporterModel, files)
    {
        function AlignToBoundary (size)
        {
            let remainder = size % 4;
            if (remainder === 0) {
                return size;
            }
            return size + (4 - remainder);
        }

        function WriteCharacters (writer, char, count)
        {
            for (let i = 0; i < count; i++) {
                writer.WriteUnsignedCharacter8 (char);
            }
        }

        let glbFile = new ExportedFile ('model.glb');
        files.push (glbFile);

        let meshDataArr = this.GetMeshData (exporterModel);
        let mainBuffer = this.GetMainBuffer (meshDataArr);
        let mainJson = this.GetMainJson (exporterModel, meshDataArr);

        let textureBuffers = [];
        let textureOffset = AlignToBoundary (mainBuffer.byteLength);
        let initialPadding = textureOffset - mainBuffer.byteLength;

        let bufferToImageIndex = new Map ();
        let samplerKeyToIndex = new Map ();
        this.ExportMaterials (exporterModel, mainJson, (texture) => {
            let extension = GetFileExtension (texture.name);
            let imageIndex;
            if (bufferToImageIndex.has (texture.buffer)) {
                imageIndex = bufferToImageIndex.get (texture.buffer);
            } else {
                let bufferViewIndex = mainJson.bufferViews.length;
                imageIndex = mainJson.images.length;
                bufferToImageIndex.set (texture.buffer, imageIndex);
                let textureBuffer = texture.buffer;
                let alignedLen = AlignToBoundary (textureBuffer.byteLength);
                textureBuffers.push ({
                    buffer : textureBuffer,
                    padding : alignedLen - textureBuffer.byteLength
                });
                mainJson.bufferViews.push ({
                    buffer : 0,
                    byteOffset : textureOffset,
                    byteLength : textureBuffer.byteLength
                });
                textureOffset += alignedLen;
                mainJson.images.push ({
                    bufferView : bufferViewIndex,
                    mimeType : NormalizeImageMimeType (texture.mimeType, extension)
                });
            }
            return this.CreateTextureEntry (mainJson, texture, imageIndex, samplerKeyToIndex);
        });

        let mainBinaryBufferAlignedLength = textureOffset;
        if (mainBinaryBufferAlignedLength > 0) {
            mainJson.buffers.push ({
                byteLength : mainBinaryBufferAlignedLength
            });
        }

        let mainJsonString = JSON.stringify (mainJson);
        let mainJsonBuffer = Utf8StringToArrayBuffer (mainJsonString);
        let mainJsonBufferLength = mainJsonBuffer.byteLength;
        let mainJsonBufferAlignedLength = AlignToBoundary (mainJsonBufferLength);

        let hasBinChunk = mainBinaryBufferAlignedLength > 0;
        let glbSize = 12 + 8 + mainJsonBufferAlignedLength + (hasBinChunk ? (8 + mainBinaryBufferAlignedLength) : 0);
        let glbWriter = new BinaryWriter (glbSize, true);

        glbWriter.WriteUnsignedInteger32 (0x46546C67);
        glbWriter.WriteUnsignedInteger32 (2);
        glbWriter.WriteUnsignedInteger32 (glbSize);

        glbWriter.WriteUnsignedInteger32 (mainJsonBufferAlignedLength);
        glbWriter.WriteUnsignedInteger32 (0x4E4F534A);
        glbWriter.WriteArrayBuffer (mainJsonBuffer);
        WriteCharacters (glbWriter, 32, mainJsonBufferAlignedLength - mainJsonBufferLength);

        if (hasBinChunk) {
            glbWriter.WriteUnsignedInteger32 (mainBinaryBufferAlignedLength);
            glbWriter.WriteUnsignedInteger32 (0x004E4942);
            if (mainBuffer.byteLength > 0) {
                glbWriter.WriteArrayBuffer (mainBuffer);
            }
            if (initialPadding > 0) {
                WriteCharacters (glbWriter, 0, initialPadding);
            }
            for (let item of textureBuffers) {
                glbWriter.WriteArrayBuffer (item.buffer);
                if (item.padding > 0) {
                    WriteCharacters (glbWriter, 0, item.padding);
                }
            }
        }

        glbFile.SetBufferContent (glbWriter.GetBuffer ());
    }

    CreateTextureEntry (mainJson, texture, imageIndex, samplerKeyToIndex)
    {
        let texObj = {
            source : imageIndex
        };

        let isWebp = NormalizeImageMimeType (texture.mimeType, GetFileExtension (texture.name)) === 'image/webp';
        if (isWebp) {
            AddExtensionUsed (mainJson, 'EXT_texture_webp');
            texObj.extensions = {
                EXT_texture_webp : { source : imageIndex }
            };
        }

        let hasCustomSampler = (
            texture.wrapS !== 10497 ||
            texture.wrapT !== 10497 ||
            texture.magFilter !== null ||
            texture.minFilter !== null
        );
        if (hasCustomSampler) {
            let sampler = {};
            if (texture.wrapS !== 10497) sampler.wrapS = texture.wrapS;
            if (texture.wrapT !== 10497) sampler.wrapT = texture.wrapT;
            if (texture.magFilter !== null) sampler.magFilter = texture.magFilter;
            if (texture.minFilter !== null) sampler.minFilter = texture.minFilter;
            let key = JSON.stringify (sampler);
            if (!samplerKeyToIndex.has (key)) {
                if (mainJson.samplers === undefined) {
                    mainJson.samplers = [];
                }
                samplerKeyToIndex.set (key, mainJson.samplers.length);
                mainJson.samplers.push (sampler);
            }
            texObj.sampler = samplerKeyToIndex.get (key);
        }

        let textureIndex = mainJson.textures.length;
        mainJson.textures.push (texObj);
        return textureIndex;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  整理三角形、线和点的属性，按材质确定纹理坐标方向。
    //Params: [IN] exporterModel 待导出模型
    //Result: 各网格的图元和缓冲区布局数据
    GetMeshData (exporterModel)
    {
        let meshDataArr = [];

        exporterModel.EnumerateMeshes ((mesh) => {
            let buffer = ConvertMeshToMeshBuffer (mesh);
            const colorSize = mesh.HasVertexColorAlpha () ? 4 : 3;
            for (const primitive of buffer?.primitives ?? []) {
                // glTF 导入的坐标已采用左上原点，只有需要翻转图片的通道才转换 V。
                const material = exporterModel.GetMaterial (primitive.material);
                const flipChannels = new Set ();
                for (const texture of Object.values (material)) {
                    if (texture instanceof TextureMap && texture.flipY && texture.IsValid ()) {
                        flipChannels.add (texture.texCoord);
                    }
                }
                for (const channel of flipChannels) {
                    const uvs = primitive.uvSets[channel] ?? [];
                    for (let i = 1; i < uvs.length; i += 2) {
                        uvs[i] = -uvs[i];
                    }
                }
            }

            let linePrimitives = [];
            if (mesh.LineCount () > 0) {
                let byMat = new Map ();
                for (let i = 0; i < mesh.LineCount (); i++) {
                    let line = mesh.GetLine (i);
                    let mat = line.mat;
                    if (!byMat.has (mat)) {
                        byMat.set (mat, { vertices : [], colors : [], hasColors : false, colorSize, material : mat });
                    }
                    let bucket = byMat.get (mat);
                    let lv = line.GetVertices ();
                    let lc = line.HasVertexColors () ? line.GetVertexColors () : null;
                    if (lc !== null) bucket.hasColors = true;
                    for (let j = 0; j < lv.length - 1; j++) {
                        let a = mesh.GetVertex (lv[j]);
                        let b = mesh.GetVertex (lv[j + 1]);
                        bucket.vertices.push (a.x, a.y, a.z, b.x, b.y, b.z);
                        if (mesh.VertexColorCount () > 0) {
                            AppendVertexColor (mesh, lc === null ? null : lc[j], bucket.colors);
                            AppendVertexColor (mesh, lc === null ? null : lc[j + 1], bucket.colors);
                        }
                    }
                }
                for (let b of byMat.values ()) {
                    if (b.vertices.length > 0) {
                        if (!b.hasColors) {
                            b.colors = [];
                        }
                        linePrimitives.push (b);
                    }
                }
            }

            let pointPrimitives = [];
            if (mesh.PointSetCount () > 0) {
                for (let i = 0; i < mesh.PointSetCount (); i++) {
                    let ps = mesh.GetPointSet (i);
                    if (!ps || ps.vertices.length === 0) continue;
                    let vertices = [];
                    let colors = [];
                    let hasColors = ps.colors !== null && ps.colors.length === ps.vertices.length;
                    for (let j = 0; j < ps.vertices.length; j++) {
                        let v = mesh.GetVertex (ps.vertices[j]);
                        vertices.push (v.x, v.y, v.z);
                        if (hasColors) {
                            AppendVertexColor (mesh, ps.colors[j], colors);
                        }
                    }
                    pointPrimitives.push ({ vertices, colors, colorSize, material : ps.mat });
                }
            }

            meshDataArr.push ({
                name : mesh.GetName (),
                buffer : buffer,
                offsets : [],
                sizes : [],
                linePrimitives : linePrimitives,
                lineOffsets : [],
                pointPrimitives : pointPrimitives,
                pointOffsets : []
            });
        });

        return meshDataArr;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按访问器顺序写入图元属性，颜色只在线性 RGB 与 sRGB 之间转换。
    //Params: [IN/OUT] meshDataArr 网格数据，写入各图元的字节偏移
    //Result: 合并后的二进制缓冲区
    GetMainBuffer (meshDataArr)
    {
        let mainBufferSize = 0;
        for (let meshData of meshDataArr) {
            if (meshData.buffer !== null) {
                mainBufferSize += meshData.buffer.GetByteLength (this.components.index.size, this.components.number.size);
            }
            for (let lp of meshData.linePrimitives) {
                mainBufferSize += (lp.vertices.length + lp.colors.length) * this.components.number.size;
            }
            for (let pp of meshData.pointPrimitives) {
                mainBufferSize += (pp.vertices.length + pp.colors.length) * this.components.number.size;
            }
        }

        let writer = new BinaryWriter (mainBufferSize, true);
        for (let meshData of meshDataArr) {
            if (meshData.buffer !== null) {
                for (let primitiveIndex = 0; primitiveIndex < meshData.buffer.PrimitiveCount (); primitiveIndex++) {
                    let primitive = meshData.buffer.GetPrimitive (primitiveIndex);
                    let offset = writer.GetPosition ();
                    for (let i = 0; i < primitive.indices.length; i++) {
                        writer.WriteUnsignedInteger32 (primitive.indices[i]);
                    }
                    for (let i = 0; i < primitive.vertices.length; i++) {
                        writer.WriteFloat32 (primitive.vertices[i]);
                    }
                    for (let i = 0; i < primitive.colors.length; i++) {
                        const value = primitive.colors[i];
                        writer.WriteFloat32 (i % primitive.colorSize === 3 ? value : SRGBToLinear (value));
                    }
                    for (let i = 0; i < primitive.normals.length; i++) {
                        writer.WriteFloat32 (primitive.normals[i]);
                    }
                    for (const uvs of primitive.uvSets) {
                        for (const value of uvs) {
                            writer.WriteFloat32 (value);
                        }
                    }
                    meshData.offsets.push (offset);
                    meshData.sizes.push (writer.GetPosition () - offset);
                }
            }
            for (let lp of meshData.linePrimitives) {
                let offset = writer.GetPosition ();
                for (let i = 0; i < lp.vertices.length; i++) {
                    writer.WriteFloat32 (lp.vertices[i]);
                }
                for (let i = 0; i < lp.colors.length; i++) {
                    writer.WriteFloat32 (lp.colors[i]);
                }
                meshData.lineOffsets.push (offset);
            }
            for (let pp of meshData.pointPrimitives) {
                let offset = writer.GetPosition ();
                for (let i = 0; i < pp.vertices.length; i++) {
                    writer.WriteFloat32 (pp.vertices[i]);
                }
                for (let i = 0; i < pp.colors.length; i++) {
                    writer.WriteFloat32 (pp.colors[i]);
                }
                meshData.pointOffsets.push (offset);
            }
        }

        return writer.GetBuffer ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  生成场景和与二进制属性一致的 glTF 访问器。
    //Params: [IN] exporterModel 待导出模型
    //        [IN] meshDataArr 已确定偏移的网格数据
    //Result: glTF 主文档对象
    GetMainJson (exporterModel, meshDataArr)
    {
        class BufferViewCreator
        {
            constructor (mainJson, byteOffset)
            {
                this.mainJson = mainJson;
                this.byteOffset = byteOffset;
            }

            AddBufferView (byteLength, target)
            {
                let bufferView = {
                    buffer : 0,
                    byteOffset : this.byteOffset,
                    byteLength : byteLength,
                    target : target
                };
                this.mainJson.bufferViews.push (bufferView);
                this.byteOffset += byteLength;
                return this.mainJson.bufferViews.length - 1;
            }
        }

        function ComputeVec3Bounds (arr)
        {
            let min = [Infinity, Infinity, Infinity];
            let max = [-Infinity, -Infinity, -Infinity];
            for (let i = 0; i < arr.length; i += 3) {
                for (let j = 0; j < 3; j++) {
                    if (arr[i + j] < min[j]) min[j] = arr[i + j];
                    if (arr[i + j] > max[j]) max[j] = arr[i + j];
                }
            }
            return { min, max };
        }

        function NodeHasExportableContent (model, node)
        {
            if (node.GetLightIndex () !== null || node.GetCameraIndex () !== null) {
                return true;
            }
            for (let meshIndex of node.GetMeshIndices ()) {
                let meshInstanceId = new MeshInstanceId (node.GetId (), meshIndex);
                if (model.IsMeshInstanceVisible (meshInstanceId)) {
                    return true;
                }
            }
            for (let childNode of node.GetChildNodes ()) {
                if (NodeHasExportableContent (model, childNode)) {
                    return true;
                }
            }
            return false;
        }

        function AttachNodeExtras (mainJson, nodeJson, node)
        {
            if (!node.IsVisible ()) {
                AddExtensionUsed (mainJson, 'KHR_node_visibility');
                nodeJson.extensions = nodeJson.extensions || {};
                nodeJson.extensions.KHR_node_visibility = { visible : false };
            }
            if (node.GetLightIndex () !== null) {
                AddExtensionUsed (mainJson, 'KHR_lights_punctual');
                nodeJson.extensions = nodeJson.extensions || {};
                nodeJson.extensions.KHR_lights_punctual = { light : node.GetLightIndex () };
            }
            if (node.GetCameraIndex () !== null) {
                nodeJson.camera = node.GetCameraIndex ();
            }
        }

        function AddNode (mainJson, model, jsonParent, jsonNodes, node)
        {
            if (node.IsMeshNode () && node.GetLightIndex () === null && node.GetCameraIndex () === null) {
                for (let meshIndex of node.GetMeshIndices ()) {
                    AddMeshNode (mainJson, model, jsonParent, jsonNodes, node, meshIndex, true);
                }
            } else if (NodeHasExportableContent (model, node)) {
                let nodeJson = {};

                let nodeName = node.GetName ();
                if (nodeName.length > 0) {
                    nodeJson.name = nodeName;
                }

                let transformation = node.GetTransformation ();
                if (!transformation.IsIdentity ()) {
                    nodeJson.matrix = node.GetTransformation ().GetMatrix ().Get ();
                }
                AttachNodeExtras (mainJson, nodeJson, node);

                jsonNodes.push (nodeJson);
                jsonParent.push (jsonNodes.length - 1);

                let children = [];
                AddChildNodes (mainJson, model, children, jsonNodes, node);
                if (children.length > 0) {
                    nodeJson.children = children;
                }
            }
        }

        function AddMeshNode (mainJson, model, jsonParent, jsonNodes, node, meshIndex, isStandaloneNode)
        {
            let meshInstanceId = new MeshInstanceId (node.GetId (), meshIndex);
            if (!model.IsMeshInstanceVisible (meshInstanceId)) {
                return;
            }

            let nodeJson = {
                mesh : model.MapMeshIndex (meshIndex)
            };
            if (isStandaloneNode) {
                let nodeName = node.GetName ();
                if (nodeName.length > 0) {
                    nodeJson.name = nodeName;
                }
                let transformation = node.GetTransformation ();
                if (!transformation.IsIdentity ()) {
                    nodeJson.matrix = node.GetTransformation ().GetMatrix ().Get ();
                }
                AttachNodeExtras (mainJson, nodeJson, node);
            }

            jsonNodes.push (nodeJson);
            jsonParent.push (jsonNodes.length - 1);
        }

        function AddChildNodes (mainJson, model, jsonParent, jsonNodes, node)
        {
            for (let childNode of node.GetChildNodes ()) {
                AddNode (mainJson, model, jsonParent, jsonNodes, childNode);
            }
            for (let meshIndex of node.GetMeshIndices ()) {
                AddMeshNode (mainJson, model, jsonParent, jsonNodes, node, meshIndex, false);
            }
        }

        let mainJson = {
            asset : {
                generator : 'https://3dviewer.net',
                version : '2.0'
            },
            scene : 0,
            scenes : [
                {
                    nodes : []
                }
            ],
            nodes : [],
            materials : [],
            meshes : [],
            buffers : [],
            bufferViews : [],
            accessors : []
        };

        let model = exporterModel.GetModel ();

        // Export KHR_lights_punctual if present
        let lights = model.GetLights ();
        if (Array.isArray (lights) && lights.length > 0) {
            AddExtensionUsed (mainJson, 'KHR_lights_punctual');
            mainJson.extensions = mainJson.extensions || {};
            mainJson.extensions.KHR_lights_punctual = {
                lights : lights.map ((l) => {
                    let obj = {
                        type : l.type,
                        color : l.color.slice (0, 3),
                        intensity : l.intensity
                    };
                    if (l.name) obj.name = l.name;
                    if (Number.isFinite (l.range)) obj.range = l.range;
                    if (l.type === 'spot' && l.spot) {
                        obj.spot = {
                            innerConeAngle : l.spot.innerConeAngle,
                            outerConeAngle : l.spot.outerConeAngle
                        };
                    }
                    return obj;
                })
            };
        }

        // Export cameras if present
        let cameras = model.GetCameras ();
        if (Array.isArray (cameras) && cameras.length > 0) {
            mainJson.cameras = cameras.map ((c) => {
                let obj = { type : c.type };
                if (c.name) obj.name = c.name;
                if (c.type === 'perspective' && c.perspective) {
                    obj.perspective = {
                        yfov : c.perspective.yfov,
                        znear : c.perspective.znear
                    };
                    if (c.perspective.aspectRatio !== null) obj.perspective.aspectRatio = c.perspective.aspectRatio;
                    if (Number.isFinite (c.perspective.zfar)) obj.perspective.zfar = c.perspective.zfar;
                } else if (c.type === 'orthographic' && c.orthographic) {
                    obj.orthographic = {
                        xmag : c.orthographic.xmag,
                        ymag : c.orthographic.ymag,
                        znear : c.orthographic.znear,
                        zfar : c.orthographic.zfar
                    };
                }
                return obj;
            });
        }

        let rootNode = model.GetRootNode ();
        AddChildNodes (mainJson, exporterModel, mainJson.scenes[0].nodes, mainJson.nodes, rootNode);

        for (let meshData of meshDataArr) {
            let jsonMesh = {
                name : this.GetExportedMeshName (meshData.name),
                primitives : []
            };

            if (meshData.buffer !== null) {
                let primitives = meshData.buffer.primitives;
                for (let primitiveIndex = 0; primitiveIndex < primitives.length; primitiveIndex++) {
                    let primitive = primitives[primitiveIndex];

                    let bufferViewCreator = new BufferViewCreator (mainJson, meshData.offsets[primitiveIndex]);
                    let indicesBufferView = bufferViewCreator.AddBufferView (primitive.indices.length * this.components.index.size, GltfBufferType.ELEMENT_ARRAY_BUFFER);
                    let verticesBufferView = bufferViewCreator.AddBufferView (primitive.vertices.length * this.components.number.size, GltfBufferType.ARRAY_BUFFER);
                    let colorsBufferView = null;
                    if (primitive.colors.length > 0) {
                        colorsBufferView = bufferViewCreator.AddBufferView (primitive.colors.length * this.components.number.size, GltfBufferType.ARRAY_BUFFER);
                    }
                    let normalsBufferView = bufferViewCreator.AddBufferView (primitive.normals.length * this.components.number.size, GltfBufferType.ARRAY_BUFFER);

                    let jsonPrimitive = {
                        attributes : {},
                        mode : 4,
                        material : primitive.material
                    };

                    let bounds = primitive.GetBounds ();

                    mainJson.accessors.push ({
                        bufferView : indicesBufferView,
                        byteOffset : 0,
                        componentType : this.components.index.type,
                        count : primitive.indices.length,
                        type : 'SCALAR'
                    });
                    jsonPrimitive.indices = mainJson.accessors.length - 1;

                    mainJson.accessors.push ({
                        bufferView : verticesBufferView,
                        byteOffset : 0,
                        componentType : this.components.number.type,
                        count : primitive.vertices.length / 3,
                        min : bounds.min,
                        max : bounds.max,
                        type : 'VEC3'
                    });
                    jsonPrimitive.attributes.POSITION = mainJson.accessors.length - 1;

                    if (colorsBufferView !== null) {
                        mainJson.accessors.push ({
                            bufferView : colorsBufferView,
                            byteOffset : 0,
                            componentType : this.components.number.type,
                            count : primitive.colors.length / primitive.colorSize,
                            type : primitive.colorSize === 4 ? 'VEC4' : 'VEC3'
                        });
                        jsonPrimitive.attributes.COLOR_0 = mainJson.accessors.length - 1;
                    }

                    mainJson.accessors.push ({
                        bufferView : normalsBufferView,
                        byteOffset : 0,
                        componentType : this.components.number.type,
                        count : primitive.normals.length / 3,
                        type : 'VEC3'
                    });
                    jsonPrimitive.attributes.NORMAL = mainJson.accessors.length - 1;

                    for (const [channel, uvs] of primitive.uvSets.entries ()) {
                        if (uvs.length === 0) {
                            continue;
                        }
                        mainJson.accessors.push ({
                            bufferView : bufferViewCreator.AddBufferView (uvs.length * this.components.number.size, GltfBufferType.ARRAY_BUFFER),
                            byteOffset : 0,
                            componentType : this.components.number.type,
                            count : uvs.length / 2,
                            type : 'VEC2'
                        });
                        jsonPrimitive.attributes[`TEXCOORD_${channel}`] = mainJson.accessors.length - 1;
                    }

                    jsonMesh.primitives.push (jsonPrimitive);
                }
            }

            // Export LINES (mode 1)
            for (let i = 0; i < meshData.linePrimitives.length; i++) {
                let lp = meshData.linePrimitives[i];
                let bvCreator = new BufferViewCreator (mainJson, meshData.lineOffsets[i]);
                let posBv = bvCreator.AddBufferView (lp.vertices.length * this.components.number.size, GltfBufferType.ARRAY_BUFFER);
                let bounds = ComputeVec3Bounds (lp.vertices);
                mainJson.accessors.push ({
                    bufferView : posBv,
                    byteOffset : 0,
                    componentType : this.components.number.type,
                    count : lp.vertices.length / 3,
                    min : bounds.min,
                    max : bounds.max,
                    type : 'VEC3'
                });
                let jsonPrim = {
                    attributes : { POSITION : mainJson.accessors.length - 1 },
                    mode : 1,
                    material : lp.material
                };
                if (lp.colors.length > 0) {
                    let colBv = bvCreator.AddBufferView (lp.colors.length * this.components.number.size, GltfBufferType.ARRAY_BUFFER);
                    mainJson.accessors.push ({
                        bufferView : colBv,
                        byteOffset : 0,
                        componentType : this.components.number.type,
                        count : lp.colors.length / lp.colorSize,
                        type : lp.colorSize === 4 ? 'VEC4' : 'VEC3'
                    });
                    jsonPrim.attributes.COLOR_0 = mainJson.accessors.length - 1;
                }
                jsonMesh.primitives.push (jsonPrim);
            }

            // Export POINTS (mode 0)
            for (let i = 0; i < meshData.pointPrimitives.length; i++) {
                let pp = meshData.pointPrimitives[i];
                let bvCreator = new BufferViewCreator (mainJson, meshData.pointOffsets[i]);
                let posBv = bvCreator.AddBufferView (pp.vertices.length * this.components.number.size, GltfBufferType.ARRAY_BUFFER);
                let bounds = ComputeVec3Bounds (pp.vertices);
                mainJson.accessors.push ({
                    bufferView : posBv,
                    byteOffset : 0,
                    componentType : this.components.number.type,
                    count : pp.vertices.length / 3,
                    min : bounds.min,
                    max : bounds.max,
                    type : 'VEC3'
                });
                let jsonPrim = {
                    attributes : { POSITION : mainJson.accessors.length - 1 },
                    mode : 0,
                    material : pp.material
                };
                if (pp.colors.length > 0) {
                    let colBv = bvCreator.AddBufferView (pp.colors.length * this.components.number.size, GltfBufferType.ARRAY_BUFFER);
                    mainJson.accessors.push ({
                        bufferView : colBv,
                        byteOffset : 0,
                        componentType : this.components.number.type,
                        count : pp.colors.length / pp.colorSize,
                        type : pp.colorSize === 4 ? 'VEC4' : 'VEC3'
                    });
                    jsonPrim.attributes.COLOR_0 = mainJson.accessors.length - 1;
                }
                jsonMesh.primitives.push (jsonPrim);
            }

            mainJson.meshes.push (jsonMesh);
        }

        return mainJson;
    }

    ExportMaterials (exporterModel, mainJson, addTexture)
    {
        function ExportMaterial (obj, mainJson, material, addTexture)
        {
            function ColorToRGBA (color, opacity)
            {
                return [
                    SRGBToLinear (color.r / 255.0),
                    SRGBToLinear (color.g / 255.0),
                    SRGBToLinear (color.b / 255.0),
                    opacity
                ];
            }

            function ColorToRGB (color)
            {
                return [
                    SRGBToLinear (color.r / 255.0),
                    SRGBToLinear (color.g / 255.0),
                    SRGBToLinear (color.b / 255.0)
                ];
            }

            function GetTextureParams (mainJson, texture, addTexture)
            {
                if (texture === null || texture === undefined || !texture.IsValid ()) {
                    return null;
                }

                if (mainJson.images === undefined) {
                    mainJson.images = [];
                }
                if (mainJson.textures === undefined) {
                    mainJson.textures = [];
                }

                let textureIndex = addTexture (texture);
                let textureParams = {
                    index : textureIndex
                };
                if (texture.texCoord && texture.texCoord > 0) {
                    textureParams.texCoord = texture.texCoord;
                }

                if (texture.HasTransformation ()) {
                    AddExtensionUsed (mainJson, 'KHR_texture_transform');
                    textureParams.extensions = {
                        KHR_texture_transform : {
                            offset : [texture.offset.x, texture.flipY === false ? texture.offset.y : -texture.offset.y],
                            scale : [texture.scale.x, texture.scale.y],
                            rotation : texture.flipY === false ? texture.rotation : -texture.rotation
                        }
                    };
                }

                return textureParams;
            }

            let jsonMaterial = {
                name : obj.GetExportedMaterialName (material.name),
                pbrMetallicRoughness : {
                    baseColorFactor : ColorToRGBA (material.color, material.opacity)
                },
                emissiveFactor : ColorToRGB (material.emissive),
                doubleSided : Boolean (material.doubleSided),
                alphaMode : 'OPAQUE'
            };

            if (material.transparent) {
                jsonMaterial.alphaMode = 'BLEND';
            } else if (material.alphaTest > 0.0) {
                jsonMaterial.alphaMode = 'MASK';
                jsonMaterial.alphaCutoff = material.alphaTest;
            }

            let baseColorTexture = GetTextureParams (mainJson, material.diffuseMap, addTexture);
            if (baseColorTexture !== null) {
                if (!material.multiplyDiffuseMap) {
                    jsonMaterial.pbrMetallicRoughness.baseColorFactor = ColorToRGBA (new RGBColor (255, 255, 255), material.opacity);
                }
                jsonMaterial.pbrMetallicRoughness.baseColorTexture = baseColorTexture;
            }

            let matExtensions = {};
            if (material.unlit) {
                AddExtensionUsed (mainJson, 'KHR_materials_unlit');
                matExtensions.KHR_materials_unlit = {};
            }
            if (material.emissiveIntensity !== undefined && !IsEqual (material.emissiveIntensity, 1.0)) {
                AddExtensionUsed (mainJson, 'KHR_materials_emissive_strength');
                matExtensions.KHR_materials_emissive_strength = {
                    emissiveStrength : material.emissiveIntensity
                };
            }

            if (material.type === MaterialType.Physical) {
                jsonMaterial.pbrMetallicRoughness.metallicFactor = material.metalness;
                jsonMaterial.pbrMetallicRoughness.roughnessFactor = material.roughness;
                let metallicTexture = GetTextureParams (mainJson, material.metalnessMap, addTexture);
                if (metallicTexture !== null) {
                    jsonMaterial.pbrMetallicRoughness.metallicRoughnessTexture = metallicTexture;
                }

                if (material.clearcoat > 0.0 || material.clearcoatMap !== null) {
                    AddExtensionUsed (mainJson, 'KHR_materials_clearcoat');
                    let ext = {
                        clearcoatFactor : material.clearcoat,
                        clearcoatRoughnessFactor : material.clearcoatRoughness
                    };
                    let ccTex = GetTextureParams (mainJson, material.clearcoatMap, addTexture);
                    if (ccTex) ext.clearcoatTexture = ccTex;
                    let ccrTex = GetTextureParams (mainJson, material.clearcoatRoughnessMap, addTexture);
                    if (ccrTex) ext.clearcoatRoughnessTexture = ccrTex;
                    let ccnTex = GetTextureParams (mainJson, material.clearcoatNormalMap, addTexture);
                    if (ccnTex) {
                        if (!IsEqual (material.clearcoatNormalScale, 1.0)) ccnTex.scale = material.clearcoatNormalScale;
                        ext.clearcoatNormalTexture = ccnTex;
                    }
                    matExtensions.KHR_materials_clearcoat = ext;
                }

                if (material.transmission > 0.0 || material.transmissionMap !== null) {
                    AddExtensionUsed (mainJson, 'KHR_materials_transmission');
                    let ext = { transmissionFactor : material.transmission };
                    let tTex = GetTextureParams (mainJson, material.transmissionMap, addTexture);
                    if (tTex) ext.transmissionTexture = tTex;
                    matExtensions.KHR_materials_transmission = ext;
                }

                if (!IsEqual (material.ior, 1.5)) {
                    AddExtensionUsed (mainJson, 'KHR_materials_ior');
                    matExtensions.KHR_materials_ior = { ior : material.ior };
                }

                if (material.thickness > 0.0 || material.thicknessMap !== null || Number.isFinite (material.attenuationDistance) || !RGBColorIsEqual (material.attenuationColor, WHITE_RGB)) {
                    AddExtensionUsed (mainJson, 'KHR_materials_volume');
                    let ext = { thicknessFactor : material.thickness };
                    let thTex = GetTextureParams (mainJson, material.thicknessMap, addTexture);
                    if (thTex) ext.thicknessTexture = thTex;
                    if (Number.isFinite (material.attenuationDistance)) ext.attenuationDistance = material.attenuationDistance;
                    if (!RGBColorIsEqual (material.attenuationColor, WHITE_RGB)) ext.attenuationColor = ColorToRGB (material.attenuationColor);
                    matExtensions.KHR_materials_volume = ext;
                }

                let hasHdrSpecColor = Array.isArray (material.specularColorFactor) && (
                    !IsEqual (material.specularColorFactor[0], 1.0) ||
                    !IsEqual (material.specularColorFactor[1], 1.0) ||
                    !IsEqual (material.specularColorFactor[2], 1.0)
                );
                if (!IsEqual (material.specularIntensity, 1.0) || material.specularIntensityMap !== null || !RGBColorIsEqual (material.specularColor, WHITE_RGB) || hasHdrSpecColor || material.specularColorMap !== null) {
                    AddExtensionUsed (mainJson, 'KHR_materials_specular');
                    let ext = { specularFactor : material.specularIntensity };
                    let sTex = GetTextureParams (mainJson, material.specularIntensityMap, addTexture);
                    if (sTex) ext.specularTexture = sTex;
                    if (hasHdrSpecColor) {
                        ext.specularColorFactor = material.specularColorFactor.slice (0, 3);
                    } else if (!RGBColorIsEqual (material.specularColor, WHITE_RGB)) {
                        ext.specularColorFactor = ColorToRGB (material.specularColor);
                    }
                    let scTex = GetTextureParams (mainJson, material.specularColorMap, addTexture);
                    if (scTex) ext.specularColorTexture = scTex;
                    matExtensions.KHR_materials_specular = ext;
                }

                if (material.sheen > 0.0 || material.sheenColorMap !== null || material.sheenRoughnessMap !== null) {
                    AddExtensionUsed (mainJson, 'KHR_materials_sheen');
                    let ext = {
                        sheenColorFactor : ColorToRGB (material.sheenColor),
                        sheenRoughnessFactor : material.sheenRoughness
                    };
                    let scTex = GetTextureParams (mainJson, material.sheenColorMap, addTexture);
                    if (scTex) ext.sheenColorTexture = scTex;
                    let srTex = GetTextureParams (mainJson, material.sheenRoughnessMap, addTexture);
                    if (srTex) ext.sheenRoughnessTexture = srTex;
                    matExtensions.KHR_materials_sheen = ext;
                }

                if (material.iridescence > 0.0 || material.iridescenceMap !== null || material.iridescenceThicknessMap !== null) {
                    AddExtensionUsed (mainJson, 'KHR_materials_iridescence');
                    let ext = {
                        iridescenceFactor : material.iridescence,
                        iridescenceIor : material.iridescenceIOR,
                        iridescenceThicknessMinimum : material.iridescenceThicknessMinimum,
                        iridescenceThicknessMaximum : material.iridescenceThicknessMaximum
                    };
                    let irTex = GetTextureParams (mainJson, material.iridescenceMap, addTexture);
                    if (irTex) ext.iridescenceTexture = irTex;
                    let itTex = GetTextureParams (mainJson, material.iridescenceThicknessMap, addTexture);
                    if (itTex) ext.iridescenceThicknessTexture = itTex;
                    matExtensions.KHR_materials_iridescence = ext;
                }

                if (material.anisotropy > 0.0 || material.anisotropyMap !== null) {
                    AddExtensionUsed (mainJson, 'KHR_materials_anisotropy');
                    let ext = {
                        anisotropyStrength : material.anisotropy,
                        anisotropyRotation : material.anisotropyRotation
                    };
                    let anTex = GetTextureParams (mainJson, material.anisotropyMap, addTexture);
                    if (anTex) ext.anisotropyTexture = anTex;
                    matExtensions.KHR_materials_anisotropy = ext;
                }

                if (material.dispersion > 0.0) {
                    AddExtensionUsed (mainJson, 'KHR_materials_dispersion');
                    matExtensions.KHR_materials_dispersion = { dispersion : material.dispersion };
                }

                if (material.diffuseTransmission > 0.0 || material.diffuseTransmissionMap !== null) {
                    AddExtensionUsed (mainJson, 'KHR_materials_diffuse_transmission');
                    let ext = {
                        diffuseTransmissionFactor : material.diffuseTransmission,
                        diffuseTransmissionColorFactor : ColorToRGB (material.diffuseTransmissionColor)
                    };
                    let dtTex = GetTextureParams (mainJson, material.diffuseTransmissionMap, addTexture);
                    if (dtTex) ext.diffuseTransmissionTexture = dtTex;
                    let dtcTex = GetTextureParams (mainJson, material.diffuseTransmissionColorMap, addTexture);
                    if (dtcTex) ext.diffuseTransmissionColorTexture = dtcTex;
                    matExtensions.KHR_materials_diffuse_transmission = ext;
                }
            }

            let normalTexture = GetTextureParams (mainJson, material.normalMap, addTexture);
            if (normalTexture !== null) {
                if (material.normalScale !== undefined && !IsEqual (material.normalScale, 1.0)) {
                    normalTexture.scale = material.normalScale;
                }
                jsonMaterial.normalTexture = normalTexture;
            }
            let emissiveTexture = GetTextureParams (mainJson, material.emissiveMap, addTexture);
            if (emissiveTexture !== null) {
                jsonMaterial.emissiveTexture = emissiveTexture;
            }
            let aoTexture = GetTextureParams (mainJson, material.aoMap, addTexture);
            if (aoTexture !== null) {
                if (material.aoMapIntensity !== undefined && !IsEqual (material.aoMapIntensity, 1.0)) {
                    aoTexture.strength = material.aoMapIntensity;
                }
                jsonMaterial.occlusionTexture = aoTexture;
            }

            if (Object.keys (matExtensions).length > 0) {
                jsonMaterial.extensions = matExtensions;
            }

            mainJson.materials.push (jsonMaterial);
        }

        for (let materialIndex = 0; materialIndex < exporterModel.MaterialCount (); materialIndex++) {
            let material = exporterModel.GetMaterial (materialIndex);
            ExportMaterial (this, mainJson, material, addTexture);
        }
    }
}
