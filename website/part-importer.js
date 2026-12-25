//////////////////////////////////////////////////////////////////////////
//Desc:  为 Online3DViewer 注册 Inventor 和 SolidWorks 零件导入器。

{
    const workerUrl = new URL('part-worker.js?v=2', document.currentScript.src);

    class PartImporter extends OV.Engine.ImporterOcct {
        //////////////////////////////////////////////////////////////////////////
        //Desc:  仅接管独立零件，装配体还需要解析外部引用与实例变换。
        //Params: [IN] extension 查看器提供的小写扩展名
        //Result: 可以导入该格式时返回 true。
        CanImportExtension (extension) {
            return extension === 'ipt' || extension === 'sldprt';
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  在独立线程解析原文件，复用查看器现有的网格导入和资源释放流程。
        //Params: [IN] content 原文件的 ArrayBuffer，所有权归查看器
        //        [IN] onFinish 导入完成或失败后通知查看器的回调
        ImportContent (content, onFinish) {
            try {
                this.worker = new Worker(workerUrl, {type: 'module'});
                this.worker.onerror = this.worker.onmessageerror = () => {
                    this.SetError('零件解析器加载或运行失败。');
                    onFinish();
                };
                this.worker.onmessage = ({data}) => {
                    if (data.error) {
                        this.SetError(data.error);
                        onFinish();
                        return;
                    }

                    // 复用 OCCT 导入器的三角形、法线和分面颜色映射，无需把模型中转成 STEP 或 STL。
                    const attributes = {position: {array: data.positions}};
                    if (data.normals.length) {
                        attributes.normal = {array: data.normals};
                    }
                    const brepFaces = [];
                    const ranges = data.colorRanges || [];
                    const colors = data.colorValues || [];
                    for (let i = 0, c = 0; i + 1 < ranges.length && c + 3 < colors.length; i += 2, c += 4) {
                        brepFaces.push({
                            first: ranges[i],
                            last: ranges[i + 1],
                            color: [colors[c], colors[c + 1], colors[c + 2], colors[c + 3]]
                        });
                    }
                    const mesh = {
                        name: this.name,
                        attributes,
                        index: {array: data.indices},
                        brep_faces: brepFaces
                    };
                    const warning = document.getElementById('part_warning');
                    warning.textContent = data.warning;
                    warning.hidden = !data.warning;
                    this.ImportResultJson({
                        success: true,
                        root: {meshes: [0], children: []},
                        meshes: [mesh]
                    }, onFinish);
                };
                this.worker.postMessage({extension: this.extension, content});
            } catch (error) {
                console.error(error);
                this.SetError('无法启动零件解析器。');
                onFinish();
            }
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  在不破坏不透明面导入逻辑的前提下，为半透明面补充透明度材质映射。
        //Params: [IN] occtMesh 网格和分面颜色区间
        //        [IN] colorToMaterial 查看器材质去重缓存
        //Result: 写入材质索引后的网格对象。
        ImportMesh (occtMesh, colorToMaterial) {
            const translucentFaces = [];
            const opaqueFaces = occtMesh.brep_faces.map(face => {
                if (!face.color || face.color.length < 4) {
                    return face;
                }
                const alpha = Math.max(0, Math.min(255, Math.round(face.color[3] * 255)));
                if (alpha >= 255) {
                    return face;
                }
                translucentFaces.push({first: face.first, last: face.last, color: face.color, alpha});
                return {first: face.first, last: face.last, color: null};
            });
            const mesh = super.ImportMesh({...occtMesh, brep_faces: opaqueFaces}, colorToMaterial);
            for (const face of translucentFaces) {
                const rgb = OV.Engine.RGBColorFromFloatComponents(face.color[0], face.color[1], face.color[2]);
                const materialIndex = colorToMaterial.GetMaterialIndex(rgb.r, rgb.g, rgb.b, face.alpha);
                for (let i = face.first; i <= face.last; i++) {
                    mesh.GetTriangle(i).SetMaterial(materialIndex);
                }
            }
            return mesh;
        }
    }

    window.PartImporter = PartImporter;
}
