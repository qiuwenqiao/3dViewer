//////////////////////////////////////////////////////////////////////////
//Desc:  按相机深度绘制半透明面，区分 SolidWorks 的显示色合成和其他格式的线性光合成。
import * as THREE from 'three';

//////////////////////////////////////////////////////////////////////////
//Desc:  区分普通透明混合、裁切贴图和由 Three.js 单独处理的物理透射。
//Params: [IN] material 当前绘制材质
//Result: 需要半透明合成时返回 true
function IsBlended (material)
{
    // 全透明面不贡献颜色，不应让其余不透明面的抗锯齿改走线性光合成。
    return material.visible && material.transparent && material.opacity > 0 && !material.alphaTest && !material.transmission;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  保留装配和图层指定的顺序，仅在同层内按投影深度从远到近绘制。
//Params: [IN] a、b Three.js 待绘制项
//Result: 负值表示 a 先画，正值表示 b 先画
function CompareDepth (a, b)
{
    return a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder ||
        (b.group?.depth ?? b.z) - (a.group?.depth ?? a.z) || a.id - b.id;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将同一材质分散在前后壁的面分段，允许其他材质插入其间。
//Params: [IN/OUT] mesh 查看器转换出的三角网格
//        [IN] camera 当前相机，世界变换已更新
//        [IN/OUT] cache 按几何体复用的动态索引和深度缓冲
//Result: 绘制时使用的分组，材质索引仍对应原分组
function DepthGroups (mesh, camera, cache)
{
    const geometry = mesh.geometry;
    const position = geometry.attributes.position;
    let data = cache.get (geometry);
    if (!data) {
        // 转换器每个面角对应一个顶点。只重排索引，不改写顶点、纹理、法线或动画属性。
        if (geometry.index !== null) return geometry.groups;
        const index = new THREE.BufferAttribute (new Uint32Array (position.count), 1);
        index.setUsage (THREE.DynamicDrawUsage);
        for (let i = 0; i < position.count; i++) index.array[i] = i;
        geometry.setIndex (index);
        data = { depths : new Float64Array (position.count / 3), matrix : new THREE.Matrix4 (), projection : new THREE.Matrix4 () };
        cache.set (geometry, data);
    }
    const matrix = new THREE.Matrix4 ().multiplyMatrices (camera.matrixWorldInverse, mesh.matrixWorld);
    const deformed = mesh.isSkinnedMesh || mesh.morphTargetInfluences;
    // 贴图加载和界面重绘不会移动静态面，复用分段可以避免重复上传整个索引。
    if (!deformed && data.material === mesh.material && data.matrix.equals (matrix) &&
        data.projection.equals (camera.projectionMatrix)) {
        return data.groups;
    }
    const p = new THREE.Vector3 ();
    const groups = [];
    const projection = camera.projectionMatrix.elements;
    const e = matrix.elements;
    const index = geometry.index;
    for (const group of geometry.groups) {
        if (!IsBlended (mesh.material[group.materialIndex])) {
            groups.push (group);
            continue;
        }
        const end = group.start + group.count;
        let min = Infinity, max = -Infinity;
        for (let i = group.start; i < end; i += 3) {
            let z = 0;
            for (let j = i; j < i + 3; j++) {
                if (deformed) mesh.getVertexPosition (j, p);
                else p.fromBufferAttribute (position, j);
                z += e[2] * p.x + e[6] * p.y + e[10] * p.z;
            }
            z = z / 3 + e[14];
            data.depths[i / 3] = z;
            min = Math.min (min, z);
            max = Math.max (max, z);
        }
        // 大网格不能逐面发出绘制调用。按相机空间等距分段，同段取实际面心的平均深度。
        const bins = Math.min (group.count / 3, 128);
        const scale = min === max ? 0 : (bins - 1) / (max - min);
        const counts = new Uint32Array (bins);
        const sums = new Float64Array (bins);
        for (let i = group.start; i < end; i += 3) {
            const z = data.depths[i / 3];
            const bin = Math.round ((z - min) * scale);
            counts[bin] += 3;
            sums[bin] += z;
        }
        let start = group.start;
        for (let bin = 0; bin < bins; bin++) {
            const count = counts[bin];
            if (!count) continue;
            const z = sums[bin] * 3 / count;
            const depth = (projection[10] * z + projection[14]) / (projection[11] * z + projection[15]);
            groups.push ({ start, count, materialIndex : group.materialIndex, depth });
            counts[bin] = start;
            start += count;
        }
        for (let i = group.start; i < end; i += 3) {
            const bin = Math.round ((data.depths[i / 3] - min) * scale);
            const dst = counts[bin];
            index.setX (dst, i);
            index.setX (dst + 1, i + 1);
            index.setX (dst + 2, i + 2);
            counts[bin] += 3;
        }
    }
    index.needsUpdate = true;
    data.matrix.copy (matrix);
    data.projection.copy (camera.projectionMatrix);
    data.material = mesh.material;
    data.groups = groups;
    return groups;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  复用当前查看器的透明合成缓冲，不改变材质文件的颜色和透明度。
export class TransparencyRenderer
{
    //////////////////////////////////////////////////////////////////////////
    //Desc:  创建按查看器隔离的材质与网格缓存。
    constructor ()
    {
        this.prepared = new WeakSet ();
        this.indices = new WeakMap ();
        this.depthMaterials = new Map ();
        this.linear = { value : false };
        this.target = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  在已有材质着色逻辑之后，把显示色转换为线性光强再交给硬件混合。
    //Params: [IN/OUT] material 当前场景的材质，包括透明面背后的不透明材质
    PrepareMaterial (material)
    {
        const compile = material.onBeforeCompile;
        // 3MF 无光照材质会继承已有的多属性着色函数，按函数识别可避免重复声明同一 uniform。
        if (this.prepared.has (compile)) return;
        const key = material.customProgramCacheKey ();
        material.customProgramCacheKey = () => key + '|swz-linear-blend';
        material.onBeforeCompile = (shader, renderer) => {
            compile.call (material, shader, renderer);
            shader.uniforms.swzLinearBlend = this.linear;
            shader.fragmentShader = 'uniform bool swzLinearBlend;\n' + shader.fragmentShader.replace (
                '#include <colorspace_fragment>',
                '#include <colorspace_fragment>\nif (swzLinearBlend) gl_FragColor = sRGBTransferEOTF(clamp(gl_FragColor, 0.0, 1.0));'
            );
        };
        this.prepared.add (material.onBeforeCompile);
        material.needsUpdate = true;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按画布物理尺寸配置抗锯齿缓冲和输出全屏面。
    //Params: [IN] renderer 当前查看器的 WebGL 渲染器
    PrepareTarget (renderer)
    {
        const size = renderer.getDrawingBufferSize (new THREE.Vector2 ());
        if (this.target) {
            this.target.setSize (size.x, size.y);
            return;
        }
        this.target = new THREE.WebGLRenderTarget (size.x, size.y, {
            colorSpace : THREE.SRGBColorSpace, samples : Math.min (4, renderer.capabilities.maxSamples)
        });
        // 混合后的 RGB 已乘累计 Alpha。转回显示色前必须先除去 Alpha，否则透明 PNG 会发暗。
        const material = new THREE.ShaderMaterial ({
            uniforms : { image : { value : this.target.texture } },
            vertexShader : 'varying vec2 coords; void main() { coords = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
            fragmentShader : `
                uniform sampler2D image;
                varying vec2 coords;
                void main() {
                    vec4 c = texture2D(image, coords);
                    if (c.a > 0.0) c.rgb = sRGBTransferOETF(vec4(c.rgb / c.a, 1.0)).rgb * c.a;
                    gl_FragColor = c;
                }`,
            depthTest : false, depthWrite : false, blending : THREE.NoBlending
        });
        this.quad = new THREE.Mesh (new THREE.PlaneGeometry (2, 2), material);
        this.quad.frustumCulled = false;
        this.camera = new THREE.Camera ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  为半透明外壳添加只写深度的绘制分组，后续仅最近的表面参与颜色混合。
    //Params: [IN/OUT] mesh 按透明材质拆分后的三角网格，调用方在帧结束时还原材质与分组
    //Note:  不透明构件已先画入颜色缓冲，外壳之后仍能看到内部构件，背壁不会再加深外壳。
    PrepareSurfaceDepth (mesh)
    {
        const material = mesh.material[0];
        // 显示草图或边线时实体会偏移深度。预绘制必须使用相同偏移，否则斜面会被自身遮挡。
        const key = [material.side, material.polygonOffset, material.polygonOffsetFactor, material.polygonOffsetUnits].join ();
        let depth = this.depthMaterials.get (key);
        if (!depth) {
            depth = new THREE.MeshBasicMaterial ({
                side : material.side, transparent : true, colorWrite : false, depthWrite : true,
                polygonOffset : material.polygonOffset, polygonOffsetFactor : material.polygonOffsetFactor,
                polygonOffsetUnits : material.polygonOffsetUnits
            });
            depth.forceSinglePass = true;
            this.depthMaterials.set (key, depth);
        }
        // CompareDepth 将所有外壳的深度分组排在颜色分组之前，跨材质也能正确遮挡。
        const groups = mesh.geometry.groups;
        mesh.material = [material, depth];
        mesh.geometry.groups = [
            ...groups.map (group => ({...group, materialIndex : 1, depth : Infinity})),
            ...groups
        ];
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  绘制当前帧，保留单层外壳的深度预绘制及源格式的颜色混合空间。
    //Params: [IN/OUT] renderer 当前渲染器，退出时恢复背景、排序和画布
    //        [IN] scene 待绘制场景
    //        [IN] camera 当前查看相机
    Render (renderer, scene, camera)
    {
        const meshes = [];
        let needsDepthGroups = false;
        scene.traverseVisible (object => {
            if (!object.isMesh) return;
            const list = Array.isArray (object.material) ? object.material : [object.material];
            if (!list.some (IsBlended)) return;
            meshes.push (object);
            // 同一材质也可能通过顶点色或贴图携带多层不同颜色。
            if (list.length > 1 || list[0].vertexColors || list[0].map) needsDepthGroups = true;
        });
        if (meshes.length === 0) {
            renderer.render (scene, camera);
            return;
        }
        const background = renderer.getClearColor (new THREE.Color ());
        const alpha = renderer.getClearAlpha ();
        const original = new Map ();
        try {
            let displayBlend = false;
            const sortFaces = meshes.length > 1 || needsDepthGroups;
            if (sortFaces) scene.updateMatrixWorld ();
            for (const mesh of meshes) {
                if (!Array.isArray (mesh.material)) continue;
                // 文字和表格也关联原始网格，不能将字形贴图的透明区域写入深度。
                // SolidWorks 标注也按显示色混合，即使场景里没有半透明外壳。
                const singleLayer = mesh.userData.originalMeshInstance?.mesh.singleLayerTransparency;
                if (singleLayer) displayBlend = true;
                const surface = singleLayer && !mesh.userData.annotation && mesh.material.length === 1;
                if (!surface && !sortFaces) continue;
                original.set (mesh, {groups : mesh.geometry.groups, material : mesh.material});
                if (surface) {
                    this.PrepareSurfaceDepth (mesh);
                } else {
                    mesh.geometry.groups = DepthGroups (mesh, camera, this.indices);
                }
            }
            renderer.setTransparentSort (CompareDepth);
            // eDrawings 将最近一层的显示色直接与背景混合。重复线性化会让外壳过亮，
            // 例如不透明度 25% 的蓝色会在黑底上贡献约 54% 的通道亮度。
            if (displayBlend) {
                renderer.render (scene, camera);
                return;
            }
            this.PrepareTarget (renderer);
            scene.traverseVisible (object => {
                if (Array.isArray (object.material)) {
                    for (const material of object.material) this.PrepareMaterial (material);
                } else if (object.material) {
                    this.PrepareMaterial (object.material);
                }
            });
            this.linear.value = true;
            renderer.setRenderTarget (this.target);
            renderer.setClearColor (background.clone ().convertSRGBToLinear (), alpha);
            renderer.render (scene, camera);
        } finally {
            for (const [mesh, state] of original) {
                mesh.geometry.groups = state.groups;
                mesh.material = state.material;
            }
            renderer.setClearColor (background, alpha);
            renderer.setRenderTarget (null);
            renderer.setTransparentSort (null);
            this.linear.value = false;
        }
        renderer.render (this.quad, this.camera);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  模型卸载时释放合成缓冲和全屏面。
    Dispose ()
    {
        if (!this.target) return;
        for (const material of this.depthMaterials.values ()) material.dispose ();
        this.depthMaterials.clear ();
        this.target.dispose ();
        this.quad.geometry.dispose ();
        this.quad.material.dispose ();
        this.target = null;
        this.quad = null;
    }
}
