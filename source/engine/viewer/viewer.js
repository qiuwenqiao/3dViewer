//////////////////////////////////////////////////////////////////////////
//Desc:  管理三维场景、相机、动画和模型交互。

import { Coord3D, CoordDistance3D, SubCoord3D } from '../geometry/coord3d.js';
import { DegRad, Direction, IsEqual } from '../geometry/geometry.js';
import { ColorComponentToFloat } from '../model/color.js';
import { CreateHighlightMaterials, ShadingType } from '../threejs/threeutils.js';
import { Camera, NavigationMode, ProjectionMode } from './camera.js';
import { GetDomElementInnerDimensions } from './domutils.js';
import { Navigation } from './navigation.js';
import { ShadingModel } from './shadingmodel.js';
import { IsLineStyle, LineStyleRenderer } from './linestyle.js';
import { TransparencyRenderer } from './transparency.js';
import { ViewerModel, ViewerMainModel } from './viewermodel.js';

import * as THREE from 'three';

export function GetDefaultCamera (direction)
{
    let fieldOfView = 45.0;
    if (direction === Direction.X) {
        return new Camera (
            new Coord3D (2.0, -3.0, 1.5),
            new Coord3D (0.0, 0.0, 0.0),
            new Coord3D (1.0, 0.0, 0.0),
            fieldOfView
        );
    } else if (direction === Direction.Y) {
        return new Camera (
            new Coord3D (-1.5, 2.0, 3.0),
            new Coord3D (0.0, 0.0, 0.0),
            new Coord3D (0.0, 1.0, 0.0),
            fieldOfView
        );
    } else if (direction === Direction.Z) {
        return new Camera (
            new Coord3D (-1.5, -3.0, 2.0),
            new Coord3D (0.0, 0.0, 0.0),
            new Coord3D (0.0, 0.0, 1.0),
            fieldOfView
        );
    }
    return null;
}

export function TraverseThreeObject (object, processor)
{
    if (!processor (object)) {
        return false;
    }
    for (let child of object.children) {
        if (!TraverseThreeObject (child, processor)) {
            return false;
        }
    }
    return true;
}

export function GetShadingTypeOfObject (mainObject)
{
    let shadingType = null;
    let hasBasicMesh = false;
    TraverseThreeObject (mainObject, (obj) => {
        if (obj.isMesh) {
            const materials = Array.isArray (obj.material) ? obj.material : [obj.material];
            for (const material of materials) {
                if (material.type === 'MeshPhongMaterial') {
                    shadingType = ShadingType.Phong;
                    return false;
                } else if (material.type === 'MeshStandardMaterial' || material.type === 'MeshPhysicalMaterial') {
                    shadingType = ShadingType.Physical;
                    return false;
                } else if (material.type === 'MeshBasicMaterial') {
                    hasBasicMesh = true;
                }
            }
        }
        return true;
    });
    if (shadingType === null && hasBasicMesh) {
        shadingType = ShadingType.Physical;
    }
    return shadingType;
}

export class CameraValidator
{
    constructor ()
    {
        this.eyeCenterDistance = 0.0;
        this.forceUpdate = true;
    }

    ForceUpdate ()
    {
        this.forceUpdate = true;
    }

    ValidatePerspective ()
    {
        if (this.forceUpdate) {
            this.forceUpdate = false;
            return false;
        }
        return true;
    }

    ValidateOrthographic (eyeCenterDistance)
    {
        if (this.forceUpdate || !IsEqual (this.eyeCenterDistance, eyeCenterDistance)) {
            this.eyeCenterDistance = eyeCenterDistance;
            this.forceUpdate = false;
            return false;
        }
        return true;
    }
}

export class UpVector
{
    constructor ()
    {
        this.direction = Direction.Y;
        this.isFixed = true;
        this.isFlipped = false;
    }

    SetDirection (newDirection, oldCamera)
    {
        this.direction = newDirection;
        this.isFlipped = false;

        let defaultCamera = GetDefaultCamera (this.direction);
        let defaultDir = SubCoord3D (defaultCamera.eye, defaultCamera.center);

        let distance = CoordDistance3D (oldCamera.center, oldCamera.eye);
        let newEye = oldCamera.center.Clone ().Offset (defaultDir, distance);

        let newCamera = oldCamera.Clone ();
        if (this.direction === Direction.X) {
            newCamera.up = new Coord3D (1.0, 0.0, 0.0);
            newCamera.eye = newEye;
        } else if (this.direction === Direction.Y) {
            newCamera.up = new Coord3D (0.0, 1.0, 0.0);
            newCamera.eye = newEye;
        } else if (this.direction === Direction.Z) {
            newCamera.up = new Coord3D (0.0, 0.0, 1.0);
            newCamera.eye = newEye;
        }
        return newCamera;
    }

    SetFixed (isFixed, oldCamera)
    {
        this.isFixed = isFixed;
        if (this.isFixed) {
            return this.SetDirection (this.direction, oldCamera);
        }
        return null;
    }

    Flip (oldCamera)
    {
        this.isFlipped = !this.isFlipped;
        let newCamera = oldCamera.Clone ();
        newCamera.up.MultiplyScalar (-1.0);
        return newCamera;
    }
}

export class Viewer
{
    //////////////////////////////////////////////////////////////////////////
    //Desc:  初始化查看器、透明合成和动画状态。
    constructor ()
    {
        THREE.ColorManagement.enabled = false;

        this.canvas = null;
        this.renderer = null;
        this.transparency = new TransparencyRenderer ();
        this.scene = null;
        this.mainModel = null;
        this.extraModel = null;
        this.camera = null;
        this.projectionMode = null;
        this.cameraValidator = null;
        this.shadingModel = null;
        this.navigation = null;
        this.upVector = null;
        this.settings = {
            animationSteps : 40
        };
        this.animationMixer = null;
        this.animationClips = [];
        this.animationRestTransforms = [];
        this.animationRestMorphMeshes = [];
        this.animationPointerDriver = null;
        this.activeAnimationIndex = 0;
        this.activeAnimationAction = null;
        this.isAnimationPlaying = false;
        this.animationFrameId = null;
        this.animationLastTimestamp = null;
        this.onAnimationStateChange = null;
        this.materialVariantController = null;
        this.gltfCameras = [];
    }

    Init (canvas)
    {
        this.canvas = canvas;
        this.canvas.id = 'viewer';

        let parameters = {
            canvas : this.canvas,
            antialias : true,
            alpha : true
        };

        this.renderer = new THREE.WebGLRenderer (parameters);
        this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;

        if (window.devicePixelRatio) {
            this.renderer.setPixelRatio (window.devicePixelRatio);
        }
        this.renderer.setClearColor ('#ffffff', 1.0);
        this.renderer.setSize (this.canvas.width, this.canvas.height);

        this.scene = new THREE.Scene ();
        this.mainModel = new ViewerMainModel (this.scene);
        this.extraModel = new ViewerModel (this.scene);

        this.InitNavigation ();
        this.InitShading ();

        this.Render ();
    }

    SetMouseClickHandler (onMouseClick)
    {
        this.navigation.SetMouseClickHandler (onMouseClick);
    }

    SetMouseMoveHandler (onMouseMove)
    {
        this.navigation.SetMouseMoveHandler (onMouseMove);
    }

    SetContextMenuHandler (onContext)
    {
        this.navigation.SetContextMenuHandler (onContext);
    }

    SetEdgeSettings (edgeSettings)
    {
        let newEdgeSettings = edgeSettings.Clone ();
        this.mainModel.SetEdgeSettings (newEdgeSettings);
        this.Render ();
    }

    SetEnvironmentMapSettings (environmentSettings)
    {
        let newEnvironmentSettings = environmentSettings.Clone ();
        this.shadingModel.SetEnvironmentMapSettings (newEnvironmentSettings, () => {
            this.Render ();
        });
        this.shadingModel.UpdateShading ();
        this.Render ();
    }

    SetBackgroundColor (color)
    {
        let bgColor = new THREE.Color (
            ColorComponentToFloat (color.r),
            ColorComponentToFloat (color.g),
            ColorComponentToFloat (color.b)
        );
        let alpha = ColorComponentToFloat (color.a);
        this.renderer.setClearColor (bgColor, alpha);
        this.Render ();
    }

    GetCanvas ()
    {
        return this.canvas;
    }

    GetCamera ()
    {
        return this.navigation.GetCamera ();
    }

    GetProjectionMode ()
    {
        return this.projectionMode;
    }

    SetCamera (camera)
    {
        this.navigation.SetCamera (camera);
        this.cameraValidator.ForceUpdate ();
        this.Render ();
    }

    SetProjectionMode (projectionMode)
    {
        if (this.projectionMode === projectionMode) {
            return;
        }

        this.scene.remove (this.camera);
        if (projectionMode === ProjectionMode.Perspective) {
            this.camera = new THREE.PerspectiveCamera (45.0, 1.0, 0.1, 1000.0);
        } else if (projectionMode === ProjectionMode.Orthographic) {
			this.camera = new THREE.OrthographicCamera (-1.0, 1.0, 1.0, -1.0, 0.1, 1000.0);
        }
        this.scene.add (this.camera);

        this.projectionMode = projectionMode;
        this.shadingModel.SetProjectionMode (projectionMode);
        this.cameraValidator.ForceUpdate ();

        this.AdjustClippingPlanes ();
        this.Render ();
    }

    Resize (width, height)
    {
        let innerSize = GetDomElementInnerDimensions (this.canvas, width, height);
        this.ResizeRenderer (innerSize.width, innerSize.height);
    }

    ResizeRenderer (width, height)
    {
        if (window.devicePixelRatio) {
            this.renderer.setPixelRatio (window.devicePixelRatio);
        }
        this.renderer.setSize (width, height);
        this.cameraValidator.ForceUpdate ();
        this.Render ();
    }

    FitSphereToWindow (boundingSphere, animation)
    {
        if (boundingSphere === null) {
            return;
        }
        let center = new Coord3D (boundingSphere.center.x, boundingSphere.center.y, boundingSphere.center.z);
        let radius = boundingSphere.radius;

        let newCamera = this.navigation.GetFitToSphereCamera (center, radius);
        this.navigation.MoveCamera (newCamera, animation ? this.settings.animationSteps : 0);
    }

    AdjustClippingPlanes ()
    {
        let boundingSphere = this.GetBoundingSphere ((meshUserData) => {
            return true;
        });
        this.AdjustClippingPlanesToSphere (boundingSphere);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按场景尺度和取景距离计算裁剪范围，兼顾窄窗口。
    //Params: [IN] boundingSphere 世界包围球，空场景不调整
    AdjustClippingPlanesToSphere (boundingSphere)
    {
        if (boundingSphere === null) {
            return;
        }
        const {center, radius} = boundingSphere;
        if (radius <= 0) {
            return;
        }
        const focus = new Coord3D (center.x, center.y, center.z);
        const fit = this.navigation.GetFitToSphereCamera (focus, radius);
        if (fit === null) {
            return;
        }
        // 首次取景时相机尚未移动，使用目标距离，避免沿用上个模型的数量级。
        const distance = CoordDistance3D (fit.eye, fit.center);
        this.camera.near = radius * 0.001;
        this.camera.far = Math.max (radius * 100, distance + 2 * radius);

        this.cameraValidator.ForceUpdate ();
        this.Render ();
    }

    GetNavigationMode ()
    {
        return this.navigation.GetNavigationMode ();
    }

    SetNavigationMode (navigationMode)
    {
        let oldCamera = this.navigation.GetCamera ();
        let newCamera = this.upVector.SetFixed (navigationMode === NavigationMode.FixedUpVector, oldCamera);
        this.navigation.SetNavigationMode (navigationMode);
        if (newCamera !== null) {
            this.navigation.MoveCamera (newCamera, this.settings.animationSteps);
        }
        this.Render ();
    }

    SetUpVector (upDirection, animate)
    {
        let oldCamera = this.navigation.GetCamera ();
        let newCamera = this.upVector.SetDirection (upDirection, oldCamera);
        let animationSteps = animate ? this.settings.animationSteps : 0;
        this.navigation.MoveCamera (newCamera, animationSteps);
        this.Render ();
    }

    FlipUpVector ()
    {
        let oldCamera = this.navigation.GetCamera ();
        let newCamera = this.upVector.Flip (oldCamera);
        this.navigation.MoveCamera (newCamera, 0);
        this.Render ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  同步导航相机和光照，按当前可见材质绘制场景。
    Render ()
    {
        let navigationCamera = this.navigation.GetCamera ();

        this.camera.position.set (navigationCamera.eye.x, navigationCamera.eye.y, navigationCamera.eye.z);
        this.camera.up.set (navigationCamera.up.x, navigationCamera.up.y, navigationCamera.up.z);
        this.camera.lookAt (new THREE.Vector3 (navigationCamera.center.x, navigationCamera.center.y, navigationCamera.center.z));

        if (this.projectionMode === ProjectionMode.Perspective) {
            if (!this.cameraValidator.ValidatePerspective ()) {
                this.camera.aspect = this.canvas.width / this.canvas.height;
                this.camera.fov = navigationCamera.fov;
                this.camera.updateProjectionMatrix ();
            }
        } else if (this.projectionMode === ProjectionMode.Orthographic) {
            let eyeCenterDistance = CoordDistance3D (navigationCamera.eye, navigationCamera.center);
            if (!this.cameraValidator.ValidateOrthographic (eyeCenterDistance)) {
                let aspect = this.canvas.width / this.canvas.height;
                let eyeCenterDistance = CoordDistance3D (navigationCamera.eye, navigationCamera.center);
                let frustumHalfHeight = eyeCenterDistance * Math.tan (0.5 * navigationCamera.fov * DegRad);
                this.camera.left = -frustumHalfHeight * aspect;
                this.camera.right = frustumHalfHeight * aspect;
                this.camera.top = frustumHalfHeight;
                this.camera.bottom = -frustumHalfHeight;
                this.camera.updateProjectionMatrix ();
            }
        }

        this.shadingModel.UpdateByCamera (navigationCamera, this.camera.quaternion);
        this.mainModel.UpdateAnnotations (this.camera);
        if (IsLineStyle (this.mainModel.edgeSettings.displayStyle)) {
            this.lineStyles ??= new LineStyleRenderer ();
            this.lineStyles.Render (this.renderer, this.scene, this.camera, this.mainModel, this.extraModel);
        } else {
            this.transparency.Render (this.renderer, this.scene, this.camera);
        }
    }

    SetMainObject (object)
    {
        this.ClearAnimation ();
        const shadingType = GetShadingTypeOfObject (object);
        this.mainModel.SetMainObject (object);
        this.shadingModel.SetShadingType (shadingType, object);

        if (object && Array.isArray (object.userData?.animations) && object.userData.animations.length > 0) {
            this.animationClips = object.userData.animations;
            this.animationRestTransforms = object.userData.animationRestTransforms || [];
            this.animationRestMorphMeshes = object.userData.animationRestMorphMeshes || [];
            this.animationPointerDriver = object.userData.animationPointerDriver || null;
            this.animationMixer = new THREE.AnimationMixer (object);
            this.activeAnimationIndex = 0;
            this.activeAnimationAction = null;
        }
        this.materialVariantController = object?.userData?.materialVariantController || null;
        this.gltfCameras = Array.isArray (object?.userData?.gltfCameras) ? object.userData.gltfCameras : [];
        this.NotifyAnimationStateChange ();

        this.Render ();
    }

    GetMaterialVariants ()
    {
        return this.materialVariantController ? this.materialVariantController.getVariants () : [];
    }

    GetActiveMaterialVariant ()
    {
        return this.materialVariantController ? this.materialVariantController.getActiveVariant () : -1;
    }

    SetActiveMaterialVariant (variantIndex)
    {
        if (!this.materialVariantController) {
            return -1;
        }
        let active = this.materialVariantController.setVariant (variantIndex);
        this.Render ();
        return active;
    }

    GetGltfCameras ()
    {
        return this.gltfCameras.map ((c, idx) => ({
            index : idx,
            name : c.name,
            type : c.cameraDef.type
        }));
    }

    ApplyGltfCamera (index)
    {
        if (index < 0 || index >= this.gltfCameras.length) {
            return false;
        }
        let entry = this.gltfCameras[index];
        let def = entry.cameraDef;
        entry.threeNode.updateWorldMatrix (true, false);

        let eye = new THREE.Vector3 ();
        let quat = new THREE.Quaternion ();
        let scale = new THREE.Vector3 ();
        entry.threeNode.matrixWorld.decompose (eye, quat, scale);

        // glTF 2.0 §3.7.2.4: cameras look along local -Z with +Y up
        let forward = new THREE.Vector3 (0, 0, -1).applyQuaternion (quat).normalize ();
        let up = new THREE.Vector3 (0, 1, 0).applyQuaternion (quat).normalize ();

        let sphere = this.GetBoundingSphere (() => true);
        let focusDist = 1.0;
        if (sphere !== null) {
            let toCenter = new THREE.Vector3 (sphere.center.x - eye.x, sphere.center.y - eye.y, sphere.center.z - eye.z);
            let proj = toCenter.dot (forward);
            focusDist = proj > 1e-4 ? proj : Math.max (sphere.radius * 2.0, 1.0);
        }
        let center = eye.clone ().addScaledVector (forward, focusDist);

        let fovDeg = 45.0;
        if (def.type === 'orthographic' && def.orthographic) {
            this.SetProjectionMode (ProjectionMode.Orthographic);
            let ymag = Math.max (def.orthographic.ymag || 1.0, 1e-5);
            fovDeg = (2.0 * Math.atan (ymag / focusDist) * 180.0) / Math.PI;
            this.camera.near = def.orthographic.znear ?? 0.01;
            this.camera.far = def.orthographic.zfar ?? 1000.0;
        } else {
            this.SetProjectionMode (ProjectionMode.Perspective);
            let yfov = def.perspective?.yfov ?? (Math.PI / 4.0);
            fovDeg = (yfov * 180.0) / Math.PI;
            this.camera.near = def.perspective?.znear ?? 0.01;
            let zfar = def.perspective?.zfar;
            this.camera.far = (Number.isFinite (zfar) && zfar > this.camera.near) ? zfar : 10000.0;
        }

        let cam = new Camera (
            new Coord3D (eye.x, eye.y, eye.z),
            new Coord3D (center.x, center.y, center.z),
            new Coord3D (up.x, up.y, up.z),
            fovDeg
        );
        this.SetCamera (cam);
        return true;
    }

    ApplyAnimationPointerAtCurrentTime ()
    {
        if (this.animationPointerDriver === null || this.activeAnimationAction === null) {
            return;
        }
        let clip = this.animationClips[this.activeAnimationIndex];
        let t = this.activeAnimationAction.time;
        if (clip && clip.duration > 0 && t > clip.duration) {
            t = t % clip.duration;
        }
        this.animationPointerDriver.Apply (this.activeAnimationIndex, t);
    }

    SetAnimationStateChangeHandler (onAnimationStateChange)
    {
        this.onAnimationStateChange = onAnimationStateChange;
    }

    NotifyAnimationStateChange ()
    {
        if (this.onAnimationStateChange !== null) {
            this.onAnimationStateChange ({
                hasAnimation : this.HasAnimation (),
                isPlaying : this.isAnimationPlaying,
                activeIndex : this.activeAnimationIndex,
                names : this.GetAnimationNames ()
            });
        }
    }

    HasAnimation ()
    {
        return this.animationMixer !== null && this.animationClips.length > 0;
    }

    GetAnimationNames ()
    {
        return this.animationClips.map ((clip) => clip.name || '');
    }

    GetActiveAnimationIndex ()
    {
        return this.activeAnimationIndex;
    }

    IsAnimationPlaying ()
    {
        return this.isAnimationPlaying;
    }

    GetAnimationTime ()
    {
        return this.activeAnimationAction !== null ? this.activeAnimationAction.time : 0.0;
    }

    EnsureActiveAnimationAction ()
    {
        if (!this.HasAnimation ()) {
            return null;
        }
        if (this.activeAnimationAction === null) {
            let clip = this.animationClips[this.activeAnimationIndex];
            let action = this.animationMixer.clipAction (clip);
            action.setLoop (THREE.LoopRepeat, Infinity);
            action.play ();
            this.activeAnimationAction = action;
        }
        return this.activeAnimationAction;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  切换动画片段并保留播放或暂停状态。
    //Params: [IN] index 从零开始的动画索引，超出范围时不切换
    SetActiveAnimation (index)
    {
        if (!this.HasAnimation () || index < 0 || index >= this.animationClips.length) {
            return;
        }
        let wasPlaying = this.isAnimationPlaying;
        this.animationMixer.stopAllAction ();
        // 指针轨道独立于 AnimationMixer，必须先恢复旧值，再应用新片段首帧。
        if (this.animationPointerDriver !== null) {
            this.animationPointerDriver.Reset ();
        }
        this.activeAnimationIndex = index;
        this.activeAnimationAction = null;
        let action = this.EnsureActiveAnimationAction ();
        if (action !== null) {
            action.paused = false;
            this.animationMixer.setTime (0.0);
            this.ApplyAnimationPointerAtCurrentTime ();
            action.paused = !wasPlaying;
        }
        this.mainModel.SyncEdgeTransforms ();
        this.Render ();
        this.NotifyAnimationStateChange ();
    }

    PlayAnimation ()
    {
        if (!this.HasAnimation ()) {
            return;
        }
        let action = this.EnsureActiveAnimationAction ();
        if (action === null) {
            return;
        }
        action.paused = false;
        this.isAnimationPlaying = true;
        this.animationMixer.update (0.0);
        this.ApplyAnimationPointerAtCurrentTime ();
        this.mainModel.SyncEdgeTransforms ();
        this.Render ();
        this.StartAnimationLoop ();
        this.NotifyAnimationStateChange ();
    }

    PauseAnimation ()
    {
        this.StopAnimationLoop ();
        if (this.activeAnimationAction !== null) {
            this.activeAnimationAction.paused = true;
        }
        if (this.isAnimationPlaying) {
            this.isAnimationPlaying = false;
            this.NotifyAnimationStateChange ();
        }
    }

    ToggleAnimation ()
    {
        if (!this.HasAnimation ()) {
            return false;
        }
        if (this.isAnimationPlaying) {
            this.PauseAnimation ();
        } else {
            this.PlayAnimation ();
        }
        return this.isAnimationPlaying;
    }

    SetAnimationTime (time)
    {
        if (!this.HasAnimation ()) {
            return;
        }
        let action = this.EnsureActiveAnimationAction ();
        if (action === null) {
            return;
        }
        let wasPaused = action.paused;
        action.paused = false;
        this.animationMixer.setTime (time);
        this.ApplyAnimationPointerAtCurrentTime ();
        action.paused = wasPaused;
        this.mainModel.SyncEdgeTransforms ();
        this.Render ();
    }

    ResetAnimationToRest ()
    {
        this.StopAnimationLoop ();
        let wasPlaying = this.isAnimationPlaying;
        this.isAnimationPlaying = false;
        if (this.animationMixer !== null) {
            this.animationMixer.stopAllAction ();
            this.activeAnimationAction = null;
        }
        for (let item of this.animationRestTransforms) {
            item.node.position.copy (item.position);
            item.node.quaternion.copy (item.quaternion);
            item.node.scale.copy (item.scale);
            item.node.updateMatrix ();
        }
        for (let item of this.animationRestMorphMeshes) {
            if (Array.isArray (item.mesh.morphTargetInfluences)) {
                for (let i = 0; i < item.influences.length; i++) {
                    item.mesh.morphTargetInfluences[i] = item.influences[i];
                }
            }
        }
        if (this.animationPointerDriver !== null) {
            this.animationPointerDriver.Reset ();
        }
        this.mainModel.UpdateWorldMatrix ();
        this.mainModel.SyncEdgeTransforms ();
        this.Render ();
        if (wasPlaying) {
            this.NotifyAnimationStateChange ();
        }
    }

    StartAnimationLoop ()
    {
        if (this.animationFrameId !== null || typeof requestAnimationFrame !== 'function') {
            return;
        }
        this.animationLastTimestamp = null;
        const step = (timestamp) => {
            this.animationFrameId = null;
            if (!this.isAnimationPlaying || this.animationMixer === null) {
                return;
            }
            if (this.animationLastTimestamp !== null) {
                let delta = (timestamp - this.animationLastTimestamp) / 1000.0;
                if (delta > 0.0) {
                    this.animationMixer.update (Math.min (delta, 0.1));
                    this.ApplyAnimationPointerAtCurrentTime ();
                    this.mainModel.SyncEdgeTransforms ();
                    this.Render ();
                }
            }
            this.animationLastTimestamp = timestamp;
            this.animationFrameId = requestAnimationFrame (step);
        };
        this.animationFrameId = requestAnimationFrame (step);
    }

    StopAnimationLoop ()
    {
        if (this.animationFrameId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame (this.animationFrameId);
        }
        this.animationFrameId = null;
        this.animationLastTimestamp = null;
    }

    ClearAnimation ()
    {
        this.StopAnimationLoop ();
        if (this.animationMixer !== null) {
            let root = this.animationMixer.getRoot ();
            this.animationMixer.stopAllAction ();
            this.animationMixer.uncacheRoot (root);
        }
        this.animationMixer = null;
        this.animationClips = [];
        this.animationRestTransforms = [];
        this.animationRestMorphMeshes = [];
        this.animationPointerDriver = null;
        this.activeAnimationIndex = 0;
        this.activeAnimationAction = null;
        this.isAnimationPlaying = false;
        this.NotifyAnimationStateChange ();
    }

    AddExtraObject (object)
    {
        this.extraModel.AddObject (object);
        this.Render ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  清除场景模型、动画和透明合成资源。
    Clear ()
    {
        this.ClearAnimation ();
        this.materialVariantController = null;
        this.gltfCameras = [];
        this.mainModel.Clear ();
        this.shadingModel.SetShadingType (this.shadingModel.type);
        this.extraModel.Clear ();
        this.transparency.Dispose ();
        this.Render ();
    }

    ClearExtra ()
    {
        this.extraModel.Clear ();
        this.Render ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  更新用户指定的网格可见性并同步其边线。
    //Params: [IN] isVisible 根据网格用户数据返回是否显示的回调
    SetMeshesVisibility (isVisible)
    {
        this.mainModel.EnumerateMeshesAndLines ((mesh) => {
            let visible = isVisible (mesh.userData);
            if (mesh.visible !== visible) {
                mesh.visible = visible;
            }
        });
        this.mainModel.SyncEdgeTransforms ();
        this.Render ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  设置选中高亮，取消时释放临时材质并恢复当前变体。
    //Params: [IN] highlightColor 高亮色，取消全部高亮时可为空
    //        [IN] isHighlighted 按网格判断是否高亮的回调
    SetMeshesHighlight (highlightColor, isHighlighted)
    {
        let withPolygonOffset = this.mainModel.HasLinesOrEdges ();
        this.mainModel.EnumerateMeshesAndLines ((mesh) => {
            // 高亮替换材质会丢失字形的透明通道，标注保留原色。
            if (mesh.userData.annotation) return;
            let highlighted = isHighlighted (mesh.userData);
            if (highlighted) {
                if (mesh.userData.threeMaterials === null) {
                    mesh.userData.threeMaterials = mesh.material;
                    mesh.material = CreateHighlightMaterials (mesh.userData.threeMaterials, highlightColor, withPolygonOffset);
                }
            } else {
                if (mesh.userData.threeMaterials !== null) {
                    for (const material of new Set ([mesh.material].flat ())) {
                        material.dispose ();
                    }
                    mesh.material = mesh.userData.threeMaterials;
                    mesh.userData.threeMaterials = null;
                }
            }
        });

        this.Render ();
    }

    GetMeshUserDataUnderMouse (intersectionMode, mouseCoords)
    {
        let intersection = this.GetMeshIntersectionUnderMouse (intersectionMode, mouseCoords);
        if (intersection === null) {
            return null;
        }
        return intersection.object.userData;
    }

    GetMeshIntersectionUnderMouse (intersectionMode, mouseCoords)
    {
        let canvasSize = this.GetCanvasSize ();
        let intersection = this.mainModel.GetMeshIntersectionUnderMouse (intersectionMode, mouseCoords, this.camera, canvasSize.width, canvasSize.height);
        if (intersection === null) {
            return null;
        }
        return intersection;
    }

    GetBoundingBox (needToProcess)
    {
        return this.mainModel.GetBoundingBox (needToProcess);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按筛选条件返回当前场景的包围球。
    //Params: [IN] needToProcess 网格筛选回调
    //        [IN] initialFit 首次取景允许考虑可由动画显示的节点
    //Result: 世界包围球，空场景时为 null
    GetBoundingSphere (needToProcess, initialFit = false)
    {
        return this.mainModel.GetBoundingSphere (needToProcess, initialFit);
    }

    EnumerateMeshesAndLinesUserData (enumerator)
    {
        this.mainModel.EnumerateMeshesAndLines ((mesh) => {
            enumerator (mesh.userData);
        });
    }

    InitNavigation ()
    {
        let camera = GetDefaultCamera (Direction.Y);
        this.camera = new THREE.PerspectiveCamera (45.0, 1.0, 0.1, 1000.0);
        this.projectionMode = ProjectionMode.Perspective;
        this.cameraValidator = new CameraValidator ();
        this.scene.add (this.camera);

        let canvasElem = this.renderer.domElement;
        this.navigation = new Navigation (canvasElem, camera, {
            onUpdate : () => {
                this.Render ();
            }
        });

        this.upVector = new UpVector ();
    }

    InitShading  ()
    {
        this.shadingModel = new ShadingModel (this.scene);
    }

    GetShadingType ()
    {
        return this.shadingModel.type;
    }

    GetImageSize ()
    {
        let originalSize = new THREE.Vector2 ();
        this.renderer.getSize (originalSize);
        return {
            width : parseInt (originalSize.x, 10),
            height : parseInt (originalSize.y, 10)
        };
    }

    GetCanvasSize ()
    {
        let width = this.canvas.width;
        let height = this.canvas.height;
        if (window.devicePixelRatio) {
            width /= window.devicePixelRatio;
            height /= window.devicePixelRatio;
        }
        return {
            width : width,
            height : height
        };
    }

    GetImageAsDataUrl (width, height, isTransparent)
    {
        let originalSize = this.GetImageSize ();
        let renderWidth = width;
        let renderHeight = height;
        if (window.devicePixelRatio) {
            renderWidth /= window.devicePixelRatio;
            renderHeight /= window.devicePixelRatio;
        }
        let clearAlpha = this.renderer.getClearAlpha ();
        if (isTransparent) {
            this.renderer.setClearAlpha (0.0);
        }
        this.ResizeRenderer (renderWidth, renderHeight);
        this.Render ();
        let url = this.renderer.domElement.toDataURL ();
        this.ResizeRenderer (originalSize.width, originalSize.height);
        this.renderer.setClearAlpha (clearAlpha);
        return url;
    }

    Destroy ()
    {
        this.Clear ();
        this.lineStyles?.Dispose ();
        this.renderer.dispose ();
    }
}
