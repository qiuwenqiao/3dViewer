//////////////////////////////////////////////////////////////////////////
//Desc:  管理场景中的模型、边线、取景范围和拾取结果。

import { RGBColor } from '../model/color.js';
import { ConvertColorToThreeColor, DisposeThreeObjects, GetLineSegmentsProjectedDistance, IsObjectVisible } from '../threejs/threeutils.js';

import * as THREE from 'three';

const LineThresholdInPixels = 10.0;

export const IntersectionMode =
{
	MeshOnly : 1,
    MeshAndLine : 2
};

//////////////////////////////////////////////////////////////////////////
//Desc:  按面夹角提取边线，排除没有表面积的三角形。
//Params: [IN] geometry 当前姿态下用于描边的三角网格
//        [IN] threshold 显示相邻面边界的最小角度，单位为度
//Result: 可直接绘制的线段几何
//Note:  Three.js 只跳过顶点重合的面，三个不同的共线点仍会产生线段。
//       只过滤描边索引，保留原始网格，以便形变恢复后重新显示。
function CreateEdgeGeometry (geometry, threshold)
{
    const positions = geometry.getAttribute ('position');
    const index = geometry.getIndex ();
    const count = index ? index.count : positions.count;
    const a = new THREE.Vector3 ();
    const b = new THREE.Vector3 ();
    const c = new THREE.Vector3 ();
    let indices = null;
    for (let i = 0; i < count; i += 3) {
        const ia = index ? index.getX (i) : i;
        const ib = index ? index.getX (i + 1) : i + 1;
        const ic = index ? index.getX (i + 2) : i + 2;
        a.fromBufferAttribute (positions, ia);
        b.fromBufferAttribute (positions, ib).sub (a);
        c.fromBufferAttribute (positions, ic).sub (a);
        b.cross (c);
        if (b.x === 0 && b.y === 0 && b.z === 0) {
            // 常见的完整网格沿用原索引，遇到第一个退化面才复制此前的有效面。
            if (indices === null) {
                indices = [];
                for (let j = 0; j < i; j++) indices.push (index ? index.getX (j) : j);
            }
        } else if (indices !== null) {
            indices.push (ia, ib, ic);
        }
    }
    if (indices === null) return new THREE.EdgesGeometry (geometry, threshold);
    const filtered = new THREE.BufferGeometry ();
    filtered.setAttribute ('position', positions);
    filtered.setIndex (indices);
    return new THREE.EdgesGeometry (filtered, threshold);
}

export function SetThreeMeshPolygonOffset (mesh, offset)
{
    function SetMaterialsPolygonOffset (materials, offset)
    {
        for (let material of materials) {
            material.polygonOffset = offset;
            material.polygonOffsetUnit = 1;
            material.polygonOffsetFactor = 1;
        }
    }

    SetMaterialsPolygonOffset (mesh.material, offset);
    if (mesh.userData.threeMaterials) {
        SetMaterialsPolygonOffset (mesh.userData.threeMaterials, offset);
    }
}

export class ViewerModel
{
    constructor (scene)
    {
        this.scene = scene;
        this.rootObject = null;
    }

    IsEmpty ()
    {
        return this.rootObject === null;
    }

    SetRootObject (rootObject)
    {
        if (this.rootObject !== null) {
            this.Clear ();
        }
        this.rootObject = rootObject;
        this.scene.add (this.rootObject);
    }

    GetRootObject ()
    {
        return this.rootObject;
    }

    AddObject (object)
    {
        if (this.rootObject === null) {
            let newRootObject = new THREE.Object3D ();
            this.SetRootObject (newRootObject);
        }
        this.rootObject.add (object);
    }

    Traverse (enumerator)
    {
        if (this.rootObject === null) {
            return;
        }
        this.rootObject.traverse ((obj) => {
            enumerator (obj);
        });
    }

    UpdateWorldMatrix ()
    {
        if (this.rootObject !== null) {
            this.rootObject.updateWorldMatrix (true, true);
        }
    }

    Clear ()
    {
        DisposeThreeObjects (this.rootObject);
        this.scene.remove (this.rootObject);
        this.rootObject = null;
    }
}

/**
 * Edge settings object.
 */
export class EdgeSettings
{
    /**
     * @param {boolean} showEdges Show edges.
     * @param {RGBColor} edgeColor Color of the edges.
     * @param {number} edgeThreshold Minimum angle between faces to show edges between them in.
     * The value must be in degrees.
     */
    constructor (showEdges, edgeColor, edgeThreshold)
    {
        this.showEdges = showEdges;
        this.edgeColor = edgeColor;
        this.edgeThreshold = edgeThreshold;
    }

    /**
     * Creates a clone of the object.
     * @returns {EdgeSettings}
     */
    Clone ()
    {
        return new EdgeSettings (this.showEdges, this.edgeColor.Clone (), this.edgeThreshold);
    }
}

export class ViewerMainModel
{
    constructor (scene)
    {
        this.scene = scene;
        this.chainLines = [];
        this.dimensions = [];

        this.mainModel = new ViewerModel (this.scene);
        this.edgeModel = new ViewerModel (this.scene);

        this.edgeSettings = new EdgeSettings (false, new RGBColor (0, 0, 0), 1);
        this.hasLines = false;
        this.hasPolygonOffset = false;
    }

    SetMainObject (mainObject)
    {
        this.mainModel.SetRootObject (mainObject);
        this.hasLines = false;
        this.hasPolygonOffset = false;

        this.chainLines.length = 0;
        this.dimensions.length = 0;
        this.mainModel.Traverse ((object) => {
            if (object.isLineSegments) this.hasLines = true;
            if (object.userData.chainEnds) this.chainLines.push (object);
            if (object.userData.dimension || object.userData.noteView) this.dimensions.push (object);
        });

        // 同一注释的各行共用模型中心，不能让每行绕各自的起点转动，否则俯视会出现重叠。
        // 只取初始包围盒，转动后重新计算中心会使文字逐帧漂移。
        if (this.dimensions.some (label => label.userData.noteView)) {
            const center = this.GetBoundingBox (() => true)?.getCenter (new THREE.Vector3 ());
            for (const label of this.dimensions) {
                if (!label.userData.noteView || !center) continue;
                const pivot = label.parent.worldToLocal (center.clone ());
                label.position.copy (pivot);
                label.geometry.translate (-pivot.x, -pivot.y, -pivot.z);
            }
        }

        if (this.edgeSettings.showEdges) {
            this.GenerateEdgeModel ();
        }
        this.UpdatePolygonOffset ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  在绘制前按当前视向更新无引线注释、尺寸文字的朝向及中心线的长短划位置。
    //Params: [IN] camera 已设置位置和朝向的绘制相机
    //Note:  正交视图按投影后的毫米数排线，透视视图保留空间长度。
    UpdateAnnotations (camera)
    {
        if (this.chainLines.length === 0 && this.dimensions.length === 0) return;
        camera.updateMatrixWorld ();
        const modelView = new THREE.Matrix4 ();
        const normal = new THREE.Vector3 ();
        const rotationScale = new THREE.Matrix3 ();
        for (const label of this.dimensions) {
            if (label.userData.noteView) {
                // 从保存视图转到当前相机，再换回父节点局部坐标，保留模型的整体变换。
                label.parent.getWorldQuaternion (label.quaternion);
                label.quaternion.invert ().multiply (camera.quaternion).multiply (label.userData.noteView);
                continue;
            }
            label.updateWorldMatrix (true, false);
            modelView.multiplyMatrices (camera.matrixWorldInverse, label.matrixWorld);
            // 只翻转局部 X，局部 Z 法线不变。重复渲染同一视角不会来回翻动。
            normal.set (0, 0, 1).applyNormalMatrix (rotationScale.getNormalMatrix (modelView));
            label.scale.x = normal.z < 0 ? -1 : 1;
        }
        const delta = new THREE.Vector3 ();
        const start = new THREE.Vector3 ();
        for (const line of this.chainLines) {
            line.updateWorldMatrix (true, false);
            modelView.multiplyMatrices (camera.matrixWorldInverse, line.matrixWorld);
            rotationScale.setFromMatrix4 (modelView);
            const {position, lineDistance} = line.geometry.attributes;
            let i = 0;
            // 同一圆弧的相邻线段共享端点距离，下一条曲线才重新起划。
            for (const end of line.userData.chainEnds) {
                let length = 0;
                for (; i < end; i += 2) {
                    start.fromBufferAttribute (position, i);
                    delta.fromBufferAttribute (position, i + 1).sub (start).applyMatrix3 (rotationScale);
                    if (camera.isOrthographicCamera) delta.z = 0;
                    lineDistance.setX (i, length);
                    length += delta.length ();
                    lineDistance.setX (i + 1, length);
                }
            }
            lineDistance.needsUpdate = true;
        }
    }

    UpdateWorldMatrix ()
    {
        this.mainModel.UpdateWorldMatrix ();
        this.edgeModel.UpdateWorldMatrix ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按当前形变和蒙皮计算边线，姿态未变化时复用现有几何。
    //Params: [IN] mesh 描边来源网格
    //        [IN/OUT] edge 需要同步的边线，首次生成时为 null
    //Result: 与当前姿态对应的边线几何
    GetEdgeGeometry (mesh, edge = null)
    {
        if (!mesh.isSkinnedMesh && !mesh.morphTargetInfluences?.length) {
            return edge ? edge.geometry : CreateEdgeGeometry (mesh.userData.implicitSurface?.sampled ?? mesh.geometry, this.edgeSettings.edgeThreshold);
        }

        // EdgesGeometry 仅读取基础坐标，先求出真正显示的顶点，再按变形后的面夹角筛选边线。
        const count = mesh.geometry.attributes.position.count;
        const previous = edge?.geometry.__swzPositions;
        const positions = previous || new THREE.BufferAttribute (new Float32Array (count * 3), 3);
        const vertex = new THREE.Vector3 ();
        let changed = !previous;
        for (let i = 0; i < count; i++) {
            mesh.getVertexPosition (i, vertex);
            const x = Math.fround (vertex.x), y = Math.fround (vertex.y), z = Math.fround (vertex.z);
            if (positions.getX (i) !== x || positions.getY (i) !== y || positions.getZ (i) !== z) {
                positions.setXYZ (i, x, y, z);
                changed = true;
            }
        }
        if (!changed) {
            return edge.geometry;
        }
        const deformed = new THREE.BufferGeometry ();
        deformed.setAttribute ('position', positions);
        deformed.setIndex (mesh.geometry.index);
        const geometry = CreateEdgeGeometry (deformed, this.edgeSettings.edgeThreshold);
        geometry.__swzPositions = positions;
        if (edge) edge.geometry.dispose ();
        return geometry;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  同步独立边线树中的形变、世界变换和实际可见性。
    SyncEdgeTransforms ()
    {
        if (this.edgeModel.IsEmpty ()) {
            return;
        }
        this.mainModel.UpdateWorldMatrix ();
        this.EnumerateEdges ((edge) => {
            let sourceMesh = edge.__swzEdgeSourceMesh;
            if (sourceMesh) {
                edge.visible = IsObjectVisible (sourceMesh);
                if (edge.visible) {
                    edge.geometry = this.GetEdgeGeometry (sourceMesh, edge);
                }
                edge.matrixAutoUpdate = false;
                edge.matrix.copy (sourceMesh.matrixWorld);
                edge.matrixWorldNeedsUpdate = true;
            }
        });
    }

    SetEdgeSettings (edgeSettings)
    {
        let needToGenerate = false;
        if (edgeSettings.showEdges && (!this.edgeSettings.showEdges || this.edgeSettings.edgeThreshold !== edgeSettings.edgeThreshold)) {
            needToGenerate = true;
        }

        this.edgeSettings = edgeSettings;

        if (this.mainModel.IsEmpty ()) {
            return;
        }

        if (this.edgeSettings.showEdges) {
            if (needToGenerate) {
                this.ClearEdgeModel ();
                this.GenerateEdgeModel ();
            } else {
                let edgeColor = ConvertColorToThreeColor (this.edgeSettings.edgeColor);
                this.EnumerateEdges ((edge) => {
                    edge.material.color = edgeColor;
                });
            }
        } else {
            this.ClearEdgeModel ();
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  为网格创建独立边线，并继承源节点的有效可见性。
    GenerateEdgeModel ()
    {
        let edgeColor = ConvertColorToThreeColor (this.edgeSettings.edgeColor);

        this.UpdateWorldMatrix ();
        this.EnumerateMeshes ((mesh) => {
            // 文字贴图的外框不属于模型轮廓。
            if (mesh.userData.annotation) return;
            let edges = this.GetEdgeGeometry (mesh);
            let line = new THREE.LineSegments (edges, new THREE.LineBasicMaterial ({
                color: edgeColor
            }));
            line.matrixAutoUpdate = false;
            line.matrix.copy (mesh.matrixWorld);
            line.matrixWorldNeedsUpdate = true;
            line.userData = mesh.userData;
            line.__swzEdgeSourceMesh = mesh;
            line.visible = IsObjectVisible (mesh);
            this.edgeModel.AddObject (line);
        });

        this.UpdatePolygonOffset ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  计算符合筛选条件的可见对象的世界包围盒。
    //Params: [IN] needToProcess 按网格用户数据筛选的回调
    //        [IN] includeAnimated 是否计入可由动画显示的节点
    //Result: 包围盒，没有符合条件的对象时返回 null
    GetBoundingBox (needToProcess, includeAnimated = false)
    {
        this.mainModel.UpdateWorldMatrix ();
        let hasMesh = false;
        let boundingBox = new THREE.Box3 ();
        this.EnumerateMeshesAndLines ((mesh) => {
            if (IsObjectVisible (mesh, includeAnimated) && needToProcess (mesh.userData)) {
                // 隐式体的光栅化范围向外多留了一格，尺寸及相机取景以采样曲面为准。
                const surface = mesh.userData.implicitSurface;
                boundingBox.union (surface ? surface.sampled.boundingBox.clone ().applyMatrix4 (mesh.matrixWorld) :
                    new THREE.Box3 ().setFromObject (mesh, true));
                hasMesh = true;
            }
        });
        if (!hasMesh) {
            return null;
        }
        return boundingBox;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  计算网格包围球，初次取景没有可见网格时考虑可由动画显示的节点。
    //Params: [IN] needToProcess 网格筛选回调
    //        [IN] initialFit 是否执行首次取景
    //Result: 世界包围球，没有符合条件的网格时为 null
    GetBoundingSphere (needToProcess, initialFit = false)
    {
        let boundingBox = this.GetBoundingBox (needToProcess);
        if (boundingBox === null && initialFit) {
            boundingBox = this.GetBoundingBox (needToProcess, true);
        }
        if (boundingBox === null) {
            return null;
        }

        let boundingSphere = new THREE.Sphere ();
        boundingBox.getBoundingSphere (boundingSphere);
        return boundingSphere;
    }

    Clear ()
    {
        this.chainLines.length = 0;
        this.dimensions.length = 0;
        this.mainModel.Clear ();
        this.ClearEdgeModel ();
    }

    ClearEdgeModel ()
    {
        if (this.edgeModel.IsEmpty ()) {
            return;
        }

        this.UpdatePolygonOffset ();
        this.edgeModel.Clear ();
    }

    EnumerateMeshes (enumerator)
    {
        this.mainModel.Traverse ((obj) => {
            if (obj.isMesh) {
                enumerator (obj);
            }
        });
    }

    EnumerateLines (enumerator)
    {
        this.mainModel.Traverse ((obj) => {
            if (obj.isLineSegments) {
                enumerator (obj);
            }
        });
    }

    EnumerateMeshesAndLines (enumerator)
    {
        this.mainModel.Traverse ((obj) => {
            if (obj.isMesh) {
                enumerator (obj);
            } else if (obj.isLineSegments) {
                enumerator (obj);
            } else if (obj.isPoints) {
                enumerator (obj);
            }
        });
    }

    EnumerateEdges (enumerator)
    {
        this.edgeModel.Traverse ((obj) => {
            if (obj.isLineSegments) {
                enumerator (obj);
            }
        });
    }

    HasLinesOrEdges ()
    {
        return this.hasLines || this.edgeSettings.showEdges;
    }

    UpdatePolygonOffset ()
    {
        let needPolygonOffset = this.HasLinesOrEdges ();
        if (needPolygonOffset !== this.hasPolygonOffset) {
            this.EnumerateMeshes ((mesh) => {
                SetThreeMeshPolygonOffset (mesh, needPolygonOffset);
            });
            this.hasPolygonOffset = needPolygonOffset;
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  在可见模型中查找鼠标指向的最近交点。
    //Params: [IN] intersectionMode 是否允许拾取线段
    //        [IN] mouseCoords 画布内的鼠标像素坐标
    //        [IN] camera 当前相机
    //        [IN] width 画布宽度，单位为像素
    //        [IN] height 画布高度，单位为像素
    //Result: 命中的交点，未命中时返回 null
    GetMeshIntersectionUnderMouse (intersectionMode, mouseCoords, camera, width, height)
    {
        if (this.mainModel.IsEmpty ()) {
            return null;
        }

        if (mouseCoords.x < 0.0 || mouseCoords.x > width || mouseCoords.y < 0.0 || mouseCoords.y > height) {
            return null;
        }

        let mousePos = new THREE.Vector2 ();
        mousePos.x = (mouseCoords.x / width) * 2 - 1;
        mousePos.y = -(mouseCoords.y / height) * 2 + 1;

        let raycaster = new THREE.Raycaster ();
        raycaster.setFromCamera (mousePos, camera);
        raycaster.params.Line.threshold = 10.0;

        let iSectObjects = raycaster.intersectObject (this.mainModel.GetRootObject (), true);
        for (let i = 0; i < iSectObjects.length; i++) {
            let iSectObject = iSectObjects[i];
            // 不能让文字的透明区域拦住后方零件的选择和测量。
            if (iSectObject.object.userData.annotation || !IsObjectVisible (iSectObject.object)) {
                continue;
            }
            if (iSectObject.object.isMesh) {
                return iSectObject;
            } else if (iSectObject.object.isLineSegments) {
                if (intersectionMode === IntersectionMode.MeshOnly) {
                    continue;
                }
                let distance = GetLineSegmentsProjectedDistance (camera, width, height, iSectObject.object, mouseCoords);
                if (distance > LineThresholdInPixels) {
                    continue;
                }
                return iSectObject;
            }
        }

        return null;
    }
}
