import { Coord3D } from '../geometry/coord3d.js';
import { Direction } from '../geometry/geometry.js';
import { Matrix } from '../geometry/matrix.js';
import { Quaternion } from '../geometry/quaternion.js';
import { Transformation } from '../geometry/transformation.js';
import { ImporterBase } from './importerbase.js';
import { GetFileExtension } from '../io/fileutils.js';
import { ConvertThreeGeometryToMesh } from '../threejs/threeutils.js';
import { ArrayBufferToUtf8String } from '../io/bufferutils.js';
import { Node } from '../model/node.js';
import { ColorToMaterialConverter, CreateOcctWorker } from './importerutils.js';
import { RGBAColor } from '../model/color.js';
import { Property, PropertyGroup, PropertyType } from '../model/property.js';
import { Loc } from '../core/localization.js';

import * as fflate from 'fflate';

const DocumentInitResult =
{
    Success : 0,
    NoDocumentXml : 1
};

//////////////////////////////////////////////////////////////////////////
//Desc:  在无浏览器 DOMParser 的 Node 单测环境中提供轻量级只读 XML 元素树解析，保持与浏览器一致的查询接口。
function ParseXmlDocument (xmlString)
{
    if (typeof DOMParser !== 'undefined') {
        let xmlParser = new DOMParser ();
        return xmlParser.parseFromString (xmlString, 'text/xml');
    }

    function CreateElem (tagName, attrs)
    {
        return {
            tagName,
            attrs,
            childNodes : [],
            getAttribute (name)
            {
                return Object.prototype.hasOwnProperty.call (this.attrs, name) ? this.attrs[name] : null;
            },
            getElementsByTagName (targetTag)
            {
                let results = [];
                function Walk (node)
                {
                    for (let child of node.childNodes) {
                        if (child.tagName === targetTag) {
                            results.push (child);
                        }
                        Walk (child);
                    }
                }
                Walk (this);
                return results;
            }
        };
    }

    let root = CreateElem ('#document', {});
    let stack = [root];
    let tagRe = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<\/([A-Za-z0-9_:-]+)\s*>|<([A-Za-z0-9_:-]+)([^>]*?)(\/?)>/g;
    let attrRe = /([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g;
    let match = null;
    while ((match = tagRe.exec (xmlString)) !== null) {
        if (match[1]) {
            if (stack.length > 1) {
                stack.pop ();
            }
        } else if (match[2]) {
            let attrs = {};
            let attrStr = match[3] || '';
            let am = null;
            attrRe.lastIndex = 0;
            while ((am = attrRe.exec (attrStr)) !== null) {
                attrs[am[1]] = am[2];
            }
            let elem = CreateElem (match[2], attrs);
            stack[stack.length - 1].childNodes.push (elem);
            if (match[4] !== '/') {
                stack.push (elem);
            }
        }
    }
    return root;
}

function UnpackFreeCadColorU32 (u32, alphaOverride)
{
    let r = (u32 >>> 24) & 0xff;
    let g = (u32 >>> 16) & 0xff;
    let b = (u32 >>> 8) & 0xff;
    let a = (alphaOverride !== undefined && alphaOverride !== null) ? alphaOverride : 255;
    return new RGBAColor (r, g, b, a);
}

function ReadUint32LE (bytes, offset)
{
    return (
        (bytes[offset]) |
        (bytes[offset + 1] << 8) |
        (bytes[offset + 2] << 16) |
        ((bytes[offset + 3] << 24) >>> 0)
    ) >>> 0;
}

function ReadFloat32LE (bytes, offset)
{
    let view = new DataView (bytes.buffer, bytes.byteOffset + offset, 4);
    return view.getFloat32 (0, true);
}

class FreeCadObject
{
    constructor (name, type)
    {
        this.name = name;
        this.type = type;
        this.shapeName = null;
        this.isVisible = true;
        this.color = null;
        this.transparency = 0.0;
        this.overrideMaterial = false;
        this.fileName = null;
        this.fileContent = null;
        this.linkedObjectName = null;
        this.linkTransform = false;
        this.placementMatrix = new Matrix ().CreateIdentity ();
        this.groupChildren = [];
        this.parentContainers = [];
        this.ownedByBodyOrOrigin = false;
        this.properties = null;
    }

    IsContainer ()
    {
        return this.type === 'App::Part' || this.type === 'Assembly::AssemblyObject';
    }

    IsLink ()
    {
        return this.type === 'App::Link';
    }

    IsBodyOrOrigin ()
    {
        return this.type === 'PartDesign::Body' || this.type === 'App::Origin';
    }

    IsGeometricPart ()
    {
        if (!this.type.startsWith ('Part::') && !this.type.startsWith ('PartDesign::')) {
            return false;
        }
        if (
            this.type.indexOf ('Part2D') !== -1 ||
            this.type.indexOf ('Offset2D') !== -1 ||
            this.type.indexOf ('Plane') !== -1 ||
            this.type.indexOf ('Line') !== -1 ||
            this.type.indexOf ('Point') !== -1 ||
            this.type.indexOf ('CoordinateSystem') !== -1
        ) {
            return false;
        }
        return true;
    }
}

class FreeCadDocument
{
    constructor ()
    {
        this.files = null;
        this.properties = null;
        this.objectNames = [];
        this.objectData = new Map ();
    }

    Init (fileContent)
    {
        let fileContentBuffer = new Uint8Array (fileContent);
        this.files = fflate.unzipSync (fileContentBuffer);
        if (!this.LoadDocumentXml ()) {
            return DocumentInitResult.NoDocumentXml;
        }

        this.LoadGuiDocumentXml ();
        this.ResolveHierarchy ();
        return DocumentInitResult.Success;
    }

    IsTrackedType (type)
    {
        if (!type) {
            return false;
        }
        if (
            type === 'App::Link' ||
            type === 'App::Part' ||
            type === 'Assembly::AssemblyObject' ||
            type === 'App::Origin'
        ) {
            return true;
        }
        if (type.startsWith ('Part::') || type.startsWith ('PartDesign::')) {
            return true;
        }
        return false;
    }

    HasFile (fileName)
    {
        return Boolean (fileName && (fileName in this.files));
    }

    ParsePlacementMatrix (propertyElement)
    {
        let placements = propertyElement.getElementsByTagName ('PropertyPlacement');
        if (placements.length === 0) {
            return null;
        }
        let p = placements[0];
        let px = parseFloat (p.getAttribute ('Px') || '0');
        let py = parseFloat (p.getAttribute ('Py') || '0');
        let pz = parseFloat (p.getAttribute ('Pz') || '0');
        let q0 = parseFloat (p.getAttribute ('Q0') || '0');
        let q1 = parseFloat (p.getAttribute ('Q1') || '0');
        let q2 = parseFloat (p.getAttribute ('Q2') || '0');
        let q3 = parseFloat (p.getAttribute ('Q3') || '1');
        let qLen = Math.hypot (q0, q1, q2, q3);
        if (qLen > 1e-12) {
            q0 /= qLen;
            q1 /= qLen;
            q2 /= qLen;
            q3 /= qLen;
        } else {
            q0 = 0.0;
            q1 = 0.0;
            q2 = 0.0;
            q3 = 1.0;
        }
        return new Matrix ().ComposeTRS (
            new Coord3D (px, py, pz),
            new Quaternion (q0, q1, q2, q3),
            new Coord3D (1.0, 1.0, 1.0)
        );
    }

    LoadDocumentXml ()
    {
        let documentXml = this.GetXMLContent ('Document.xml');
        if (documentXml === null) {
            return false;
        }

        this.properties = new PropertyGroup (Loc ('Properties'));
        let documentElements = documentXml.getElementsByTagName ('Document');
        for (let documentElement of documentElements) {
            for (let childNode of documentElement.childNodes) {
                if (childNode.tagName === 'Properties') {
                    this.GetPropertiesFromElement (childNode, this.properties);
                }
            }
        }

        let objectsElements = documentXml.getElementsByTagName ('Objects');
        for (let objectsElement of objectsElements) {
            let objectElements = objectsElement.getElementsByTagName ('Object');
            for (let objectElement of objectElements) {
                let name = objectElement.getAttribute ('name');
                let type = objectElement.getAttribute ('type');
                if (!this.IsTrackedType (type)) {
                    continue;
                }
                let object = new FreeCadObject (name, type);
                this.objectNames.push (name);
                this.objectData.set (name, object);
            }
        }

        let objectDataElements = documentXml.getElementsByTagName ('ObjectData');
        for (let objectDataElement of objectDataElements) {
            let objectElements = objectDataElement.getElementsByTagName ('Object');
            for (let objectElement of objectElements) {
                let name = objectElement.getAttribute ('name');
                if (!this.objectData.has (name)) {
                    continue;
                }

                let object = this.objectData.get (name);
                object.properties = new PropertyGroup (Loc ('Properties'));
                for (let childNode of objectElement.childNodes) {
                    if (childNode.tagName === 'Properties') {
                        this.GetPropertiesFromElement (childNode, object.properties);
                    }
                }

                let hasLinkPlacement = false;
                let propertyElements = objectElement.getElementsByTagName ('Property');
                for (let propertyElement of propertyElements) {
                    let propertyName = propertyElement.getAttribute ('name');
                    if (propertyName === 'Label') {
                        object.shapeName = this.GetFirstChildValue (propertyElement, 'String', 'value');
                    } else if (propertyName === 'Visibility' || propertyName === 'Visible') {
                        let isVisibleString = this.GetFirstChildValue (propertyElement, 'Bool', 'value');
                        if (isVisibleString !== null) {
                            object.isVisible = (isVisibleString === 'true');
                        }
                    } else if (propertyName === 'LinkTransform') {
                        let lt = this.GetFirstChildValue (propertyElement, 'Bool', 'value');
                        if (lt !== null) {
                            object.linkTransform = (lt === 'true');
                        }
                    } else if (propertyName === 'LinkedObject') {
                        let target = this.GetFirstChildValue (propertyElement, 'XLink', 'name');
                        if (!target) {
                            target = this.GetFirstChildValue (propertyElement, 'Link', 'value');
                        }
                        if (target) {
                            object.linkedObjectName = target;
                        }
                    } else if (propertyName === 'LinkPlacement') {
                        let m = this.ParsePlacementMatrix (propertyElement);
                        if (m !== null) {
                            object.placementMatrix = m;
                            hasLinkPlacement = true;
                        }
                    } else if (propertyName === 'Placement' && !hasLinkPlacement) {
                        let m = this.ParsePlacementMatrix (propertyElement);
                        if (m !== null) {
                            object.placementMatrix = m;
                        }
                    } else if (propertyName === 'Group') {
                        let links = propertyElement.getElementsByTagName ('Link');
                        for (let linkEl of links) {
                            let val = linkEl.getAttribute ('value');
                            if (val) {
                                object.groupChildren.push (val);
                            }
                        }
                    } else if (propertyName === 'Shape') {
                        let fileName = this.GetFirstChildValue (propertyElement, 'Part', 'file');
                        if (!this.HasFile (fileName)) {
                            continue;
                        }
                        let extension = GetFileExtension (fileName);
                        if (extension !== 'brp' && extension !== 'brep') {
                            continue;
                        }
                        object.fileName = fileName;
                        object.fileContent = this.files[fileName];
                    }
                }
            }
        }

        return true;
    }

    ParseColorListStream (fileName)
    {
        if (!this.HasFile (fileName)) {
            return null;
        }
        let raw = this.files[fileName];
        if (raw.byteLength < 8) {
            return null;
        }
        let count = ReadUint32LE (raw, 0);
        if (count < 1) {
            return null;
        }
        let packed = ReadUint32LE (raw, 4);
        let transpByte = packed & 0xff;
        let alpha = (transpByte > 0 && transpByte < 255) ? (255 - transpByte) : 255;
        return UnpackFreeCadColorU32 (packed, alpha);
    }

    ParseMaterialListStream (fileName)
    {
        if (!this.HasFile (fileName)) {
            return null;
        }
        let raw = this.files[fileName];
        if (raw.byteLength < 28) {
            return null;
        }
        let count = ReadUint32LE (raw, 0);
        if (count < 1) {
            return null;
        }
        let diffusePacked = ReadUint32LE (raw, 8);
        let transparency = ReadFloat32LE (raw, 24);
        let alpha = 255;
        if (Number.isFinite (transparency) && transparency > 1e-4 && transparency <= 1.0) {
            alpha = Math.max (0, Math.min (255, Math.round ((1.0 - transparency) * 255.0)));
        }
        return UnpackFreeCadColorU32 (diffusePacked, alpha);
    }

    LoadGuiDocumentXml ()
    {
        let documentXml = this.GetXMLContent ('GuiDocument.xml');
        if (documentXml === null) {
            return false;
        }

        let viewProviderElements = documentXml.getElementsByTagName ('ViewProvider');
        for (let viewProviderElement of viewProviderElements) {
            let name = viewProviderElement.getAttribute ('name');
            if (!this.objectData.has (name)) {
                continue;
            }

            let object = this.objectData.get (name);
            let shapeColor = null;
            let diffuseColor = null;
            let appearanceColor = null;
            let explicitTransp = null;

            let propertyElements = viewProviderElement.getElementsByTagName ('Property');
            for (let propertyElement of propertyElements) {
                let propertyName = propertyElement.getAttribute ('name');
                if (propertyName === 'Visibility') {
                    let isVisibleString = this.GetFirstChildValue (propertyElement, 'Bool', 'value');
                    if (isVisibleString !== null) {
                        object.isVisible = (isVisibleString === 'true');
                    }
                } else if (propertyName === 'OverrideMaterial') {
                    let ov = this.GetFirstChildValue (propertyElement, 'Bool', 'value');
                    if (ov !== null) {
                        object.overrideMaterial = (ov === 'true');
                    }
                } else if (propertyName === 'Transparency') {
                    let trStr = this.GetFirstChildValue (propertyElement, 'Integer', 'value');
                    if (trStr !== null) {
                        let trInt = parseInt (trStr, 10);
                        if (Number.isFinite (trInt) && trInt > 0 && trInt <= 100) {
                            explicitTransp = trInt / 100.0;
                        }
                    }
                } else if (propertyName === 'ShapeColor') {
                    let colorString = this.GetFirstChildValue (propertyElement, 'PropertyColor', 'value');
                    if (colorString !== null) {
                        let rgba = parseInt (colorString, 10);
                        shapeColor = UnpackFreeCadColorU32 (rgba >>> 0, 255);
                    }
                } else if (propertyName === 'DiffuseColor') {
                    let colorFile = this.GetFirstChildValue (propertyElement, 'ColorList', 'file');
                    if (colorFile) {
                        diffuseColor = this.ParseColorListStream (colorFile);
                    }
                } else if (propertyName === 'ShapeAppearance') {
                    let matFile = this.GetFirstChildValue (propertyElement, 'MaterialList', 'file');
                    if (matFile) {
                        appearanceColor = this.ParseMaterialListStream (matFile);
                    }
                }
            }

            let resolved = appearanceColor || diffuseColor || shapeColor;
            if (resolved !== null) {
                if (explicitTransp !== null && resolved.a === 255) {
                    resolved.a = Math.max (0, Math.min (255, Math.round ((1.0 - explicitTransp) * 255.0)));
                }
                object.color = resolved;
            }
        }

        return true;
    }

    ResolveHierarchy ()
    {
        for (let object of this.objectData.values ()) {
            if (object.IsBodyOrOrigin ()) {
                for (let childName of object.groupChildren) {
                    let child = this.objectData.get (childName);
                    if (child) {
                        child.ownedByBodyOrOrigin = true;
                    }
                }
            } else if (object.IsContainer ()) {
                for (let childName of object.groupChildren) {
                    let child = this.objectData.get (childName);
                    if (child) {
                        child.parentContainers.push (object);
                    }
                }
            }
        }
    }

    AreAncestorsVisible (object)
    {
        let visited = new Set ();
        let queue = [...object.parentContainers];
        while (queue.length > 0) {
            let parent = queue.pop ();
            if (visited.has (parent.name)) {
                continue;
            }
            visited.add (parent.name);
            if (!parent.isVisible) {
                return false;
            }
            for (let gp of parent.parentContainers) {
                queue.push (gp);
            }
        }
        return true;
    }

    ComputeAncestorMatrix (object)
    {
        // OV.Matrix 为行向量右乘约定：local.MultiplyMatrix(parent) 表示先施加 local 再施加 parent
        let acc = new Matrix ().CreateIdentity ();
        let curr = object;
        let visited = new Set ();
        while (curr.parentContainers.length > 0) {
            let parent = curr.parentContainers[0];
            if (visited.has (parent.name)) {
                break;
            }
            visited.add (parent.name);
            acc = acc.MultiplyMatrix (parent.placementMatrix);
            curr = parent;
        }
        return acc;
    }

    ResolveLinkTarget (linkObj)
    {
        let curr = linkObj;
        let visited = new Set ([linkObj.name]);
        while (curr && curr.IsLink () && curr.linkedObjectName) {
            if (visited.has (curr.linkedObjectName)) {
                return null;
            }
            visited.add (curr.linkedObjectName);
            curr = this.objectData.get (curr.linkedObjectName) || null;
        }
        return curr;
    }

    GetRenderInstances ()
    {
        let instances = [];
        for (let objectName of this.objectNames) {
            let object = this.objectData.get (objectName);
            if (!object.isVisible || !this.AreAncestorsVisible (object)) {
                continue;
            }

            if (object.IsLink ()) {
                let target = this.ResolveLinkTarget (object);
                if (!target || !target.IsGeometricPart () || !target.fileContent) {
                    continue;
                }
                let localMat = object.placementMatrix.Clone ();
                if (!object.linkTransform && !target.placementMatrix.IsIdentity ()) {
                    let invTarget = target.placementMatrix.Invert ();
                    if (invTarget !== null) {
                        localMat = invTarget.MultiplyMatrix (localMat);
                    }
                }
                let worldMat = localMat.MultiplyMatrix (this.ComputeAncestorMatrix (object));
                let color = (object.overrideMaterial && object.color !== null) ? object.color : (target.color || object.color);
                instances.push ({
                    instanceName : object.name,
                    shapeName : object.shapeName || target.shapeName || object.name,
                    fileName : target.fileName,
                    fileContent : target.fileContent,
                    color : color,
                    matrix : worldMat,
                    properties : object.properties || target.properties
                });
            } else if (object.IsGeometricPart ()) {
                if (object.ownedByBodyOrOrigin || object.fileContent === null) {
                    continue;
                }
                if (object.name.startsWith ('WPProxy') || object.name.startsWith ('Section')) {
                    continue;
                }
                let worldMat = this.ComputeAncestorMatrix (object);
                instances.push ({
                    instanceName : object.name,
                    shapeName : object.shapeName || object.name,
                    fileName : object.fileName,
                    fileContent : object.fileContent,
                    color : object.color,
                    matrix : worldMat,
                    properties : object.properties
                });
            }
        }
        return instances;
    }

    GetPropertiesFromElement (propertiesElement, propertyGroup)
    {
        let propertyElements = propertiesElement.getElementsByTagName ('Property');
        for (let propertyElement of propertyElements) {
            let propertyName = propertyElement.getAttribute ('name');
            let propertyType = propertyElement.getAttribute ('type');

            let property = null;
            if (propertyType === 'App::PropertyBool') {
                let propertyValue = this.GetFirstChildValue (propertyElement, 'String', 'bool');
                if (propertyValue !== null && propertyValue.length > 0) {
                    property = new Property (PropertyType.Boolean, propertyName, propertyValue === 'true');
                }
            } else if (propertyType === 'App::PropertyInteger') {
                let propertyValue = this.GetFirstChildValue (propertyElement, 'Integer', 'value');
                if (propertyValue !== null && propertyValue.length > 0) {
                    property = new Property (PropertyType.Integer, propertyName, parseInt (propertyValue));
                }
            } else if (propertyType === 'App::PropertyString') {
                let propertyValue = this.GetFirstChildValue (propertyElement, 'String', 'value');
                if (propertyValue !== null && propertyValue.length > 0) {
                    property = new Property (PropertyType.Text, propertyName, propertyValue);
                }
            } else if (propertyType === 'App::PropertyUUID') {
                let propertyValue = this.GetFirstChildValue (propertyElement, 'Uuid', 'value');
                if (propertyValue !== null && propertyValue.length > 0) {
                    property = new Property (PropertyType.Text, propertyName, propertyValue);
                }
            } else if (propertyType === 'App::PropertyFloat' || propertyType === 'App::PropertyLength' || propertyType === 'App::PropertyDistance' || propertyType === 'App::PropertyArea' || propertyType === 'App::PropertyVolume') {
                let propertyValue = this.GetFirstChildValue (propertyElement, 'Float', 'value');
                if (propertyValue !== null && propertyValue.length > 0) {
                    property = new Property (PropertyType.Number, propertyName, parseFloat (propertyValue));
                }
            }
            if (property !== null) {
                propertyGroup.AddProperty (property);
            }
        }
    }

    GetXMLContent (xmlFileName)
    {
        if (!this.HasFile (xmlFileName)) {
            return null;
        }
        let xmlString = ArrayBufferToUtf8String (this.files[xmlFileName]);
        return ParseXmlDocument (xmlString);
    }

    GetFirstChildValue (element, childTagName, childAttribute)
    {
        let childObjects = element.getElementsByTagName (childTagName);
        if (childObjects.length === 0) {
            return null;
        }
        return childObjects[0].getAttribute (childAttribute);
    }
}

export class ImporterFcstd extends ImporterBase
{
    constructor ()
    {
        super ();
        this.worker = null;
        this.document = null;
    }

    CanImportExtension (extension)
    {
        return extension === 'fcstd';
    }

    GetUpDirection ()
    {
        return Direction.Z;
    }

    ClearContent ()
    {
        if (this.worker !== null) {
            this.worker.terminate ();
            this.worker = null;
        }
        this.document = null;
    }

    ResetContent ()
    {
        this.worker = null;
        this.document = new FreeCadDocument ();
    }

    ExtractRenderInstances (fileContent)
    {
        let doc = new FreeCadDocument ();
        let result = doc.Init (fileContent);
        if (result !== DocumentInitResult.Success) {
            return [];
        }
        return doc.GetRenderInstances ();
    }

    ImportContent (fileContent, onFinish)
    {
        let result = this.document.Init (fileContent);
        if (result === DocumentInitResult.NoDocumentXml) {
            this.SetError (Loc ('No Document.xml found.'));
            onFinish ();
            return;
        }

        if (this.document.properties !== null && this.document.properties.PropertyCount () > 0) {
            this.model.AddPropertyGroup (this.document.properties);
        }

        let instances = this.document.GetRenderInstances ();
        if (instances.length === 0) {
            this.SetError (Loc ('No importable object found.'));
            onFinish ();
            return;
        }

        this.ConvertInstances (instances, onFinish);
    }

    ConvertInstances (instances, onFinish)
    {
        // 按底层 B-Rep 文件名去重，多个 App::Link 引用同一零件时只调用一次 OCCT 三角化
        let uniqueShapes = [];
        let fileNameToIndex = new Map ();
        for (let inst of instances) {
            if (!fileNameToIndex.has (inst.fileName)) {
                fileNameToIndex.set (inst.fileName, uniqueShapes.length);
                uniqueShapes.push ({
                    fileName : inst.fileName,
                    fileContent : inst.fileContent,
                    result : null
                });
            }
        }

        CreateOcctWorker ().then ((worker) => {
            this.worker = worker;
            let convertedCount = 0;

            let processNextOrFinish = (resultContent) => {
                uniqueShapes[convertedCount].result = resultContent;
                convertedCount += 1;
                if (convertedCount === uniqueShapes.length) {
                    let colorToMaterial = new ColorToMaterialConverter (this.model);
                    for (let inst of instances) {
                        let shapeEntry = uniqueShapes[fileNameToIndex.get (inst.fileName)];
                        if (shapeEntry.result !== null) {
                            this.InstantiateConvertedObject (inst, shapeEntry.result, colorToMaterial);
                        }
                    }
                    onFinish ();
                } else {
                    this.worker.postMessage ({
                        format : 'brep',
                        buffer : uniqueShapes[convertedCount].fileContent
                    });
                }
            };

            this.worker.addEventListener ('message', (ev) => {
                processNextOrFinish (ev.data);
            });
            this.worker.addEventListener ('error', () => {
                processNextOrFinish (null);
            });

            this.worker.postMessage ({
                format : 'brep',
                buffer : uniqueShapes[0].fileContent
            });
        }).catch (() => {
            this.SetError (Loc ('Failed to load occt-import-js.'));
            onFinish ();
        });
    }

    InstantiateConvertedObject (inst, resultContent, colorToMaterial)
    {
        if (!resultContent.success || resultContent.meshes.length === 0) {
            return;
        }

        let objectNode = new Node ();
        if (inst.shapeName !== null) {
            objectNode.SetName (inst.shapeName);
        }
        if (inst.matrix && !inst.matrix.IsIdentity ()) {
            objectNode.SetTransformation (new Transformation (inst.matrix));
        }

        let objectMeshIndex = 1;
        for (let resultMesh of resultContent.meshes) {
            let materialIndex = null;
            if (inst.color !== null && inst.color !== undefined) {
                materialIndex = colorToMaterial.GetMaterialIndex (
                    inst.color.r,
                    inst.color.g,
                    inst.color.b,
                    inst.color.a
                );
            }
            let mesh = ConvertThreeGeometryToMesh (resultMesh, materialIndex, null);
            if (inst.shapeName !== null) {
                let indexString = objectMeshIndex.toString ().padStart (3, '0');
                mesh.SetName (inst.shapeName + ' ' + indexString);
            }

            if (inst.properties !== null && inst.properties !== undefined && inst.properties.PropertyCount () > 0) {
                mesh.AddPropertyGroup (inst.properties);
            }

            let meshIndex = this.model.AddMesh (mesh);
            objectNode.AddMeshIndex (meshIndex);
            objectMeshIndex += 1;
        }

        let rootNode = this.model.GetRootNode ();
        rootNode.AddChildNode (objectNode);
    }
}
