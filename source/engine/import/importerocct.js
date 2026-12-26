//////////////////////////////////////////////////////////////////////////
//Desc:  将 OCCT 解析的 STEP、IGES 和 BREP 装配、网格与面材质导入查看器。
import { Direction } from '../geometry/geometry.js';
import { Node } from '../model/node.js';
import { LinearToSRGB, RGBColorFromFloatComponents } from '../model/color.js';
import { ConvertThreeGeometryToMesh } from '../threejs/threeutils.js';
import { ImporterBase } from './importerbase.js';
import { RefineStepSurfaces } from './stepmesh.js';
import { RestoreStepStyles } from './stepstyles.js';
import { ColorToMaterialConverter, CreateOcctWorker } from './importerutils.js';
import { Unit } from '../model/unit.js';
import { Loc } from '../core/localization.js';

export class ImporterOcct extends ImporterBase
{
    constructor ()
    {
        super ();
		this.worker = null;
    }

    CanImportExtension (extension)
    {
        return extension === 'stp' || extension === 'step' || extension === 'igs' || extension === 'iges' || extension === 'brp' || extension === 'brep';
    }

    GetUpDirection ()
    {
        return Direction.Y;
    }

	ClearContent ()
	{
        if (this.worker !== null) {
            this.worker.terminate ();
            this.worker = null;
        }
	}

    ResetContent ()
    {
        this.worker = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  调用 OCCT 工作线程生成网格，在导入材质前补齐 STEP 样式。
    //Params: [IN] fileContent 模型文件缓冲区
    //        [IN] onFinish 解析结束回调
    ImportContent (fileContent, onFinish)
    {
        CreateOcctWorker ().then ((worker) => {
            this.worker = worker;
            this.worker.addEventListener ('message', async (ev) => {
                if (format === 'step' && ev.data.success) {
                    await RestoreStepStyles (fileBuffer, ev.data, buffer => new Promise (resolve => {
                        worker.addEventListener ('message', event => resolve (event.data), { once: true });
                        worker.postMessage ({ format, buffer, params });
                    }));
                }
                this.ImportResultJson (ev.data, onFinish);
            }, { once: true });
            this.worker.addEventListener ('error', (ev) => {
                this.SetError (Loc ('Failed to load occt-import-js.'));
                onFinish ();
            });

            let format = null;
            if (this.extension === 'stp' || this.extension === 'step') {
                format = 'step';
            } else if (this.extension === 'igs' || this.extension === 'iges') {
                format = 'iges';
            } else if (this.extension === 'brp' || this.extension === 'brep') {
                format = 'brep';
            } else {
                onFinish ();
                return;
            }

            if (format === 'step' || format === 'iges') {
                this.model.SetUnit (Unit.Millimeter);
            }

            let params = {
                linearUnit: 'millimeter',
                linearDeflectionType: 'bounding_box_ratio',
                linearDeflection: 0.001,
                // 螺旋 B 样条可能满足弦高限制却在中段塌缩，需同时限制法向转角。
                angularDeflection: format === 'step' ? 0.2 : 0.5
            };
            let fileBuffer = new Uint8Array (fileContent);
            if (format === 'step') {
                fileBuffer = RefineStepSurfaces (fileBuffer);
            }
            this.worker.postMessage ({
                format : format,
                buffer : fileBuffer,
                params : params
            });
        }).catch (() => {
            this.SetError (Loc ('Failed to load occt-import-js.'));
            onFinish ();
        });
    }

	ImportResultJson (resultContent, onFinish)
	{
        if (!resultContent.success) {
            onFinish ();
            return;
        }
        let colorToMaterial = new ColorToMaterialConverter (this.model);
        let rootNode = this.model.GetRootNode ();
        this.ImportNode (resultContent, resultContent.root, rootNode, colorToMaterial);
        onFinish ();
	}

    ImportNode (resultContent, occtNode, parentNode, colorToMaterial)
    {
        for (let nodeMeshIndex of occtNode.meshes) {
            let occtMesh = resultContent.meshes[nodeMeshIndex];
            let mesh = this.ImportMesh (occtMesh, colorToMaterial);
            let meshIndex = this.model.AddMesh (mesh);
            parentNode.AddMeshIndex (meshIndex);
        }
        for (let childOcctNode of occtNode.children) {
            let childNode = new Node ();
            childNode.SetName (childOcctNode.name);
            parentNode.AddChildNode (childNode);
            this.ImportNode (resultContent, childOcctNode, childNode, colorToMaterial);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将 OCCT 线性颜色还原为查看器材质使用的 sRGB 字节。
    //Params: [IN] source 带线性 RGB 和可选不透明度字节的实体或面
    //        [IN/OUT] colorToMaterial 当前模型的材质缓存
    //Result: 模型中的材质索引
    GetMaterialIndex (source, colorToMaterial)
    {
        // 必须先转色再量化，否则暗色分量可能被提前舍入为零。
        const color = RGBColorFromFloatComponents (...source.color.map (LinearToSRGB));
        return colorToMaterial.GetMaterialIndex (color.r, color.g, color.b, source.alpha);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  导入实体网格并按 OCCT 的三角形区间覆盖单独指定的面材质。
    //Params: [IN] occtMesh 带面分组的三角网格
    //        [IN/OUT] colorToMaterial 当前模型的材质缓存
    //Result: 已分配材质的网格
    ImportMesh (occtMesh, colorToMaterial)
    {
        let materialIndex = null;
        if (occtMesh.color) {
            materialIndex = this.GetMaterialIndex (occtMesh, colorToMaterial);
        }
        let mesh = ConvertThreeGeometryToMesh (occtMesh, materialIndex, null);
        if (occtMesh.name) {
            mesh.SetName (occtMesh.name);
        }
        for (let brepFace of occtMesh.brep_faces) {
            if (brepFace.color === null) {
                continue;
            }
            let faceMaterialIndex = this.GetMaterialIndex (brepFace, colorToMaterial);
            for (let i = brepFace.first; i <= brepFace.last; i++) {
                let triangle = mesh.GetTriangle (i);
                triangle.SetMaterial (faceMaterialIndex);
            }
        }
        return mesh;
    }
}
