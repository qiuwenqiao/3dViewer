//////////////////////////////////////////////////////////////////////////
//Desc:  将 Three.js 格式加载器的场景、网格及材质转换为查看器模型。
import { Coord3D } from '../geometry/coord3d.js';
import { Line } from '../model/line.js';
import { Mesh } from '../model/mesh.js';
import { WaitWhile } from '../core/taskrunner.js';
import { Direction } from '../geometry/geometry.js';
import { Matrix } from '../geometry/matrix.js';
import { Transformation } from '../geometry/transformation.js';
import { Base64DataURIToArrayBuffer, CreateObjectUrl, GetFileExtensionFromMimeType } from '../io/bufferutils.js';
import { GetFileExtension, GetFileName } from '../io/fileutils.js';
import { PhongMaterial, TextureMap } from '../model/material.js';
import { Node } from '../model/node.js';
import { ConvertThreeColorToColor, ConvertThreeGeometryToMesh, ThreeLinearToSRGBColorConverter } from '../threejs/threeutils.js';
import { ImporterBase } from './importerbase.js';

import * as THREE from 'three';
import { TGALoader } from 'three/examples/jsm/loaders/TGALoader.js';
import { FBXLoader } from './fbxloader.js';
import { ColladaLoader } from './three/ColladaLoader.js';
import { VRMLLoader } from './three/VRMLLoader.js';
import { Load3mf } from './3mfloader.js';
import { AMFLoader } from './three/AMFLoader.js';

export class ImporterThreeBase extends ImporterBase
{
    constructor ()
    {
        super ();

        this.srgbLoaderColors = false;
    }

    GetActiveColorConverter ()
    {
        if (this.srgbLoaderColors && THREE.ColorManagement.enabled) {
            return new ThreeLinearToSRGBColorConverter ();
        }
        return null;
    }

    CreateLoader (manager)
    {
        return null;
    }

    GetMainObject (loadedObject)
    {
        return loadedObject;
    }

    IsMeshVisible (mesh)
    {
        return true;
    }

    ClearContent ()
    {
        this.loader = null;
        this.materialIdToIndex = null;
        this.objectUrlToFileName = null;
    }

    ResetContent ()
    {
        this.loader = null;
        this.materialIdToIndex = new Map ();
        this.objectUrlToFileName = new Map ();
    }

    ImportContent (fileContent, onFinish)
    {
        this.LoadModel (fileContent, onFinish);
    }

    LoadModel (fileContent, onFinish)
    {
        let isAllLoadersDone = false;
        let loadingManager = new THREE.LoadingManager (() => {
            isAllLoadersDone = true;
        });

        const mainFileUrl = fileContent.readAt ? null : CreateObjectUrl (fileContent);
        loadingManager.setURLModifier ((url) => {
            if (url === mainFileUrl) {
                return url;
            }
            const name = GetFileName (url);
            const extension = GetFileExtension (url);
            if (extension.length > 0) {
                const buffer = this.callbacks.getFileBuffer (url);
                if (buffer !== null) {
                    let objectUrl = CreateObjectUrl (buffer);
                    this.objectUrlToFileName.set (objectUrl, name);
                    return objectUrl;
                }
            }
            return url;
        });

        const threeLoader = this.CreateLoader (loadingManager);
        if (threeLoader === null) {
            onFinish ();
            return;
        }

        if (fileContent.readAt) {
            // 避免 Blob 包含完整原件。加载管理器仍需等待解析器请求的所有外部纹理。
            loadingManager.itemStart (this.name);
            let object;
            try {
                object = threeLoader.parse (fileContent, '');
            } finally {
                loadingManager.itemEnd (this.name);
            }
            WaitWhile (() => {
                if (!isAllLoadersDone) return true;
                this.OnThreeObjectsLoaded (object, onFinish);
                return false;
            });
            return;
        }
        threeLoader.load (mainFileUrl,
            (object) => {
                WaitWhile (() => {
                    if (isAllLoadersDone) {
                        this.OnThreeObjectsLoaded (object, onFinish);
                        return false;
                    }
                    return true;
                });
            },
            () => {
            },
            (err) => {
                this.SetError (err);
                onFinish ();
            }
        );
    }

    OnThreeObjectsLoaded (loadedObject, onFinish)
    {
        function GetObjectTransformation (threeObject)
        {
            let matrix = new Matrix ().CreateIdentity ();
            threeObject.updateMatrix ();
            if (threeObject.matrix !== undefined && threeObject.matrix !== null) {
                matrix.Set (threeObject.matrix.elements);
            }
            return new Transformation (matrix);
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  保留层级并将网格或受支持的线对象挂到对应节点。
        //Params: [IN] importer 当前格式的导入器
        //        [IN/OUT] model 目标模型
        //        [IN] threeObject 来源对象
        //        [IN/OUT] parentNode 接收子节点的父级
        function AddObject (importer, model, threeObject, parentNode)
        {
            let node = new Node ();
            if (threeObject.name !== undefined) {
                node.SetName (threeObject.name);
            }
            node.SetTransformation (GetObjectTransformation (threeObject));
            parentNode.AddChildNode (node);

            for (let childObject of threeObject.children) {
                AddObject (importer, model, childObject, node);
            }
            const isLine = threeObject.isLine && typeof importer.ConvertThreeLine === 'function';
            if ((threeObject.isMesh || isLine) && importer.IsMeshVisible (threeObject)) {
                const mesh = isLine ? importer.ConvertThreeLine (threeObject) : importer.ConvertThreeMesh (threeObject);
                let meshIndex = model.AddMesh (mesh);
                node.AddMeshIndex (meshIndex);
            }
        }

        let mainObject = this.GetMainObject (loadedObject);
        let rootNode = this.model.GetRootNode ();
        rootNode.SetTransformation (GetObjectTransformation (mainObject));
        for (let childObject of mainObject.children) {
            AddObject (this, this.model, childObject, rootNode);
        }

        onFinish ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  转换三角网格，按分组分配材质，顶点色不替代材质槽。
    //Params: [IN] threeMesh 来源网格
    //Result: 查看器网格
    ConvertThreeMesh (threeMesh)
    {
        let colorConverter = this.GetActiveColorConverter ();
        let mesh = null;
        const useVertexColors = threeMesh.userData.useVertexColors;
        if (Array.isArray (threeMesh.material)) {
            mesh = ConvertThreeGeometryToMesh (threeMesh.geometry, null, colorConverter, useVertexColors);
            let materialIndices = [];
            for (let i = 0; i < threeMesh.material.length; i++) {
                const material = threeMesh.material[i];
                const materialIndex = this.FindOrCreateMaterial (material);
                materialIndices.push (materialIndex);
            }
            for (let i = 0; i < threeMesh.geometry.groups.length; i++) {
                let group = threeMesh.geometry.groups[i];
                let groupEnd = null;
                if (group.count === Infinity) {
                    groupEnd = mesh.TriangleCount ();
                } else {
                    groupEnd = group.start / 3 + group.count / 3;
                }
                for (let j = group.start / 3; j < groupEnd; j++) {
                    let triangle = mesh.GetTriangle (j);
                    triangle.SetMaterial (materialIndices[group.materialIndex]);
                }
            }
        } else {
            const materialIndex = this.FindOrCreateMaterial (threeMesh.material);
            mesh = ConvertThreeGeometryToMesh (threeMesh.geometry, materialIndex, colorConverter, useVertexColors);
        }
        if (threeMesh.name !== undefined && threeMesh.name !== null) {
            mesh.SetName (threeMesh.name);
        }
        return mesh;
    }

    FindOrCreateMaterial (threeMaterial)
    {
        if (this.materialIdToIndex.has (threeMaterial.id)) {
            return this.materialIdToIndex.get (threeMaterial.id);
        }
        let material = this.ConvertThreeMaterial (threeMaterial);
        let materialIndex = null;
        if (material !== null) {
            materialIndex = this.model.AddMaterial (material);
        }
        this.materialIdToIndex.set (threeMaterial.id, materialIndex);
        return materialIndex;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  保留加载器提供的材质颜色、透明状态及纹理。
    //Params: [IN] threeMaterial 来源材质
    //Result: 查看器材质，加载器占位材质返回 null
    ConvertThreeMaterial (threeMaterial)
    {
        //////////////////////////////////////////////////////////////////////////
        //Desc:  拷贝已解码纹理和 UV 变换。
        //Params: [IN] threeMap 来源纹理，允许为空
        //        [IN] objectUrlToFileName 包内资源地址与文件名的对应表
        //        [IN] opacityMask 是否将独立透明贴图转换为 Three.js 的灰度遮罩
        //Result: 纹理数据，资源缺失或无法转换时返回 null
        function CreateTexture (threeMap, objectUrlToFileName, opacityMask = false)
        {
            //////////////////////////////////////////////////////////////////////////
            //Desc:  将浏览器图像或像素缓冲区编码为内嵌图片。
            //Params: [IN] img 已解码图像
            //Result: 图片的数据地址
            function GetDataUrl (img)
            {
                // Three.js 的 alphaMap 只采样绿色通道。RGBA 遮罩若存在透明像素，
                // 使用其实际 Alpha，纯灰度不透明图仍沿用绿色通道。
                if (opacityMask && !img.data) {
                    const canvas = document.createElement ('canvas');
                    canvas.width = img.width;
                    canvas.height = img.height;
                    const context = canvas.getContext ('2d');
                    context.drawImage (img, 0, 0);
                    const pixels = context.getImageData (0, 0, img.width, img.height);
                    const data = pixels.data;
                    if (data.some ((value, i) => i % 4 === 3 && value < 255)) {
                        for (let i = 0; i < data.length; i += 4) {
                            data[i] = data[i + 1] = data[i + 2] = data[i + 3];
                            data[i + 3] = 255;
                        }
                        context.putImageData (pixels, 0, 0);
                        return canvas.toDataURL ();
                    }
                }
                if (img.data !== undefined && img.data !== null) {
                    let imageData = new ImageData (img.width, img.height);
                    let imageSize = img.width * img.height * 4;
                    for (let i = 0; i < imageSize; i++) {
                        imageData.data[i] = img.data[i];
                    }
                    return THREE.ImageUtils.getDataURL (imageData);
                } else {
                    return THREE.ImageUtils.getDataURL (img);
                }
            }

            if (threeMap === undefined || threeMap === null) {
                return null;
            }

            if (threeMap.image === undefined || threeMap.image === null) {
                return null;
            }

            try {
                const dataUrl = GetDataUrl (threeMap.image);
                const base64Buffer = Base64DataURIToArrayBuffer (dataUrl);
                let texture = new TextureMap ();
                let textureName = null;
                if (objectUrlToFileName.has (threeMap.image.src)) {
                    textureName = objectUrlToFileName.get (threeMap.image.src);
                } else if (threeMap.name !== undefined && threeMap.name !== null) {
                    textureName = threeMap.name + '.' + GetFileExtensionFromMimeType (base64Buffer.mimeType);
                } else {
                    textureName = 'Embedded_' + threeMap.id.toString () + '.' + GetFileExtensionFromMimeType (base64Buffer.mimeType);
                }
                texture.name = textureName;
                texture.mimeType = base64Buffer.mimeType;
                texture.buffer = base64Buffer.buffer;
                texture.rotation = threeMap.rotation;
                texture.offset.x = threeMap.offset.x;
                texture.offset.y = threeMap.offset.y;
                texture.scale.x = threeMap.repeat.x;
                texture.scale.y = threeMap.repeat.y;
                return texture;
            } catch (err) {
                return null;
            }
        }

        if (threeMaterial.name === THREE.Loader.DEFAULT_MATERIAL_NAME) {
            return null;
        }

        let material = new PhongMaterial ();
        material.name = threeMaterial.name;
        material.color = this.ConvertThreeColor (threeMaterial.color);
        material.opacity = threeMaterial.opacity;
        material.transparent = threeMaterial.transparent;
        material.alphaTest = threeMaterial.alphaTest;
        if (threeMaterial.type === 'MeshPhongMaterial') {
            material.specular = this.ConvertThreeColor (threeMaterial.specular);
            material.shininess = threeMaterial.shininess / 100.0;
        }
        if (threeMaterial.emissive) {
            material.emissive = this.ConvertThreeColor (threeMaterial.emissive);
            material.emissiveIntensity = threeMaterial.emissiveIntensity;
            material.emissiveMap = CreateTexture (threeMaterial.emissiveMap, this.objectUrlToFileName);
        }
        if (threeMaterial.userData.ambient) {
            const ambient = threeMaterial.userData.ambient;
            material.ambient = ConvertThreeColorToColor (ambient);
            material.useAmbientColor = ambient.r + ambient.g + ambient.b > 0 && !threeMaterial.map && !threeMaterial.vertexColors;
        }
        material.diffuseMap = CreateTexture (threeMaterial.map, this.objectUrlToFileName);
        if (threeMaterial.alphaMap?.image) {
            material.alphaMap = CreateTexture (threeMaterial.alphaMap, this.objectUrlToFileName, true);
        }
        material.normalMap = CreateTexture (threeMaterial.normalMap, this.objectUrlToFileName);
        material.bumpMap = CreateTexture (threeMaterial.bumpMap, this.objectUrlToFileName);

        return material;
    }

    ConvertThreeColor (threeColor)
    {
        let colorConverter = this.GetActiveColorConverter ();
        if (colorConverter !== null) {
            threeColor = colorConverter.Convert (threeColor);
        }
        return ConvertThreeColorToColor (threeColor);
    }
}

export class ImporterThreeFbx extends ImporterThreeBase
{
    constructor ()
    {
        super ();
        this.srgbLoaderColors = true;
    }

    CanImportExtension (extension)
    {
        return extension === 'fbx';
    }

    GetUpDirection ()
    {
        return Direction.Y;
    }

    CreateLoader (manager)
    {
        manager.addHandler (/\.tga$/i, new TGALoader (manager));
        return new FBXLoader (manager);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  在文件坐标中求静态预览姿态，将轴系转换留在模型根的下一层。
    //Params: [IN/OUT] loadedObject FBX 场景
    //Result: 以 Y 为上方向、根变换为单位矩阵的场景
    GetMainObject (loadedObject)
    {
        let hasSkin = false;
        loadedObject.traverse ((object) => {
            if (object.isSkinnedMesh) hasSkin = true;
        });
        // 单个骨骼动画的起始姿态可能与文件保存的关节值不同。多动作文件保留默认姿态。
        // 播放器会把首个关键帧向前延伸到零时刻，导致尚未开始的动作扭曲静态关节。
        if (hasSkin && loadedObject.animations.length === 1 &&
            loadedObject.animations[0].tracks.some (track => track.times[0] <= 0)) {
            const mixer = new THREE.AnimationMixer (loadedObject);
            mixer.clipAction (loadedObject.animations[0]).play ();
            mixer.update (0);
        }
        loadedObject.updateMatrixWorld (true);

        const settings = loadedObject.userData.axes;
        const axes = ['Coord', 'Up', 'Front'];
        const indices = axes.map (axis => settings?.[axis + 'Axis']?.value);
        if (!indices.every (axis => [0, 1, 2].includes (axis)) || new Set (indices).size !== 3) {
            return loadedObject;
        }
        const basis = new THREE.Matrix4 ();
        // 每一行选择文件中对应的有向轴，整个场景（含骨骼和挂件）只转换一次。
        for (let row = 0; row < 3; row++) {
            basis.elements[row * 5] = 0;
            basis.elements[indices[row] * 4 + row] = settings[axes[row] + 'AxisSign']?.value ?? 1;
        }
        if (basis.equals (loadedObject.matrix)) {
            return loadedObject;
        }
        loadedObject.applyMatrix4 (basis);
        return new THREE.Group ().add (loadedObject);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将初始形变和骨骼姿态写入预览网格，避免修改其他实例共用的几何。
    //Params: [IN] object 已更新世界矩阵的 FBX 网格
    //Result: 当前姿态下的局部网格
    ConvertThreeMesh (object)
    {
        const mesh = super.ConvertThreeMesh (object);
        if (!object.isSkinnedMesh && !object.morphTargetInfluences?.some (weight => weight !== 0)) {
            return mesh;
        }

        const position = new THREE.Vector3 ();
        const normal = new THREE.Vector3 ();
        const weighted = new THREE.Vector3 ();
        const transformed = new THREE.Vector3 ();
        const morphNormals = object.geometry.morphAttributes.normal;
        const {skinIndex, skinWeight, normal : normals} = object.geometry.attributes;
        const normalMatrices = object.isSkinnedMesh && normals ? object.skeleton.bones.map ((bone, index) => {
            const local = object.bindMatrixInverse.clone ().multiply (bone.matrixWorld)
                .multiply (object.skeleton.boneInverses[index]).multiply (object.bindMatrix);
            return new THREE.Matrix3 ().getNormalMatrix (local);
        }) : null;

        for (let i = 0; i < mesh.VertexCount (); i++) {
            // Three.js 按先形变、再蒙皮的顺序取得局部坐标。
            object.getVertexPosition (i, position);
            Object.assign (mesh.GetVertex (i), position);
            if (!normals) continue;
            normal.fromBufferAttribute (normals, i);
            if (morphNormals) {
                for (let j = 0; j < morphNormals.length; j++) {
                    const weight = object.morphTargetInfluences[j];
                    if (weight !== 0) normal.addScaledVector (transformed.fromBufferAttribute (morphNormals[j], i), weight);
                }
            }
            if (normalMatrices !== null) {
                weighted.set (0, 0, 0);
                for (let j = 0; j < 4; j++) {
                    const weight = skinWeight.getComponent (i, j);
                    if (weight === 0) continue;
                    transformed.copy (normal).applyMatrix3 (normalMatrices[skinIndex.getComponent (i, j)]);
                    weighted.addScaledVector (transformed, weight);
                }
                normal.copy (weighted);
            }
            Object.assign (mesh.GetNormal (i), normal.normalize ());
        }
        return mesh;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将 FBX 折线或已离散化的曲线转换为独立线组。
    //Params: [IN] object 加载器输出的线对象
    //Result: 保留折线端点和分段的模型网格
    ConvertThreeLine (object)
    {
        const mesh = new Mesh ();
        mesh.SetName (object.name);
        const {attributes, index, groups} = object.geometry;
        const positions = attributes.position;
        for (let i = 0; i < positions.count; i++) {
            mesh.AddVertex (new Coord3D (positions.getX (i), positions.getY (i), positions.getZ (i)));
        }
        const material = this.FindOrCreateMaterial (object.material);
        for (const group of groups.length ? groups : [{start : 0, count : positions.count}]) {
            const vertices = [];
            for (let i = group.start; i < group.start + group.count; i++) {
                vertices.push (index ? index.getX (i) : i);
            }
            if (vertices.length >= 2) mesh.AddLine (new Line (vertices).SetMaterial (material));
        }
        return mesh;
    }
}

export class ImporterThreeDae extends ImporterThreeBase
{
    constructor ()
    {
        super ();
        this.srgbLoaderColors = true;
    }

    CanImportExtension (extension)
    {
        return extension === 'dae';
    }

    GetUpDirection ()
    {
        return Direction.Y;
    }

    CreateLoader (manager)
    {
        manager.addHandler (/\.tga$/i, new TGALoader (manager));
        return new ColladaLoader (manager);
    }

    GetMainObject (loadedObject)
    {
        return loadedObject.scene;
    }
}

export class ImporterThreeWrl extends ImporterThreeBase
{
    constructor ()
    {
        super ();
        this.srgbLoaderColors = true;
    }

    CanImportExtension (extension)
    {
        return extension === 'wrl';
    }

    GetUpDirection ()
    {
        return Direction.Y;
    }

    CreateLoader (manager)
    {
        return new VRMLLoader (manager);
    }

    GetMainObject (loadedObject)
    {
        return loadedObject;
    }

    IsMeshVisible (mesh)
    {
        let isVisible = true;
        if (Array.isArray (mesh.material)) {
            for (let i = 0; i < mesh.material.length; i++) {
                if (mesh.material[i].side === THREE.BackSide) {
                    isVisible = false;
                    break;
                }
            }
        } else {
            isVisible = (mesh.material.side !== THREE.BackSide);
        }
        return isVisible;
    }
}

export class ImporterThree3mf extends ImporterThreeBase
{
    constructor ()
    {
        super ();
        this.srgbLoaderColors = true;
    }

    CanImportExtension (extension)
    {
        return extension === '3mf';
    }

    GetUpDirection ()
    {
        return Direction.Z;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  直接导入包内部件，避免中间场景拆解错切矩阵或丢弃多层材质。
    //Params: [IN] fileContent 3MF 压缩包
    //        [IN] onFinish 模型填充完成后的回调
    async ImportContent (fileContent, onFinish)
    {
        try {
            await Load3mf (fileContent, this.model);
        } catch (error) {
            this.SetError (error.message);
        }
        onFinish ();
    }
}

export class ImporterThreeAmf extends ImporterThreeBase
{
    constructor ()
    {
        super ();
    }

    CanImportExtension (extension)
    {
        return extension === 'amf';
    }

    GetUpDirection ()
    {
        return Direction.Z;
    }

    CreateLoader (manager)
    {
        return new AMFLoader (manager);
    }

    GetMainObject (loadedObject)
    {
        return loadedObject;
    }
}
