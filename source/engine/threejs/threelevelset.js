//////////////////////////////////////////////////////////////////////////
//Desc:  在周期性 3MF 等值面的局部求值域内求射线首交点，供着色和鼠标拾取共用。
import * as THREE from 'three';

//////////////////////////////////////////////////////////////////////////
//Desc:  从包围盒入射点开始寻找第一次进入实体的位置，并由标量场梯度求法线。
//Params: [IN] raycaster 世界坐标拾取射线和有效距离
//        [OUT] hits 命中列表，与 Three.js 网格拾取结果使用相同坐标约定
//Note:  求解步长、二分次数和法线差分间隔与下面的片元着色器一致。
function RaycastSurface (raycaster, hits)
{
    const {field, stride} = this.userData.implicitSurface;
    const ray = new THREE.Ray ().copy (raycaster.ray).applyMatrix4 (this.matrixWorld.clone ().invert ());
    const bounds = this.geometry.boundingBox;
    const p = new THREE.Vector3 ();
    if (bounds.containsPoint (ray.origin)) p.copy (ray.origin);
    else if (!ray.intersectBox (bounds, p)) return;
    bounds.clampPoint (p, p);
    const value = point => field (point.x, point.y, point.z);
    let delta = 0;
    for (let i = 0; i < 2048 && bounds.containsPoint (p); ++i) {
        const d = value (p);
        if (d <= 0) {
            for (let j = 0; j < 12; ++j) {
                delta *= 0.5;
                p.addScaledVector (ray.direction, value (p) <= 0 ? -delta : delta);
            }
            const h = stride * 0.1;
            const normal = new THREE.Vector3 (
                field (p.x + h, p.y, p.z) - field (p.x - h, p.y, p.z),
                field (p.x, p.y + h, p.z) - field (p.x, p.y - h, p.z),
                field (p.x, p.y, p.z + h) - field (p.x, p.y, p.z - h)
            ).normalize ();
            const point = p.applyMatrix4 (this.matrixWorld);
            const distance = raycaster.ray.origin.distanceTo (point);
            if (distance >= raycaster.near && distance <= raycaster.far) {
                hits.push ({distance, point, object : this, face : {normal, materialIndex : 0}});
            }
            return;
        }
        delta = Math.max (stride, Math.min (stride * 8, d * 0.35));
        p.addScaledVector (ray.direction, delta);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用局部射线上的实际交点替换光栅化入口面的颜色、法线和深度。
//Params: [IN/OUT] shader Three.js 的着色器和参数
//        [IN] surface 编译后的隐式场、求值域和步长
//        [IN] useColor 是否使用体颜色，选中高亮时保留高亮色
function ShadeSurface (shader, surface, useColor)
{
    const {field, rgb, bounds, stride} = surface;
    shader.uniforms.fieldMin = {value : bounds.min};
    shader.uniforms.fieldMax = {value : bounds.max};
    shader.uniforms.fieldStep = {value : stride};
    shader.vertexShader = `varying vec3 fieldOrigin, fieldDirection;
` + shader.vertexShader.replace ('#include <project_vertex>', `
        #include <project_vertex>
        fieldOrigin = position;
        vec3 viewRay = isOrthographic ? vec3(0.,0.,-1.) : mvPosition.xyz;
        fieldDirection = mat3(inverse(modelViewMatrix)) * viewRay;`);
    shader.fragmentShader = `
        varying vec3 fieldOrigin, fieldDirection;
        uniform mat4 modelViewMatrix, projectionMatrix;
        uniform mat3 normalMatrix;
        uniform vec3 fieldMin, fieldMax;
        uniform float fieldStep;
        float fieldAt(vec3 p) { ${field.glsl} }
        ${useColor ? 'vec3 colorAt(vec3 p) {' + rgb.glsl + '}' : ''}
    ` + shader.fragmentShader.replace ('#include <logdepthbuf_fragment>', `
        vec3 hit = clamp(fieldOrigin, fieldMin, fieldMax);
        vec3 dir = normalize(fieldDirection);
        float delta = 0.;
        bool found = false;
        for (int i = 0; i < 2048; ++i) {
            float d = fieldAt(hit);
            if (d <= 0.) { found = true; break; }
            delta = clamp(d * 0.35, fieldStep, fieldStep * 8.);
            hit += dir * delta;
            if (any(lessThan(hit,fieldMin)) || any(greaterThan(hit,fieldMax))) break;
        }
        if (!found) discard;
        for (int j = 0; j < 12; ++j) {
            delta *= 0.5;
            hit += dir * (fieldAt(hit) <= 0. ? -delta : delta);
        }
        vec4 projected = projectionMatrix * modelViewMatrix * vec4(hit, 1.);
        gl_FragDepth = 0.5 * (projected.z / projected.w + 1.);
        #ifdef USE_LOGDEPTHBUF
            if (!isOrthographic) gl_FragDepth = log2(1. + projected.w) * logDepthBufFC * 0.5;
        #endif
    `).replace ('#include <color_fragment>', useColor ? 'diffuseColor.rgb = colorAt(hit);' : '')
        .replace ('#include <normal_fragment_begin>', `
            vec3 h = vec3(fieldStep * 0.1,0.,0.);
            vec3 normal = normalize(normalMatrix * vec3(
                fieldAt(hit+h.xyz) - fieldAt(hit-h.xyz),
                fieldAt(hit+h.yxz) - fieldAt(hit-h.yxz),
                fieldAt(hit+h.yzx) - fieldAt(hit-h.yzx)));
            vec3 nonPerturbedNormal = normal;
        `);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  限定隐式体光栅化范围，光照、无光照复核及高亮切换均使用等值面求交。
//Params: [IN/OUT] mesh 当前实例的 Three.js 网格
//        [IN] surface 模型解析时建立的函数和定义域
export function RenderImplicitSurface (mesh, surface)
{
    const {field, rgb, lo, hi, step} = surface;
    // 包围盒只用于启动片元求交，不作为可见表面，也不用于拾取或描边。
    const sampled = mesh.geometry;
    sampled.translate (...mesh.position.toArray ());
    sampled.computeBoundingBox ();
    const bounds = sampled.boundingBox.clone ().expandByScalar (step)
        .intersect (new THREE.Box3 (new THREE.Vector3 (...lo), new THREE.Vector3 (...hi)));
    const size = bounds.getSize (new THREE.Vector3 ());
    const box = new THREE.BoxGeometry (size.x, size.y, size.z);
    box.translate (...bounds.getCenter (new THREE.Vector3 ()).toArray ());
    box.clearGroups ();
    box.addGroup (0, box.index.count, 0);
    box.boundingBox = bounds;
    mesh.position.set (0, 0, 0);
    mesh.geometry = box;
    mesh.userData.implicitSurface = {field, rgb, bounds, stride : size.length () / 2048, sampled};
    mesh.raycast = RaycastSurface;
    // 显示模式切换会重建材质，求交必须随新材质一起编译。隔离同色的普通零件。
    mesh.material = [mesh.material[0].clone ()];
    mesh.userData.defaultThreeMaterials = mesh.material.slice ();
    mesh.onBeforeRender = (renderer, scene, camera, geometry, material) => {
        if (material.userData.hasField) return;
        const useColor = Boolean (rgb && !mesh.userData.threeMaterials);
        material.vertexColors = false;
        material.side = THREE.FrontSide;
        material.userData.hasField = true;
        material.customProgramCacheKey = () => field.glsl + (useColor ? rgb.glsl : '');
        material.onBeforeCompile = shader => ShadeSurface (shader, mesh.userData.implicitSurface, useColor);
        material.needsUpdate = true;
    };
}
