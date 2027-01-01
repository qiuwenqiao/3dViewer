//////////////////////////////////////////////////////////////////////////
//Desc:  在守望者界面中打开已授权的三维模型，统一 CAD 与转换后模型的预览。

//////////////////////////////////////////////////////////////////////////
//Desc:  根据导出器标识区分 OpenCascade 模型与普通 glTF，避免改变其他来源的材质和尺寸
//Params: [IN] gltf 查看器已解析的 glTF 2.0 数据
//Result: 导出器为 OpenCascade 时返回 true
function isOcctModel(gltf) {
    return typeof gltf.asset.generator === 'string' &&
        gltf.asset.generator.startsWith('Open CASCADE Technology ');
}

class CadGltfImporter extends OV.Engine.ImporterGltf {
    //////////////////////////////////////////////////////////////////////////
    //Desc:  将 OpenCascade 导出的米制场景转换为与 STEP 直接预览一致的毫米坐标
    //Params: [IN] gltf 模型及场景数据
    ImportScene(gltf) {
        super.ImportScene(gltf);
        if (isOcctModel(gltf)) {
            // 在根节点统一缩放，装配平移量和各零件的顶点才能同时参与单位换算。
            const scale = new OV.Engine.Matrix().CreateScale(1000, 1000, 1000);
            this.model.GetRootNode().GetTransformation().AppendMatrix(scale);
            this.model.SetUnit(OV.Engine.Unit.Millimeter);
            this.model.isOcctModel = true;
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  对 OpenCascade 的不透明纯色面沿用 STEP 导入器的颜色映射和光照方式
    //Params: [IN] gltf 模型及场景数据
    //        [IN] source glTF 材质定义
    ImportMaterial(gltf, source) {
        const pbr = source.pbrMetallicRoughness;
        const color = pbr?.baseColorFactor;
        // 纹理、透明度及显式物理材质仍由原导入器解析，不能用纯色覆盖。
        if (!isOcctModel(gltf) || !color || color[3] !== 1 || Object.keys(pbr).length !== 1 ||
            source.extensions || source.normalTexture || source.occlusionTexture ||
            source.emissiveTexture || source.emissiveFactor || (source.alphaMode && source.alphaMode !== 'OPAQUE')) {
            super.ImportMaterial(gltf, source);
            return;
        }
        const material = new OV.Engine.PhongMaterial();
        // GLB 保存线性分量，须在量化到 8 位之前转为与 STEP 原件一致的 sRGB。
        material.color = OV.Engine.RGBColorFromFloatComponents(...color.slice(0, 3).map(OV.Engine.LinearToSRGB));
        material.name = source.name ?? '';
        this.model.AddMaterial(material);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将查看器原有明暗按钮组合成工作台样式，保留原按钮绑定的相机和测量操作
function setupToolbar() {
    const toolbar = document.querySelector('#toolbar .ov_toolbar');
    const modes = document.createElement('div');
    modes.className = 'swz-modes';
    toolbar.append(modes);
    for (const button of toolbar.querySelectorAll('.ov_toolbar_button.align_right')) {
        modes.prepend(button);
    }
    for (const button of document.querySelectorAll('.ov_toolbar_button, .ov_panel_set_menu_button')) {
        button.setAttribute('role', 'button');
        button.setAttribute('aria-label', button.getAttribute('alt'));
        button.tabIndex = 0;
        button.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                button.click();
            }
        });
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  跟随工作台明暗模式，保留用户在模型设置中指定的颜色
//Params: [IN] website 已初始化的查看器
//        [IN] theme 工作台解析后的 light 或 dark
function applyTheme(website, theme) {
    const settings = website.settings;
    // 对应 Online3DViewer 的 Theme.Light 和 Theme.Dark。
    const themeId = theme === 'dark' ? 2 : 1;
    const Settings = settings.constructor;
    const background = settings.backgroundColor;
    // 首次打开时即便系统为深色，查看器仍可能读到白色的默认背景。
    if ([1, 2].some(id => OV.Engine.RGBAColorToHexString(background) ===
        OV.Engine.RGBAColorToHexString(new Settings(id).backgroundColor))) {
        settings.backgroundColor = new Settings(themeId).backgroundColor;
        website.viewer.SetBackgroundColor(settings.backgroundColor);
        website.sidebar.UpdateControlsStatus();
    }
    // 直接点击上游主题按钮会连同自定义材质和线条颜色一起重置。
    website.SwitchTheme(themeId, false);
    for (const button of document.querySelectorAll('.swz-modes .ov_toolbar_button')) {
        button.classList.toggle('selected', !!button.querySelector('.icon-' + theme + '_mode'));
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  查看器初始化后注册零件解析器，并向同源预览页面提供打开和截图接口
//Params: [IN] website 已完成初始化的查看器实例
function attachViewer(website) {
    setupToolbar();
    // 窄屏下查看器会跳过隐藏侧栏的初始化，切回宽屏后再应用折叠偏好。
    window.matchMedia('(max-width: 800px)').addEventListener('change', event => {
        if (!event.matches && website.HasLoadedModel()) website.UpdatePanelsVisibility();
    });
    const importer = website.modelLoaderUI.GetImporter();
    // 查看器按顺序选用第一个支持该扩展名的导入器，在原位置替换以覆盖 GLB 和 glTF。
    importer.importers = importer.importers.map(item =>
        item instanceof OV.Engine.ImporterGltf ? new CadGltfImporter() : item);
    importer.AddImporter(new window.PartImporter());
    //////////////////////////////////////////////////////////////////////////
    //Desc:  零件由工作线程打开，其他内核在完成初始化后接管主文件。
    //Params: [IN] parser 主文件导入器，[IN] files 本次模型文件列表，[IN] kernelBuffer 内核直接读取的主文件
    //Result: 返回读取和释放接口，零件从原始输入直接交给工作线程。
    importer.openInput = async (parser, files, kernelBuffer) => {
        if (parser instanceof window.PartImporter) return null;
        const {openInput} = await import('./phoenix.js?v=17');
        return openInput(files, kernelBuffer);
    };
    let currentIncomplete = false;
    let pendingLoad = Promise.resolve();

    //////////////////////////////////////////////////////////////////////////
    //Desc:  新模型不继承上一零件的精度告警和缩略图限制。
    //Params: [IN] incomplete 宿主是否已确认模型不完整
    function resetWarning(incomplete) {
        currentIncomplete = incomplete;
        const warning = document.getElementById('part_warning');
        warning.hidden = true;
        warning.textContent = '';
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  文件选择、拖放或网址打开模型时，同步清理宿主状态。
    //Params: [IN] event 查看器事件名
    function onWebsiteEvent(event) {
        if (event === 'model_loaded' && website.model.hasEncryptedParts) {
            const warning = document.getElementById('part_warning');
            warning.textContent = '部分部件已加密，仅显示未加密的内容。';
            warning.hidden = false;
        }
        if (event === 'model_load_started' && !website.modelLoaderUI.GetModelLoader().InProgress()) {
            resetWarning(false);
        }
    }
    OV.SetWebsiteEventHandler(onWebsiteEvent);

    window.modelViewer = {
        setTheme: applyTheme.bind(null, website),

        //////////////////////////////////////////////////////////////////////////
        //Desc:  按宿主调用顺序加载模型，避免并发请求覆盖同一个查看器的完成回调。
        //Params: [IN] file 主模型文件，扩展名用于选择导入器
        //        [IN] sourceName 守望者中的原文件名，省略时使用主文件名
        //        [IN] options 可选参数：{ extraFiles?: File[], incomplete?: boolean, getAvailableMemory?: () => number | Promise<number> }
        //Result: 当前文件加载成功后完成，失败时拒绝且不影响后续请求
        openFile(file, sourceName = file.name, options = {}) {
            const load = () => {
                if (website.modelLoaderUI.GetModelLoader().InProgress()) {
                    throw new Error('查看器正在加载其他文件');
                }
                resetWarning(Boolean(options?.incomplete));
                const name = document.getElementById('swz-name');
                name.textContent = sourceName;
                name.title = sourceName;
                const extra = Array.isArray(options?.extraFiles) ? options.extraFiles.filter(Boolean) : [];
                const fileList = [file, ...extra];
                const canvas = document.querySelector('#main_viewer canvas');
                let onContextLost = null;
                return new Promise((resolve, reject) => {
                    if (canvas) {
                        onContextLost = event => {
                            event.preventDefault();
                            reject(new Error('三维渲染中断，请重新打开文件。'));
                        };
                        canvas.addEventListener('webglcontextlost', onContextLost, {once: true});
                    }
                    OV.SetWebsiteEventHandler((event, label, params) => {
                        if (event === 'model_loaded') {
                            onWebsiteEvent(event);
                            if (website.model.isOcctModel) {
                                // 共面的塑料盖板与嵌件按装配顺序覆盖，不能让材质排序改变遮挡关系。
                                let order = 0;
                                website.viewer.mainModel.EnumerateMeshes(mesh => {
                                    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
                                    if (!materials.some(mat => mat.transparent)) mesh.renderOrder = order++;
                                });
                                website.viewer.Render();
                            }
                            // 缓存文件只供解析，文件面板和标题栏都显示用户打开的原件。
                            if (sourceName !== file.name) {
                                const tree = website.navigator.filesPanel.treeDiv;
                                for (const item of tree.querySelectorAll('.ov_tree_item')) {
                                    if (item.title !== file.name) continue;
                                    item.title = sourceName;
                                    item.querySelector('.ov_tree_item_name').textContent = sourceName;
                                }
                            }
                            resolve();
                        } else if (['no_importable_file', 'failed_to_load_file', 'import_failed'].includes(event)) {
                            reject(new Error(params?.error_message || '三维模型加载失败'));
                        }
                    });
                    website.LoadModelFromFileList(fileList, options?.getAvailableMemory);
                }).finally(() => {
                    if (canvas && onContextLost) canvas.removeEventListener('webglcontextlost', onContextLost);
                    OV.SetWebsiteEventHandler(onWebsiteEvent);
                });
            };
            pendingLoad = pendingLoad.then(load, load);
            return pendingLoad;
        },

        //////////////////////////////////////////////////////////////////////////
        //Desc:  采集完整模型画面，供工作台生成列表缩略图
        //Params: [IN] maxEdge 缩略图最长边的像素上限
        //Result: 成功返回 JPEG，零件解析不完整或编码失败时拒绝保存
        async captureImage(maxEdge) {
            if (website.modelLoaderUI.GetModelLoader().InProgress() || !website.HasLoadedModel() || currentIncomplete || !document.getElementById('part_warning').hidden) {
                throw new Error('零件模型不完整');
            }
            const source = document.querySelector('#main_viewer canvas');
            const scale = Math.min(1, maxEdge / Math.max(source.width, source.height));
            const target = document.createElement('canvas');
            target.width = Math.max(1, Math.round(source.width * scale));
            target.height = Math.max(1, Math.round(source.height * scale));
            // WebGL 没有保留帧缓冲，必须在同步渲染后立即拷贝。
            website.viewer.Render();
            target.getContext('2d').drawImage(source, 0, 0, target.width, target.height);
            return new Promise((resolve, reject) => {
                target.toBlob(blob => blob ? resolve(blob) : reject(new Error('缩略图编码失败')), 'image/jpeg', 0.9);
            });
        }
    };
    if (typeof OV.createViewerTestProbe === 'function') {
        window.modelViewerTest = OV.createViewerTestProbe(website);
    }
}

OV.StartWebsite(attachViewer);
