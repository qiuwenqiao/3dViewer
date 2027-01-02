//////////////////////////////////////////////////////////////////////////
//Desc:  为 Online3DViewer 注册 Inventor 和 SolidWorks 零件导入器。

{
    const workerUrl = new URL('part-worker.js?v=26', document.currentScript.src);

    class PartImporter extends OV.Engine.ImporterOcct {
        //////////////////////////////////////////////////////////////////////////
        //Desc:  接管独立零件和 SolidWorks 装配体。
        //Params: [IN] extension 查看器提供的小写扩展名
        //Result: 可以导入该格式时返回 true。
        CanImportExtension (extension) {
            return extension === 'ipt' || extension === 'sldprt' || extension === 'sldasm';
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  在独立线程解析原文件，复用查看器现有的网格导入和资源释放流程。
        //Params: [IN] content 原文件的 ArrayBuffer，所有权归查看器
        //        [IN] onFinish 导入完成或失败后通知查看器的回调
        ImportContent (content, onFinish) {
            const fail = (error, message) => {
                this.ClearContent();
                console.error(error);
                this.SetError(message);
                onFinish();
            };
            try {
                this.worker = new Worker(workerUrl, {type: 'module'});
                this.worker.onerror = this.worker.onmessageerror = (ev) => {
                    this.ClearContent();
                    this.SetWorkerError(ev, '零件解析器加载或运行失败。');
                    onFinish();
                };
                this.worker.onmessage = ({data}) => {
                    if (data.request) {
                        try {
                            this.worker.postMessage({content: this.callbacks.getFileBuffer?.(data.request) || null});
                        } catch (error) {
                            fail(error, '无法读取或发送装配引用的零件。');
                        }
                        return;
                    }
                    this.ClearContent();
                    if (data.error) {
                        this.SetError(data.error);
                        onFinish();
                        return;
                    }

                    const warning = document.getElementById('part_warning');
                    warning.textContent = data.warning;
                    warning.hidden = !data.warning;
                    this.model.assemblyLights = data.lights;
                    this.ImportResultJson({
                        success: true,
                        root: data.instances ? {instances: data.instances} : {meshes: [0], children: []},
                        meshes: (data.meshes || [data]).map(part => this.GetPartMesh(part))
                    }, onFinish);
                };
                this.worker.postMessage({extension: this.extension, content});
            } catch (error) {
                fail(error, '无法启动零件解析器。');
            }
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  转换工作线程传回的局部网格和材质区间。
        //Params: [IN] data 单个零件的网格数据
        //Result: OCCT 导入器使用的网格
        GetPartMesh (data) {
            // 复用 OCCT 导入器的三角形、法线和分面颜色映射，无需把模型中转成 STEP 或 STL。
            const attributes = {position: {array: data.positions}};
            if (data.normals.length) {
                attributes.normal = {array: data.normals};
            }
            const brepFaces = [];
            const ranges = data.colorRanges || [];
            const colors = data.colorValues || [];
            // 同一网格有透明面时，透过前盖能看到背向相机的不透明内壁。
            // 按材质实际使用的 8 位不透明度判断，避免浮点舍入造成显示差异。
            const hasTransparentFaces = data.solid && colors.some((v, i) => i % 4 === 3 && Math.round(v * 255) < 255);
            for (let i = 0, c = 0; i + 1 < ranges.length && c + 3 < colors.length; i += 2, c += 4) {
                brepFaces.push({
                    first: ranges[i],
                    last: ranges[i + 1],
                    solid: data.solid,
                    hasTransparentFaces,
                    specular: this.extension === 'ipt' ? data.specular : data.specular?.subarray(i / 2 * 3, i / 2 * 3 + 3),
                    color: [colors[c], colors[c + 1], colors[c + 2], colors[c + 3]]
                });
            }
            return {
                name: this.name,
                attributes,
                index: {array: data.indices},
                lineStart: data.lineStart,
                lineColors: data.lineColors,
                lineNormals: data.lineNormals,
                linePivots: data.linePivots,
                lineStyles: data.lineStyles,
                weldRadii: data.weldRadii,
                labels: data.labels,
                images: data.images,
                displayOpacity: data.displayOpacity,
                lineEnds: data.lineEnds,
                threadRanges: data.threadRanges,
                threadV: data.threadV,
                brep_faces: brepFaces
            };
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  装配实例共享局部网格，各自的节点持有绝对变换。
        //Params: [IN] result 解码结果
        //        [IN] node 当前节点
        //        [IN/OUT] parent 模型的父节点
        //        [IN/OUT] materials 面材质缓存
        ImportNode (result, node, parent, materials) {
            if (!node.instances) {
                super.ImportNode(result, node, parent, materials);
                return;
            }
            const indices = result.meshes.map(mesh => this.model.AddMesh(this.ImportMesh(mesh, materials)));
            for (const {name, matrix, index} of node.instances) {
                const child = new OV.Engine.Node();
                child.SetName(name);
                child.SetTransformation(new OV.Engine.Transformation(new OV.Engine.Matrix(Array.from(matrix))));
                child.AddMeshIndex(indices[index]);
                parent.AddChildNode(child);
            }
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  组装草图、内嵌图片和装饰螺纹，纹理仅应用于各自的面。
        //Params: [IN] source 网格、折线端点、颜色和逐面纹理
        //        [IN/OUT] colorToMaterial 普通面材质缓存
        //Result: 保留可见折线和三角面材质的网格
        ImportMesh (source, colorToMaterial) {
            const mesh = super.ImportMesh(source, colorToMaterial);
            // SolidWorks 的半透明外壳只混合最近表面。标记随网格传递，避免影响其他格式的分层混合。
            if (this.extension === 'sldprt' || this.extension === 'sldasm') {
                mesh.singleLayerTransparency = true;
                mesh.displayOpacity = source.displayOpacity;
            }
            if (source.labels?.length) mesh.labels = source.labels;
            if (source.lineEnds?.length) {
                let start = source.lineStart ?? 0;
                let table = 0;
                for (const [index, end] of source.lineEnds.entries()) {
                    const vertices = Array.from({length: end - start}, (_, i) => start + i);
                    const rgb = source.lineColors?.[index];
                    const style = source.lineStyles?.[index];
                    const normal = source.lineNormals?.subarray(index * 3, index * 3 + 3);
                    const planeNormal = normal?.some(value => value !== 0) ? Array.from(normal) : null;
                    const pivot = source.linePivots?.subarray(index * 9, (index + 1) * 9);
                    const dimensionPivot = pivot?.length === 9 && pivot.some(value => value !== 0) ? Array.from(pivot) : null;
                    start = end;
                    // 填充标记独立于实体和折线，不应参与零件的三角面计数和测量。
                    if (style === 2) {
                        mesh.arrows.push({vertices, color: rgb, planeNormal, dimensionPivot});
                        continue;
                    }
                    if (style >= 5 && style <= 7) {
                        mesh.markers.push({vertex: vertices[0], color: ['#ffffff', '#ffff00', '#00ff00'][style - 5]});
                        continue;
                    }
                    const line = new OV.Engine.Line(vertices);
                    line.weldRadius = source.weldRadii?.[index] ?? 0;
                    if (style >= 9 && style <= 16) line.pixelWidth = style - 7;
                    // 普通 CHAIN 长划为 0.25 英寸，基准轴及其平面边框长划为 0.6 英寸。
                    line.phantom = style === 17;
                    line.chainDash = style === 8 ? 15.24 : (style === 1 || line.phantom) ? 6.35 : 0;
                    if (style === 3) table++;
                    if (style === 3 || style === 4) line.table = table;
                    if (rgb <= 0xffffff) {
                        line.SetMaterial(colorToMaterial.GetMaterialIndex(rgb & 255, (rgb >> 8) & 255, rgb >> 16));
                    }
                    if (planeNormal) line.planeNormal = planeNormal;
                    if (dimensionPivot) line.dimensionPivot = dimensionPivot;
                    mesh.AddLine(line);
                }
            }
            // 按网格共享原始图片。路径仅用于解析时关联成员，不能让浏览器请求原机文件。
            for (const [id, image] of (source.images || []).entries()) {
                const map = new OV.Engine.TextureMap();
                const png = image.bytes[0] === 0x89;
                map.name = 'Texture_' + id + (png ? '.png' : '.jpg');
                map.mimeType = png ? 'image/png' : 'image/jpeg';
                map.buffer = image.bytes.buffer;
                // OLE 图片固定在保存视图上，不占用实体的三角面、UV 或测量范围。
                if (image.screenRect?.length === 4) {
                    mesh.screenImages.push({map, rect: image.screenRect});
                    continue;
                }
                const material = new OV.Engine.PhongMaterial();
                material.name = map.name;
                material.color = new OV.Engine.RGBColor(255, 255, 255);
                material.diffuseMap = map;
                const base = mesh.TextureUVCount();
                for (let i = 0; i < image.uv.length; i += 2) {
                    mesh.AddTextureUV(new OV.Engine.Coord2D(image.uv[i], image.uv[i + 1]));
                }
                this.SetFaceTexture(mesh, image.ranges, base, this.model.AddMaterial(material));
            }
            const {threadRanges, threadV} = source;
            if (!threadRanges?.length) {
                return mesh;
            }
            // Thread 是系统纹理名称，文件没有嵌入位图。一个灰度周期表示牙底、牙侧和牙顶。
            const map = new OV.Engine.TextureMap();
            map.name = 'Thread.svg';
            // 贴图只含一个牙型，远视时最小 mip 层会把整圈平均成纯灰。仅对装饰螺纹直接线性采样。
            map.minFilter = 9729; // GL_LINEAR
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
            const base = mesh.TextureUVCount();
            for (const v of threadV) {
                mesh.AddTextureUV(new OV.Engine.Coord2D(0.5, v));
            }
            this.SetFaceTexture(mesh, threadRanges, base, index);
            return mesh;
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  将纹理材质和刚追加的 UV 对应到各个三角面。
        //Params: [IN/OUT] mesh 目标网格
        //        [IN] ranges 每四项为三角形起止（右开）、首顶点、当前纹理内的首个 UV 序号
        //        [IN] base 当前纹理在网格中追加 UV 前的坐标对数
        //        [IN] index 当前纹理材质索引
        SetFaceTexture (mesh, ranges, base, index) {
            for (let i = 0; i < ranges.length; i += 4) {
                const offset = base + ranges[i + 3] - ranges[i + 2];
                for (let j = ranges[i]; j < ranges[i + 1]; j++) {
                    const triangle = mesh.GetTriangle(j);
                    // 透明面使用基础色。组件也可能在面纹理解析后才指定透明度，
                    // 此时改绑不透明的螺纹或图片材质会遮住后方构件。
                    if (triangle.mat !== null && this.model.GetMaterial(triangle.mat).opacity < 1) {
                        continue;
                    }
                    triangle.SetMaterial(index);
                    triangle.SetTextureUVs(triangle.v0 + offset, triangle.v1 + offset, triangle.v2 + offset);
                }
            }
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  将零件面颜色与不透明度转换为查看器材质。
        //Params: [IN] source 工作线程提供的归一化 RGBA 面颜色
        //        [IN/OUT] colorToMaterial 当前模型的材质缓存
        //Result: 与面颜色对应的材质索引
        GetMaterialIndex (source, colorToMaterial) {
            const [r, g, b, opacity = 1] = source.color;
            const alpha = Math.max(0, Math.min(255, Math.round(opacity * 255)));
            // Inventor 显示色和 SolidWorks COLORREF 均为 sRGB，不经 OCCT 的线性转色。
            const rgb = OV.Engine.RGBColorFromFloatComponents(r, g, b);
            // 纯不透明实体的背面会遮住孔口。透明面仅混合一次，保留其后可见的内壁。
            const singleSided = source.solid && (alpha < 255 || (this.extension !== 'ipt' && !source.hasTransparentFaces));
            // 同一装配的内嵌显示面和外部实体可有相同的 RGBA，单面材质不能改写双面材质。
            if (singleSided) {
                colorToMaterial.singleSided ??= new OV.Engine.ColorToMaterialConverter(this.model);
                colorToMaterial = colorToMaterial.singleSided;
            }
            // 分开缓存同色、不同反射系数的面。只在文档自带光源时使用原始反射参数。
            const lighting = this.extension !== 'ipt' && this.model.assemblyLights && source.specular?.length === 3;
            if (lighting) {
                const key = source.specular.join(',');
                colorToMaterial.finishes ??= new Map();
                if (!colorToMaterial.finishes.has(key)) {
                    colorToMaterial.finishes.set(key, new OV.Engine.ColorToMaterialConverter(this.model));
                }
                colorToMaterial = colorToMaterial.finishes.get(key);
            }
            const index = colorToMaterial.GetMaterialIndex(rgb.r, rgb.g, rgb.b, alpha === 255 ? undefined : alpha);
            if (lighting) {
                this.model.GetMaterial(index).solidWorksLighting = source.specular;
            } else if (this.extension === 'ipt' && source.specular?.length === 4) {
                const [sr, sg, sb, gloss] = source.specular;
                const material = this.model.GetMaterial(index);
                material.specular = OV.Engine.RGBColorFromFloatComponents(sr, sg, sb);
                material.shininess = gloss / 100;
            }
            if (singleSided) {
                this.model.GetMaterial(index).doubleSided = false;
            }
            return index;
        }
    }

    window.PartImporter = PartImporter;
}
