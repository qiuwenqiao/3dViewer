//////////////////////////////////////////////////////////////////////////
//Desc:  将 OCCT 解析的 STEP、IGES 和 BREP 装配、网格与面材质导入查看器。
import { Direction } from '../geometry/geometry.js';
import { Node } from '../model/node.js';
import { LinearToSRGB, RGBColorFromFloatComponents } from '../model/color.js';
import { ConvertThreeGeometryToMesh } from '../threejs/threeutils.js';
import { ImporterBase } from './importerbase.js';
import { ApplyIgesLevels, ReadIges, RestoreIgesInstances, SplitIgesStrips } from './iges.js';
import { ImportIgesCurves } from './igescurves.js';
import { PrepareStepGeometry } from './stepgeometry.js';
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
    //Desc:  调用 OCCT 工作线程生成网格，补齐 STEP 样式及 IGES 独立线点。
    //Params: [IN] fileContent 本地模型字节或受控范围句柄
    //        [IN] onFinish 解析结束回调
    ImportContent (fileContent, onFinish)
    {
        CreateOcctWorker ().then ((worker) => {
            this.worker = worker;
            this.worker.addEventListener ('message', async (ev) => {
                if (format === 'step' && !protectedInput && ev.data.success) {
                    await RestoreStepStyles (fileBuffer, ev.data, buffer => new Promise (resolve => {
                        worker.addEventListener ('message', event => resolve (event.data), { once: true });
                        worker.postMessage ({ format, buffer, params });
                    }));
                    // 装配件端面可能与安装面等深。按实例次序覆盖，避免材质创建顺序决定遮挡。
                    // 透明面仍需由渲染器按相机距离排序。
                    for (const [index, mesh] of ev.data.meshes.entries ()) {
                        if (mesh.alpha == null && !mesh.brep_faces.some (face => face.alpha != null)) mesh.renderOrder = index;
                    }
                }
                this.ImportResultJson (ev.data, onFinish, iges);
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
            const protectedInput = Boolean (fileContent.readAt);
            let fileBuffer = protectedInput ? fileContent : new Uint8Array (fileContent);
            let iges = null, strips = null;
            if (format === 'step' && !protectedInput) {
                fileBuffer = PrepareStepGeometry (RefineStepSurfaces (fileBuffer), params);
            } else if (format === 'iges') {
                iges = ReadIges (fileBuffer);
                strips = SplitIgesStrips (iges);
                if (strips && !strips.buffer) Object.assign (params, strips.params);
                fileBuffer = iges.input;
                // 反复绕行的裁剪面在过密边界采样下会触发 OCCT 网格器长时间细分。
                if (iges.wound) params.linearDeflection = 0.004;
            }
            // 工作线程只接收密文和目录修正。授权句柄绑定当前 WASM，不能跨线程克隆。
            this.worker.postMessage ({
                format : format,
                ciphertext : protectedInput ? fileContent.ciphertext : null,
                buffer : protectedInput && !iges ? null : fileBuffer,
                params : params,
                strips
            });
        }).catch ((error) => {
            this.SetError (error.message || Loc ('Failed to load occt-import-js.'));
            onFinish ();
        });
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  合并工作线程的面网格和独立线点，将解析异常传回加载队列。
    //Params: [IN] resultContent OCCT 工作线程结果
    //        [IN] onFinish 完成回调
    //        [IN] iges IGES 目录，其他格式及零件导入器可省略
    ImportResultJson (resultContent, onFinish, iges = null)
    {
        try {
            if (resultContent.error) {
                this.SetError (resultContent.error);
            } else {
                const materials = new ColorToMaterialConverter (this.model);
                if (resultContent.success) {
                    if (iges) {
                        if (iges.instances.length) RestoreIgesInstances (iges, resultContent);
                        ApplyIgesLevels (iges, resultContent.meshes);
                    }
                    this.ImportNode (resultContent, resultContent.root, this.model.GetRootNode (), materials);
                }
                if (iges) ImportIgesCurves (iges, this.model, materials);
            }
        } catch (error) {
            this.SetError (error.message);
        }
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
        if (occtMesh.renderOrder !== undefined) mesh.renderOrder = occtMesh.renderOrder;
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
