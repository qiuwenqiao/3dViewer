//////////////////////////////////////////////////////////////////////////
//Desc:  为自动化视觉回归与端到端测试提供只读场景摘要、精确正交相机同步、投影矩阵回读与无光照本征色切换。
import * as THREE from 'three';
import {Coord3D} from '../engine/geometry/coord3d.js';
import {RGBColor} from '../engine/model/color.js';
import {ApplyLinearVertexColorShader} from '../engine/threejs/threeconverter.js';
import {Camera, ProjectionMode} from '../engine/viewer/camera.js';
import {EdgeSettings} from '../engine/viewer/viewermodel.js';

export function createViewerTestProbe(website) {
  let fullscreenLocked = false;

  function getRootObject() {
    return website.viewer?.mainModel?.mainModel?.GetRootObject?.() ?? null;
  }

  function setUnlitMaterials(unlit) {
    const mainModel = website.viewer?.mainModel;
    if (!mainModel) return;
    mainModel.EnumerateMeshes(mesh => {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (unlit) {
        // 文字和内嵌图片本来就不受光照影响。保留字形遮罩、屏幕投影和底板合成。
        // 连续回放无光照视角时也直接复用已转换的材质。
        if (mats.every(mat => mat.isMeshBasicMaterial || mat.isLineMaterial)) return;
        mesh.userData.__swzShadedMaterials = mesh.material;
        const basicList = mats.map(mat => {
          const basic = new THREE.MeshBasicMaterial({
            color: mat.color ? mat.color.clone() : new THREE.Color(1, 1, 1),
            map: mat.map || null,
            alphaMap: mat.alphaMap || null,
            vertexColors: Boolean(mat.vertexColors),
            opacity: typeof mat.opacity === 'number' ? mat.opacity : 1.0,
            transparent: Boolean(mat.transparent),
            alphaTest: typeof mat.alphaTest === 'number' ? mat.alphaTest : 0,
            depthWrite: mat.depthWrite ?? true,
            side: mat.side ?? THREE.DoubleSide,
          });
          // 本征色复核仍需合成每个 3MF 属性层，仅去掉光照。
          if (mat.userData?.layers3mf) {
            basic.onBeforeCompile = mat.onBeforeCompile;
            basic.customProgramCacheKey = mat.customProgramCacheKey;
          }
          if (mat.userData?.linearVertexColors) {
            ApplyLinearVertexColorShader(basic);
          }
          return basic;
        });
        mesh.material = Array.isArray(mesh.userData.__swzShadedMaterials) ? basicList : basicList[0];
      } else if (mesh.userData.__swzShadedMaterials) {
        mesh.material = mesh.userData.__swzShadedMaterials;
        mesh.userData.__swzShadedMaterials = null;
        for (const m of mats) {
          if (m?.type === 'MeshBasicMaterial') m.dispose();
        }
      }
    });
  }

  function getFileToSceneTransform(unitScale = 1, space = 'file') {
    const m = new THREE.Matrix4().makeScale(unitScale, unitScale, unitScale);
    if (space === 'file') {
      const root = getRootObject();
      if (root) {
        const rot = new THREE.Matrix4().makeRotationFromQuaternion(root.quaternion);
        m.premultiply(rot);
      }
    }
    return m;
  }

  return {
    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取当前相机焦点、网格绘制顺序、顶点投影深度及渲染器纹理计数。
    //Result: 深度在 [-1, 1] 内表示顶点未被远近裁剪面剔除
    getViewMetrics() {
      const viewer = website.viewer;
      const {x, y, z} = viewer.GetCamera().center;
      const depths = [];
      const renderOrders = [];
      const point = new THREE.Vector3();
      viewer.mainModel.EnumerateMeshes(mesh => {
        renderOrders.push(mesh.renderOrder);
        const positions = mesh.geometry.attributes.position;
        for (let i = 0; i < positions.count; i++) {
          depths.push(mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld).project(viewer.camera).z);
        }
      });
      return {focus: [x, y, z], depths, renderOrders, textures: viewer.renderer.info.memory.textures};
    },

    //////////////////////////////////////////////////////////////////////////
    //Desc:  汇总当前视角主模型中可见折线的实际绘制区间，透明合成的末次绘制不含这些线段。
    //Result: 参与绘制的直线段数，未加载或没有可见线段时为零
    getVisibleSegmentCount() {
      let count = 0;
      getRootObject()?.traverseVisible(object => {
        if (!object.isLineSegments) return;
        const {attributes, drawRange} = object.geometry;
        count += Math.min(attributes.position.count - drawRange.start, drawRange.count) / 2;
      });
      return count;
    },

    //////////////////////////////////////////////////////////////////////////
    //Desc:  核对显示列表里的实心箭头和进入线型着色器的实际距离。
    //Result: 箭头数量、中心线长度与端点、表格范围和尺寸文字起点，长度为模型单位
    getAnnotationGeometry() {
      let arrows = 0;
      const chainLengths = [];
      const tables = [];
      let dimensionY;
      let start, next;
      getRootObject()?.traverseVisible(object => {
        if (object.userData.annotation && object.geometry.attributes.position.count === 3) arrows++;
        if (object.userData.annotation && object.geometry.attributes.position.count === 4) {
          const box = new THREE.Box3().setFromObject(object);
          if (!object.material[0].alphaMap) {
            tables.push({width: box.max.x - box.min.x, height: box.max.y - box.min.y, opacity: object.material[0].opacity});
          } else if (object.userData.dimension) {
            dimensionY = new THREE.Vector3().fromBufferAttribute(object.geometry.attributes.position, 2)
              .applyMatrix4(object.matrixWorld).y;
          }
        }
        const distances = object.geometry?.attributes.lineDistance;
        if (!object.isLineSegments || !object.userData.chainEnds) return;
        const positions = object.geometry.attributes.position;
        if (!start) {
          start = new THREE.Vector3().fromBufferAttribute(positions, 0).add(object.position).toArray();
          next = new THREE.Vector3().fromBufferAttribute(positions, 1).add(object.position).toArray();
        }
        for (const end of object.userData.chainEnds) chainLengths.push(distances.getX(end - 1));
      });
      return {arrows, chainLengths, start, next, tables, dimensionY};
    },

    getModelSummary() {
      const model = website.model;
      const viewer = website.viewer;
      if (!model || !viewer) return null;
      const root = getRootObject();
      const box = viewer.GetBoundingBox(() => true);
      const materials = [];
      for (let i = 0; i < model.MaterialCount(); i++) {
        const mat = model.GetMaterial(i);
        materials.push({
          index: i,
          name: mat.name || '',
          type: mat.type,
          color: mat.color ? [mat.color.r, mat.color.g, mat.color.b] : null,
          opacity: typeof mat.opacity === 'number' ? mat.opacity : 1,
          transparent: Boolean(mat.transparent),
          hasDiffuseMap: Boolean(mat.diffuseMap),
          specular: mat.specular ? [mat.specular.r, mat.specular.g, mat.specular.b] : null,
          shininess: mat.shininess,
        });
      }
      const warningEl = document.getElementById('part_warning');
      return {
        unit: model.GetUnit(),
        meshCount: model.MeshCount(),
        meshInstanceCount: model.MeshInstanceCount(),
        vertexCount: model.VertexCount(),
        triangleCount: model.TriangleCount(),
        lineCount: model.LineCount(),
        pointCount: model.PointCount(),
        materialCount: model.MaterialCount(),
        materials,
        upVector: root
          ? (() => {
              const q = root.quaternion;
              return [q.x, q.y, q.z, q.w];
            })()
          : [0, 0, 0, 1],
        sceneBox: box
          ? {
              min: [box.min.x, box.min.y, box.min.z],
              max: [box.max.x, box.max.y, box.max.z],
              size: [box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z],
              center: [
                (box.min.x + box.max.x) * 0.5,
                (box.min.y + box.max.y) * 0.5,
                (box.min.z + box.max.z) * 0.5,
              ],
            }
          : null,
        warning: warningEl && !warningEl.hidden ? warningEl.textContent || '' : '',
        animationCount: viewer.GetAnimationNames ? viewer.GetAnimationNames().length : 0,
        animationPlaying: viewer.IsAnimationPlaying ? viewer.IsAnimationPlaying() : false,
      };
    },

    getAnimationState() {
      const viewer = website.viewer;
      if (!viewer) return null;
      return {
        hasAnimation: viewer.HasAnimation(),
        isPlaying: viewer.IsAnimationPlaying(),
        activeIndex: viewer.GetActiveAnimationIndex(),
        names: viewer.GetAnimationNames(),
        time: viewer.GetAnimationTime(),
      };
    },

    setAnimationPlaying(playing) {
      const viewer = website.viewer;
      if (!viewer) return false;
      if (playing) {
        viewer.PlayAnimation();
      } else {
        viewer.PauseAnimation();
      }
      return viewer.IsAnimationPlaying();
    },

    setAnimationTime(time) {
      const viewer = website.viewer;
      if (!viewer) return;
      viewer.SetAnimationTime(time);
    },

    resetAnimationToRest() {
      const viewer = website.viewer;
      if (!viewer) return;
      viewer.ResetAnimationToRest();
    },

    setActiveAnimation(index) {
      const viewer = website.viewer;
      if (!viewer) return;
      viewer.SetActiveAnimation(index);
    },

    getMaterialVariants() {
      const viewer = website.viewer;
      if (!viewer) return [];
      return viewer.GetMaterialVariants();
    },

    setMaterialVariant(index) {
      const viewer = website.viewer;
      if (!viewer) return -1;
      return viewer.SetActiveMaterialVariant(index);
    },

    getGltfCameras() {
      const viewer = website.viewer;
      if (!viewer) return [];
      return viewer.GetGltfCameras();
    },

    applyGltfCamera(index) {
      const viewer = website.viewer;
      if (!viewer) return false;
      return viewer.ApplyGltfCamera(index);
    },

    //////////////////////////////////////////////////////////////////////////
    //Desc:  固定画布和正交相机，使回放与参照软件共用同一视口。
    //Params: [IN] spec 取景中心、朝向、每像素世界长度、像素尺寸及渲染选项
    //Result: 实际画布边界、像素尺寸及投影参数，模型未就绪时抛出错误
    setOrthographicView(spec) {
      const {
        center,
        up,
        right,
        unit,
        size: [width, height],
        unitScale = 1,
        space = 'file',
        background = [30, 41, 59, 255],
        unlit = false,
        keepAnimation = false,
      } = spec;

      const viewer = website.viewer;
      if (!viewer || !website.model) {
        throw new Error('模型尚未加载完成，无法设置正交相机');
      }

      // 静态视觉回归基准以 glTF 初始静态姿态为准，自动暂停并复位动画
      if (!keepAnimation && viewer.HasAnimation()) {
        viewer.ResetAnimationToRest();
      }

      // 将画布锁定到左上角精确物理像素尺寸，避免标题栏与侧栏占用视口高度
      if (!fullscreenLocked) {
        fullscreenLocked = true;
        const header = document.getElementById('header');
        const left = document.getElementById('main_left_container');
        const rightPane = document.getElementById('main_right_container');
        const intro = document.getElementById('intro');
        if (header) header.style.display = 'none';
        if (left) left.style.display = 'none';
        if (rightPane) rightPane.style.display = 'none';
        if (intro) intro.style.display = 'none';
        const main = document.getElementById('main');
        const mainViewer = document.getElementById('main_viewer');
        document.documentElement.style.setProperty('background', 'transparent', 'important');
        document.body.style.setProperty('background', 'transparent', 'important');
        for (const el of [main, mainViewer]) {
          if (el) {
            el.style.position = 'fixed';
            el.style.left = '0';
            el.style.top = '0';
            el.style.margin = '0';
            el.style.padding = '0';
            el.style.setProperty('background', 'transparent', 'important');
          }
        }
        // 桌面布局在宽度超过 800 像素时会给画布加边框和上下外边距，导致宽幅回放偏移。
        viewer.canvas.style.margin = '0';
        viewer.canvas.style.border = '0';
        viewer.canvas.style.borderRadius = '0';
      }

      const main = document.getElementById('main');
      const mainViewer = document.getElementById('main_viewer');
      for (const el of [main, mainViewer]) {
        if (el) {
          el.style.width = `${width}px`;
          el.style.height = `${height}px`;
        }
      }

      viewer.renderer.setPixelRatio(1);
      viewer.ResizeRenderer(width, height);
      viewer.SetEdgeSettings(new EdgeSettings(false, new RGBColor(0, 0, 0), 1));

      const bgColor = new THREE.Color(background[0] / 255, background[1] / 255, background[2] / 255);
      const bgAlpha = (background[3] ?? 255) / 255;
      viewer.renderer.setClearColor(bgColor, bgAlpha);

      const fileToScene = getFileToSceneTransform(unitScale, space);
      const rotOnly = new THREE.Matrix4().extractRotation(fileToScene);

      const cVec = new THREE.Vector3().fromArray(center).applyMatrix4(fileToScene);
      const uVec = new THREE.Vector3().fromArray(up).applyMatrix4(rotOnly).normalize();
      const rVec = new THREE.Vector3().fromArray(right).applyMatrix4(rotOnly).normalize();
      const nVec = new THREE.Vector3().crossVectors(rVec, uVec).normalize();

      const effectiveUnit = unit * unitScale;
      const fov = 45.0;
      const frustumHalfHeight = (height * effectiveUnit) * 0.5;
      const sphere = viewer.GetBoundingSphere(() => true);
      // 原厂取景中心可能包含远处的原点标记，沿视线与模型中心相距数个半径。
      // 将这段距离计入深度范围，保持正交取景中心和每像素的世界尺寸不变。
      const depthOffset = sphere ? Math.abs(nVec.dot(new THREE.Vector3().subVectors(sphere.center, cVec))) : 0;
      const sceneRadius = Math.max(sphere ? sphere.radius + depthOffset : 1e-3, frustumHalfHeight, 1e-5);
      const dist = Math.max(
        frustumHalfHeight / Math.tan((0.5 * fov * Math.PI) / 180.0),
        sceneRadius * 1.6,
      );
      // 由实际距离反解等效 fov，确保 viewer.Render() 计算出的正交半高严格等于 frustumHalfHeight
      const effectiveFov = (2.0 * Math.atan(frustumHalfHeight / dist) * 180.0) / Math.PI;
      const eyeVec = cVec.clone().addScaledVector(nVec, dist);

      viewer.SetProjectionMode(ProjectionMode.Orthographic);
      const depthSpan = Math.max(sceneRadius * 1.5, frustumHalfHeight * 1.6, 1e-5);
      viewer.camera.near = Math.max(sceneRadius * 0.02, 1e-6, dist - depthSpan);
      viewer.camera.far = dist + depthSpan;
      viewer.cameraValidator.ForceUpdate();

      setUnlitMaterials(Boolean(unlit));

      const cam = new Camera(
        new Coord3D(eyeVec.x, eyeVec.y, eyeVec.z),
        new Coord3D(cVec.x, cVec.y, cVec.z),
        new Coord3D(uVec.x, uVec.y, uVec.z),
        effectiveFov,
      );
      viewer.SetCamera(cam);
      viewer.cameraValidator.ForceUpdate();
      viewer.Render();

      return this.getProjection(unitScale, space);
    },

    getProjection(unitScale = 1, space = 'file') {
      const viewer = website.viewer;
      const rect = viewer.canvas.getBoundingClientRect();
      const w = viewer.canvas.width;
      const h = viewer.canvas.height;
      viewer.camera.updateMatrixWorld(true);
      const fileToScene = getFileToSceneTransform(unitScale, space);
      const pv = new THREE.Matrix4()
        .multiplyMatrices(viewer.camera.projectionMatrix, viewer.camera.matrixWorldInverse)
        .multiply(fileToScene);
      const e = pv.elements; // Three.js 列主序: row r, col c -> e[c * 4 + r]
      const rowX = [e[0], e[4], e[8], e[12]];
      const rowY = [e[1], e[5], e[9], e[13]];
      return {
        rect: [rect.x, rect.y, rect.width, rect.height],
        size: [w, h],
        pixelRatio: viewer.renderer.getPixelRatio(),
        x: [
          0.5 * w * rowX[0],
          0.5 * w * rowX[1],
          0.5 * w * rowX[2],
          0.5 * w * (rowX[3] + 1.0),
        ],
        y: [
          -0.5 * h * rowY[0],
          -0.5 * h * rowY[1],
          -0.5 * h * rowY[2],
          0.5 * h * (1.0 - rowY[3]),
        ],
      };
    },
  };
}
