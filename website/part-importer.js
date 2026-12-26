//////////////////////////////////////////////////////////////////////////
//Desc:  为 Online3DViewer 注册 Inventor 和 SolidWorks 零件导入器。

{
    const workerUrl = new URL('part-worker.js?v=3', document.currentScript.src);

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
                            solid: data.solid,
                            color: [colors[c], colors[c + 1], colors[c + 2], colors[c + 3]]
                        });
                    }
                    const mesh = {
                        name: this.name,
                        attributes,
                        index: {array: data.indices},
                        threadRanges: data.threadRanges,
                        threadV: data.threadV,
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
        //Desc:  用文件提供的轴向纹理坐标表示装饰螺纹，保留螺杆本身的圆柱面用于量测。
        //Params: [IN] source 网格、颜色和螺纹分面区间
        //        [IN/OUT] colorToMaterial 普通面材质缓存
        //Result: 仅在有螺纹标记的面上使用重复纹理的网格
        ImportMesh (source, colorToMaterial) {
            const mesh = super.ImportMesh(source, colorToMaterial);
            const {threadRanges, threadV} = source;
            if (!threadRanges?.length) {
                return mesh;
            }
            // Thread 是系统纹理名称，文件没有嵌入位图。一个灰度周期表示牙底、牙侧和牙顶。
            const map = new OV.Engine.TextureMap();
            map.name = 'Thread.svg';
            map.mimeType = 'image/svg+xml';
            map.buffer = new TextEncoder().encode(
                '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="64">' +
                '<linearGradient id="profile" x2="0" y2="1"><stop stop-color="#181818"/>' +
                '<stop offset=".4" stop-color="#777"/><stop offset=".6" stop-color="#ddd"/>' +
                '<stop offset="1" stop-color="#181818"/></linearGradient>' +
                '<rect width="8" height="64" fill="url(#profile)"/></svg>'
            ).buffer;
            const material = new OV.Engine.PhongMaterial();
            material.name = 'Thread';
            material.color = new OV.Engine.RGBColor(255, 255, 255);
            material.diffuseMap = map;
            const index = this.model.AddMaterial(material);
            for (const v of threadV) {
                mesh.AddTextureUV(new OV.Engine.Coord2D(0.5, v));
            }
            for (let i = 0; i < threadRanges.length; i += 4) {
                const offset = threadRanges[i + 3] - threadRanges[i + 2];
                for (let j = threadRanges[i]; j < threadRanges[i + 1]; j++) {
                    const triangle = mesh.GetTriangle(j);
                    triangle.SetMaterial(index);
                    triangle.SetTextureUVs(triangle.v0 + offset, triangle.v1 + offset, triangle.v2 + offset);
                }
            }
            return mesh;
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  将零件面颜色与不透明度转换为查看器材质。
        //Params: [IN] source 工作线程提供的归一化 RGBA 面颜色
        //        [IN/OUT] colorToMaterial 当前模型的材质缓存
        //Result: 与面颜色对应的材质索引
        GetMaterialIndex (source, colorToMaterial) {
            const [r, g, b, opacity = 1] = source.color;
            const alpha = Math.max(0, Math.min(255, Math.round(opacity * 255)));
            // SolidWorks 的 COLORREF 已经是 sRGB。Inventor 不透明面沿用原线性颜色转换。
            if (this.extension !== 'sldprt' && alpha === 255) {
                return super.GetMaterialIndex(source, colorToMaterial);
            }
            const rgb = OV.Engine.RGBColorFromFloatComponents(r, g, b);
            const index = colorToMaterial.GetMaterialIndex(rgb.r, rgb.g, rgb.b, alpha === 255 ? undefined : alpha);
            // 封闭板件的正反面同时参与混合会把 30% 的不透明度叠加至 51%。
            if (source.solid && alpha < 255) {
                this.model.GetMaterial(index).doubleSided = false;
            }
            return index;
        }
    }

    window.PartImporter = PartImporter;
}
