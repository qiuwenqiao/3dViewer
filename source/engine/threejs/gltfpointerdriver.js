//////////////////////////////////////////////////////////////////////////
//Desc:  将 glTF 指针动画应用到场景对象及材质。
import { LinearToSRGB } from '../model/color.js';

const TEXTURE_POINTER_MAP = {
    'pbrMetallicRoughness/baseColorTexture' : ['map'],
    'pbrMetallicRoughness/metallicRoughnessTexture' : ['metalnessMap', 'roughnessMap'],
    'normalTexture' : ['normalMap'],
    'occlusionTexture' : ['aoMap'],
    'emissiveTexture' : ['emissiveMap'],
    'extensions/KHR_materials_clearcoat/clearcoatTexture' : ['clearcoatMap'],
    'extensions/KHR_materials_clearcoat/clearcoatRoughnessTexture' : ['clearcoatRoughnessMap'],
    'extensions/KHR_materials_clearcoat/clearcoatNormalTexture' : ['clearcoatNormalMap'],
    'extensions/KHR_materials_transmission/transmissionTexture' : ['transmissionMap'],
    'extensions/KHR_materials_volume/thicknessTexture' : ['thicknessMap'],
    'extensions/KHR_materials_specular/specularTexture' : ['specularIntensityMap'],
    'extensions/KHR_materials_specular/specularColorTexture' : ['specularColorMap'],
    'extensions/KHR_materials_sheen/sheenColorTexture' : ['sheenColorMap'],
    'extensions/KHR_materials_sheen/sheenRoughnessTexture' : ['sheenRoughnessMap'],
    'extensions/KHR_materials_iridescence/iridescenceTexture' : ['iridescenceMap'],
    'extensions/KHR_materials_iridescence/iridescenceThicknessTexture' : ['iridescenceThicknessMap'],
    'extensions/KHR_materials_anisotropy/anisotropyTexture' : ['anisotropyMap'],
    'extensions/KHR_materials_diffuse_transmission/diffuseTransmissionTexture' : ['userData.diffuseTransmissionMap'],
    'extensions/KHR_materials_diffuse_transmission/diffuseTransmissionColorTexture' : ['userData.diffuseTransmissionColorMap']
};

export function EvaluateGltfTrackSample (track, time, out)
{
    let times = track.times;
    let values = track.values;
    let count = times.length;
    let size = track.valueSize;
    if (count === 0 || size === 0) {
        return false;
    }

    let isCubic = (track.interpolation === 'CUBICSPLINE');
    const copyKeyframe = (k) => {
        let base = isCubic ? (k * 3 + 1) * size : k * size;
        for (let i = 0; i < size; i++) {
            out[i] = values[base + i];
        }
    };

    if (count === 1 || time <= times[0]) {
        copyKeyframe (0);
        return true;
    }
    if (time >= times[count - 1]) {
        copyKeyframe (count - 1);
        return true;
    }

    // Binary search for segment [i0, i1] where times[i0] <= time <= times[i1]
    let lo = 0;
    let hi = count - 1;
    while (lo + 1 < hi) {
        let mid = (lo + hi) >> 1;
        if (times[mid] <= time) {
            lo = mid;
        } else {
            hi = mid;
        }
    }

    if (track.interpolation === 'STEP') {
        copyKeyframe (lo);
        return true;
    }

    let t0 = times[lo];
    let t1 = times[hi];
    let td = t1 - t0;
    let p = td > 1e-12 ? (time - t0) / td : 0.0;

    if (isCubic) {
        let pp = p * p;
        let ppp = pp * p;
        let s2 = -2 * ppp + 3 * pp;
        let s3 = ppp - pp;
        let s0 = 1 - s2;
        let s1 = s3 - pp + p;
        let stride = size;
        let offset0 = lo * stride * 3;
        let offset1 = hi * stride * 3;
        for (let i = 0; i < stride; i++) {
            let p0 = values[offset0 + stride + i];
            let m0 = values[offset0 + stride * 2 + i] * td;
            let p1 = values[offset1 + stride + i];
            let m1 = values[offset1 + i] * td;
            out[i] = s0 * p0 + s1 * m0 + s2 * p1 + s3 * m1;
        }
        return true;
    }

    // LINEAR
    let b0 = lo * size;
    let b1 = hi * size;
    for (let i = 0; i < size; i++) {
        out[i] = values[b0 + i] + (values[b1 + i] - values[b0 + i]) * p;
    }
    return true;
}

function GetMaterialTextureBySlot (threeMat, slotKey)
{
    if (slotKey.startsWith ('userData.')) {
        return threeMat.userData?.[slotKey.slice (9)] || null;
    }
    return threeMat[slotKey] || null;
}

function SetLinearColorOnThreeColor (threeColor, r, g, b)
{
    threeColor.setRGB (
        LinearToSRGB (Math.max (0, Math.min (1, r))),
        LinearToSRGB (Math.max (0, Math.min (1, g))),
        LinearToSRGB (Math.max (0, Math.min (1, b)))
    );
}

export class GltfAnimationPointerDriver
{
    constructor (context)
    {
        this.context = context;
        this.clipBindings = new Map ();
        this.restSnapshots = [];
        this.capturedKeys = new Set ();
    }

    RegisterClipTracks (clipIndex, pointerTracks)
    {
        let bindings = [];
        for (let track of pointerTracks) {
            let binding = this.BuildBinding (track);
            if (binding !== null) {
                bindings.push (binding);
            }
        }
        if (bindings.length > 0) {
            this.clipBindings.set (clipIndex, bindings);
        }
    }

    CaptureRest (key, restoreFn)
    {
        if (this.capturedKeys.has (key)) {
            return;
        }
        this.capturedKeys.add (key);
        this.restSnapshots.push (restoreFn);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  建立指针动画绑定并记录可被动画显示的节点。
    //Params: [IN] track 指针动画轨道
    //Result: 采样绑定，无法绑定时为 null
    BuildBinding (track)
    {
        let ptr = track.pointer;
        let buf = new Float32Array (Math.max (1, track.valueSize));

        // 1. Node pointers: /nodes/{i}/...
        let nodeMatch = /^\/nodes\/(\d+)\/(.+)$/.exec (ptr);
        if (nodeMatch) {
            let threeNode = track.nodeId !== null ? this.context.nodeTree.GetThreeNode (track.nodeId) : null;
            if (!threeNode) {
                return null;
            }
            let sub = nodeMatch[2];
            if (sub === 'extensions/KHR_node_visibility/visible') {
                if (track.values.some (value => value >= 0.5)) {
                    threeNode.userData.canAnimateVisible = true;
                }
                let initialVisible = threeNode.visible;
                this.CaptureRest ('node_vis_' + threeNode.uuid, () => {
                    threeNode.visible = initialVisible;
                });
                return {
                    track,
                    buf,
                    apply : (v) => {
                        threeNode.visible = v[0] >= 0.5;
                    }
                };
            }
            if (sub === 'translation') {
                let initPos = threeNode.position.clone ();
                this.CaptureRest ('node_pos_' + threeNode.uuid, () => {
                    threeNode.position.copy (initPos);
                    threeNode.updateMatrix ();
                });
                return {
                    track,
                    buf,
                    apply : (v) => {
                        threeNode.position.set (v[0], v[1], v[2]);
                        threeNode.updateMatrix ();
                    }
                };
            }
            if (sub === 'rotation') {
                let initQuat = threeNode.quaternion.clone ();
                this.CaptureRest ('node_rot_' + threeNode.uuid, () => {
                    threeNode.quaternion.copy (initQuat);
                    threeNode.updateMatrix ();
                });
                return {
                    track,
                    buf,
                    apply : (v) => {
                        threeNode.quaternion.set (v[0], v[1], v[2], v[3]).normalize ();
                        threeNode.updateMatrix ();
                    }
                };
            }
            if (sub === 'scale') {
                let initScale = threeNode.scale.clone ();
                this.CaptureRest ('node_scale_' + threeNode.uuid, () => {
                    threeNode.scale.copy (initScale);
                    threeNode.updateMatrix ();
                });
                return {
                    track,
                    buf,
                    apply : (v) => {
                        threeNode.scale.set (v[0], v[1], v[2]);
                        threeNode.updateMatrix ();
                    }
                };
            }
            if (sub === 'weights') {
                let morphMeshes = this.context.nodeIdToMorphMeshes.get (track.nodeId);
                if (!morphMeshes || morphMeshes.length === 0) {
                    return null;
                }
                for (let mesh of morphMeshes) {
                    let initW = mesh.morphTargetInfluences.slice ();
                    this.CaptureRest ('node_weights_' + mesh.uuid, () => {
                        for (let i = 0; i < initW.length; i++) {
                            mesh.morphTargetInfluences[i] = initW[i];
                        }
                    });
                }
                return {
                    track,
                    buf,
                    apply : (v) => {
                        for (let mesh of morphMeshes) {
                            let n = Math.min (mesh.morphTargetInfluences.length, v.length);
                            for (let i = 0; i < n; i++) {
                                mesh.morphTargetInfluences[i] = v[i];
                            }
                        }
                    }
                };
            }
            return null;
        }

        // 2. Material pointers: /materials/{i}/...
        let matMatch = /^\/materials\/(\d+)\/(.+)$/.exec (ptr);
        if (matMatch) {
            let matIndex = parseInt (matMatch[1], 10);
            let sub = matMatch[2];
            let getThreeMaterials = () => this.context.materialHandler.GetAllCreatedThreeMaterials (matIndex);
            let modelMat = this.context.model.GetMaterial (matIndex);
            if (!modelMat) {
                return null;
            }

            // Texture transform pointers: .../extensions/KHR_texture_transform/{offset|scale|rotation}
            let texTransformMatch = /^(.+)\/extensions\/KHR_texture_transform\/(offset|scale|rotation)$/.exec (sub);
            if (texTransformMatch) {
                let texPath = texTransformMatch[1];
                let prop = texTransformMatch[2];
                let slots = TEXTURE_POINTER_MAP[texPath];
                if (!slots) {
                    return null;
                }
                return {
                    track,
                    buf,
                    apply : (v) => {
                        let mats = getThreeMaterials ();
                        for (let m of mats) {
                            for (let slot of slots) {
                                let tex = GetMaterialTextureBySlot (m, slot);
                                if (!tex) {
                                    continue;
                                }
                                let snapKey = 'tex_' + tex.uuid + '_' + prop;
                                if (!this.capturedKeys.has (snapKey)) {
                                    if (prop === 'offset') {
                                        let ox = tex.offset.x, oy = tex.offset.y;
                                        this.CaptureRest (snapKey, () => { tex.offset.set (ox, oy); });
                                    } else if (prop === 'scale') {
                                        let sx = tex.repeat.x, sy = tex.repeat.y;
                                        this.CaptureRest (snapKey, () => { tex.repeat.set (sx, sy); });
                                    } else if (prop === 'rotation') {
                                        let rot = tex.rotation;
                                        this.CaptureRest (snapKey, () => { tex.rotation = rot; });
                                    }
                                }
                                if (prop === 'offset') {
                                    tex.offset.set (v[0], v[1]);
                                } else if (prop === 'scale') {
                                    tex.repeat.set (v[0], v[1]);
                                } else if (prop === 'rotation') {
                                    tex.rotation = v[0];
                                }
                            }
                        }
                    }
                };
            }

            // Scalar / color material properties
            return {
                track,
                buf,
                apply : (v) => {
                    let mats = getThreeMaterials ();
                    for (let m of mats) {
                        this.ApplyMaterialProperty (m, modelMat, sub, v);
                    }
                }
            };
        }

        // 3. Light pointers: /extensions/KHR_lights_punctual/lights/{i}/...
        let lightMatch = /^\/extensions\/KHR_lights_punctual\/lights\/(\d+)\/(.+)$/.exec (ptr);
        if (lightMatch) {
            let lightIndex = parseInt (lightMatch[1], 10);
            let sub = lightMatch[2];
            let lights = this.context.lightIndexToThreeLights.get (lightIndex);
            if (!lights || lights.length === 0) {
                return null;
            }
            for (let l of lights) {
                let snapKey = 'light_' + l.uuid + '_' + sub;
                if (sub === 'color') {
                    let initCol = l.color.clone ();
                    this.CaptureRest (snapKey, () => { l.color.copy (initCol); });
                } else if (sub === 'intensity') {
                    let initInt = l.intensity;
                    this.CaptureRest (snapKey, () => { l.intensity = initInt; });
                } else if (sub === 'range') {
                    let initDist = l.distance;
                    this.CaptureRest (snapKey, () => { if ('distance' in l) l.distance = initDist; });
                } else if (sub === 'spot/outerConeAngle' || sub === 'spot/innerConeAngle') {
                    let initAngle = l.angle;
                    let initPenumbra = l.penumbra;
                    let initInner = l.userData.innerConeAngle ?? 0;
                    let initOuter = l.userData.outerConeAngle ?? (Math.PI / 4);
                    this.CaptureRest ('light_spot_' + l.uuid, () => {
                        l.userData.innerConeAngle = initInner;
                        l.userData.outerConeAngle = initOuter;
                        if ('angle' in l) l.angle = initAngle;
                        if ('penumbra' in l) l.penumbra = initPenumbra;
                    });
                }
            }
            return {
                track,
                buf,
                apply : (v) => {
                    for (let l of lights) {
                        if (sub === 'color') {
                            SetLinearColorOnThreeColor (l.color, v[0], v[1], v[2]);
                        } else if (sub === 'intensity') {
                            l.intensity = Math.max (0, v[0]) * (l.userData.exposureScale ?? 1.0);
                        } else if (sub === 'range' && 'distance' in l) {
                            l.distance = Number.isFinite (v[0]) && v[0] > 0 ? v[0] : 0;
                        } else if (sub === 'spot/outerConeAngle' && l.isSpotLight) {
                            l.userData.outerConeAngle = v[0];
                            l.angle = Math.max (1e-4, Math.min (Math.PI / 2, v[0]));
                            let inner = l.userData.innerConeAngle ?? 0;
                            l.penumbra = Math.max (0, Math.min (1, 1 - inner / Math.max (l.angle, 1e-6)));
                        } else if (sub === 'spot/innerConeAngle' && l.isSpotLight) {
                            l.userData.innerConeAngle = v[0];
                            let outer = l.userData.outerConeAngle ?? l.angle;
                            l.penumbra = Math.max (0, Math.min (1, 1 - v[0] / Math.max (outer, 1e-6)));
                        }
                    }
                }
            };
        }

        // 4. Camera pointers: /cameras/{i}/...
        let camMatch = /^\/cameras\/(\d+)\/(perspective|orthographic)\/(.+)$/.exec (ptr);
        if (camMatch) {
            let camIndex = parseInt (camMatch[1], 10);
            let camType = camMatch[2];
            let prop = camMatch[3];
            let camDef = this.context.model.GetCamera (camIndex);
            if (!camDef || !camDef[camType]) {
                return null;
            }
            let initVal = camDef[camType][prop];
            this.CaptureRest ('cam_' + camIndex + '_' + camType + '_' + prop, () => {
                camDef[camType][prop] = initVal;
            });
            return {
                track,
                buf,
                apply : (v) => {
                    camDef[camType][prop] = v[0];
                }
            };
        }

        return null;
    }

    ApplyMaterialProperty (m, modelMat, sub, v)
    {
        let key = 'mat_' + m.uuid + '_' + sub;
        if (sub === 'pbrMetallicRoughness/baseColorFactor') {
            if (!this.capturedKeys.has (key)) {
                let initCol = m.color.clone ();
                let initOp = m.opacity;
                this.CaptureRest (key, () => {
                    m.color.copy (initCol);
                    m.opacity = initOp;
                });
            }
            SetLinearColorOnThreeColor (m.color, v[0], v[1], v[2]);
            if (v.length >= 4 && (modelMat.transparent || modelMat.alphaTest > 0.0)) {
                m.opacity = Math.max (0, Math.min (1, v[3]));
            }
        } else if (sub === 'pbrMetallicRoughness/metallicFactor' && 'metalness' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.metalness;
                this.CaptureRest (key, () => { m.metalness = init; });
            }
            m.metalness = Math.max (0, Math.min (1, v[0]));
        } else if (sub === 'pbrMetallicRoughness/roughnessFactor' && 'roughness' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.roughness;
                this.CaptureRest (key, () => { m.roughness = init; });
            }
            m.roughness = Math.max (0, Math.min (1, v[0]));
        } else if (sub === 'emissiveFactor' && m.emissive) {
            if (!this.capturedKeys.has (key)) {
                let init = m.emissive.clone ();
                this.CaptureRest (key, () => { m.emissive.copy (init); });
            }
            SetLinearColorOnThreeColor (m.emissive, v[0], v[1], v[2]);
        } else if (sub === 'alphaCutoff') {
            if (!this.capturedKeys.has (key)) {
                let init = m.alphaTest;
                this.CaptureRest (key, () => { m.alphaTest = init; });
            }
            m.alphaTest = v[0];
        } else if (sub === 'normalTexture/scale' && m.normalScale) {
            if (!this.capturedKeys.has (key)) {
                let initX = m.normalScale.x, initY = m.normalScale.y;
                this.CaptureRest (key, () => { m.normalScale.set (initX, initY); });
            }
            let signY = m.normalScale.y < 0 ? -1 : 1;
            m.normalScale.set (v[0], v[0] * signY);
        } else if (sub === 'occlusionTexture/strength' && 'aoMapIntensity' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.aoMapIntensity;
                this.CaptureRest (key, () => { m.aoMapIntensity = init; });
            }
            m.aoMapIntensity = v[0];
        } else if (sub === 'extensions/KHR_materials_emissive_strength/emissiveStrength' && 'emissiveIntensity' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.emissiveIntensity;
                this.CaptureRest (key, () => { m.emissiveIntensity = init; });
            }
            m.emissiveIntensity = Math.max (0, v[0]);
        } else if (sub === 'extensions/KHR_materials_clearcoat/clearcoatFactor' && 'clearcoat' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.clearcoat;
                this.CaptureRest (key, () => { m.clearcoat = init; });
            }
            m.clearcoat = v[0];
        } else if (sub === 'extensions/KHR_materials_clearcoat/clearcoatRoughnessFactor' && 'clearcoatRoughness' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.clearcoatRoughness;
                this.CaptureRest (key, () => { m.clearcoatRoughness = init; });
            }
            m.clearcoatRoughness = v[0];
        } else if (sub === 'extensions/KHR_materials_transmission/transmissionFactor' && 'transmission' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.transmission;
                this.CaptureRest (key, () => { m.transmission = init; });
            }
            m.transmission = v[0];
        } else if (sub === 'extensions/KHR_materials_ior/ior' && 'ior' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.ior;
                this.CaptureRest (key, () => { m.ior = init; });
            }
            m.ior = v[0];
        } else if (sub === 'extensions/KHR_materials_volume/thicknessFactor' && 'thickness' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.thickness;
                this.CaptureRest (key, () => { m.thickness = init; });
            }
            m.thickness = v[0];
        } else if (sub === 'extensions/KHR_materials_volume/attenuationDistance' && 'attenuationDistance' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.attenuationDistance;
                this.CaptureRest (key, () => { m.attenuationDistance = init; });
            }
            m.attenuationDistance = v[0];
        } else if (sub === 'extensions/KHR_materials_volume/attenuationColor' && m.attenuationColor) {
            if (!this.capturedKeys.has (key)) {
                let init = m.attenuationColor.clone ();
                this.CaptureRest (key, () => { m.attenuationColor.copy (init); });
            }
            SetLinearColorOnThreeColor (m.attenuationColor, v[0], v[1], v[2]);
        } else if (sub === 'extensions/KHR_materials_specular/specularFactor' && 'specularIntensity' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.specularIntensity;
                this.CaptureRest (key, () => { m.specularIntensity = init; });
            }
            m.specularIntensity = v[0];
        } else if (sub === 'extensions/KHR_materials_specular/specularColorFactor' && m.specularColor) {
            if (!this.capturedKeys.has (key)) {
                let init = m.specularColor.clone ();
                this.CaptureRest (key, () => { m.specularColor.copy (init); });
            }
            SetLinearColorOnThreeColor (m.specularColor, v[0], v[1], v[2]);
        } else if (sub === 'extensions/KHR_materials_sheen/sheenColorFactor' && m.sheenColor) {
            if (!this.capturedKeys.has (key)) {
                let init = m.sheenColor.clone ();
                this.CaptureRest (key, () => { m.sheenColor.copy (init); });
            }
            SetLinearColorOnThreeColor (m.sheenColor, v[0], v[1], v[2]);
        } else if (sub === 'extensions/KHR_materials_sheen/sheenRoughnessFactor' && 'sheenRoughness' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.sheenRoughness;
                this.CaptureRest (key, () => { m.sheenRoughness = init; });
            }
            m.sheenRoughness = v[0];
        } else if (sub === 'extensions/KHR_materials_iridescence/iridescenceFactor' && 'iridescence' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.iridescence;
                this.CaptureRest (key, () => { m.iridescence = init; });
            }
            m.iridescence = v[0];
        } else if (sub === 'extensions/KHR_materials_iridescence/iridescenceIor' && 'iridescenceIOR' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.iridescenceIOR;
                this.CaptureRest (key, () => { m.iridescenceIOR = init; });
            }
            m.iridescenceIOR = v[0];
        } else if (sub === 'extensions/KHR_materials_iridescence/iridescenceThicknessMinimum' && Array.isArray (m.iridescenceThicknessRange)) {
            if (!this.capturedKeys.has (key)) {
                let init = m.iridescenceThicknessRange[0];
                this.CaptureRest (key, () => { m.iridescenceThicknessRange[0] = init; });
            }
            m.iridescenceThicknessRange[0] = v[0];
        } else if (sub === 'extensions/KHR_materials_iridescence/iridescenceThicknessMaximum' && Array.isArray (m.iridescenceThicknessRange)) {
            if (!this.capturedKeys.has (key)) {
                let init = m.iridescenceThicknessRange[1];
                this.CaptureRest (key, () => { m.iridescenceThicknessRange[1] = init; });
            }
            m.iridescenceThicknessRange[1] = v[0];
        } else if (sub === 'extensions/KHR_materials_anisotropy/anisotropyStrength' && 'anisotropy' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.anisotropy;
                this.CaptureRest (key, () => { m.anisotropy = init; });
            }
            m.anisotropy = v[0];
        } else if (sub === 'extensions/KHR_materials_anisotropy/anisotropyRotation' && 'anisotropyRotation' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.anisotropyRotation;
                this.CaptureRest (key, () => { m.anisotropyRotation = init; });
            }
            m.anisotropyRotation = v[0];
        } else if (sub === 'extensions/KHR_materials_dispersion/dispersion' && 'dispersion' in m) {
            if (!this.capturedKeys.has (key)) {
                let init = m.dispersion;
                this.CaptureRest (key, () => { m.dispersion = init; });
            }
            m.dispersion = v[0];
        }
    }

    Apply (clipIndex, time)
    {
        let bindings = this.clipBindings.get (clipIndex);
        if (!bindings) {
            return;
        }
        for (let b of bindings) {
            if (EvaluateGltfTrackSample (b.track, time, b.buf)) {
                b.apply (b.buf);
            }
        }
    }

    Reset ()
    {
        for (let restoreFn of this.restSnapshots) {
            restoreFn ();
        }
    }
}
