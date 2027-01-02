//////////////////////////////////////////////////////////////////////////
//Desc:  读取 Rhino 模型、装配变换和外部材质。
import { openKernelSource, installWasmMemoryGuard, isOutOfMemoryError, OUT_OF_MEMORY_ERROR } from '../../../libs/phoenix/view-key.js';

import { Direction } from '../geometry/geometry.js';
import { Matrix } from '../geometry/matrix.js';
import { Transformation } from '../geometry/transformation.js';
import { PhongMaterial, PhysicalMaterial } from '../model/material.js';
import { TransformMesh } from '../model/meshutils.js';
import { IsModelEmpty } from '../model/modelutils.js';
import { Property, PropertyGroup, PropertyType } from '../model/property.js';
import { ConvertThreeGeometryToMesh } from '../threejs/threeutils.js';
import { ImporterBase } from './importerbase.js';
import { LoadExternalLibrary, UpdateMaterialTransparency } from './importerutils.js';
import { TextureMap } from '../model/material.js';
import { Mesh } from '../model/mesh.js';
import { Line } from '../model/line.js';
import { Coord3D } from '../geometry/coord3d.js';
import { Loc } from '../core/localization.js';

export class Importer3dm extends ImporterBase
{
    constructor ()
    {
        super ();
        this.rhino = null;
    }

    CanImportExtension (extension)
    {
        return extension === '3dm';
    }

    GetUpDirection ()
    {
        return Direction.Z;
    }

    ClearContent ()
    {
        this.instanceIdToObject = null;
        this.instanceIdToDefinition = null;
    }

    ResetContent ()
    {
        this.instanceIdToObject = new Map ();
        this.instanceIdToDefinition = new Map ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  初始化 Rhino 内核，读入失败时也通知导入器释放文件授权。
    //Params: [IN] fileContent 模型字节或受控句柄，[IN] onFinish 导入结束回调
    async ImportContent (fileContent, onFinish)
    {
        try {
            if (this.rhino === null) {
                installWasmMemoryGuard ();
                await LoadExternalLibrary ('rhino3dm');
                this.rhino = await rhino3dm ({
                    locateFile : (path, prefix) => prefix + path + '?v=9.3.0-beta.0-5'
                });
            }
            const source = await openKernelSource (fileContent, this.rhino);
            try {
                this.ImportRhinoContent (source);
            } finally {
                source.close ();
            }
        } catch (error) {
            this.SetError (isOutOfMemoryError (error) ? OUT_OF_MEMORY_ERROR : (error.message || Loc ('Failed to load rhino3dm.')));
        } finally {
            onFinish ();
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  让 openNURBS 直接通过虚拟文件读取模型，明文文件兼容原有入口。
    //Params: [IN] fileContent 模型字节或受控句柄
    ImportRhinoContent (fileContent)
    {
        const rhinoDoc = this.rhino.withModelFile (fileContent, '3dm', path => this.rhino.File3dm.read (path));
        if (rhinoDoc === null) {
            this.SetError (Loc ('Failed to read Rhino file.'));
            return;
        }
        try {
            this.ImportRhinoDocument (rhinoDoc);
        } finally {
            this.instanceIdToObject.clear ();
            this.instanceIdToDefinition.clear ();
            rhinoDoc.delete ();
        }
        if (IsModelEmpty (this.model)) {
            this.SetError (Loc ('The model doesn\'t contain any 3D meshes. Try to save the model while you are in shaded view in Rhino.'));
        }
    }

    ImportRhinoDocument (rhinoDoc)
    {
        this.InitRhinoInstances (rhinoDoc);
        this.ImportRhinoUserStrings (rhinoDoc);
        this.ImportRhinoGeometry (rhinoDoc);
    }

    InitRhinoInstances (rhinoDoc)
    {
        for (const rhinoObject of rhinoDoc.objects) {
            let rhinoAttributes = rhinoObject.attributes;
            if (rhinoAttributes.isInstanceDefinitionObject) {
                this.instanceIdToObject.set (rhinoAttributes.objectId, rhinoObject);
            }
        }
        let rhinoInstanceDefinitions = rhinoDoc.instanceDefinitions;
        for (let i = 0; i < rhinoInstanceDefinitions.count; i++) {
            let rhinoInstanceDefinition = rhinoInstanceDefinitions.get (i);
            this.instanceIdToDefinition.set (rhinoInstanceDefinition.id, rhinoInstanceDefinition);
        }
    }

    ImportRhinoUserStrings (rhinoDoc)
    {
        let docStrings = rhinoDoc.strings;
        if (docStrings.count > 0) {
            let propertyGroup = new PropertyGroup (Loc ('Document user texts'));
            for (let i = 0; i < docStrings.count; i++) {
                propertyGroup.AddProperty (new Property (PropertyType.Text, docStrings.getKey (i), docStrings.getValue (i)));
            }
            this.model.AddPropertyGroup (propertyGroup);
        }
    }

    ImportRhinoGeometry (rhinoDoc)
    {
        for (const rhinoObject of rhinoDoc.objects) {
            this.ImportRhinoGeometryObject (rhinoDoc, rhinoObject, []);
        }
    }

    ImportRhinoGeometryObject (rhinoDoc, rhinoObject, rhinoInstanceReferences)
    {
        let rhinoGeometry = rhinoObject.geometry;
        let rhinoAttributes = rhinoObject.attributes;

        let objectType = rhinoGeometry.objectType;
        if (rhinoAttributes.isInstanceDefinitionObject && rhinoInstanceReferences.length === 0) {
            return;
        }

        if (objectType === this.rhino.ObjectType.Mesh) {
            this.ImportRhinoGeometryAsMesh (rhinoDoc, rhinoGeometry, rhinoObject, rhinoInstanceReferences);
        } else if (objectType === this.rhino.ObjectType.Extrusion) {
            let rhinoMesh = rhinoGeometry.getMesh (this.rhino.MeshType.Any);
            if (rhinoMesh !== null) {
                this.ImportRhinoGeometryAsMesh (rhinoDoc, rhinoMesh, rhinoObject, rhinoInstanceReferences);
                rhinoMesh.delete ();
            }
        } else if (objectType === this.rhino.ObjectType.Brep) {
            let rhinoMesh = new this.rhino.Mesh ();
            let faces = rhinoGeometry.faces;
            for (let i = 0; i < faces.count; i++) {
                let face = faces.get (i);
                let mesh = face.getMesh (this.rhino.MeshType.Any);
                if (mesh) {
                    rhinoMesh.append (mesh);
                    mesh.delete ();
                }
                face.delete ();
            }
            faces.delete ();
            rhinoMesh.compact ();
            this.ImportRhinoGeometryAsMesh (rhinoDoc, rhinoMesh, rhinoObject, rhinoInstanceReferences);
            rhinoMesh.delete ();
        } else if (objectType === this.rhino.ObjectType.SubD) {
            rhinoGeometry.subdivide (3);
            let rhinoMesh = this.rhino.Mesh.createFromSubDControlNetWithTextureCoordinates (rhinoGeometry);
            if (rhinoMesh !== null) {
                this.ImportRhinoGeometryAsMesh (rhinoDoc, rhinoMesh, rhinoObject, rhinoInstanceReferences);
                rhinoMesh.delete ();
            }
        } else if (objectType === this.rhino.ObjectType.Curve) {
            this.ImportRhinoGeometryAsMesh (rhinoDoc, rhinoGeometry, rhinoObject, rhinoInstanceReferences);
        } else if (objectType === this.rhino.ObjectType.InstanceReference) {
            let parentDefinitionId = rhinoGeometry.parentIdefId;
            if (this.instanceIdToDefinition.has (parentDefinitionId)) {
                let instanceDefinition = this.instanceIdToDefinition.get (parentDefinitionId);
                let instanceObjectIds = instanceDefinition.getObjectIds ();
                for (let i = 0; i < instanceObjectIds.length; i++) {
                    let instanceObjectId = instanceObjectIds[i];
                    if (this.instanceIdToObject.has (instanceObjectId)) {
                        let instanceObject = this.instanceIdToObject.get (instanceObjectId);
                        rhinoInstanceReferences.push (rhinoObject);
                        this.ImportRhinoGeometryObject (rhinoDoc, instanceObject, rhinoInstanceReferences);
                        rhinoInstanceReferences.pop ();
                    }
                }
            }
        }
    }

    ImportRhinoGeometryAsMesh (rhinoDoc, rhinoGeometry, rhinoObject, rhinoInstanceReferences)
    {
        function GetSegmentedCurveLine (curveGeometry)
        {
            let domainLength = curveGeometry.domain.T1 - curveGeometry.domain.T0;
            let segmentCount = Math.max (parseInt (domainLength / 0.2, 10), 1);
            let segmentLength = domainLength / segmentCount;
            let vertices = [];
            for (let i = 0; i <= segmentCount; i++) {
                if (i === segmentCount && curveGeometry.isClosed) {
                    vertices.push (vertices[0]);
                } else {
                    let position = rhinoGeometry.pointAt (curveGeometry.domain.T0 + i * segmentLength);
                    vertices.push (mesh.AddVertex (new Coord3D (position.X, position.Y, position.Z)));
                }
            }
            return new Line (vertices);
        }

        let materialIndex = this.GetMaterialIndex (rhinoDoc, rhinoObject, rhinoInstanceReferences);
        let mesh = null;
        if (rhinoGeometry.objectType === this.rhino.ObjectType.Mesh) {
            let threeJson = rhinoGeometry.toThreejsJSON ();
            mesh = ConvertThreeGeometryToMesh (threeJson.data, materialIndex, null);
        } else if (rhinoGeometry.objectType === this.rhino.ObjectType.Curve) {
            mesh = new Mesh ();
            if (rhinoGeometry instanceof this.rhino.LineCurve) {
                const {From, To} = rhinoGeometry.line;
                let fromVertex = mesh.AddVertex (new Coord3D (From.X, From.Y, From.Z));
                let toVertex = mesh.AddVertex (new Coord3D (To.X, To.Y, To.Z));
                let line = new Line ([fromVertex, toVertex]);
                line.SetMaterial (materialIndex);
                mesh.AddLine (line);
            } else if (rhinoGeometry instanceof this.rhino.NurbsCurve) {
                let line = GetSegmentedCurveLine (rhinoGeometry);
                line.SetMaterial (materialIndex);
                mesh.AddLine (line);
            } else if (rhinoGeometry instanceof this.rhino.ArcCurve) {
                let line = GetSegmentedCurveLine (rhinoGeometry);
                line.SetMaterial (materialIndex);
                mesh.AddLine (line);
            }
        }

        // TODO: BezierCurve, PolyCurve

        if (mesh === null) {
            return null;
        }

        let rhinoAttributes = rhinoObject.attributes;
        mesh.SetName (rhinoAttributes.name);

        let userStrings = rhinoAttributes.getUserStrings ();
        if (userStrings.length > 0) {
            let propertyGroup = new PropertyGroup (Loc ('User texts'));
            for (let i = 0; i < userStrings.length; i++) {
                let userString = userStrings[i];
                propertyGroup.AddProperty (new Property (PropertyType.Text, userString[0], userString[1]));
            }
            mesh.AddPropertyGroup (propertyGroup);
        }

        if (rhinoInstanceReferences.length !== 0) {
            let matrix = new Matrix ().CreateIdentity ();
            for (let i = rhinoInstanceReferences.length - 1; i >= 0; i--) {
                let rhinoInstanceReference = rhinoInstanceReferences[i];
                let rhinoInstanceReferenceGeometry = rhinoInstanceReference.geometry;
                let rhinoInstanceReferenceMatrix = this.rhino.Transform.toFloatArray (rhinoInstanceReferenceGeometry.xform, false);
                let transformationMatrix = new Matrix (rhinoInstanceReferenceMatrix);
                matrix = matrix.MultiplyMatrix (transformationMatrix);
            }
            let transformation = new Transformation (matrix);
            TransformMesh (mesh, transformation);
        }
        this.model.AddMeshToRootNode (mesh);
    }

    GetMaterialIndex (rhinoDoc, rhinoObject, rhinoInstanceReferences)
    {
        function GetRhinoMaterial (rhino, rhinoObject, rhinoInstanceReferences)
        {
            let rhinoAttributes = rhinoObject.attributes;
            if (rhinoAttributes.materialSource === rhino.ObjectMaterialSource.MaterialFromObject) {
                let materialIndex = rhinoAttributes.materialIndex;
                if (materialIndex > -1) {
                    return rhinoDoc.materials.findIndex (materialIndex);
                }
            } else if (rhinoAttributes.materialSource === rhino.ObjectMaterialSource.MaterialFromLayer) {
                let layerIndex = rhinoAttributes.layerIndex;
                if (layerIndex > -1) {
                    let layer = rhinoDoc.layers.findIndex (layerIndex);
                    let layerMaterialIndex = layer.renderMaterialIndex;
                    if (layerMaterialIndex > -1) {
                        return rhinoDoc.materials.findIndex (layerMaterialIndex);
                    } else {
                        // use layer color only in case of curves
                        let rhinoGeometry = rhinoObject.geometry;
                        if (rhinoGeometry.objectType === rhino.ObjectType.Curve) {
                            let material = new rhino.Material ();
                            material.name = layer.name;
                            material.diffuseColor = layer.color;
                            return material;
                        }
                    }
                }
            } else if (rhinoAttributes.materialSource === rhino.ObjectMaterialSource.MaterialFromParent) {
                if (rhinoInstanceReferences.length !== 0) {
                    return GetRhinoMaterial (rhino, rhinoInstanceReferences[0], []);
                }
            }
            return null;
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  转换 Rhino 材质并按原始路径查找位图。
        //Params: [IN] rhinoMaterial 源材质
        //        [IN] callbacks 伴随文件读取回调
        //Result: 查看器材质对象
        function ConvertRhinoMaterial (rhinoMaterial, callbacks)
        {
            function SetColor (color, rhinoColor)
            {
                color.Set (rhinoColor.r, rhinoColor.g, rhinoColor.b);
            }

            function IsBlack (rhinoColor)
            {
                return rhinoColor.r === 0 && rhinoColor.g === 0 && rhinoColor.b === 0;
            }

            function IsWhite (rhinoColor)
            {
                return rhinoColor.r === 255 && rhinoColor.g === 255 && rhinoColor.b === 255;
            }

            let material = null;
            if (rhinoMaterial.isPhysicallyBased) {
                const physicallyBased = rhinoMaterial.physicallyBased;
                material = new PhysicalMaterial ();
                material.metalness = physicallyBased.metallic ? 1.0 : 0.0;
                material.roughness = physicallyBased.roughness;
            } else {
                material = new PhongMaterial ();
                SetColor (material.ambient, rhinoMaterial.ambientColor);
                SetColor (material.specular, rhinoMaterial.specularColor);
            }

            material.name = rhinoMaterial.name;

            SetColor (material.color, rhinoMaterial.diffuseColor);
            material.opacity = 1.0 - rhinoMaterial.transparency;
            UpdateMaterialTransparency (material);

            if (IsBlack (material.color) && !IsWhite (rhinoMaterial.reflectionColor)) {
                SetColor (material.color, rhinoMaterial.reflectionColor);
            }
            if (IsBlack (material.color) && !IsWhite (rhinoMaterial.transparentColor)) {
                SetColor (material.color, rhinoMaterial.transparentColor);
            }

            let rhinoTexture = rhinoMaterial.getBitmapTexture ();
            if (rhinoTexture) {
                let texture = new TextureMap ();
                let textureName = rhinoTexture.fileName;
                let textureBuffer = callbacks.getFileBuffer (textureName);
                texture.name = textureName;
                texture.buffer = textureBuffer;
                material.diffuseMap = texture;
            }

            return material;
        }

        function FindMatchingMaterial (model, rhinoMaterial, callbacks)
        {
            let material = ConvertRhinoMaterial (rhinoMaterial, callbacks);
            for (let i = 0; i < model.MaterialCount (); i++) {
                let current = model.GetMaterial (i);
                if (current.IsEqual (material)) {
                    return i;
                }
            }
            return model.AddMaterial (material);
        }

        let rhinoMaterial = GetRhinoMaterial (this.rhino, rhinoObject, rhinoInstanceReferences);
        if (rhinoMaterial === null) {
            return null;
        }
        return FindMatchingMaterial (this.model, rhinoMaterial, this.callbacks);
    }
}
