//////////////////////////////////////////////////////////////////////////
//Desc:  管理查看器的相机随动光源、环境贴图和着色模式。
import { SubCoord3D } from '../geometry/coord3d.js';
import { ProjectionMode } from '../viewer/camera.js';
import { PhongLight, ShadingType } from '../threejs/threeutils.js';

import * as THREE from 'three';

/**
 * Environment settings object.
 */
export class EnvironmentSettings
{
    /**
     * @param {string[]} textureNames Urls of the environment map images in this order:
     * posx, negx, posy, negy, posz, negz.
     * @param {boolean} backgroundIsEnvMap Use the environment map as background.
     */
    constructor (textureNames, backgroundIsEnvMap)
    {
        this.textureNames = textureNames;
        this.backgroundIsEnvMap = backgroundIsEnvMap;
    }

    /**
     * Creates a clone of the object.
     * @returns {EnvironmentSettings}
     */
    Clone ()
    {
        let textureNames = null;
        if (this.textureNames !== null) {
            textureNames = [];
            for (let textureName of this.textureNames) {
                textureNames.push (textureName);
            }
        }
        return new EnvironmentSettings (textureNames, this.backgroundIsEnvMap);
    }
}

export class ShadingModel
{
    constructor (scene)
    {
        this.scene = scene;

        this.type = ShadingType.Phong;
        this.projectionMode = ProjectionMode.Perspective;
        // 查看器关闭颜色管理，白色面的环境光和直射光相加须小于 1，给高光保留余量。
        this.ambientLight = new THREE.AmbientLight (PhongLight.ambient * 0x010101, Math.PI);
        this.directionalLight = new THREE.DirectionalLight (PhongLight.directional * 0x010101, Math.PI);
        this.environmentSettings = new EnvironmentSettings (null, false);
        this.environment = null;

        this.scene.add (this.ambientLight);
        this.scene.add (this.directionalLight);
    }

    SetShadingType (type, model = null)
    {
        this.ambientLight.visible = !model?.userData?.hasAssemblyLights;
        this.directionalLight.visible = this.ambientLight.visible;
        this.viewLights = model?.userData?.assemblyViewLights;
        if (this.skyLight) {
            this.scene.remove (this.skyLight);
        }
        const sky = model?.userData?.assemblySkyColor;
        this.skyLight = sky ? new THREE.HemisphereLight (sky, 0, Math.PI) : null;
        if (this.skyLight) {
            this.scene.add (this.skyLight);
        }
        this.type = type;
        this.UpdateShading ();
    }

    SetProjectionMode (projectionMode)
    {
        this.projectionMode = projectionMode;
        this.UpdateShading ();
    }

    UpdateShading ()
    {
        if (this.type === ShadingType.Phong) {
            this.ambientLight.color.set (PhongLight.ambient * 0x010101);
            this.directionalLight.color.set (PhongLight.directional * 0x010101);
            this.scene.environment = null;
        } else if (this.type === ShadingType.Physical) {
            this.ambientLight.color.set (0x000000);
            this.directionalLight.color.set (0x555555);
            this.scene.environment = this.environment;
        }
        if (this.environmentSettings.backgroundIsEnvMap && this.projectionMode === ProjectionMode.Perspective) {
            this.scene.background = this.environment;
        } else {
            this.scene.background = null;
        }
    }

    SetEnvironmentMapSettings (environmentSettings, onLoaded)
    {
        let loader = new THREE.CubeTextureLoader ();
        this.environment = loader.load (environmentSettings.textureNames, (texture) => {
            texture.colorSpace = THREE.LinearSRGBColorSpace;
            onLoaded ();
        });
        this.environmentSettings = environmentSettings;
    }

    UpdateByCamera (camera, orientation)
    {
        if (this.skyLight) {
            this.skyLight.position.set (0, 1, 0).applyQuaternion (orientation);
        }
        if (this.viewLights) {
            const group = this.viewLights;
            group.parent.getWorldQuaternion (group.quaternion).invert ().multiply (orientation);
        }
        if (!this.directionalLight.visible) {
            return;
        }
        const view = new THREE.Vector3 (
            camera.eye.x - camera.center.x,
            camera.eye.y - camera.center.y,
            camera.eye.z - camera.center.z
        );
        const len = view.length ();
        if (len <= 1e-8) {
            return;
        }
        view.divideScalar (len);
        const up = new THREE.Vector3 (camera.up.x, camera.up.y, camera.up.z);
        if (up.lengthSq () <= 1e-8) {
            up.set (0, 1, 0);
        } else {
            up.normalize ();
        }
        const right = new THREE.Vector3 ().crossVectors (up, view);
        if (right.lengthSq () > 1e-8) {
            right.normalize ();
            const orthoUp = new THREE.Vector3 ().crossVectors (view, right).normalize ();
            // 将主方向光偏离相机视线轴（右上约 23°），防止正视光滑/清漆/玻璃平面时 L=V 产生整面镜面过曝死白
            view.addScaledVector (right, 0.25).addScaledVector (orthoUp, 0.35).normalize ();
        }
        this.directionalLight.position.set (view.x * len, view.y * len, view.z * len);
    }
}
