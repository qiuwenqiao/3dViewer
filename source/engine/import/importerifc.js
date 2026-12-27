//////////////////////////////////////////////////////////////////////////
//Desc:  将 IFC 构件网格、表面材质和属性集转换为查看器的米制模型。
import { ReadBytes } from '../io/rangeinput.js';
import { Vector3 } from 'three';
import { Coord3D } from '../geometry/coord3d.js';
import { Direction } from '../geometry/geometry.js';
import { Matrix } from '../geometry/matrix.js';
import { Transformation } from '../geometry/transformation.js';
import { RGBColorFromFloatComponents } from '../model/color.js';
import { Mesh } from '../model/mesh.js';
import { Property, PropertyGroup, PropertyType } from '../model/property.js';
import { Unit } from '../model/unit.js';
import { Triangle } from '../model/triangle.js';
import { HasClippedArcs, IfcIds, IfcMillimeterUnit, OpeningPlaneTolerance, PrepareIfcGeometry } from './ifcgeometry.js';
import { ImporterBase } from './importerbase.js';
import { ColorToMaterialConverter, LoadExternalLibrary } from './importerutils.js';
import { Loc, FLoc } from '../core/localization.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  根据局部法线辨别内核交付的共享索引是否已经翻面。
//Params: [IN] vertices 每个顶点依次包含三个坐标和三个法向分量
//        [IN] indices 局部三角形索引
//Result: 面序与局部法向相反时返回 true，退化面不用于判断
//Note:  内核对每个镜像实例翻转一次共用索引，同一网格的最终面序与实例数量有关。
function ReversedIndices (vertices, indices)
{
    const a = new Vector3 (), b = new Vector3 (), c = new Vector3 (), normal = new Vector3 ();
    for (let i = 0; i < indices.length; i += 3) {
        a.fromArray (vertices, 6 * indices[i]);
        b.fromArray (vertices, 6 * indices[i + 1]).sub (a);
        c.fromArray (vertices, 6 * indices[i + 2]).sub (a);
        normal.fromArray (vertices, 6 * indices[i] + 3);
        const dot = b.cross (c).dot (normal);
        if (dot !== 0) return dot < 0;
    }
    return false;
}

export class ImporterIfc extends ImporterBase
{
    constructor ()
    {
        super ();
        this.ifc = null;
    }

    CanImportExtension (extension)
    {
        return extension === 'ifc';
    }

    GetUpDirection ()
    {
        return Direction.Y;
    }

    ClearContent ()
    {
        this.expressIDToMesh = null;
        this.colorToMaterial = null;
    }

    ResetContent ()
    {
        this.expressIDToMesh = new Map ();
        this.colorToMaterial = new ColorToMaterialConverter (this.model);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  初始化浏览器内核并将初始化或解析错误传回导入队列。
    //Params: [IN] fileContent IFC 文件字节
    //        [IN] onFinish 本次导入的完成通知
    async ImportContent (fileContent, onFinish)
    {
        try {
            if (this.ifc === null) {
                await LoadExternalLibrary ('webifc');
                const api = new WebIFC.IfcAPI ();
                // 网站随包发布单线程 WASM，跨域隔离页面也使用同一份内核。
                await api.Init (undefined, true);
                this.ifc = api;
            }
            this.ImportIfcContent (fileContent);
        } catch (error) {
            this.SetError (error?.message || Loc ('Failed to load web-ifc.'));
        }
        onFinish ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按构件读取已经扣除洞口的实体，导入完成后释放原始模型。
    //Params: [IN] fileContent IFC 文件字节
    ImportIfcContent (fileContent)
    {
        //////////////////////////////////////////////////////////////////////////
        //Desc:  每次重开模型都从同一受控句柄按内核请求取数，文件尾返回空数组。
        //Params: [IN] settings 当前几何精度和坐标设置
        //Result: 成功时为内核模型编号，负值表示格式错误。
        const open = settings => {
            if (!fileContent.readAt) return this.ifc.OpenModel (new Uint8Array (fileContent), settings);
            return this.ifc.OpenModelFromCallback ((offset, size) => {
                if (offset >= fileContent.byteLength) return new Uint8Array ();
                // 首次先交付 ISO-10303-21; 交换文件标识，随后按内核游标继续交付正文。
                const limit = offset === 0 ? 13 : 16384;
                return ReadBytes (fileContent, offset, Math.min (size, limit, fileContent.byteLength - offset));
            }, settings);
        };
        let modelID = open ({
            COORDINATE_TO_ORIGIN : true,
            // 内核按含首尾重合点的采样数生成圆周，保留 64 个等分区间。
            CIRCLE_SEGMENTS : 65
        });
        if (modelID < 0) {
            this.SetError (Loc ('Failed to open IFC model.'));
            return;
        }
        try {
            // 圆弧扫掠同时细分路径和截面。以每个扫掠含一个圆弧估算，
            // 将密集配筋的这部分开销限制在约两百万个三角形，避免耗尽浏览器堆。
            const count = IfcIds (this.ifc, modelID, WebIFC.IFCSWEPTDISKSOLID).length;
            const budget = Math.sqrt (2000000 / (2 * Math.max (1, count)));
            const segments = Math.max (16, 4 * Math.floor (budget / 4));
            let millimeter = IfcMillimeterUnit (this.ifc, modelID);
            // 仅对毫米模型的两个拉伸体相减放宽平面公差，避免改变多面体和连续布尔运算的三角化。
            const hasCut = millimeter && IfcIds (this.ifc, modelID, WebIFC.IFCBOOLEANRESULT).some (id => {
                const cut = this.ifc.GetLine (modelID, id);
                return cut.Operator.value === 'DIFFERENCE' &&
                    this.ifc.GetLineType (modelID, cut.FirstOperand.value) === WebIFC.IFCEXTRUDEDAREASOLID &&
                    this.ifc.GetLineType (modelID, cut.SecondOperand.value) === WebIFC.IFCEXTRUDEDAREASOLID;
            });
            const tolerance = hasCut ? 0.01 : OpeningPlaneTolerance (this.ifc, modelID);
            if (segments < 64 || tolerance !== 0.0001) {
                this.ifc.CloseModel (modelID);
                modelID = -1;
                modelID = open ({
                    COORDINATE_TO_ORIGIN : true,
                    CIRCLE_SEGMENTS : Math.min (64, segments) + 1,
                    // 平面偏差按源文件单位计量。毫米模型中近共面的等厚切体会留下微米级薄片。
                    TOLERANCE_PLANE_DEVIATION : tolerance
                });
                if (modelID < 0) {
                    this.SetError (Loc ('Failed to open IFC model.'));
                    return;
                }
                // 重新打开后单位记录也恢复为源文件内容，需要在新模型中重新解析。
                millimeter = IfcMillimeterUnit (this.ifc, modelID);
            }
            PrepareIfcGeometry (this.ifc, modelID);
            let scale = 1;
            if (millimeter && (count || HasClippedArcs (this.ifc, modelID))) {
                // 内核按米制距离合并短弧段，毫米级扫掠和半空间裁剪会丢失连续边界。
                // 保持原坐标量级完成几何运算，应用所有实例变换后再统一转米。
                millimeter.Prefix = null;
                this.ifc.WriteLine (modelID, millimeter);
                scale = 0.001;
            }
            this.model.SetUnit (Unit.Meter);
            this.ifc.StreamAllMeshes (modelID, (ifcMesh) => {
                if (ifcMesh.geometries.size () > 0) {
                    this.ImportIfcMesh (modelID, ifcMesh, scale);
                }
            });
            this.ImportProperties (modelID);
        } finally {
            if (modelID >= 0) {
                this.ifc.CloseModel (modelID);
            }
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将构件各部分的局部顶点变换到场景坐标并合并索引。
    //Params: [IN] modelID 当前打开的 IFC 模型编号
    //        [IN] ifcMesh 内核回调提供的构件几何
    //        [IN] scale 场景坐标到米的换算系数
    ImportIfcMesh (modelID, ifcMesh, scale)
    {
        let mesh = new Mesh ();
        mesh.SetName (FLoc ('Mesh {0}', ifcMesh.expressID.toString ()));

        let vertexOffset = 0;
        const ifcGeometries = ifcMesh.geometries;
        for (let geometryIndex = 0; geometryIndex < ifcGeometries.size (); geometryIndex++) {
            const ifcGeometry = ifcGeometries.get (geometryIndex);
            const ifcGeometryData = this.ifc.GetGeometry (modelID, ifcGeometry.geometryExpressID);
            const ifcVertices = this.ifc.GetVertexArray (ifcGeometryData.GetVertexData (), ifcGeometryData.GetVertexDataSize ());
            const ifcIndices = this.ifc.GetIndexArray (ifcGeometryData.GetIndexData (), ifcGeometryData.GetIndexDataSize ());
            // 两组数据均已复制到 JS 数组，无需在 WASM 堆中继续持有几何。
            ifcGeometryData.delete ();
            const materialIndex = this.GetMaterialIndexByColor (ifcGeometry.color);
            const matrix = new Matrix (ifcGeometry.flatTransformation);
            const transformation = new Transformation (matrix);

            for (let i = 0; i < ifcVertices.length; i += 6) {
                const x = ifcVertices[i];
                const y = ifcVertices[i + 1];
                const z = ifcVertices[i + 2];
                const coord = new Coord3D (x, y, z);
                const transformed = transformation.TransformCoord3D (coord);
                transformed.MultiplyScalar (scale);
                mesh.AddVertex (transformed);
            }
            // 在实例坐标中恢复外向面序，普通和镜像实例不能共用翻面后的方向。
            const reverse = (matrix.Determinant () < 0) !== ReversedIndices (ifcVertices, ifcIndices);
            for (let i = 0; i < ifcIndices.length; i += 3) {
                const v0 = ifcIndices[i];
                const v1 = ifcIndices[i + 1];
                const v2 = ifcIndices[i + 2];
                const triangle = new Triangle (
                    vertexOffset + v0,
                    vertexOffset + (reverse ? v2 : v1),
                    vertexOffset + (reverse ? v1 : v2)
                );
                triangle.SetMaterial (materialIndex);
                mesh.AddTriangle (triangle);
            }
            vertexOffset += ifcVertices.length / 6;
        }

        this.expressIDToMesh.set (ifcMesh.expressID, mesh);
        this.model.AddMeshToRootNode (mesh);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  关联建筑和可见构件的单值属性。
    //Params: [IN] modelID 当前打开的 IFC 模型编号
    ImportProperties (modelID)
    {
        const relationIds = IfcIds (this.ifc, modelID, WebIFC.IFCRELDEFINESBYPROPERTIES);
        for (const relID of relationIds) {
            const rel = this.ifc.GetLine (modelID, relID);
            if (!rel?.RelatingPropertyDefinition || !rel.RelatedObjects) continue;
            // IFC4 允许一条关联携带多个属性集，内核将整组编号放在同一个引用中。
            const definition = rel.RelatingPropertyDefinition.value;
            const ids = Array.isArray (definition) ? definition : [definition];
            rel.RelatedObjects.forEach ((objectRelID) => {
                if (!objectRelID?.value) return;
                let element = null;
                if (this.expressIDToMesh.has (objectRelID.value)) {
                    element = this.expressIDToMesh.get (objectRelID.value);
                } else if (this.ifc.GetLineType (modelID, objectRelID.value) === WebIFC.IFCBUILDING) {
                    // 洞口等非显示对象没有网格，只需判断类型，不能递归展开其几何引用。
                    element = this.model;
                }
                if (element === null) {
                    return;
                }
                for (const id of ids) {
                    if (!id) continue;
                    const propSet = this.ifc.GetLine (modelID, id, true);
                    if (propSet?.HasProperties) {
                        this.ImportPropertySet (element, propSet);
                    }
                }
            });
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将单值属性按 IFC 声明类型转换为查看器属性，保留布尔假值。
    //Params: [IN/OUT] element 属性所属的模型或构件
    //        [IN] propSet 已展开的属性集
    ImportPropertySet (element, propSet)
    {
        let propertyGroup = new PropertyGroup (propSet.Name.value);
        propSet.HasProperties.forEach ((property) => {
            if (!property || !property.Name) {
                return;
            }
            if (!property.NominalValue || !property.NominalValue.constructor) {
                return;
            }
            if (property.type !== WebIFC.IFCPROPERTYSINGLEVALUE) {
                return;
            }
            let propertyName = this.GetIFCString (property.Name.value);
            let elemProperty = null;
            switch (property.NominalValue.constructor.name) {
                case 'IfcText':
                case 'IfcLabel':
                case 'IfcIdentifier':
                    elemProperty = new Property (PropertyType.Text, propertyName, this.GetIFCString (property.NominalValue.value));
                    break;
                case 'IfcBoolean':
                case 'IfcLogical':
                    if (typeof property.NominalValue.value === 'boolean') {
                        elemProperty = new Property (PropertyType.Boolean, propertyName, property.NominalValue.value);
                    } else {
                        elemProperty = new Property (PropertyType.Text, propertyName, Loc ('Unknown'));
                    }
                    break;
                case 'IfcInteger':
                case 'IfcCountMeasure':
                    elemProperty = new Property (PropertyType.Integer, propertyName, property.NominalValue.value);
                    break;
                case 'IfcReal':
                case 'IfcLengthMeasure':
                case 'IfcPositiveLengthMeasure':
                case 'IfcAreaMeasure':
                case 'IfcVolumeMeasure':
                case 'IfcRatioMeasure':
                case 'IfcPositiveRatioMeasure':
                case 'IfcMassMeasure':
                case 'IfcMassPerLengthMeasure':
                case 'IfcPlaneAngleMeasure':
                case 'IfcThermalTransmittanceMeasure':
                    elemProperty = new Property (PropertyType.Number, propertyName, property.NominalValue.value);
                    break;
                default:
                    break;
            }
            if (elemProperty !== null) {
                propertyGroup.AddProperty (elemProperty);
            }
        });
        if (propertyGroup.PropertyCount () > 0) {
            element.AddPropertyGroup (propertyGroup);
        }
    }

    GetMaterialIndexByColor (ifcColor)
    {
        const color = RGBColorFromFloatComponents (ifcColor.x, ifcColor.y, ifcColor.z);
        const alpha = parseInt (ifcColor.w * 255.0, 10);
        return this.colorToMaterial.GetMaterialIndex (color.r, color.g, color.b, alpha);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  统一处理空字符串和带类型但未赋值的 IFCTEXT($)、IFCLABEL($)。
    //Params: [IN] ifcString 内核返回的文本，未赋值时为 null
    //Result: 解码后的显示文本，空值显示为短横线
    GetIFCString (ifcString)
    {
        let decoded = this.DecodeIFCString (ifcString ?? '');
        if (decoded.length === 0) {
            decoded = '-';
        }
        return decoded;
    }

    DecodeIFCString (ifcString)
    {
        // TODO: https://github.com/tomvandig/web-ifc/issues/58
        const ifcUnicodeRegEx = /\\X2\\(.*?)\\X0\\/uig;
        let resultString = ifcString;
        let match = ifcUnicodeRegEx.exec (ifcString);
        while (match) {
            const unicodeChar = String.fromCharCode (parseInt (match[1], 16));
            resultString = resultString.replace (match[0], unicodeChar);
            match = ifcUnicodeRegEx.exec (ifcString);
        }
        return resultString;
    }
}
