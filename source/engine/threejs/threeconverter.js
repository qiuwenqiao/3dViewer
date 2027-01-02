//////////////////////////////////////////////////////////////////////////
//Desc:  将模型层级、材质、网格及动画转换为 Three.js 对象。
import { RenderImplicitSurface } from './threelevelset.js';
import { RunTasksBatch } from '../core/taskrunner.js';
import { IsEqual } from '../geometry/geometry.js';
import { CreateObjectUrl, CreateObjectUrlWithMimeType } from '../io/bufferutils.js';
import { ConvertSpecGlossFactorsToMetalRough } from '../import/importergltf.js';
import { LinearToSRGB, RGBColor, RGBColorIsEqual, SRGBToLinear } from '../model/color.js';
import { MaterialSource, MaterialType } from '../model/material.js';
import { MeshInstance, MeshInstanceId } from '../model/meshinstance.js';
import { IsEmptyMesh } from '../model/meshutils.js';
import { GltfAnimationPointerDriver } from './gltfpointerdriver.js';
import { ConvertColorToThreeColor, GetShadingType, IsObjectVisible, PhongLight, ShadingType } from './threeutils.js';

import * as THREE from 'three';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';

const SRGB_BYTE_TO_LINEAR = new Float32Array (256);
for (let i = 0; i < 256; i++) {
	SRGB_BYTE_TO_LINEAR[i] = SRGBToLinear (i / 255.0);
}

// eDrawings 按投影字高选择字形。每列为该档大写字高及对应的水平步进，
// 由正视重复字符末端竖笔的位置测得。数字等宽，下划线也占独立字距。
// 正交视图中各档的切换点（像素）。比最小实测字号更小的名称沿用默认字度。
const REFERENCE_CAP_LIMITS = [12.5, 14.5, 19.25, 27.5, 32, 62, 126, Infinity];
const REFERENCE_CAP_HEIGHTS = [12, 14, 16, 24, 32, 62, 126, 254];
const REFERENCE_NAME_ADVANCE = {
	' ': [5, 5, 6, 9, 12, 24, 49, 98],
	'.': [5, 5, 6, 9, 12, 24, 48, 97],
	'±': [10, 12, 13, 18, 24, 47, 97, 195],
	'_': [8, 10, 11, 17, 23, 44, 88, 177],
	'1': [9, 11, 12, 18, 25, 48, 97, 196],
	'A': [12, 15, 16, 25, 33, 64, 130, 262],
	'B': [10, 11, 13, 19, 25, 50, 101, 203],
	'C': [13, 15, 18, 27, 35, 70, 142, 288],
	'D': [13, 14, 17, 25, 33, 64, 130, 263],
	'E': [9, 10, 12, 18, 24, 47, 93, 189],
	'F': [8, 9, 11, 16, 22, 42, 85, 172],
	'G': [14, 17, 19, 29, 39, 75, 153, 308],
	'H': [11, 14, 15, 23, 30, 58, 119, 243],
	'I': [3, 5, 5, 8, 9, 20, 40, 79],
	'J': [7, 10, 10, 16, 21, 42, 83, 171],
	'K': [10, 12, 13, 20, 26, 51, 103, 209],
	'L': [8, 9, 11, 15, 21, 40, 81, 163],
	'M': [15, 18, 20, 31, 41, 79, 161, 325],
	'N': [12, 15, 17, 25, 33, 65, 129, 261],
	'O': [14, 16, 19, 29, 38, 75, 153, 307],
	'P': [10, 11, 13, 20, 26, 50, 104, 210],
	'Q': [14, 16, 19, 29, 39, 75, 153, 307],
	'R': [10, 11, 13, 20, 27, 52, 107, 214],
	'S': [8, 9, 10, 16, 22, 43, 87, 176],
	'T': [9, 10, 11, 15, 19, 36, 75, 151],
	'U': [11, 13, 15, 22, 29, 57, 115, 232],
	'V': [12, 14, 16, 23, 31, 61, 123, 248],
	'W': [16, 19, 21, 32, 43, 83, 168, 340],
	'X': [10, 12, 14, 20, 27, 52, 107, 215],
	'Y': [9, 11, 13, 20, 27, 51, 103, 209],
	'Z': [8, 9, 10, 16, 22, 41, 83, 170],
	'a': [11, 14, 15, 23, 30, 59, 120, 241],
	'b': [11, 13, 16, 23, 30, 59, 119, 241],
	'c': [11, 12, 14, 22, 28, 55, 113, 229],
	'd': [11, 14, 15, 23, 31, 60, 120, 243],
	'e': [11, 12, 14, 22, 29, 55, 114, 230],
	'f': [5, 7, 8, 11, 14, 27, 55, 111],
	'g': [11, 13, 15, 23, 30, 58, 118, 238],
	'h': [10, 12, 14, 21, 27, 53, 106, 216],
	'i': [4, 4, 5, 6, 9, 18, 36, 71],
	'j': [4, 4, 5, 8, 9, 18, 36, 72],
	'k': [8, 10, 12, 17, 22, 44, 88, 178],
	'l': [3, 4, 4, 7, 9, 18, 36, 71],
	'm': [15, 18, 21, 32, 41, 81, 164, 332],
	'n': [10, 12, 14, 21, 27, 53, 106, 216],
	'o': [11, 12, 15, 22, 28, 56, 115, 231],
	'p': [11, 13, 16, 23, 29, 59, 120, 241],
	'q': [11, 14, 15, 23, 30, 59, 120, 241],
	'r': [5, 6, 7, 10, 13, 26, 53, 106],
	's': [7, 7, 9, 13, 17, 33, 68, 138],
	't': [5, 7, 8, 11, 15, 29, 59, 120],
	'u': [10, 13, 13, 20, 27, 53, 106, 215],
	'v': [9, 11, 12, 18, 25, 48, 97, 196],
	'w': [14, 16, 18, 28, 37, 72, 146, 294],
	'x': [8, 9, 11, 16, 21, 41, 84, 170],
	'y': [9, 11, 12, 18, 24, 46, 94, 190],
	'z': [7, 9, 10, 14, 19, 37, 75, 151],
};

const WHITE_RGB = new RGBColor (255, 255, 255);

let sharedKtx2Loader = null;
let sharedKtx2RgbaLoader = null;
function GetKtx2Loader ()
{
	if (sharedKtx2Loader !== null) {
		return sharedKtx2Loader;
	}
	if (typeof document === 'undefined' || typeof Worker === 'undefined') {
		return null;
	}
	try {
		let loader = new KTX2Loader ();
		loader.setTranscoderPath ('../libs/basis/');
		let probeCanvas = document.createElement ('canvas');
		let gl = probeCanvas.getContext ('webgl2') || probeCanvas.getContext ('webgl');
		if (gl) {
			let astc = gl.getExtension ('WEBGL_compressed_texture_astc');
			loader.workerConfig = {
				astcSupported : Boolean (astc),
				astcHDRSupported : Boolean (astc && typeof astc.getSupportedProfiles === 'function' && astc.getSupportedProfiles ().includes ('hdr')),
				etc1Supported : Boolean (gl.getExtension ('WEBGL_compressed_texture_etc1')),
				etc2Supported : Boolean (gl.getExtension ('WEBGL_compressed_texture_etc')),
				dxtSupported : Boolean (gl.getExtension ('WEBGL_compressed_texture_s3tc')),
				bptcSupported : Boolean (gl.getExtension ('EXT_texture_compression_bptc')),
				pvrtcSupported : Boolean (gl.getExtension ('WEBGL_compressed_texture_pvrtc') || gl.getExtension ('WEBKIT_WEBGL_compressed_texture_pvrtc'))
			};
			let loseExt = gl.getExtension ('WEBGL_lose_context');
			if (loseExt) {
				loseExt.loseContext ();
			}
		} else {
			loader.workerConfig = {
				astcSupported : false,
				astcHDRSupported : false,
				etc1Supported : false,
				etc2Supported : false,
				dxtSupported : false,
				bptcSupported : false,
				pvrtcSupported : false
			};
		}
		sharedKtx2Loader = loader;
		return sharedKtx2Loader;
	} catch {
		return null;
	}
}

function GetKtx2RgbaLoader ()
{
	if (sharedKtx2RgbaLoader !== null) {
		return sharedKtx2RgbaLoader;
	}
	if (typeof document === 'undefined' || typeof Worker === 'undefined') {
		return null;
	}
	try {
		let loader = new KTX2Loader ();
		loader.setTranscoderPath ('../libs/basis/');
		loader.workerConfig = {
			astcSupported : false,
			astcHDRSupported : false,
			etc1Supported : false,
			etc2Supported : false,
			dxtSupported : false,
			bptcSupported : false,
			pvrtcSupported : false
		};
		sharedKtx2RgbaLoader = loader;
		return sharedKtx2RgbaLoader;
	} catch {
		return null;
	}
}

export const MaterialGeometryType =
{
	Line : 1,
	Face : 2,
	Point : 3
};

export class ModelToThreeConversionParams
{
	constructor ()
	{
		this.forceMediumpForMaterials = false;
	}
}

export class ModelToThreeConversionOutput
{
	constructor ()
	{
		this.defaultMaterials = [];
		this.objectUrls = [];
	}
}

export class ThreeConversionStateHandler
{
	constructor (callbacks)
	{
		this.callbacks = callbacks;
		this.texturesNeeded = 0;
		this.texturesLoaded = 0;
		this.threeObject = null;
		this.modelLoaded = false;
	}

	OnTextureNeeded ()
	{
		this.texturesNeeded += 1;
	}

	OnTextureLoaded ()
	{
		this.texturesLoaded += 1;
		this.callbacks.onTextureLoaded ();
		this.Finish ();
	}

	OnModelLoaded (threeObject)
	{
		this.threeObject = threeObject;
		this.Finish ();
	}

	Finish ()
	{
		if (!this.modelLoaded && this.threeObject !== null && this.texturesNeeded === this.texturesLoaded) {
			this.modelLoaded = true;
			this.callbacks.onModelLoaded (this.threeObject);
		}
	}
}

function CreateThreeLightFromDef (lightDef)
{
	let color = new THREE.Color (
		LinearToSRGB (Math.max (0, Math.min (1, lightDef.color[0]))),
		LinearToSRGB (Math.max (0, Math.min (1, lightDef.color[1]))),
		LinearToSRGB (Math.max (0, Math.min (1, lightDef.color[2])))
	);
	let intensity = lightDef.intensity ?? 1.0;
	let distance = (Number.isFinite (lightDef.range) && lightDef.range > 0) ? lightDef.range : 0;

	let threeLight = null;
	if (lightDef.type === 'directional') {
		threeLight = new THREE.DirectionalLight (color, intensity);
		let target = new THREE.Object3D ();
		target.position.set (0, 0, -1);
		threeLight.add (target);
		threeLight.target = target;
	} else if (lightDef.type === 'spot') {
		let outer = lightDef.spot?.outerConeAngle ?? (Math.PI / 4.0);
		let inner = lightDef.spot?.innerConeAngle ?? 0.0;
		let angle = Math.max (1e-4, Math.min (Math.PI / 2.0, outer));
		let penumbra = Math.max (0.0, Math.min (1.0, 1.0 - inner / Math.max (angle, 1e-6)));
		threeLight = new THREE.SpotLight (color, intensity, distance, angle, penumbra, 2);
		threeLight.userData.innerConeAngle = inner;
		threeLight.userData.outerConeAngle = outer;
		let target = new THREE.Object3D ();
		target.position.set (0, 0, -1);
		threeLight.add (target);
		threeLight.target = target;
	} else {
		threeLight = new THREE.PointLight (color, intensity, distance, 2);
	}
	threeLight.name = lightDef.name || '';
	threeLight.userData.isGltfPunctualLight = true;
	threeLight.userData.rawIntensity = intensity;
	threeLight.userData.exposureScale = 1.0;
	return threeLight;
}

function NormalizePunctualLightExposure (threeRootNode, lightIndexToThreeLights)
{
	if (!lightIndexToThreeLights || lightIndexToThreeLights.size === 0) {
		return;
	}
	threeRootNode.updateMatrixWorld (true);
	let box = new THREE.Box3 ().setFromObject (threeRootNode);
	let center = new THREE.Vector3 (0, 0, 0);
	let radius = 1.0;
	if (!box.isEmpty ()) {
		let sphere = new THREE.Sphere ();
		box.getBoundingSphere (sphere);
		center.copy (sphere.center);
		radius = Math.max (sphere.radius, 0.1);
	}

	let meshBoxes = [];
	threeRootNode.traverse ((obj) => {
		if (obj.isMesh && obj.geometry) {
			if (!obj.geometry.boundingBox) {
				obj.geometry.computeBoundingBox ();
			}
			if (obj.geometry.boundingBox && !obj.geometry.boundingBox.isEmpty ()) {
				let worldBox = obj.geometry.boundingBox.clone ().applyMatrix4 (obj.matrixWorld);
				let meshSphere = new THREE.Sphere ();
				worldBox.getBoundingSphere (meshSphere);
				meshBoxes.push ({ box : worldBox, radius : Math.max (meshSphere.radius, 0.1) });
			}
		}
	});

	let allLights = [];
	let dirSum = 0.0;
	let overlapLocalSum = 0.0;
	let maxSingle = 0.0;
	let maxRawIntensity = 0.0;
	let lightPos = new THREE.Vector3 ();

	for (let list of lightIndexToThreeLights.values ()) {
		for (let light of list) {
			allLights.push (light);
			let rawIntensity = Math.max (0.0, light.intensity || 0.0);
			light.userData.rawIntensity = rawIntensity;
			light.userData.exposureScale = 1.0;
			if (rawIntensity > maxRawIntensity) {
				maxRawIntensity = rawIntensity;
			}
			if (rawIntensity <= 0.0) {
				continue;
			}
			if (light.isDirectionalLight) {
				dirSum += rawIntensity;
				if (rawIntensity > maxSingle) {
					maxSingle = rawIntensity;
				}
			} else {
				light.getWorldPosition (lightPos);
				let distToCenter = lightPos.distanceTo (center);
				let isInsideBox = !box.isEmpty () && box.containsPoint (lightPos);
				let effDist = (isInsideBox && rawIntensity > 10.0)
					? Math.max (Math.min (distToCenter, radius * 0.22), 0.15)
					: Math.max (distToCenter, radius * 0.35, 0.25);
				if (rawIntensity > 10.0 && meshBoxes.length > 0) {
					let nearestDist = Infinity;
					for (let entry of meshBoxes) {
						let d = entry.box.containsPoint (lightPos)
							? Math.max (entry.radius * 0.35, 0.25)
							: entry.box.distanceToPoint (lightPos);
						if (d < nearestDist) {
							nearestDist = d;
						}
					}
					if (Number.isFinite (nearestDist)) {
						effDist = Math.min (effDist, Math.max (nearestDist, 0.5));
					}
				}
				let range = light.distance > 0 ? light.distance : Infinity;
				let localDist = Number.isFinite (range) ? Math.min (effDist, Math.max (range * 0.5, 0.25)) : effDist;
				let singleIrr = rawIntensity / (localDist * localDist);
				if (singleIrr > maxSingle) {
					maxSingle = singleIrr;
				}
				if (distToCenter < range) {
					let atten = Number.isFinite (range)
						? Math.pow (Math.max (0.0, 1.0 - Math.pow (distToCenter / range, 4.0)), 2.0)
						: 1.0;
					overlapLocalSum += (rawIntensity / (effDist * effDist)) * atten;
				}
			}
		}
	}

	const PHYSICAL_LIGHT_THRESHOLD = 10.0;
	const TRIGGER_IRRADIANCE = 8.0;
	const TARGET_IRRADIANCE = 3.5;
	let estimatedIrradiance = Math.max (maxSingle, dirSum + overlapLocalSum);
	if ((maxRawIntensity > PHYSICAL_LIGHT_THRESHOLD || dirSum > PHYSICAL_LIGHT_THRESHOLD) && estimatedIrradiance > TRIGGER_IRRADIANCE) {
		let scale = TARGET_IRRADIANCE / estimatedIrradiance;
		for (let light of allLights) {
			light.userData.exposureScale = scale;
			light.intensity = light.userData.rawIntensity * scale;
		}
	}
}

export class ThreeNodeTree
{
	constructor (model, threeRootNode)
	{
		this.model = model;
		this.threeNodeItems = [];
		this.nodeIdToThreeNode = new Map ();
		this.lightIndexToThreeLights = new Map ();
		this.gltfCameras = [];
		this.AddNode (model.GetRootNode (), threeRootNode);
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  递归创建渲染节点并记录挂载的网格、相机和光源。
	//Params: [IN] node 模型节点
	//        [IN/OUT] threeNode 对应的渲染节点
	AddNode (node, threeNode)
	{
		this.nodeIdToThreeNode.set (node.GetId (), threeNode);
		threeNode.visible = node.IsVisible ();
		threeNode.userData.gltfNodeVisible = node.IsVisible ();

		let trs = node.GetTRS ();
		if (trs !== null) {
			threeNode.position.set (trs.translation[0], trs.translation[1], trs.translation[2]);
			threeNode.quaternion.set (trs.rotation[0], trs.rotation[1], trs.rotation[2], trs.rotation[3]);
			threeNode.scale.set (trs.scale[0], trs.scale[1], trs.scale[2]);
			threeNode.updateMatrix ();
		} else {
			let matrix = node.GetTransformation ().GetMatrix ();
			let threeMatrix = new THREE.Matrix4 ().fromArray (matrix.Get ());
			threeNode.applyMatrix4 (threeMatrix);
			// 错切或奇异矩阵无法通过平移、旋转和缩放还原，禁止逐帧重组覆盖原矩阵。
			const composed = new THREE.Matrix4 ().compose (threeNode.position, threeNode.quaternion, threeNode.scale);
			if (threeMatrix.elements.some ((value, i) => !IsEqual (value, composed.elements[i]))) {
				threeNode.matrixAutoUpdate = false;
				threeNode.matrix.copy (threeMatrix);
				threeNode.matrixWorldNeedsUpdate = true;
			}
		}

		let lightIndex = node.GetLightIndex ();
		if (lightIndex !== null) {
			let lightDef = this.model.GetLight (lightIndex);
			if (lightDef) {
				let threeLight = CreateThreeLightFromDef (lightDef);
				threeNode.add (threeLight);
				if (!this.lightIndexToThreeLights.has (lightIndex)) {
					this.lightIndexToThreeLights.set (lightIndex, []);
				}
				this.lightIndexToThreeLights.get (lightIndex).push (threeLight);
			}
		}

		let cameraIndex = node.GetCameraIndex ();
		if (cameraIndex !== null) {
			let cameraDef = this.model.GetCamera (cameraIndex);
			if (cameraDef) {
				this.gltfCameras.push ({
					index : cameraIndex,
					name : cameraDef.name || node.GetName () || ('Camera_' + cameraIndex),
					cameraDef : cameraDef,
					threeNode : threeNode
				});
			}
		}

		for (let childNode of node.GetChildNodes ()) {
			let threeChildNode = childNode.IsJoint () ? new THREE.Bone () : new THREE.Object3D ();
			threeChildNode.name = childNode.GetName () || '';
			threeNode.add (threeChildNode);
			this.AddNode (childNode, threeChildNode);
		}
		for (let meshIndex of node.GetMeshIndices ()) {
			let id = new MeshInstanceId (node.GetId (), meshIndex);
			let mesh = this.model.GetMesh (meshIndex);
			this.threeNodeItems.push ({
				meshInstance : new MeshInstance (id, node, mesh),
				threeNode : threeNode
			});
		}
	}

	GetNodeItems ()
	{
		return this.threeNodeItems;
	}

	GetThreeNode (nodeId)
	{
		return this.nodeIdToThreeNode.get (nodeId) || null;
	}
}

class GltfCubicSplineInterpolant extends THREE.Interpolant
{
	constructor (parameterPositions, sampleValues, sampleSize, resultBuffer)
	{
		super (parameterPositions, sampleValues, sampleSize, resultBuffer);
	}

	copySampleValue_ (index)
	{
		const result = this.resultBuffer;
		const values = this.sampleValues;
		const valueSize = this.valueSize;
		const offset = index * valueSize * 3 + valueSize;
		for (let i = 0; i !== valueSize; i++) {
			result[i] = values[offset + i];
		}
		return result;
	}

	interpolate_ (i1, t0, t, t1)
	{
		const result = this.resultBuffer;
		const values = this.sampleValues;
		const stride = this.valueSize;
		const stride2 = stride * 2;
		const stride3 = stride * 3;
		const td = t1 - t0;
		const p = (t - t0) / td;
		const pp = p * p;
		const ppp = pp * p;
		const offset1 = i1 * stride3;
		const offset0 = offset1 - stride3;
		const s2 = -2 * ppp + 3 * pp;
		const s3 = ppp - pp;
		const s0 = 1 - s2;
		const s1 = s3 - pp + p;
		for (let i = 0; i !== stride; i++) {
			const p0 = values[offset0 + i + stride];
			const m0 = values[offset0 + i + stride2] * td;
			const p1 = values[offset1 + i + stride];
			const m1 = values[offset1 + i] * td;
			result[i] = s0 * p0 + s1 * m0 + s2 * p1 + s3 * m1;
		}
		return result;
	}
}

const CUBIC_SPLINE_QUATERNION = new THREE.Quaternion ();

class GltfCubicSplineQuaternionInterpolant extends GltfCubicSplineInterpolant
{
	interpolate_ (i1, t0, t, t1)
	{
		const result = super.interpolate_ (i1, t0, t, t1);
		CUBIC_SPLINE_QUATERNION.fromArray (result).normalize ().toArray (result);
		return result;
	}
}

function ConvertModelAnimationsToThreeClips (model, nodeTree, nodeIdToMorphMeshes, materialHandler)
{
	let modelAnimations = model.GetAnimations ();
	if (!Array.isArray (modelAnimations) || modelAnimations.length === 0) {
		return { clips : [], restTransforms : [], restMorphMeshes : [], pointerDriver : null };
	}

	let clips = [];
	let restNodeMap = new Map ();
	let restMorphMap = new Map ();
	let pointerDriver = new GltfAnimationPointerDriver ({
		model,
		nodeTree,
		nodeIdToMorphMeshes,
		materialHandler,
		lightIndexToThreeLights : nodeTree.lightIndexToThreeLights
	});
	let hasAnyPointerTracks = false;

	const attachCubicSplineInterpolant = (threeTrack) => {
		threeTrack.createInterpolant = function InterpolantFactoryMethodGLTFCubicSpline (result) {
			const InterpolantClass = (this instanceof THREE.QuaternionKeyframeTrack)
				? GltfCubicSplineQuaternionInterpolant
				: GltfCubicSplineInterpolant;
			return new InterpolantClass (this.times, this.values, this.getValueSize () / 3, result);
		};
		threeTrack.createInterpolant.isInterpolantFactoryMethodGLTFCubicSpline = true;
	};

	for (let anim of modelAnimations) {
		let threeTracks = [];
		let pointerTracks = [];
		let maxPointerDuration = 0.0;

		for (let track of anim.tracks) {
			if (track.path === 'pointer') {
				pointerTracks.push (track);
				if (track.times && track.times.length > 0) {
					maxPointerDuration = Math.max (maxPointerDuration, track.times[track.times.length - 1]);
				}
				continue;
			}

			let interpolationMode = track.interpolation === 'STEP'
				? THREE.InterpolateDiscrete
				: THREE.InterpolateLinear;

			if (track.path === 'weights') {
				let morphMeshes = nodeIdToMorphMeshes.get (track.nodeId);
				if (!morphMeshes || morphMeshes.length === 0) {
					continue;
				}
				for (let morphMesh of morphMeshes) {
					let weightTrack = new THREE.NumberKeyframeTrack (
						morphMesh.uuid + '.morphTargetInfluences',
						track.times,
						track.values,
						interpolationMode
					);
					if (track.interpolation === 'CUBICSPLINE') {
						attachCubicSplineInterpolant (weightTrack);
					}
					if (!restMorphMap.has (morphMesh)) {
						restMorphMap.set (morphMesh, {
							mesh : morphMesh,
							influences : morphMesh.morphTargetInfluences.slice ()
						});
					}
					threeTracks.push (weightTrack);
				}
				continue;
			}

			let threeNode = nodeTree.GetThreeNode (track.nodeId);
			if (threeNode === null) {
				continue;
			}
			let threeTrack = null;

			if (track.path === 'translation') {
				threeTrack = new THREE.VectorKeyframeTrack (
					threeNode.uuid + '.position',
					track.times,
					track.values,
					interpolationMode
				);
			} else if (track.path === 'rotation') {
				threeTrack = new THREE.QuaternionKeyframeTrack (
					threeNode.uuid + '.quaternion',
					track.times,
					track.values,
					interpolationMode
				);
			} else if (track.path === 'scale') {
				threeTrack = new THREE.VectorKeyframeTrack (
					threeNode.uuid + '.scale',
					track.times,
					track.values,
					interpolationMode
				);
			}

			if (threeTrack === null) {
				continue;
			}

			if (track.interpolation === 'CUBICSPLINE') {
				attachCubicSplineInterpolant (threeTrack);
			}

			if (!restNodeMap.has (threeNode)) {
				restNodeMap.set (threeNode, {
					node : threeNode,
					position : threeNode.position.clone (),
					quaternion : threeNode.quaternion.clone (),
					scale : threeNode.scale.clone ()
				});
			}

			threeTracks.push (threeTrack);
		}

		if (threeTracks.length > 0 || pointerTracks.length > 0) {
			let clipIndex = clips.length;
			let clipDuration = -1;
			if (threeTracks.length === 0) {
				clipDuration = maxPointerDuration > 0 ? maxPointerDuration : 1.0;
			} else if (maxPointerDuration > 0) {
				let tempClip = new THREE.AnimationClip (anim.name, -1, threeTracks);
				clipDuration = Math.max (tempClip.duration, maxPointerDuration);
			}
			clips.push (new THREE.AnimationClip (anim.name, clipDuration, threeTracks));
			if (pointerTracks.length > 0) {
				pointerDriver.RegisterClipTracks (clipIndex, pointerTracks);
				hasAnyPointerTracks = true;
			}
		}
	}

	return {
		clips : clips,
		restTransforms : Array.from (restNodeMap.values ()),
		restMorphMeshes : Array.from (restMorphMap.values ()),
		pointerDriver : hasAnyPointerTracks ? pointerDriver : null
	};
}

function AddOnBeforeCompileHook (threeMaterial, key, hookFn)
{
	if (!Array.isArray (threeMaterial.userData.__swzShaderHooks)) {
		threeMaterial.userData.__swzShaderHooks = [];
		threeMaterial.userData.__swzShaderKeys = [];
		threeMaterial.customProgramCacheKey = () => threeMaterial.userData.__swzShaderKeys.join ('|');
		threeMaterial.onBeforeCompile = (shader, renderer) => {
			for (let fn of threeMaterial.userData.__swzShaderHooks) {
				fn (shader, renderer);
			}
		};
	}
	if (!threeMaterial.userData.__swzShaderKeys.includes (key)) {
		threeMaterial.userData.__swzShaderKeys.push (key);
		threeMaterial.userData.__swzShaderHooks.push (hookFn);
	}
}

export function ApplyLinearVertexColorShader (threeMaterial)
{
	threeMaterial.userData.linearVertexColors = true;
	AddOnBeforeCompileHook (threeMaterial, 'swz-linear-vcol', (shader) => {
		shader.vertexShader = shader.vertexShader.replace (
			'#include <color_vertex>',
			`#include <color_vertex>
#if defined( USE_COLOR_ALPHA ) || defined( USE_COLOR )
	vColor.rgb = mix( vColor.rgb / 12.92, pow( ( vColor.rgb + 0.055 ) / 1.055, vec3( 2.4 ) ), step( vec3( 0.04045 ), vColor.rgb ) );
#endif`
		);
		shader.fragmentShader = shader.fragmentShader.replace (
			'#include <color_fragment>',
			`#if defined( USE_COLOR_ALPHA )
	diffuseColor *= vec4( mix( vColor.rgb * 12.92, 1.055 * pow( max( vColor.rgb, vec3( 0.0 ) ), vec3( 1.0 / 2.4 ) ) - 0.055, step( vec3( 0.0031308 ), vColor.rgb ) ), vColor.a );
#elif defined( USE_COLOR )
	diffuseColor.rgb *= mix( vColor * 12.92, 1.055 * pow( max( vColor, vec3( 0.0 ) ), vec3( 1.0 / 2.4 ) ) - 0.055, step( vec3( 0.0031308 ), vColor ) );
#endif`
		);
	});
}

function ApplyDiffuseTransmissionShader (threeMaterial, factor, color)
{
	threeMaterial.userData.diffuseTransmission = factor;
	threeMaterial.userData.diffuseTransmissionColor = color.clone ();
	threeMaterial.userData.diffuseTransmissionUniforms = null;

	AddOnBeforeCompileHook (threeMaterial, 'swz-diffuse-transmission', (shader) => {
		const uniforms = {
			uSwzDiffTransFactor : { value : factor },
			uSwzDiffTransColor : { value : color.clone () },
			uSwzHasDiffTransMap : { value : threeMaterial.userData.diffuseTransmissionMap ? 1.0 : 0.0 },
			uSwzDiffTransMap : { value : threeMaterial.userData.diffuseTransmissionMap || null },
			uSwzDiffTransUvTransform : {
				value : threeMaterial.userData.diffuseTransmissionMap
					? threeMaterial.userData.diffuseTransmissionMap.matrix
					: new THREE.Matrix3 ()
			},
			uSwzHasDiffTransColorMap : { value : threeMaterial.userData.diffuseTransmissionColorMap ? 1.0 : 0.0 },
			uSwzDiffTransColorMap : { value : threeMaterial.userData.diffuseTransmissionColorMap || null },
			uSwzDiffTransColorUvTransform : {
				value : threeMaterial.userData.diffuseTransmissionColorMap
					? threeMaterial.userData.diffuseTransmissionColorMap.matrix
					: new THREE.Matrix3 ()
			}
		};
		Object.assign (shader.uniforms, uniforms);
		threeMaterial.userData.diffuseTransmissionUniforms = uniforms;

		shader.vertexShader =
			'varying vec2 vSwzDiffTransUv;\n' +
			shader.vertexShader;
		shader.vertexShader = shader.vertexShader.replace (
			'#include <uv_vertex>',
			`#include <uv_vertex>
vSwzDiffTransUv = uv;`
		);

		shader.fragmentShader =
			'uniform float uSwzDiffTransFactor;\n' +
			'uniform vec3 uSwzDiffTransColor;\n' +
			'uniform float uSwzHasDiffTransMap;\n' +
			'uniform sampler2D uSwzDiffTransMap;\n' +
			'uniform mat3 uSwzDiffTransUvTransform;\n' +
			'uniform float uSwzHasDiffTransColorMap;\n' +
			'uniform sampler2D uSwzDiffTransColorMap;\n' +
			'uniform mat3 uSwzDiffTransColorUvTransform;\n' +
			'varying vec2 vSwzDiffTransUv;\n' +
			shader.fragmentShader;

		shader.fragmentShader = shader.fragmentShader.replace (
			'#include <lights_fragment_end>',
			`#include <lights_fragment_end>
{
	float swzDtFactor = uSwzDiffTransFactor;
	if ( uSwzHasDiffTransMap > 0.5 ) {
		vec2 dtUv = ( uSwzDiffTransUvTransform * vec3( vSwzDiffTransUv, 1.0 ) ).xy;
		swzDtFactor *= texture2D( uSwzDiffTransMap, dtUv ).a;
	}
	swzDtFactor = clamp( swzDtFactor, 0.0, 1.0 );
	if ( swzDtFactor > 0.001 ) {
		vec3 swzDtColor = uSwzDiffTransColor;
		if ( uSwzHasDiffTransColorMap > 0.5 ) {
			vec2 dtcUv = ( uSwzDiffTransColorUvTransform * vec3( vSwzDiffTransUv, 1.0 ) ).xy;
			swzDtColor *= texture2D( uSwzDiffTransColorMap, dtcUv ).rgb;
		}
		vec3 swzBackIrradiance = vec3( 0.0 );
		#if defined( RE_IndirectDiffuse )
			swzBackIrradiance += ( irradiance + iblIrradiance ) * 0.5;
		#endif
		IncidentLight swzBackLight;
		#if NUM_DIR_LIGHTS > 0
			for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ ) {
				getDirectionalLightInfo( directionalLights[ i ], swzBackLight );
				if ( swzBackLight.visible ) {
					float backDot = max( dot( -geometryNormal, swzBackLight.direction ), 0.0 );
					swzBackIrradiance += swzBackLight.color * backDot;
				}
			}
		#endif
		#if NUM_POINT_LIGHTS > 0
			for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ ) {
				getPointLightInfo( pointLights[ i ], geometryPosition, swzBackLight );
				if ( swzBackLight.visible ) {
					float backDot = max( dot( -geometryNormal, swzBackLight.direction ), 0.0 );
					swzBackIrradiance += swzBackLight.color * backDot;
				}
			}
		#endif
		#if NUM_SPOT_LIGHTS > 0
			for ( int i = 0; i < NUM_SPOT_LIGHTS; i ++ ) {
				getSpotLightInfo( spotLights[ i ], geometryPosition, swzBackLight );
				if ( swzBackLight.visible ) {
					float backDot = max( dot( -geometryNormal, swzBackLight.direction ), 0.0 );
					swzBackIrradiance += swzBackLight.color * backDot;
				}
			}
		#endif
		reflectedLight.directDiffuse *= ( 1.0 - swzDtFactor );
		reflectedLight.indirectDiffuse *= ( 1.0 - swzDtFactor );
		reflectedLight.directDiffuse += swzDtFactor * swzDtColor * swzBackIrradiance * ( 1.0 / PI );
	}
}`
		);
	});
}

function ApplyScatterShader (threeMaterial, strength, color, anisotropy)
{
	threeMaterial.userData.scatterStrength = strength;
	threeMaterial.userData.scatterColor = color.clone ();
	threeMaterial.userData.scatterAnisotropy = anisotropy;
	threeMaterial.userData.scatterUniforms = null;

	AddOnBeforeCompileHook (threeMaterial, 'swz-scatter', (shader) => {
		const uniforms = {
			uSwzScatterStrength : { value : strength },
			uSwzScatterColor : { value : color.clone () },
			uSwzScatterAnisotropy : { value : anisotropy },
			uSwzHasScatterStrengthMap : { value : threeMaterial.userData.scatterStrengthMap ? 1.0 : 0.0 },
			uSwzScatterStrengthMap : { value : threeMaterial.userData.scatterStrengthMap || null },
			uSwzScatterStrengthUvTransform : {
				value : threeMaterial.userData.scatterStrengthMap
					? threeMaterial.userData.scatterStrengthMap.matrix.clone ()
					: new THREE.Matrix3 ()
			},
			uSwzHasScatterColorMap : { value : threeMaterial.userData.scatterColorMap ? 1.0 : 0.0 },
			uSwzScatterColorMap : { value : threeMaterial.userData.scatterColorMap || null },
			uSwzScatterColorUvTransform : {
				value : threeMaterial.userData.scatterColorMap
					? threeMaterial.userData.scatterColorMap.matrix.clone ()
					: new THREE.Matrix3 ()
			}
		};
		Object.assign (shader.uniforms, uniforms);
		threeMaterial.userData.scatterUniforms = uniforms;

		shader.vertexShader =
			'varying vec2 vSwzScatterUv;\n' +
			shader.vertexShader;
		shader.vertexShader = shader.vertexShader.replace (
			'#include <uv_vertex>',
			`#include <uv_vertex>
vSwzScatterUv = uv;`
		);

		shader.fragmentShader =
			'uniform float uSwzScatterStrength;\n' +
			'uniform vec3 uSwzScatterColor;\n' +
			'uniform float uSwzScatterAnisotropy;\n' +
			'uniform float uSwzHasScatterStrengthMap;\n' +
			'uniform sampler2D uSwzScatterStrengthMap;\n' +
			'uniform mat3 uSwzScatterStrengthUvTransform;\n' +
			'uniform float uSwzHasScatterColorMap;\n' +
			'uniform sampler2D uSwzScatterColorMap;\n' +
			'uniform mat3 uSwzScatterColorUvTransform;\n' +
			'varying vec2 vSwzScatterUv;\n' +
			shader.fragmentShader;

		shader.fragmentShader = shader.fragmentShader.replace (
			'#include <lights_fragment_end>',
			`#include <lights_fragment_end>
vec3 swzScatterIrr = vec3( 0.0 );
#if defined( RE_IndirectDiffuse )
	swzScatterIrr += ( irradiance + iblIrradiance ) * ( 1.0 / PI );
#endif
{
	IncidentLight swzLight;
	float swzAnisoScale = 1.0 + 0.30 * clamp( -uSwzScatterAnisotropy, -1.0, 1.0 );
	#if NUM_DIR_LIGHTS > 0
		for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ ) {
			getDirectionalLightInfo( directionalLights[ i ], swzLight );
			if ( swzLight.visible ) {
				float ndotl = dot( geometryNormal, swzLight.direction );
				float wrap = mix( saturate( ndotl ), clamp( ( ndotl + 0.45 ) / 1.45, 0.0, 1.0 ), 0.50 );
				swzScatterIrr += swzLight.color * ( wrap * swzAnisoScale ) * ( 1.0 / PI );
			}
		}
	#endif
	#if NUM_POINT_LIGHTS > 0
		for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ ) {
			getPointLightInfo( pointLights[ i ], geometryPosition, swzLight );
			if ( swzLight.visible ) {
				float ndotl = dot( geometryNormal, swzLight.direction );
				float wrap = mix( saturate( ndotl ), clamp( ( ndotl + 0.45 ) / 1.45, 0.0, 1.0 ), 0.50 );
				swzScatterIrr += swzLight.color * ( wrap * swzAnisoScale ) * ( 1.0 / PI );
			}
		}
	#endif
	#if NUM_SPOT_LIGHTS > 0
		for ( int i = 0; i < NUM_SPOT_LIGHTS; i ++ ) {
			getSpotLightInfo( spotLights[ i ], geometryPosition, swzLight );
			if ( swzLight.visible ) {
				float ndotl = dot( geometryNormal, swzLight.direction );
				float wrap = mix( saturate( ndotl ), clamp( ( ndotl + 0.45 ) / 1.45, 0.0, 1.0 ), 0.50 );
				swzScatterIrr += swzLight.color * ( wrap * swzAnisoScale ) * ( 1.0 / PI );
			}
		}
	#endif
}`
		);

		shader.fragmentShader = shader.fragmentShader.replace (
			'#include <transmission_fragment>',
			`#include <transmission_fragment>
{
	float swzStrength = uSwzScatterStrength;
	if ( uSwzHasScatterStrengthMap > 0.5 ) {
		vec2 sUv = ( uSwzScatterStrengthUvTransform * vec3( vSwzScatterUv, 1.0 ) ).xy;
		swzStrength *= texture2D( uSwzScatterStrengthMap, sUv ).a;
	}
	vec3 swzScatterAlbedo = uSwzScatterColor;
	if ( uSwzHasScatterColorMap > 0.5 ) {
		vec2 cUv = ( uSwzScatterColorUvTransform * vec3( vSwzScatterUv, 1.0 ) ).xy;
		swzScatterAlbedo *= texture2D( uSwzScatterColorMap, cUv ).rgb;
	}
	float swzTrans = 0.0;
	float swzMediumScatter = 1.0;
	#ifdef USE_TRANSMISSION
		swzTrans = material.transmission;
		if ( material.thickness > 0.0 && !isinf( material.attenuationDistance ) && material.attenuationDistance < 1e10 ) {
			vec3 swzModelScale = vec3(
				length( vec3( modelMatrix[ 0 ].xyz ) ),
				length( vec3( modelMatrix[ 1 ].xyz ) ),
				length( vec3( modelMatrix[ 2 ].xyz ) )
			);
			float swzWorldThickness = material.thickness * ( swzModelScale.x + swzModelScale.y + swzModelScale.z ) / 3.0;
			float swzTau = clamp( swzWorldThickness / max( material.attenuationDistance, 1e-6 ), 0.0, 20.0 );
			swzMediumScatter = 1.0 - exp( -swzTau );
		}
	#endif
	float swzEffScatter = clamp( swzStrength * swzMediumScatter * swzTrans, 0.0, 1.0 );
	if ( swzEffScatter > 0.001 ) {
		vec3 swzScatterDiffuse = swzScatterAlbedo * swzScatterIrr;
		totalDiffuse = mix( totalDiffuse, swzScatterDiffuse, swzEffScatter );
	}
}`
		);
	});
}

//////////////////////////////////////////////////////////////////////////
//Desc:  逐层采样 3MF 表面属性，按声明顺序在线性空间混色。
//Params: [IN/OUT] threeMaterial 接收着色器和额外纹理的渲染材质
//        [IN] material 含 3MF 属性层的模型材质
//        [IN] handler 负责纹理解码及加载计数的材质处理器
function Apply3mfLayers (threeMaterial, material, handler)
{
	const hasBase = material.layers3mf[0].base;
	let declarations = '';
	let attributes = '';
	let vertex = '';
	let fragment = '';
	const uniforms = {};
	// 基材先保留，其他层独立累积颜色和覆盖率，最后将结果覆盖在基材上。
	const layers = hasBase ? material.layers3mf.slice (1) : material.layers3mf;
	if (hasBase) {
		const base = ConvertColorToThreeColor (material.color);
		uniforms.swzBase = {value : new THREE.Vector4 (base.r, base.g, base.b, material.opacity)};
		declarations += 'uniform vec4 swzBase;\n';
	}
	// 每张贴图可使用独立的 UV 和平铺方式，不能在导入阶段直接合并位图。
	for (const [i, layer] of layers.entries ()) {
		let sample;
		const outside = [];
		if (layer.vertex) {
			fragment += '#ifdef USE_COLOR_ALPHA\nvec4 swzVertex = vColor;\n#else\nvec4 swzVertex = vec4(vColor.rgb, 1.0);\n#endif\n';
			sample = 'swzVertex';
		} else {
			const channel = layer.channel;
			const name = 'swzMap' + channel;
			const uv = 'swzUv' + channel;
			declarations += `varying vec2 ${uv};\n`;
			vertex += `${uv} = uv${channel || ''};\n`;
			if (channel > 0) {
				// Three.js 仅为内置贴图使用的通道自动声明属性，自定义采样需自行补齐。
				attributes += `#ifndef USE_UV${channel}\nattribute vec2 uv${channel};\n#endif\n`;
				uniforms[name] = {value : null};
				handler.LoadFaceTexture (threeMaterial, layer.map, texture => {
					threeMaterial.userData[name] = texture;
					uniforms[name].value = texture;
				});
			}
			sample = `texture2D(${channel ? name : 'map'}, ${uv})`;
			if (layer.map.clipU) outside.push (`${uv}.x < 0.0 || ${uv}.x > 1.0`);
			if (layer.map.clipV) outside.push (`${uv}.y < 0.0 || ${uv}.y > 1.0`);
		}
		fragment += `vec4 swzLayer${i} = sRGBTransferEOTF(${sample});\n`;
		// none 在底层与 clamp 相同，叠加层越界时只清除 Alpha，保留边缘色。
		if ((hasBase || i > 0) && outside.length) fragment += `if (${outside.join (' || ')}) swzLayer${i}.a = 0.0;\n`;
		if (i === 0) {
			fragment += 'vec4 swzResult = swzLayer0;\n';
			if (!hasBase) fragment += 'swzResult.a = 1.0;\n';
		} else if (layer.method === 'multiply') {
			fragment += `swzResult *= swzLayer${i};\n`;
		} else {
			fragment += `swzResult = mix(swzResult, vec4(swzLayer${i}.rgb, 1.0), swzLayer${i}.a);\n`;
		}
	}
	if (hasBase) {
		fragment += 'swzResult = mix(sRGBTransferEOTF(swzBase), vec4(swzResult.rgb, 1.0), swzResult.a);\n';
	}
	// 与普通漫反射贴图共用查看器的 sRGB 数值输出管线。
	fragment += 'diffuseColor = sRGBTransferOETF(swzResult);\n';
	threeMaterial.userData.layers3mf = true;
	AddOnBeforeCompileHook (threeMaterial, '3mf:' + fragment, shader => {
		Object.assign (shader.uniforms, uniforms);
		const samplers = Object.keys (uniforms).filter (key => key.startsWith ('swzMap'))
			.map (key => 'uniform sampler2D ' + key + ';\n').join ('');
		shader.vertexShader = attributes + declarations + shader.vertexShader.replace ('#include <uv_vertex>', '#include <uv_vertex>\n' + vertex);
		shader.fragmentShader = declarations + samplers + shader.fragmentShader
			.replace ('#include <map_fragment>', fragment)
			.replace ('#include <color_fragment>', '');
	});
}

function ToThreeWrapping (wrapMode)
{
	if (wrapMode === 33071) {
		return THREE.ClampToEdgeWrapping;
	} else if (wrapMode === 33648) {
		return THREE.MirroredRepeatWrapping;
	}
	return THREE.RepeatWrapping;
}

function ToThreeFilter (glFilter, isMag)
{
	if (glFilter === 9728) return THREE.NearestFilter;
	if (glFilter === 9729) return THREE.LinearFilter;
	if (!isMag) {
		if (glFilter === 9984) return THREE.NearestMipmapNearestFilter;
		if (glFilter === 9985) return THREE.LinearMipmapNearestFilter;
		if (glFilter === 9986) return THREE.NearestMipmapLinearFilter;
		if (glFilter === 9987) return THREE.LinearMipmapLinearFilter;
	}
	return null;
}

function SetTextureParameters (texture, threeTexture)
{
	threeTexture.wrapS = ToThreeWrapping (texture.wrapS);
	threeTexture.wrapT = ToThreeWrapping (texture.wrapT);
	let magF = ToThreeFilter (texture.magFilter, true);
	if (magF !== null) {
		threeTexture.magFilter = magF;
	}
	let minF = ToThreeFilter (texture.minFilter, false);
	if (minF !== null) {
		threeTexture.minFilter = minF;
		if (minF === THREE.NearestFilter || minF === THREE.LinearFilter) {
			threeTexture.generateMipmaps = false;
		}
	}
	if (threeTexture.minFilter !== THREE.NearestFilter && threeTexture.minFilter !== THREE.LinearFilter) {
		// Three.js clamps texture.anisotropy to capabilities.getMaxAnisotropy() during upload.
		threeTexture.anisotropy = 16;
	}
	threeTexture.channel = texture.texCoord || 0;
	threeTexture.rotation = texture.rotation;
	threeTexture.offset.x = texture.offset.x;
	threeTexture.offset.y = texture.offset.y;
	threeTexture.repeat.x = texture.scale.x;
	threeTexture.repeat.y = texture.scale.y;
}

export class ThreeMaterialHandler
{
	constructor (model, stateHandler, conversionParams, conversionOutput)
	{
		this.model = model;
		this.stateHandler = stateHandler;
		this.conversionParams = conversionParams;
		this.conversionOutput = conversionOutput;

		this.shadingType = GetShadingType (model);
		this.modelToThreeLineMaterial = new Map ();
		this.modelToThreePointMaterial = new Map ();
		this.modelToThreeMaterial = new Map ();
		this.modelToThreeMaterialNoTangent = new Map ();
		this.pointerPhysicalMaterials = this.CollectPointerPhysicalMaterialIndices (model);
	}

	CollectPointerPhysicalMaterialIndices (model)
	{
		let set = new Set ();
		let anims = model.GetAnimations ();
		if (!Array.isArray (anims)) {
			return set;
		}
		for (let anim of anims) {
			for (let track of anim.tracks || []) {
				if (track.path !== 'pointer' || typeof track.pointer !== 'string') {
					continue;
				}
				let m = /^\/materials\/(\d+)\/extensions\/KHR_materials_(clearcoat|transmission|ior|volume|specular|sheen|iridescence|anisotropy|dispersion|diffuse_transmission)\//.exec (track.pointer);
				if (m) {
					set.add (parseInt (m[1], 10));
				}
			}
		}
		return set;
	}

	GetAllCreatedThreeMaterials (modelMaterialIndex)
	{
		let list = [];
		if (this.modelToThreeMaterial.has (modelMaterialIndex)) {
			list.push (this.modelToThreeMaterial.get (modelMaterialIndex));
		}
		if (this.modelToThreeMaterialNoTangent.has (modelMaterialIndex)) {
			list.push (this.modelToThreeMaterialNoTangent.get (modelMaterialIndex));
		}
		if (this.modelToThreeLineMaterial.has (modelMaterialIndex)) {
			list.push (this.modelToThreeLineMaterial.get (modelMaterialIndex));
		}
		if (this.modelToThreePointMaterial.has (modelMaterialIndex)) {
			list.push (this.modelToThreePointMaterial.get (modelMaterialIndex));
		}
		return list;
	}

	NeedsDerivativeNormalFlip (materialIndex)
	{
		let material = this.model.GetMaterial (materialIndex);
		if (!material || material.unlit) {
			return false;
		}
		if (material.normalMap !== null && material.normalMap.flipY === false) {
			return true;
		}
		if (material.type === MaterialType.Physical && material.clearcoatNormalMap !== null && material.clearcoatNormalMap.flipY === false) {
			return true;
		}
		return false;
	}

	GetThreeMaterial (modelMaterialIndex, geometryType, hasTangents = true)
	{
		if (geometryType === MaterialGeometryType.Face) {
			if (!hasTangents && this.NeedsDerivativeNormalFlip (modelMaterialIndex)) {
				if (!this.modelToThreeMaterialNoTangent.has (modelMaterialIndex)) {
					let threeMaterial = this.CreateThreeFaceMaterial (modelMaterialIndex, false);
					this.modelToThreeMaterialNoTangent.set (modelMaterialIndex, threeMaterial);
				}
				return this.modelToThreeMaterialNoTangent.get (modelMaterialIndex);
			}
			if (!this.modelToThreeMaterial.has (modelMaterialIndex)) {
				let threeMaterial = this.CreateThreeFaceMaterial (modelMaterialIndex, true);
				this.modelToThreeMaterial.set (modelMaterialIndex, threeMaterial);
			}
			return this.modelToThreeMaterial.get (modelMaterialIndex);
		} else if (geometryType === MaterialGeometryType.Line) {
			if (!this.modelToThreeLineMaterial.has (modelMaterialIndex)) {
				let threeMaterial = this.CreateThreeLineMaterial (modelMaterialIndex);
				this.modelToThreeLineMaterial.set (modelMaterialIndex, threeMaterial);
			}
			return this.modelToThreeLineMaterial.get (modelMaterialIndex);
		} else if (geometryType === MaterialGeometryType.Point) {
			if (!this.modelToThreePointMaterial.has (modelMaterialIndex)) {
				let threeMaterial = this.CreateThreePointMaterial (modelMaterialIndex);
				this.modelToThreePointMaterial.set (modelMaterialIndex, threeMaterial);
			}
			return this.modelToThreePointMaterial.get (modelMaterialIndex);
		} else {
			return null;
		}
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  按模型材质建立面着色器并登记纹理加载。
	//Params: [IN] materialIndex 模型材质索引
	//        [IN] hasTangents 网格是否提供切线
	//Result: 用于渲染该组面的 Three.js 材质
	CreateThreeFaceMaterial (materialIndex, hasTangents = true)
	{
		let material = this.model.GetMaterial (materialIndex);
		let baseColor = ConvertColorToThreeColor (material.color);
		if (material.vertexColors && material.type !== MaterialType.Physical) {
			baseColor.setRGB (1.0, 1.0, 1.0);
		}

		let isAlphaBlended = Boolean (material.transparent && !(material.alphaTest > 0.0));
		let materialParams = {
			color : baseColor,
			vertexColors : material.vertexColors,
			opacity : material.opacity,
			transparent : material.transparent,
			alphaTest : material.alphaTest,
			depthWrite : !isAlphaBlended,
			side : material.doubleSided === false ? THREE.FrontSide : THREE.DoubleSide
		};

		if (this.conversionParams.forceMediumpForMaterials) {
			materialParams.precision = 'mediump';
		}

		let threeMaterial = null;
		let useSpecGlossTextures = false;
		if (material.unlit) {
			threeMaterial = new THREE.MeshBasicMaterial (materialParams);
			if (material.vertexColors && material.type === MaterialType.Physical) {
				ApplyLinearVertexColorShader (threeMaterial);
			}
		} else if (this.shadingType === ShadingType.Phong) {
			threeMaterial = new THREE.MeshPhongMaterial (materialParams);
			if (material.type === MaterialType.Phong) {
				let specularColor = ConvertColorToThreeColor (material.specular);
				if (IsEqual (material.shininess, 0.0)) {
					specularColor.setRGB (0.0, 0.0, 0.0);
				}
				threeMaterial.specular = specularColor;
				if (material.useAmbientColor) {
					// Phong 默认以漫反射色计算环境光。独立环境色只替换这一项，保留直接光和发光项。
					AddOnBeforeCompileHook (threeMaterial, 'swz-ambient-color', (shader) => {
						shader.uniforms.swzAmbientColor = {value : ConvertColorToThreeColor (material.ambient)};
						shader.fragmentShader = 'uniform vec3 swzAmbientColor;\n' + shader.fragmentShader.replace (
							'#include <lights_fragment_end>',
							'#include <lights_fragment_end>\nreflectedLight.indirectDiffuse += getAmbientLightIrradiance(ambientLightColor) * BRDF_Lambert(swzAmbientColor - material.diffuseColor);'
						);
					});
				}
				if (material.alphaMap) {
					this.LoadFaceTexture (threeMaterial, material.alphaMap, (texture) => {
						threeMaterial.alphaMap = texture;
					});
				}
				threeMaterial.shininess = material.shininess * 100.0;
				if (material.solidWorksLighting) {
					ApplySolidWorksLighting (threeMaterial, material.solidWorksLighting);
				}
				// Three.js 的 Blinn-Phong 高光峰值为镜面色乘 (光泽度 / 2 + 1) / 4。
				// 在默认环境光和方向光下为白面留出高光空间，按同一比例压低各通道，
				// 不改写模型材质和导出值。深色表面可使用更大的镜面反射范围。
				const diffuse = Math.max (threeMaterial.color.r, threeMaterial.color.g, threeMaterial.color.b);
				const peak = Math.max (specularColor.r, specularColor.g, specularColor.b) * (threeMaterial.shininess / 2 + 1) / 4;
				// 留出一个亮度级，避免浮点舍入后达到通道上限。
				const available = Math.max (0, 254 - (PhongLight.ambient + PhongLight.directional) * diffuse) / PhongLight.directional;
				if (peak > available) specularColor.multiplyScalar (available / peak);
				this.LoadFaceTexture (threeMaterial, material.specularMap, (threeTexture) => {
					threeMaterial.specularMap = threeTexture;
				});
			}
		} else if (this.shadingType === ShadingType.Physical) {
			let usePhysicalExt = (
				material.type === MaterialType.Physical && (
					this.pointerPhysicalMaterials.has (materialIndex) ||
					material.clearcoat > 0.0 ||
					material.clearcoatMap !== null ||
					material.transmission > 0.0 ||
					material.transmissionMap !== null ||
					!IsEqual (material.ior, 1.5) ||
					material.thickness > 0.0 ||
					material.thicknessMap !== null ||
					Number.isFinite (material.attenuationDistance) ||
					!RGBColorIsEqual (material.attenuationColor, WHITE_RGB) ||
					!IsEqual (material.specularIntensity, 1.0) ||
					material.specularIntensityMap !== null ||
					!RGBColorIsEqual (material.specularColor, WHITE_RGB) ||
					material.specularColorFactor !== null ||
					material.specularColorMap !== null ||
					material.sheen > 0.0 ||
					material.sheenColorMap !== null ||
					material.sheenRoughnessMap !== null ||
					material.iridescence > 0.0 ||
					material.iridescenceMap !== null ||
					material.iridescenceThicknessMap !== null ||
					material.anisotropy > 0.0 ||
					material.anisotropyMap !== null ||
					material.dispersion > 0.0 ||
					material.diffuseTransmission > 0.0 ||
					material.diffuseTransmissionMap !== null ||
					material.scatterStrength > 0.0 ||
					material.scatterStrengthMap !== null ||
					material.scatterColor !== null ||
					material.scatterDistance > 0.0
				)
			);
			threeMaterial = usePhysicalExt
				? new THREE.MeshPhysicalMaterial (materialParams)
				: new THREE.MeshStandardMaterial (materialParams);
			if (material.vertexColors && !material.layers3mf) {
				ApplyLinearVertexColorShader (threeMaterial);
			}
			if (material.type === MaterialType.Physical) {
				threeMaterial.metalness = material.metalness;
				threeMaterial.roughness = material.roughness;
				if (material.specGlossParams !== null) {
					useSpecGlossTextures = true;
					this.LoadSpecGlossTextures (threeMaterial, material.specGlossParams);
				} else {
					this.LoadFaceTexture (threeMaterial, material.metalnessMap, (threeTexture) => {
						threeMaterial.metalnessMap = threeTexture;
						threeMaterial.roughnessMap = threeTexture;
					});
				}
				if (usePhysicalExt) {
					threeMaterial.clearcoat = material.clearcoat;
					threeMaterial.clearcoatRoughness = material.clearcoatRoughness;
					threeMaterial.transmission = material.transmission;
					threeMaterial.ior = material.ior;
					threeMaterial.thickness = material.thickness;
					threeMaterial.attenuationDistance = material.attenuationDistance;
					threeMaterial.attenuationColor = ConvertColorToThreeColor (material.attenuationColor);
					threeMaterial.specularIntensity = material.specularIntensity;
					if (Array.isArray (material.specularColorFactor)) {
						threeMaterial.specularColor = new THREE.Color ().setRGB (
							material.specularColorFactor[0],
							material.specularColorFactor[1],
							material.specularColorFactor[2]
						);
					} else {
						threeMaterial.specularColor = ConvertColorToThreeColor (material.specularColor);
					}
					threeMaterial.sheen = material.sheen;
					threeMaterial.sheenColor = ConvertColorToThreeColor (material.sheenColor);
					threeMaterial.sheenRoughness = material.sheenRoughness;
					threeMaterial.iridescence = material.iridescence;
					threeMaterial.iridescenceIOR = material.iridescenceIOR;
					threeMaterial.iridescenceThicknessRange = [
						material.iridescenceThicknessMinimum,
						material.iridescenceThicknessMaximum
					];
					threeMaterial.anisotropy = material.anisotropy;
					threeMaterial.anisotropyRotation = material.anisotropyRotation;
					threeMaterial.dispersion = material.dispersion;

					if (material.scatterStrength > 0.0 || material.scatterStrengthMap !== null || material.scatterColor !== null) {
						let scColor = material.scatterColor !== null
							? ConvertColorToThreeColor (material.scatterColor)
							: new THREE.Color (1.0, 1.0, 1.0);
						threeMaterial.userData.scatterDistance = material.scatterDistance;
						if (material.scatterStrength > 0.0 || material.scatterStrengthMap !== null) {
							ApplyScatterShader (threeMaterial, material.scatterStrength, scColor, material.scatterAnisotropy);
							this.LoadFaceTexture (threeMaterial, material.scatterStrengthMap, (threeTexture) => {
								threeTexture.updateMatrix ();
								threeMaterial.userData.scatterStrengthMap = threeTexture;
								if (threeMaterial.userData.scatterUniforms) {
									threeMaterial.userData.scatterUniforms.uSwzScatterStrengthMap.value = threeTexture;
									threeMaterial.userData.scatterUniforms.uSwzHasScatterStrengthMap.value = 1.0;
									threeMaterial.userData.scatterUniforms.uSwzScatterStrengthUvTransform.value.copy (threeTexture.matrix);
								}
							});
							this.LoadFaceTexture (threeMaterial, material.scatterColorMap, (threeTexture) => {
								threeTexture.updateMatrix ();
								threeMaterial.userData.scatterColorMap = threeTexture;
								if (threeMaterial.userData.scatterUniforms) {
									threeMaterial.userData.scatterUniforms.uSwzScatterColorMap.value = threeTexture;
									threeMaterial.userData.scatterUniforms.uSwzHasScatterColorMap.value = 1.0;
									threeMaterial.userData.scatterUniforms.uSwzScatterColorUvTransform.value.copy (threeTexture.matrix);
								}
							});
						} else {
							threeMaterial.userData.scatterColor = scColor;
							threeMaterial.userData.scatterAnisotropy = material.scatterAnisotropy;
						}
					}

					if (material.diffuseTransmission > 0.0 || material.diffuseTransmissionMap !== null) {
						let dtColor = ConvertColorToThreeColor (material.diffuseTransmissionColor);
						ApplyDiffuseTransmissionShader (threeMaterial, material.diffuseTransmission, dtColor);
						this.LoadFaceTexture (threeMaterial, material.diffuseTransmissionMap, (threeTexture) => {
							threeTexture.updateMatrix ();
							threeMaterial.userData.diffuseTransmissionMap = threeTexture;
							if (threeMaterial.userData.diffuseTransmissionUniforms) {
								threeMaterial.userData.diffuseTransmissionUniforms.uSwzDiffTransMap.value = threeTexture;
								threeMaterial.userData.diffuseTransmissionUniforms.uSwzHasDiffTransMap.value = 1.0;
								threeMaterial.userData.diffuseTransmissionUniforms.uSwzDiffTransUvTransform.value = threeTexture.matrix;
							}
						});
						this.LoadFaceTexture (threeMaterial, material.diffuseTransmissionColorMap, (threeTexture) => {
							threeTexture.updateMatrix ();
							threeMaterial.userData.diffuseTransmissionColorMap = threeTexture;
							if (threeMaterial.userData.diffuseTransmissionUniforms) {
								threeMaterial.userData.diffuseTransmissionUniforms.uSwzDiffTransColorMap.value = threeTexture;
								threeMaterial.userData.diffuseTransmissionUniforms.uSwzHasDiffTransColorMap.value = 1.0;
								threeMaterial.userData.diffuseTransmissionUniforms.uSwzDiffTransColorUvTransform.value = threeTexture.matrix;
							}
						});
					}

					this.LoadFaceTexture (threeMaterial, material.clearcoatMap, (threeTexture) => {
						threeMaterial.clearcoatMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.clearcoatRoughnessMap, (threeTexture) => {
						threeMaterial.clearcoatRoughnessMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.clearcoatNormalMap, (threeTexture) => {
						let ccScale = material.clearcoatNormalScale ?? 1.0;
						let ccSignY = (!hasTangents && material.clearcoatNormalMap.flipY === false) ? -1.0 : 1.0;
						threeMaterial.clearcoatNormalScale = new THREE.Vector2 (ccScale, ccScale * ccSignY);
						threeMaterial.clearcoatNormalMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.transmissionMap, (threeTexture) => {
						threeMaterial.transmissionMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.thicknessMap, (threeTexture) => {
						threeMaterial.thicknessMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.specularIntensityMap, (threeTexture) => {
						threeMaterial.specularIntensityMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.specularColorMap, (threeTexture) => {
						threeMaterial.specularColorMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.sheenColorMap, (threeTexture) => {
						threeMaterial.sheenColorMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.sheenRoughnessMap, (threeTexture) => {
						threeMaterial.sheenRoughnessMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.iridescenceMap, (threeTexture) => {
						threeMaterial.iridescenceMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.iridescenceThicknessMap, (threeTexture) => {
						threeMaterial.iridescenceThicknessMap = threeTexture;
					});
					this.LoadFaceTexture (threeMaterial, material.anisotropyMap, (threeTexture) => {
						threeMaterial.anisotropyMap = threeTexture;
					});
				}
			}
		}

		if (material.layers3mf) {
			Apply3mfLayers (threeMaterial, material, this);
		}
		if (!useSpecGlossTextures) {
			this.LoadFaceTexture (threeMaterial, material.diffuseMap, (threeTexture) => {
				if (!material.multiplyDiffuseMap) {
					threeMaterial.color.setRGB (1.0, 1.0, 1.0);
				}
				if (material.alphaTest > 0.0 && !material.transparent) {
					// 避免盒式 mipmap 降采样把高 alphaCutoff 细边框的 alpha 平均拉低至阈值以下而裁切消失
					threeTexture.generateMipmaps = false;
					threeTexture.minFilter = THREE.LinearFilter;
					threeTexture.needsUpdate = true;
				}
				threeMaterial.map = threeTexture;
			});
		}

		if (!material.unlit) {
			let emissiveColor = ConvertColorToThreeColor (material.emissive);
			threeMaterial.emissive = emissiveColor;
			if ('emissiveIntensity' in threeMaterial) {
				threeMaterial.emissiveIntensity = material.emissiveIntensity ?? 1.0;
			}

			this.LoadFaceTexture (threeMaterial, material.bumpMap, (threeTexture) => {
				threeMaterial.bumpMap = threeTexture;
			});
			this.LoadFaceTexture (threeMaterial, material.normalMap, (threeTexture) => {
				let nScale = material.normalScale ?? 1.0;
				let nSignY = (!hasTangents && material.normalMap.flipY === false) ? -1.0 : 1.0;
				threeMaterial.normalScale = new THREE.Vector2 (nScale, nScale * nSignY);
				threeMaterial.normalMap = threeTexture;
			});
			this.LoadFaceTexture (threeMaterial, material.emissiveMap, (threeTexture) => {
				threeMaterial.emissiveMap = threeTexture;
			});
			this.LoadFaceTexture (threeMaterial, material.aoMap, (threeTexture) => {
				threeMaterial.aoMap = threeTexture;
				threeMaterial.aoMapIntensity = material.aoMapIntensity ?? 1.0;
			});
		}

		if (material.source !== MaterialSource.Model) {
			threeMaterial.userData.source = material.source;
			this.conversionOutput.defaultMaterials.push (threeMaterial);
		}

		return threeMaterial;
	}

	CreateThreeLineMaterial (materialIndex)
	{
		let material = this.model.GetMaterial (materialIndex);
		let baseColor = ConvertColorToThreeColor (material.color);
		let materialParams = {
			color : baseColor,
			vertexColors : Boolean (material.vertexColors),
			opacity : material.opacity,
			transparent : Boolean (material.transparent)
		};

		if (this.conversionParams.forceMediumpForMaterials) {
			materialParams.precision = 'mediump';
		}

		let threeMaterial = new THREE.LineBasicMaterial (materialParams);
		if (material.source !== MaterialSource.Model) {
			threeMaterial.userData.source = material.source;
			this.conversionOutput.defaultMaterials.push (threeMaterial);
		}

		return threeMaterial;
	}

	CreateThreePointMaterial (materialIndex)
	{
		let material = this.model.GetMaterial (materialIndex);
		let baseColor = ConvertColorToThreeColor (material.color);
		let materialParams = {
			color : baseColor,
			vertexColors : Boolean (material.vertexColors),
			opacity : material.opacity,
			transparent : Boolean (material.transparent),
			size : 3.0,
			sizeAttenuation : false
		};

		if (this.conversionParams.forceMediumpForMaterials) {
			materialParams.precision = 'mediump';
		}

		let threeMaterial = new THREE.PointsMaterial (materialParams);
		if (material.source !== MaterialSource.Model) {
			threeMaterial.userData.source = material.source;
			this.conversionOutput.defaultMaterials.push (threeMaterial);
		}

		return threeMaterial;
	}

	LoadFaceTexture (threeMaterial, texture, onTextureLoaded)
	{
		if (texture === null || !texture.IsValid ()) {
			return;
		}
		this.stateHandler.OnTextureNeeded ();

		if (texture.mimeType === 'image/ktx2') {
			let ktx2Loader = GetKtx2Loader ();
			if (ktx2Loader !== null) {
				let ktxBuffer = texture.buffer instanceof ArrayBuffer
					? texture.buffer.slice (0)
					: texture.buffer.buffer.slice (texture.buffer.byteOffset, texture.buffer.byteOffset + texture.buffer.byteLength);
				ktx2Loader.parse (
					ktxBuffer,
					(threeTexture) => {
						threeTexture.flipY = texture.flipY !== false;
						// Match the viewer's LinearSRGBColorSpace output pipeline (same as PNG/JPG/WebP textures)
						// so WebGL2 does not hardware-linearize KTX2 sRGB textures without sRGB output encoding.
						threeTexture.colorSpace = THREE.NoColorSpace;
						SetTextureParameters (texture, threeTexture);
						threeTexture.needsUpdate = true;
						threeMaterial.needsUpdate = true;
						onTextureLoaded (threeTexture);
						this.stateHandler.OnTextureLoaded ();
					},
					() => {
						this.stateHandler.OnTextureLoaded ();
					}
				);
			} else {
				this.stateHandler.OnTextureLoaded ();
			}
			return;
		}

		const loadWithFallbackLoader = () => {
			if (typeof document === 'undefined') {
				this.stateHandler.OnTextureLoaded ();
				return;
			}
			let loader = new THREE.TextureLoader ();
			let textureObjectUrl = null;
			if (texture.mimeType !== null) {
				textureObjectUrl = CreateObjectUrlWithMimeType (texture.buffer, texture.mimeType);
			} else {
				textureObjectUrl = CreateObjectUrl (texture.buffer);
			}
			this.conversionOutput.objectUrls.push (textureObjectUrl);
			loader.load (textureObjectUrl,
				(threeTexture) => {
					threeTexture.flipY = texture.flipY !== false;
					SetTextureParameters (texture, threeTexture);
					threeTexture.needsUpdate = true;
					threeMaterial.needsUpdate = true;
					onTextureLoaded (threeTexture);
					this.stateHandler.OnTextureLoaded ();
				},
				null,
				() => {
					this.stateHandler.OnTextureLoaded ();
				}
			);
		};
		if (typeof createImageBitmap === 'function' && typeof Blob === 'function') {
			let blob = new Blob ([texture.buffer], { type : texture.mimeType || 'application/octet-stream' });
			createImageBitmap (blob, {
				premultiplyAlpha : 'none',
				colorSpaceConversion : 'none',
				imageOrientation : texture.flipY === false ? 'none' : 'flipY'
			}).then ((bitmap) => {
				let threeTexture = new THREE.Texture (bitmap);
				threeTexture.flipY = false;
				SetTextureParameters (texture, threeTexture);
				threeTexture.needsUpdate = true;
				threeMaterial.needsUpdate = true;
				onTextureLoaded (threeTexture);
				this.stateHandler.OnTextureLoaded ();
			}).catch (() => {
				loadWithFallbackLoader ();
			});
			return;
		}
		loadWithFallbackLoader ();
	}

	LoadSpecGlossTextures (threeMaterial, specGlossParams)
	{
		const applyTexParams = (srcTex, dstTex) => {
			if (!srcTex) return;
			SetTextureParameters (srcTex, dstTex);
		};
		const flipRgbaVertically = (src, width, height) => {
			let rowBytes = width * 4;
			let flipped = new Uint8Array (src.length);
			for (let y = 0; y < height; y++) {
				let srcOff = y * rowBytes;
				let dstOff = (height - 1 - y) * rowBytes;
				flipped.set (src.subarray (srcOff, srcOff + rowBytes), dstOff);
			}
			return flipped;
		};
		const decodeKtx2Rgba = (tex) => {
			let loader = GetKtx2RgbaLoader ();
			if (loader === null) {
				return Promise.resolve (null);
			}
			let ktxBuffer = tex.buffer instanceof ArrayBuffer
				? tex.buffer.slice (0)
				: tex.buffer.buffer.slice (tex.buffer.byteOffset, tex.buffer.byteOffset + tex.buffer.byteLength);
			return new Promise ((resolve, reject) => {
				loader.parse (
					ktxBuffer,
					(threeTex) => {
						let mip = (Array.isArray (threeTex.mipmaps) && threeTex.mipmaps.length > 0)
							? threeTex.mipmaps[0]
							: threeTex.image;
						let width = mip?.width || threeTex.image?.width || 0;
						let height = mip?.height || threeTex.image?.height || 0;
						let raw = mip?.data || null;
						if (!raw || width <= 0 || height <= 0 || raw.length < width * height * 4) {
							threeTex.dispose ();
							resolve (null);
							return;
						}
						let rgba = new Uint8Array (raw.buffer, raw.byteOffset, width * height * 4).slice ();
						threeTex.dispose ();
						if (tex.flipY !== false) {
							rgba = flipRgbaVertically (rgba, width, height);
						}
						resolve ({ width, height, rgba, bitmap : null });
					},
					(err) => reject (err)
				);
			});
		};
		const decodeSource = async (tex) => {
			if (!tex || !tex.IsValid ()) return null;
			if (tex.mimeType === 'image/ktx2') {
				return decodeKtx2Rgba (tex);
			}
			let blob = new Blob ([tex.buffer], { type : tex.mimeType || 'application/octet-stream' });
			let bitmap = await createImageBitmap (blob, {
				premultiplyAlpha : 'none',
				colorSpaceConversion : 'none',
				imageOrientation : tex.flipY === false ? 'none' : 'flipY'
			});
			return { width : bitmap.width, height : bitmap.height, rgba : null, bitmap };
		};
		const extractRgba = (decoded, width, height) => {
			if (decoded.rgba !== null) {
				if (decoded.width === width && decoded.height === height) {
					return decoded.rgba;
				}
				let srcCanvas = (typeof OffscreenCanvas === 'function')
					? new OffscreenCanvas (decoded.width, decoded.height)
					: document.createElement ('canvas');
				srcCanvas.width = decoded.width;
				srcCanvas.height = decoded.height;
				let srcCtx = srcCanvas.getContext ('2d', { willReadFrequently : true });
				let imgData = new ImageData (
					new Uint8ClampedArray (decoded.rgba.buffer, decoded.rgba.byteOffset, decoded.rgba.byteLength),
					decoded.width,
					decoded.height
				);
				srcCtx.putImageData (imgData, 0, 0);
				let dstCanvas = (typeof OffscreenCanvas === 'function')
					? new OffscreenCanvas (width, height)
					: document.createElement ('canvas');
				dstCanvas.width = width;
				dstCanvas.height = height;
				let dstCtx = dstCanvas.getContext ('2d', { willReadFrequently : true });
				dstCtx.clearRect (0, 0, width, height);
				dstCtx.drawImage (srcCanvas, 0, 0, width, height);
				return dstCtx.getImageData (0, 0, width, height).data;
			}
			let canvas = (typeof OffscreenCanvas === 'function')
				? new OffscreenCanvas (width, height)
				: document.createElement ('canvas');
			canvas.width = width;
			canvas.height = height;
			let ctx = canvas.getContext ('2d', { willReadFrequently : true });
			ctx.clearRect (0, 0, width, height);
			ctx.drawImage (decoded.bitmap, 0, 0, width, height);
			return ctx.getImageData (0, 0, width, height).data;
		};

		if (typeof createImageBitmap !== 'function' || typeof Blob !== 'function') {
			return;
		}

		this.stateHandler.OnTextureNeeded ();
		Promise.all ([
			decodeSource (specGlossParams.diffuseMap),
			decodeSource (specGlossParams.specularGlossinessMap)
		]).then (([diffSrc, sgSrc]) => {
			if (!diffSrc && !sgSrc) {
				this.stateHandler.OnTextureLoaded ();
				return;
			}
			let width = Math.max (diffSrc ? diffSrc.width : 1, sgSrc ? sgSrc.width : 1);
			let height = Math.max (diffSrc ? diffSrc.height : 1, sgSrc ? sgSrc.height : 1);
			let diffData = diffSrc ? extractRgba (diffSrc, width, height) : null;
			let sgData = sgSrc ? extractRgba (sgSrc, width, height) : null;
			if (diffSrc?.bitmap && typeof diffSrc.bitmap.close === 'function') diffSrc.bitmap.close ();
			if (sgSrc?.bitmap && typeof sgSrc.bitmap.close === 'function') sgSrc.bitmap.close ();

			let pixelCount = width * height;
			let baseOut = new Uint8Array (pixelCount * 4);
			let mrOut = new Uint8Array (pixelCount * 4);
			let df = specGlossParams.diffuseFactor;
			let sf = specGlossParams.specularFactor;
			let gf = specGlossParams.glossinessFactor;
			let dfAlpha = df.length > 3 ? df[3] : 1.0;

			let diffVec = [0.0, 0.0, 0.0, 1.0];
			let specVec = [0.0, 0.0, 0.0];
			for (let p = 0; p < pixelCount; p++) {
				let o = p * 4;
				if (diffData !== null) {
					diffVec[0] = SRGB_BYTE_TO_LINEAR[diffData[o]] * df[0];
					diffVec[1] = SRGB_BYTE_TO_LINEAR[diffData[o + 1]] * df[1];
					diffVec[2] = SRGB_BYTE_TO_LINEAR[diffData[o + 2]] * df[2];
					diffVec[3] = (diffData[o + 3] / 255.0) * dfAlpha;
				} else {
					diffVec[0] = df[0];
					diffVec[1] = df[1];
					diffVec[2] = df[2];
					diffVec[3] = dfAlpha;
				}
				let gloss = gf;
				if (sgData !== null) {
					specVec[0] = SRGB_BYTE_TO_LINEAR[sgData[o]] * sf[0];
					specVec[1] = SRGB_BYTE_TO_LINEAR[sgData[o + 1]] * sf[1];
					specVec[2] = SRGB_BYTE_TO_LINEAR[sgData[o + 2]] * sf[2];
					gloss = (sgData[o + 3] / 255.0) * gf;
				} else {
					specVec[0] = sf[0];
					specVec[1] = sf[1];
					specVec[2] = sf[2];
				}

				let res = ConvertSpecGlossFactorsToMetalRough (diffVec, specVec, gloss);
				baseOut[o] = Math.round (LinearToSRGB (res.baseColor[0]) * 255.0);
				baseOut[o + 1] = Math.round (LinearToSRGB (res.baseColor[1]) * 255.0);
				baseOut[o + 2] = Math.round (LinearToSRGB (res.baseColor[2]) * 255.0);
				baseOut[o + 3] = Math.round (Math.max (0.0, Math.min (1.0, res.baseColor[3])) * 255.0);

				mrOut[o] = 0;
				mrOut[o + 1] = Math.round (res.roughness * 255.0);
				mrOut[o + 2] = Math.round (res.metalness * 255.0);
				mrOut[o + 3] = 255;
			}

			let baseTex = new THREE.DataTexture (baseOut, width, height, THREE.RGBAFormat);
			baseTex.flipY = false;
			baseTex.generateMipmaps = true;
			baseTex.minFilter = THREE.LinearMipmapLinearFilter;
			baseTex.magFilter = THREE.LinearFilter;
			applyTexParams (specGlossParams.diffuseMap || specGlossParams.specularGlossinessMap, baseTex);
			baseTex.needsUpdate = true;

			let mrTex = new THREE.DataTexture (mrOut, width, height, THREE.RGBAFormat);
			mrTex.flipY = false;
			mrTex.generateMipmaps = true;
			mrTex.minFilter = THREE.LinearMipmapLinearFilter;
			mrTex.magFilter = THREE.LinearFilter;
			applyTexParams (specGlossParams.specularGlossinessMap || specGlossParams.diffuseMap, mrTex);
			mrTex.needsUpdate = true;

			threeMaterial.color.setRGB (1.0, 1.0, 1.0);
			threeMaterial.map = baseTex;
			threeMaterial.metalness = 1.0;
			threeMaterial.roughness = 1.0;
			threeMaterial.metalnessMap = mrTex;
			threeMaterial.roughnessMap = mrTex;
			threeMaterial.needsUpdate = true;
			this.stateHandler.OnTextureLoaded ();
		}).catch (() => {
			this.stateHandler.OnTextureLoaded ();
		});
	}
}

export class ThreeMeshMaterialHandler
{
	constructor (threeGeometry, geometryType, materialHandler, hasTangents = true)
	{
		this.threeGeometry = threeGeometry;
		this.geometryType = geometryType;
		this.materialHandler = materialHandler;
		this.hasTangents = hasTangents;

		this.itemVertexCount = null;
		if (geometryType === MaterialGeometryType.Face) {
			this.itemVertexCount = 3;
		} else if (geometryType === MaterialGeometryType.Line) {
			this.itemVertexCount = 2;
		} else if (geometryType === MaterialGeometryType.Point) {
			this.itemVertexCount = 1;
		}

		this.meshThreeMaterials = [];
		this.meshOriginalMaterials = [];
		this.meshVariantMaterials = [];

		this.groupStart = null;
		this.previousKey = null;
	}

	ProcessItem (itemIndex, materialIndex, variantMaterials = null)
	{
		let variantKey = variantMaterials !== null ? JSON.stringify (variantMaterials) : '';
		let key = materialIndex + '|' + variantKey;
		if (this.previousKey !== key) {
			if (this.groupStart !== null) {
				this.AddGroup (this.groupStart, itemIndex - 1);
			}
			this.groupStart = itemIndex;

			let threeMaterial = this.materialHandler.GetThreeMaterial (materialIndex, this.geometryType, this.hasTangents);
			this.meshThreeMaterials.push (threeMaterial);
			this.meshOriginalMaterials.push (materialIndex);
			this.meshVariantMaterials.push (variantMaterials);

			this.previousKey = key;
		}
	}

	Finalize (itemCount)
	{
		if (this.groupStart !== null && itemCount > 0) {
			this.AddGroup (this.groupStart, itemCount - 1);
		}
	}

	AddGroup (start, end)
	{
		let materialIndex = this.meshThreeMaterials.length - 1;
		this.threeGeometry.addGroup (start * this.itemVertexCount, (end - start + 1) * this.itemVertexCount, materialIndex);
	}
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在转为 Float32 前将远离原点的几何移到局部中心，减少斜视投影时的大数相消。
//Params: [IN/OUT] vertices 按 xyz 展开的双精度坐标
//Result: 需加回渲染对象的局部平移量，普通网格为零向量
function CenterDistantVertices (vertices)
{
	const box = new THREE.Box3 ().setFromArray (vertices);
	const center = box.getCenter (new THREE.Vector3 ());
	// 距离超过跨度的 1024 倍时，单精度投影已损失约 10 位有效精度。
	if (center.length () <= 1024 * box.getSize (new THREE.Vector3 ()).length ()) {
		return center.set (0, 0, 0);
	}
	for (let i = 0; i < vertices.length; i += 3) {
		vertices[i] -= center.x;
		vertices[i + 1] -= center.y;
		vertices[i + 2] -= center.z;
	}
	return center;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  SolidWorks 在顶点上计算镜面反射并插值，不能用逐片元、能量归一化的 Phong 高光代替。
function ApplySolidWorksLighting (material, lighting)
{
	AddOnBeforeCompileHook (material, 'swz-solidworks-lighting', (shader) => {
		shader.uniforms.swzLighting = {value : lighting};
		shader.vertexShader = shader.vertexShader.replace ('#include <common>', `
			#include <common>
			#include <lights_pars_begin>
			uniform vec3 swzLighting;
			varying vec3 swzReflection;

			void addReflection (IncidentLight light, vec3 n, vec3 eye) {
				if (dot (n, light.direction) > 0.0) {
					vec3 h = normalize (light.direction + eye);
					// 光泽度 0 到 1 对应指数 4 到 120。直接光强已在建灯时乘过 π。
					float exponent = mix (4.0, 120.0, swzLighting.z);
					swzReflection += light.color * RECIPROCAL_PI * swzLighting.y * pow (saturate (dot (n, h)), exponent);
				}
			}
		`).replace ('#include <project_vertex>', `
			#include <project_vertex>
			swzReflection = vec3 (0.0);
			vec3 eye = isOrthographic ? vec3 (0.0, 0.0, 1.0) : normalize (-mvPosition.xyz);
			vec3 n = normalize (transformedNormal);
			IncidentLight light;
			#if NUM_DIR_LIGHTS > 0
				for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
					getDirectionalLightInfo (directionalLights[i], light);
					addReflection (light, n, eye);
				}
			#endif
			#if NUM_POINT_LIGHTS > 0
				for (int i = 0; i < NUM_POINT_LIGHTS; i++) {
					getPointLightInfo (pointLights[i], mvPosition.xyz, light);
					addReflection (light, n, eye);
				}
			#endif
			#if NUM_SPOT_LIGHTS > 0
				for (int i = 0; i < NUM_SPOT_LIGHTS; i++) {
					getSpotLightInfo (spotLights[i], mvPosition.xyz, light);
					addReflection (light, n, eye);
				}
			#endif
		`);
		shader.fragmentShader = 'uniform vec3 swzLighting; varying vec3 swzReflection;\n' + shader.fragmentShader.replace (
			'#include <lights_fragment_end>',
			`#include <lights_fragment_end>
				reflectedLight.directDiffuse *= swzLighting.x;
				reflectedLight.indirectDiffuse *= swzLighting.x;
				reflectedLight.directSpecular = swzReflection;`
		);
	});
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按装配保存的颜色、强度和坐标系创建光源。
function AddAssemblyLights (root, definitions)
{
	const ambient = new THREE.Color (0, 0, 0);
	const sky = new THREE.Color (0, 0, 0);
	const viewLights = new THREE.Group ();
	const fixedLights = new THREE.Group ();
	for (const light of definitions) {
		// SOLIDWORKS 的 COLORREF 从低位到高位分别保存 R、G、B。
		const color = new THREE.Color ((light.color & 255) / 255, ((light.color >> 8) & 255) / 255, (light.color >> 16) / 255);
		const fill = color.clone ().multiplyScalar (light.ambient);
		if (light.kind === 'ambient') {
			ambient.add (fill);
			continue;
		}
		// eDrawings 的补光沿屏幕上方向呈半球分布，迎面平面的权重为 1/2。
		sky.add (fill);
		const group = light.fixed ? fixedLights : viewLights;
		// 文件保存的是漫反射系数，Three.js 的 Lambert 着色器会除以 π。
		const intensity = light.diffuse * Math.PI;
		let direct;
		if (light.kind === 'directional') {
			direct = new THREE.DirectionalLight (color, intensity);
			group.add (direct.target);
		} else if (light.kind === 'point') {
			direct = new THREE.PointLight (color, intensity, 0, 0);
		} else {
			direct = new THREE.SpotLight (color, intensity, 0, light.angle * Math.PI / 180, 0, 0);
			direct.target.position.fromArray (light.target);
			group.add (direct.target);
		}
		direct.position.fromArray (light.position);
		group.add (direct);
	}
	root.add (new THREE.AmbientLight (ambient, Math.PI), fixedLights);
	root.userData.hasAssemblyLights = true;
	if (sky.r || sky.g || sky.b) {
		root.userData.assemblySkyColor = sky;
	}
	if (viewLights.children.length > 0) {
		root.add (viewLights);
		root.userData.assemblyViewLights = viewLights;
	}
}

//////////////////////////////////////////////////////////////////////////
//Desc:  建立场景并登记模型独占的材质缓存，以便切换模型时统一回收。
//Params: [IN] model 源模型
//        [IN] conversionParams 转换选项
//        [OUT] conversionOutput 默认材质和资源地址
//        [IN] callbacks 纹理及场景加载通知
export function ConvertModelToThreeObject (model, conversionParams, conversionOutput, callbacks)
{
	function IsAlphaBlendedMaterial (materialIndex)
	{
		let mat = model.GetMaterial (materialIndex);
		return Boolean (mat && mat.transparent && !(mat.alphaTest > 0.0));
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  按材质子集建立三角网格并映射面角属性。
	//Params: [IN] meshInstance 源网格实例
	//        [IN] subsetIndices 子集中的三角形索引
	//        [IN] materialHandler 材质缓存
	//Result: 可渲染网格，子集为空时返回 null
	function BuildThreeTriangleMeshFromSubset (meshInstance, subsetIndices, materialHandler)
	{
		if (subsetIndices.length === 0) {
			return null;
		}
		let mesh = meshInstance.mesh;
		let threeGeometry = new THREE.BufferGeometry ();

		let vertices = [];
		let vertexColors = [];
		let useColorAlpha = mesh.HasVertexColorAlpha ();
		let normals = [];
		let tangents = [];
		let uvs = [];
		let uvs1 = [];
		let uvs2 = [];
		let uvs3 = [];

		let isSkinned = Boolean (meshInstance.node.GetSkin () !== null && mesh.HasSkinData ());
		let srcSkinIndices = isSkinned ? mesh.GetSkinIndices () : null;
		let srcSkinWeights = isSkinned ? mesh.GetSkinWeights () : null;
		let skinIndices = isSkinned ? new Uint16Array (subsetIndices.length * 12) : null;
		let skinWeights = isSkinned ? new Float32Array (subsetIndices.length * 12) : null;

		let hasMorphs = mesh.HasMorphTargets ();
		let srcMorphTargets = hasMorphs ? mesh.GetMorphTargets () : null;
		let morphPosArrays = hasMorphs ? srcMorphTargets.map (() => new Float32Array (subsetIndices.length * 9)) : null;
		let hasMorphNormals = hasMorphs && srcMorphTargets.some ((t) => t.normals !== null);
		let morphNormArrays = hasMorphNormals ? srcMorphTargets.map (() => new Float32Array (subsetIndices.length * 9)) : null;

		let subsetNeedsVertexColors = (mesh.VertexColorCount () > 0);
		if (!subsetNeedsVertexColors) {
			for (let triangleIndex of subsetIndices) {
				let mat = model.GetMaterial (mesh.GetTriangle (triangleIndex).mat);
				if (mat && mat.vertexColors) {
					subsetNeedsVertexColors = true;
					break;
				}
			}
		}
		let subsetHasTangents = false;
		if (mesh.TangentCount () > 0) {
			for (let triangleIndex of subsetIndices) {
				if (mesh.GetTriangle (triangleIndex).HasTangents ()) {
					subsetHasTangents = true;
					break;
				}
			}
		}
		let meshMaterialHandler = new ThreeMeshMaterialHandler (threeGeometry, MaterialGeometryType.Face, materialHandler, subsetHasTangents);

		let meshHasUVs = (mesh.TextureUVCount () > 0);
		let meshHasUV1s = (mesh.TextureUV1Count () > 0);
		let meshHasUV2s = (mesh.TextureUV2Count () > 0);
		let meshHasUV3s = (mesh.TextureUV3Count () > 0);
		let processedTriangleCount = 0;
		for (let triangleIndex of subsetIndices) {
			let triangle = mesh.GetTriangle (triangleIndex);

			let v0 = mesh.GetVertex (triangle.v0);
			let v1 = mesh.GetVertex (triangle.v1);
			let v2 = mesh.GetVertex (triangle.v2);
			vertices.push (v0.x, v0.y, v0.z, v1.x, v1.y, v1.z, v2.x, v2.y, v2.z);

			if (triangle.HasVertexColors ()) {
				let vc0 = ConvertColorToThreeColor (mesh.GetVertexColor (triangle.c0));
				let vc1 = ConvertColorToThreeColor (mesh.GetVertexColor (triangle.c1));
				let vc2 = ConvertColorToThreeColor (mesh.GetVertexColor (triangle.c2));
				if (useColorAlpha) {
					let a0 = mesh.GetVertexColorAlpha (triangle.c0);
					let a1 = mesh.GetVertexColorAlpha (triangle.c1);
					let a2 = mesh.GetVertexColorAlpha (triangle.c2);
					vertexColors.push (
						vc0.r, vc0.g, vc0.b, a0,
						vc1.r, vc1.g, vc1.b, a1,
						vc2.r, vc2.g, vc2.b, a2
					);
				} else {
					vertexColors.push (
						vc0.r, vc0.g, vc0.b,
						vc1.r, vc1.g, vc1.b,
						vc2.r, vc2.g, vc2.b
					);
				}
			} else if (subsetNeedsVertexColors) {
				if (useColorAlpha) {
					vertexColors.push (
						1.0, 1.0, 1.0, 1.0,
						1.0, 1.0, 1.0, 1.0,
						1.0, 1.0, 1.0, 1.0
					);
				} else {
					vertexColors.push (
						1.0, 1.0, 1.0,
						1.0, 1.0, 1.0,
						1.0, 1.0, 1.0
					);
				}
			}

			let n0 = mesh.GetNormal (triangle.n0);
			let n1 = mesh.GetNormal (triangle.n1);
			let n2 = mesh.GetNormal (triangle.n2);
			normals.push (n0.x, n0.y, n0.z, n1.x, n1.y, n1.z, n2.x, n2.y, n2.z);

			if (triangle.HasTangents ()) {
				let t0 = mesh.GetTangent (triangle.t0);
				let t1 = mesh.GetTangent (triangle.t1);
				let t2 = mesh.GetTangent (triangle.t2);
				tangents.push (
					t0.x, t0.y, t0.z, t0.w,
					t1.x, t1.y, t1.z, t1.w,
					t2.x, t2.y, t2.z, t2.w
				);
			} else if (subsetHasTangents) {
				tangents.push (
					1.0, 0.0, 0.0, 1.0,
					1.0, 0.0, 0.0, 1.0,
					1.0, 0.0, 0.0, 1.0
				);
			}

			if (triangle.HasTextureUVs ()) {
				let u0 = mesh.GetTextureUV (triangle.u0);
				let u1 = mesh.GetTextureUV (triangle.u1);
				let u2 = mesh.GetTextureUV (triangle.u2);
				uvs.push (u0.x, u0.y, u1.x, u1.y, u2.x, u2.y);
			} else if (meshHasUVs) {
				uvs.push (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
			}

			if (triangle.HasTextureUV1s ()) {
				let u10 = mesh.GetTextureUV1 (triangle.u10);
				let u11 = mesh.GetTextureUV1 (triangle.u11);
				let u12 = mesh.GetTextureUV1 (triangle.u12);
				uvs1.push (u10.x, u10.y, u11.x, u11.y, u12.x, u12.y);
			} else if (meshHasUV1s) {
				uvs1.push (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
			}

			if (triangle.HasTextureUV2s ()) {
				let u20 = mesh.GetTextureUV2 (triangle.u20);
				let u21 = mesh.GetTextureUV2 (triangle.u21);
				let u22 = mesh.GetTextureUV2 (triangle.u22);
				uvs2.push (u20.x, u20.y, u21.x, u21.y, u22.x, u22.y);
			} else if (meshHasUV2s) {
				uvs2.push (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
			}

			if (triangle.HasTextureUV3s ()) {
				let u30 = mesh.GetTextureUV3 (triangle.u30);
				let u31 = mesh.GetTextureUV3 (triangle.u31);
				let u32 = mesh.GetTextureUV3 (triangle.u32);
				uvs3.push (u30.x, u30.y, u31.x, u31.y, u32.x, u32.y);
			} else if (meshHasUV3s) {
				uvs3.push (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
			}

			if (isSkinned) {
				let dstBase = processedTriangleCount * 12;
				let sv0 = triangle.v0 * 4;
				let sv1 = triangle.v1 * 4;
				let sv2 = triangle.v2 * 4;
				for (let k = 0; k < 4; k++) {
					skinIndices[dstBase + k] = srcSkinIndices[sv0 + k];
					skinIndices[dstBase + 4 + k] = srcSkinIndices[sv1 + k];
					skinIndices[dstBase + 8 + k] = srcSkinIndices[sv2 + k];
					skinWeights[dstBase + k] = srcSkinWeights[sv0 + k];
					skinWeights[dstBase + 4 + k] = srcSkinWeights[sv1 + k];
					skinWeights[dstBase + 8 + k] = srcSkinWeights[sv2 + k];
				}
			}

			if (hasMorphs) {
				let dstBase = processedTriangleCount * 9;
				let vp0 = triangle.v0 * 3;
				let vp1 = triangle.v1 * 3;
				let vp2 = triangle.v2 * 3;
				let np0 = triangle.n0 * 3;
				let np1 = triangle.n1 * 3;
				let np2 = triangle.n2 * 3;
				for (let tIdx = 0; tIdx < srcMorphTargets.length; tIdx++) {
					let tPos = srcMorphTargets[tIdx].positions;
					if (tPos !== null) {
						let outP = morphPosArrays[tIdx];
						outP[dstBase] = tPos[vp0];
						outP[dstBase + 1] = tPos[vp0 + 1];
						outP[dstBase + 2] = tPos[vp0 + 2];
						outP[dstBase + 3] = tPos[vp1];
						outP[dstBase + 4] = tPos[vp1 + 1];
						outP[dstBase + 5] = tPos[vp1 + 2];
						outP[dstBase + 6] = tPos[vp2];
						outP[dstBase + 7] = tPos[vp2 + 1];
						outP[dstBase + 8] = tPos[vp2 + 2];
					}
					if (hasMorphNormals && srcMorphTargets[tIdx].normals !== null) {
						let tNorm = srcMorphTargets[tIdx].normals;
						let outN = morphNormArrays[tIdx];
						if (np0 + 2 < tNorm.length) {
							outN[dstBase] = tNorm[np0];
							outN[dstBase + 1] = tNorm[np0 + 1];
							outN[dstBase + 2] = tNorm[np0 + 2];
						}
						if (np1 + 2 < tNorm.length) {
							outN[dstBase + 3] = tNorm[np1];
							outN[dstBase + 4] = tNorm[np1 + 1];
							outN[dstBase + 5] = tNorm[np1 + 2];
						}
						if (np2 + 2 < tNorm.length) {
							outN[dstBase + 6] = tNorm[np2];
							outN[dstBase + 7] = tNorm[np2 + 1];
							outN[dstBase + 8] = tNorm[np2 + 2];
						}
					}
				}
			}

			meshMaterialHandler.ProcessItem (processedTriangleCount, triangle.mat, triangle.variantMaterials);
			processedTriangleCount += 1;
		}
		meshMaterialHandler.Finalize (processedTriangleCount);

		// 蒙皮绑定矩阵依赖原始顶点坐标。普通网格的平移由 CPU 合并到模型视图矩阵。
		const center = isSkinned ? new THREE.Vector3 () : CenterDistantVertices (vertices);
		threeGeometry.setAttribute ('position', new THREE.Float32BufferAttribute (vertices, 3));
		if (vertexColors.length !== 0) {
			threeGeometry.setAttribute ('color', new THREE.Float32BufferAttribute (vertexColors, useColorAlpha ? 4 : 3));
		}
		threeGeometry.setAttribute ('normal', new THREE.Float32BufferAttribute (normals, 3));
		if (tangents.length !== 0) {
			threeGeometry.setAttribute ('tangent', new THREE.Float32BufferAttribute (tangents, 4));
		}
		if (uvs.length !== 0) {
			threeGeometry.setAttribute ('uv', new THREE.Float32BufferAttribute (uvs, 2));
		}
		if (uvs1.length !== 0) {
			threeGeometry.setAttribute ('uv1', new THREE.Float32BufferAttribute (uvs1, 2));
		}
		if (uvs2.length !== 0) {
			threeGeometry.setAttribute ('uv2', new THREE.Float32BufferAttribute (uvs2, 2));
		}
		if (uvs3.length !== 0) {
			threeGeometry.setAttribute ('uv3', new THREE.Float32BufferAttribute (uvs3, 2));
		}
		if (isSkinned) {
			threeGeometry.setAttribute ('skinIndex', new THREE.Uint16BufferAttribute (skinIndices, 4));
			threeGeometry.setAttribute ('skinWeight', new THREE.Float32BufferAttribute (skinWeights, 4));
		}
		if (hasMorphs) {
			threeGeometry.morphTargetsRelative = true;
			threeGeometry.morphAttributes.position = morphPosArrays.map ((arr) => new THREE.Float32BufferAttribute (arr, 3));
			if (hasMorphNormals) {
				threeGeometry.morphAttributes.normal = morphNormArrays.map ((arr) => new THREE.Float32BufferAttribute (arr, 3));
			}
		}
		threeGeometry.computeBoundingSphere ();

		// 零件显示状态不属于原始面材质。同色面可能被另一个零件复用，只修改当前绘制副本。
		// 已有透明度的面按其自身外观显示，不再乘一次整件透明度。
		if (mesh.displayOpacity !== undefined) {
			meshMaterialHandler.meshThreeMaterials = meshMaterialHandler.meshThreeMaterials.map (material => {
				if (material.transparent) return material;
				const copy = material.clone ();
				copy.opacity = mesh.displayOpacity;
				copy.transparent = true;
				copy.depthWrite = false;
				return copy;
			});
		}

		let threeMesh = isSkinned
			? new THREE.SkinnedMesh (threeGeometry, meshMaterialHandler.meshThreeMaterials)
			: new THREE.Mesh (threeGeometry, meshMaterialHandler.meshThreeMaterials);
		threeMesh.name = mesh.GetName ();
		threeMesh.position.copy (center);
		if (hasMorphs) {
			let initialWeights = mesh.GetMorphWeights ();
			threeMesh.morphTargetInfluences = new Array (srcMorphTargets.length).fill (0.0);
			if (Array.isArray (initialWeights)) {
				for (let k = 0; k < Math.min (srcMorphTargets.length, initialWeights.length); k++) {
					threeMesh.morphTargetInfluences[k] = initialWeights[k] || 0.0;
				}
			}
			threeMesh.frustumCulled = false;
		}
		if (isSkinned) {
			threeMesh.frustumCulled = false;
		}
		SetMeshMaterials (threeMesh, meshInstance, meshMaterialHandler, subsetHasTangents);
		if (mesh.implicitSurface) RenderImplicitSurface (threeMesh, mesh.implicitSurface);
		return threeMesh;
	}

	function SetMeshMaterials (threeMesh, meshInstance, meshMaterialHandler, subsetHasTangents)
	{
		let hasVariants = meshMaterialHandler.meshVariantMaterials.some ((v) => v !== null);
		threeMesh.userData = {
			originalMeshInstance : meshInstance,
			originalMaterials : meshMaterialHandler.meshOriginalMaterials,
			threeMaterials : null,
			defaultThreeMaterials : meshMaterialHandler.meshThreeMaterials.slice (),
			variantMaterialGroups : hasVariants ? meshMaterialHandler.meshVariantMaterials : null,
			geometryType : MaterialGeometryType.Face,
			hasTangents : subsetHasTangents
		};
	}

	function CreateThreeTriangleMeshes (meshInstance, materialHandler)
	{
		let mesh = meshInstance.mesh;
		let triangleCount = mesh.TriangleCount ();
		if (triangleCount === 0) {
			return [];
		}
		if (mesh.indexedFaces) {
			const {positions, normals, indices, ranges} = mesh.indexedFaces;
			const geometry = new THREE.BufferGeometry ();
			const materials = new ThreeMeshMaterialHandler (geometry, MaterialGeometryType.Face, materialHandler, false);
			// 保持与普通不透明面相同的材质顺序，只移动索引区间。
			const sorted = ranges.slice ().sort ((a, b) => a.mat - b.mat);
			const order = sorted.every ((range, i) => range === ranges[i]) ? indices : new Uint32Array (indices.length);
			let start = 0;
			for (const {first, last, mat} of sorted) {
				materials.ProcessItem (start, mat);
				if (order !== indices) order.set (indices.subarray (3*first, 3*(last+1)), 3*start);
				start += last - first + 1;
			}
			materials.Finalize (start);
			const vertices = positions.slice ();
			const center = CenterDistantVertices (vertices);
			geometry.setAttribute ('position', new THREE.BufferAttribute (vertices, 3));
			geometry.setAttribute ('normal', new THREE.BufferAttribute (normals, 3));
			geometry.setIndex (new THREE.BufferAttribute (order, 1));
			geometry.computeBoundingSphere ();
			const surface = new THREE.Mesh (geometry, materials.meshThreeMaterials);
			surface.name = mesh.GetName ();
			surface.position.copy (center);
			SetMeshMaterials (surface, meshInstance, materials, false);
			return [surface];
		}

		let opaqueIndices = [];
		let translucentByMat = new Map ();
		for (let i = 0; i < triangleCount; i++) {
			let matIndex = mesh.GetTriangle (i).mat;
			if (mesh.displayOpacity !== undefined || IsAlphaBlendedMaterial (matIndex)) {
				if (!translucentByMat.has (matIndex)) {
					translucentByMat.set (matIndex, []);
				}
				translucentByMat.get (matIndex).push (i);
			} else {
				opaqueIndices.push (i);
			}
		}

		opaqueIndices.sort ((a, b) => mesh.GetTriangle (a).mat - mesh.GetTriangle (b).mat);

		let resultMeshes = [];
		let opaqueMesh = BuildThreeTriangleMeshFromSubset (meshInstance, opaqueIndices, materialHandler);
		if (opaqueMesh !== null) {
			resultMeshes.push (opaqueMesh);
		}
		for (let subset of translucentByMat.values ()) {
			let transMesh = BuildThreeTriangleMeshFromSubset (meshInstance, subset, materialHandler);
			if (transMesh !== null) {
				resultMeshes.push (transMesh);
			}
		}
		return resultMeshes;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  把标注字形贴到文件指定的有向平面上，保留三维遮挡且不增加实体面数。
	//Params: [IN] meshInstance 标注所属的模型实例
	//        [IN] label 内容、字体、线色和局部坐标
	//Result: 随所属实例变换的双面文字对象
	function CreateThreeLabel (meshInstance, label)
	{
		const origin = new THREE.Vector3 ().fromArray (label.frame);
		const right = new THREE.Vector3 ().fromArray (label.frame, 3);
		const up = new THREE.Vector3 ().fromArray (label.frame, 6);
		const normal = new THREE.Vector3 ().crossVectors (right, up).normalize ();

		// 正交视图中以 128 像素高的字框测量，普通数字的字距分别约为
		// Times New Roman 72.5、Arial 74.8、Century Gothic 74 像素。
		const longFangSong = label.font === '汉仪长仿宋体';
		const gothic = /^Century Gothic$/i.test (label.font);
		const times = /^Times New Roman$/i.test (label.font);
		const natural = label.naturalWidth && !label.table;
		let em = longFangSong || /^(宋体|SimSun)$/i.test (label.font) ? 144 : (gothic && label.bold ? 128 : 134);
		if (times) {
			em = natural ? 145 : 144;
		} else if (natural && /^Arial$/i.test (label.font)) {
			em = 134.5;
		}
		const canvas = document.createElement ('canvas');
		const ctx = canvas.getContext ('2d');
		// Century Gothic 缺少汉字和韩文。只回退缺字，保留字母和数字的原有字距。
		const mixedScript = gothic && /[\p{Script=Han}\p{Script=Hangul}]/u.test (label.text);
		// 显示记录没有网页语言。让回退字体使用默认字形，避免界面语言替换汉字笔画。
		if (mixedScript) canvas.lang = 'und';
		// 常规基准面和基准轴名称按自然字距排版。尺寸、随视图旋转的注释和缺字回退另有自己的字度。
		const referenceName = (label.axisName || label.planeName) && natural && gothic && !label.bold && !mixedScript;
		// Symbol 的希腊字符映射到 Windows 符号编码区。直接用 Unicode Σ 会走网页回退字体。
		ctx.font = '134px Symbol, sans-serif';
		const sigma = label.font === 'Symbol' && label.text === 'Σ' &&
			ctx.measureText ('S').width === ctx.measureText ('\uf053').width;
		const text = sigma ? '\uf053' : label.text;
		const numeric = natural && gothic && !label.bold && /^[0-9.± ]+$/.test (text);
		if (referenceName || numeric) em = 133.8;
		if (sigma) em = 145;
		const fallback = mixedScript ? ', "Arial Unicode MS", sans-serif' : ', sans-serif';
		const font = (label.bold ? 'bold ' : '') + em + 'px ' + JSON.stringify (label.font) + fallback;
		// Times New Roman 的西里尔字母按单字步进。浏览器自动收紧 к、о 时笔画会相连。
		const kerning = times && natural ? 'none' : 'auto';
		ctx.font = font;
		ctx.fontKerning = kerning;
		const metrics = ctx.measureText (text);
		const width = 128 * right.length () / up.length ();
		const advance = width * em / 128;
		// 旧版文字遵循文档字宽。回退字体的中韩文字形和单个工程符号仍按实际字距排版。
		const symbol = (label.font === 'Symbol' || label.font === 'SWLink') && label.text.length === 1;
		const fitWidth = label.table || !(longFangSong || mixedScript || symbol || label.naturalWidth);
		const scale = fitWidth && metrics.width > 0 ? advance / metrics.width : 1;
		// 只拆分已测量的独立字形。其他文字仍由浏览器整行塑形，保留组合字符和字体回退。
		const advances = (numeric || (referenceName && /^[A-Za-z0-9 _]+$/.test (text)))
			? Array.from (label.text, ch => REFERENCE_NAME_ADVANCE[/[0-9]/.test (ch) ? '1' : ch]) : null;
		let tier = REFERENCE_CAP_HEIGHTS.length - 1;
		let inkRight = metrics.actualBoundingBoxRight;
		if (advances) {
			// 各档共用同一张文字平面。预留最宽一档的墨迹，换档时不移动锚点或裁掉末笔。
			const ends = REFERENCE_CAP_HEIGHTS.map (() => 0);
			for (let i = 0; i < advances.length; i++) {
				const edge = ctx.measureText (label.text[i]).actualBoundingBoxRight;
				for (let j = 0; j < ends.length; j++) {
					inkRight = Math.max (inkRight, ends[j] * 96 / REFERENCE_CAP_HEIGHTS[j] + edge);
					ends[j] += advances[i][j];
				}
			}
		}
		const extent = Math.max (width, inkRight * scale);
		// 汉字顶部和字母降部都可能超出字框。扩大纹理时同步移动平面，保留文档基线。
		const baseline = 128 * (1 - label.baseline);
		const above = Math.max (0, Math.ceil (metrics.actualBoundingBoxAscent - baseline));
		const baseWidth = Math.max (1, Math.min (2048, Math.ceil (extent)));
		const baseHeight = above + Math.max (128, Math.ceil (baseline + metrics.actualBoundingBoxDescent));
		// 保持排版和几何尺寸不变，只在投影尺寸跨档时重绘字形。限制单张文字纹理的开销。
		function drawText (scaleFactor)
		{
			canvas.width = baseWidth * scaleFactor;
			canvas.height = baseHeight * scaleFactor;
			// 小字号下 Canvas 的字形栅格化会将竖笔吸附到整像素。先在双倍分辨率绘制，
			// 再按覆盖率缩回原纹理，避免末笔在分区边界多出一列。
			const supersample = referenceName && scaleFactor === 1;
			const surface = supersample ? document.createElement ('canvas') : canvas;
			if (supersample) {
				surface.width = 2 * canvas.width;
				surface.height = 2 * canvas.height;
			}
			const brush = surface.getContext ('2d');
			brush.font = font;
			brush.fontKerning = kerning;
			brush.fillStyle = 'black';
			brush.fillRect (0, 0, surface.width, surface.height);
			brush.fillStyle = 'white';
			brush.scale (surface.width * scale / extent, surface.height / baseHeight);
			if (advances) {
				let offset = 0;
				for (let i = 0; i < advances.length; i++) {
					const x = offset * 96 / REFERENCE_CAP_HEIGHTS[tier];
					offset += advances[i][tier];
					const ch = label.text[i];
					if (ch === 's' || ch === 'x' || ch === 'i') {
						// 常规 Century Gothic 小写 s 的上下弧线。以大写字高的 1/254 为单位，
						// 原厂墨迹约高 199，浏览器约高 198，浏览器下沿低约 2/3。
						brush.save ();
						if (ch === 'i') {
							// i 的圆点已在正确位置，只校正与 x 等高的竖笔。裁切线位于两笔之间。
							const split = baseline + above - 128 * 0.61;
							brush.beginPath ();
							brush.rect (0, 0, extent, split);
							brush.clip ();
							brush.fillText (ch, x, baseline + above);
							brush.restore ();
							brush.save ();
							brush.beginPath ();
							brush.rect (0, split, extent, baseHeight - split);
							brush.clip ();
						}
						// x 与 i 的主笔画下沿在基线上，原厂 1024 像素字框内高 574 像素。
						brush.translate (x, baseline + above - (ch === 's' ? (2 / 3) * 96 / 254 : 0));
						brush.scale (1, ch === 's' ? 199 / 198 : 574 / 570);
						brush.fillText (ch, 0, 0);
						brush.restore ();
					} else {
						brush.fillText (ch, x, baseline + above);
					}
				}
			} else {
				brush.fillText (text, 0, baseline + above);
			}
			if (supersample) {
				ctx.drawImage (surface, 0, 0, canvas.width, canvas.height);
			}
		}
		drawText (1);
		const geometry = new THREE.PlaneGeometry (extent / width, baseHeight / 128);
		// 基准轴在 512 像素字框中的基线约为 401 像素，基准面名称保留文件中的基线。
		// 按文档的纸面缩放还原偏移，平移几何以保留亚像素精度。
		const baselineOffset = label.axisName && referenceName ? 0.375 * label.baseline / 0.22 : 0;
		geometry.translate (0.5 * extent / width, 1 + (above - baselineOffset) / 128 - baseHeight / 256, 0);
		const map = new THREE.CanvasTexture (canvas);
		const mesh = CreateThreeAnnotation (meshInstance, geometry, label.color, map);
		// 一次三线性过滤会把细笔画两侧的留白一起平均。缩小时分四个子像素采样，
		// 用各自的覆盖范围选择 mip 层，保留斜视下的各向异性过滤和字形总覆盖率。
		AddOnBeforeCompileHook (mesh.material[0], 'swz-label-coverage', (shader) => {
			shader.fragmentShader = shader.fragmentShader.replace ('#include <alphamap_fragment>', `
				vec2 dx = dFdx(vAlphaMapUv);
				vec2 dy = dFdy(vAlphaMapUv);
				vec2 size = vec2(textureSize(alphaMap, 0));
				vec2 span = vec2(length(dx * size), length(dy * size));
				float footprint = max(span.x, span.y);
				if (footprint > 2.0) {
					// 双线性采样本身向两侧各延伸一个纹素。范围不足时收拢采样点，
					// 避免越过像素边界把相邻笔画混入留白。
					vec2 offset = clamp(0.5 - 1.0 / max(span, vec2(1.0)), 0.0, 0.25);
					vec2 a = dx * offset.x + dy * offset.y;
					vec2 b = dx * offset.x - dy * offset.y;
					diffuseColor.a *= 0.25 * (
						textureGrad(alphaMap, vAlphaMapUv + a, dx * 0.5, dy * 0.5).g +
						textureGrad(alphaMap, vAlphaMapUv - a, dx * 0.5, dy * 0.5).g +
						textureGrad(alphaMap, vAlphaMapUv + b, dx * 0.5, dy * 0.5).g +
						textureGrad(alphaMap, vAlphaMapUv - b, dx * 0.5, dy * 0.5).g);
				} else {
					// 放大时，按屏幕像素在纹理中的跨度还原覆盖率，保持半覆盖轮廓的位置。
					float coverage = textureGrad(alphaMap, vAlphaMapUv, dx * 0.5, dy * 0.5).g;
					diffuseColor.a *= clamp((coverage - 0.5) / clamp(footprint, 1e-5, 1.0) + 0.5, 0.0, 1.0);
				}
			`);
		});
		if (label.pivot?.length) {
			// 将局部原点移到尺寸锚点，反向观察时只翻转文字横轴，保留与引线的间距。
			mesh.position.fromArray (label.pivot);
			geometry.scale (right.length (), up.length (), 1);
			mesh.quaternion.setFromRotationMatrix (new THREE.Matrix4 ().makeBasis (right.normalize (), up.normalize (), normal));
			const offset = origin.sub (mesh.position).applyQuaternion (mesh.quaternion.clone ().invert ());
			geometry.translate (offset.x, offset.y, offset.z);
			mesh.userData.dimension = true;
		} else {
			const frame = new THREE.Matrix4 ().makeBasis (right, up, normal);
			if (referenceName) {
				mesh.position.copy (origin);
			} else {
				frame.setPosition (origin);
			}
			geometry.applyMatrix4 (frame);
			if (label.viewAxes?.length) {
				// 屏幕注释只需将保存视向转到当前相机。以模型 Y 轴为上方，保留绕视向的排版转角。
				const x = new THREE.Vector3 ().fromArray (label.viewAxes);
				const y = new THREE.Vector3 ().fromArray (label.viewAxes, 3);
				const z = new THREE.Vector3 ().crossVectors (x, y).normalize ();
				// 俯视或仰视时 Y 轴没有屏幕投影，沿用保存的横轴。
				if (Math.hypot (z.x, z.z) > 1e-6) {
					x.set (z.z, 0, -z.x).normalize ();
					y.crossVectors (z, x);
				}
				const basis = new THREE.Matrix4 ().makeBasis (x, y, z);
				mesh.userData.noteView = new THREE.Quaternion ().setFromRotationMatrix (basis).invert ();
			}
		}
		if (label.viewNormal?.length) {
			mesh.userData.planeNormal = new THREE.Vector3 ().fromArray (label.viewNormal);
		}
		if (label.pivotNormal?.length) {
			mesh.userData.pivotNormal = new THREE.Vector3 ().fromArray (label.pivotNormal);
		}
		mesh.onBeforeRender = function (renderer, scene, camera, geometry, material) {
			if (this.userData.planeNormal || this.userData.pivotNormal) {
				UpdateAnnotationProjection.call (this, renderer, scene, camera, geometry, material);
				if (geometry.drawRange.count === 0) return;
			}
			const viewport = renderer.getCurrentViewport (new THREE.Vector4 ());
			if (referenceName) {
				// 正交投影下，基准面和基准轴名称的排版宽高按短边扣除两端各一个像素换算。
				// 只围绕文字起点缩放，不移动标注锚点。
				const span = Math.min (viewport.z, viewport.w);
				const factor = camera.isOrthographicCamera && span > 2 ? span / (span - 2) : 1;
				if (this.scale.x !== factor) {
					this.scale.setScalar (factor);
					this.updateMatrixWorld ();
				}
			}
			// 文字平面前三个顶点分别为左上、右上和左下。两条边独立投影，兼顾斜视和旋转。
			const corner = i => new THREE.Vector3 ().fromBufferAttribute (geometry.attributes.position, i).applyMatrix4 (this.matrixWorld);
			const origin = corner (0);
			const lower = corner (2);
			const worldHeight = origin.distanceTo (lower);
			origin.project (camera);
			lower.project (camera);
			const end = corner (1).project (camera);
			if (referenceName && camera.isOrthographicCamera) {
				// 正交视口上沿为基线保留 6 个像素。整行移出后，不单独留下下划线和降部。
				const margin = 1 + 12 / viewport.w;
				const depth = (above + baseline - baselineOffset) / baseHeight;
				const outside = (top, bottom) => top.y > margin && top.y + (bottom.y - top.y) * depth > margin;
				const clipped = outside (origin, lower) && outside (end, corner (3).project (camera));
				geometry.setDrawRange (0, clipped ? 0 : Infinity);
				if (clipped) return;
			}
			const pixels = point => Math.hypot ((point.x - origin.x) * viewport.z, (point.y - origin.y) * viewport.w) / 2;
			const ratio = Math.max (pixels (end) / baseWidth, pixels (lower) / baseHeight);
			const limit = Math.min (8, Math.floor (Math.min (4096, renderer.capabilities.maxTextureSize) / Math.max (baseWidth, baseHeight)));
			let factor = 1;
			while (factor < limit && ratio > factor * 1.25) factor = Math.min (limit, factor * 2);
			let nextTier = REFERENCE_CAP_HEIGHTS.length - 1;
			if (advances && camera.isOrthographicCamera) {
				// 字距按投影前的字高选档。绕文字横轴转动时，纵向缩短不改变横向步进。
				const pixelsPerUnit = camera.projectionMatrix.elements[5] * viewport.w / 2;
				const cap = worldHeight * pixelsPerUnit * 96 / baseHeight;
				if (cap >= 10.5) nextTier = REFERENCE_CAP_LIMITS.findIndex (limit => cap < limit);
			}
			if (canvas.width !== baseWidth * factor || tier !== nextTier) {
				tier = nextTier;
				map.dispose ();
				drawText (factor);
				map.needsUpdate = true;
			}
		};
		if (label.table) {
			mesh.material[0].depthTest = false;
			mesh.renderOrder = 3;
		}
		return mesh;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  让文字和实心箭头跟随所属零件显示，使用原标注色，不受实体光照影响。
	//Params: [IN] meshInstance 所属模型实例
	//        [IN] geometry 已定位的文字平面或箭头三角形
	//        [IN] rgb 显示列表的 COLORREF，未指定时使用浅灰色
	//        [IN] map 字形贴图，实心箭头为空
	//Result: 不参与实体测量及边线提取的显示对象
	function CreateThreeAnnotation (meshInstance, geometry, rgb, map)
	{
		const color = rgb > 0xffffff ? 0xc0c0c0 : ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >> 16);
		// 仅用灰度覆盖率作为透明度，防止斜视缩小时透明底色污染文字颜色。
		if (map) map.anisotropy = 8;
		const material = new THREE.MeshBasicMaterial ({alphaMap : map, color, side : THREE.DoubleSide, transparent : !!map, depthWrite : !map});
		material.forceSinglePass = true;
		geometry.addGroup (0, geometry.index?.count ?? geometry.attributes.position.count, 0);
		const mesh = new THREE.Mesh (geometry, [material]);
		mesh.userData = {
			originalMeshInstance : meshInstance, originalMaterials : [], threeMaterials : null,
			defaultThreeMaterials : [material], annotation : true
		};
		return mesh;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  将装饰焊缝的短节合批绘制，沿三维路径遮挡，不增加实体面数。
	//Params: [IN] meshInstance 路径所属的零件或装配实例
	//        [IN] lines 保留焊脚半径和有序采样点的折线
	//Result: 共享单位圆柱的装饰标注
	function CreateThreeWelds (meshInstance, lines)
	{
		const capacity = lines.reduce ((n, line) => n + Math.floor ((line.vertices.length - 1) / 2), 0);
		const material = new THREE.MeshBasicMaterial ({color : 0x000000});
		// 查看器统一遍历材质数组。端盖与侧壁共用一个组，也要避免默认的端盖组引用不存在的材质。
		const geometry = new THREE.CylinderGeometry (1, 1, 1, 16);
		geometry.clearGroups ();
		geometry.addGroup (0, geometry.index.count, 0);
		const mesh = new THREE.InstancedMesh (geometry, [material], capacity);
		const axis = new THREE.Vector3 (0, 1, 0);
		const matrix = new THREE.Matrix4 ();
		let count = 0;
		for (const line of lines) {
			// 第一对点之间是空隙，之后交替绘制短节。每段长度由实际采样间距决定。
			const r = line.weldRadius;
			for (let i = 1; i + 1 < line.vertices.length; i += 2) {
				const a = meshInstance.mesh.GetVertex (line.vertices[i]);
				const b = meshInstance.mesh.GetVertex (line.vertices[i + 1]);
				const direction = new THREE.Vector3 ().subVectors (b, a);
				const length = direction.length ();
				if (length === 0) continue;
				const rotation = new THREE.Quaternion ().setFromUnitVectors (axis, direction.normalize ());
				const center = new THREE.Vector3 ().addVectors (a, b).multiplyScalar (0.5);
				mesh.setMatrixAt (count++, matrix.compose (center, rotation, new THREE.Vector3 (r, length, r)));
			}
		}
		mesh.count = count;
		mesh.userData = {
			originalMeshInstance : meshInstance, originalMaterials : [], threeMaterials : null,
			defaultThreeMaterials : [material], annotation : true
		};
		return mesh;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  显示固定于视口的嵌入图片，切换模型视角时保留其屏幕位置和比例。
	//Params: [IN] meshInstance 图片所属零件实例
	//        [IN] image 内嵌纹理和以视口短边为单位的矩形
	//        [IN] materialHandler 统一跟踪纹理解码和资源释放的材质处理器
	//Result: 图片加载完成后可见的屏幕标注
	function CreateScreenImage (meshInstance, image, materialHandler)
	{
		const [left, top, right, bottom] = image.rect;
		const geometry = new THREE.PlaneGeometry (2 * (right - left), 2 * (top - bottom));
		geometry.translate (left + right, top + bottom, 0);
		const mesh = CreateThreeAnnotation (meshInstance, geometry, 0xffffff, null);
		const material = mesh.material[0];
		material.depthWrite = material.depthTest = false;
		material.transparent = true;
		material.visible = false;
		mesh.frustumCulled = false;
		mesh.renderOrder = 4;
		mesh.raycast = () => {};
		// 屏幕矩形已在裁剪空间，不能再乘零件或相机的变换矩阵。
		const scale = new THREE.Vector2 ();
		const viewport = new THREE.Vector4 ();
		mesh.onBeforeRender = renderer => {
			renderer.getCurrentViewport (viewport);
			const size = Math.min (viewport.z, viewport.w);
			scale.set (size / viewport.z, size / viewport.w);
		};
		material.onBeforeCompile = shader => {
			shader.uniforms.screenScale = { value : scale };
			shader.vertexShader = 'uniform vec2 screenScale;\n' + shader.vertexShader.replace (
				'#include <project_vertex>', 'vec4 mvPosition = vec4(position.xy * screenScale, 0., 1.); gl_Position = mvPosition;'
			);
			// OLE 对象在白色底板上合成，透明像素不能穿透到模型。黑色边框宽一个屏幕像素。
			shader.fragmentShader = shader.fragmentShader.replace ('#include <map_fragment>', `
				#include <map_fragment>
				vec2 border = min(vMapUv, 1.0 - vMapUv);
				vec3 paper = mix(vec3(1.0), diffuseColor.rgb, diffuseColor.a);
				diffuseColor = vec4(any(lessThan(border, fwidth(vMapUv))) ? vec3(0.0) : paper, 1.0);
			`);
		};
		materialHandler.LoadFaceTexture (material, image.map, texture => {
			material.map = texture;
			material.visible = true;
		});
		return mesh;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  将质心符号锚定在文档坐标上，旋转或缩放时保持屏幕方向和图标大小。
	//Params: [IN] meshInstance 所属网格实例
	//        [IN] marker 质心顶点下标和象限颜色
	//Result: 始终显示在实体前方的点标注
	function CreateThreeMarker (meshInstance, marker)
	{
		const canvas = document.createElement ('canvas');
		canvas.width = canvas.height = 21;
		const ctx = canvas.getContext ('2d');
		ctx.translate (10.5, 10.5);
		ctx.fillRect (-10.5, -0.5, 21, 1);
		ctx.fillRect (-0.5, -10.5, 1, 21);
		ctx.beginPath ();
		ctx.arc (0, 0, 7, 0, 2 * Math.PI);
		ctx.fillStyle = marker.color;
		ctx.fill ();
		ctx.stroke ();
		// 象限交界保留一像素的彩色十字，黑色扇区不能覆盖中心。
		ctx.save ();
		ctx.clip ();
		ctx.fillStyle = 'black';
		ctx.fillRect (-7.5, -7.5, 7, 7);
		ctx.fillRect (0.5, 0.5, 7, 7);
		ctx.restore ();
		// 带链接的彩色质心在左下方显示黄色链环。
		if (marker.color !== '#ffffff') {
			ctx.translate (-6, 6);
			ctx.rotate (-Math.PI / 4);
			for (const color of ['black', 'yellow']) {
				ctx.strokeStyle = color;
				ctx.lineWidth = color === 'black' ? 3 : 1;
				for (const x of [-2, 2]) {
					ctx.beginPath ();
					ctx.ellipse (x, 0, 2.8, 1.6, 0, 0, 2 * Math.PI);
					ctx.stroke ();
				}
			}
		}
		const geometry = new THREE.BufferGeometry ().setFromPoints ([meshInstance.mesh.GetVertex (marker.vertex)]);
		// 图标只有一个像素宽的刻线，线性采样会将其与两侧的透明像素混合。
		const map = new THREE.CanvasTexture (canvas);
		map.minFilter = map.magFilter = THREE.NearestFilter;
		map.generateMipmaps = false;
		const material = new THREE.PointsMaterial ({
			map, size : canvas.width, sizeAttenuation : false,
			transparent : true, depthTest : false, depthWrite : false
		});
		const points = new THREE.Points (geometry, material);
		points.renderOrder = 4;
		points.userData = {
			originalMeshInstance : meshInstance, originalMaterials : [], threeMaterials : null,
			defaultThreeMaterials : [material], annotation : true
		};
		return points;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  按正交视向隐藏侧向尺寸标注，保留独立箭头退化为线的投影。
	//Params: [IN] renderer 当前渲染器
	//        [IN] scene 当前场景
	//        [IN] camera 当前视角的相机
	//        [IN/OUT] geometry 尺寸文字、线段或箭头几何
	//        [IN/OUT] material 当前图元的绘制材质
	//Note:  相机或装配实例旋转后重新计算相机空间法线，恢复正视时须重置绘制范围。
	function UpdateAnnotationProjection (renderer, scene, camera, geometry, material)
	{
		// 带锚点的文字有独立的排版旋转和背面翻转，文档视图法向只随外层模型变换。
		const model = this.userData.dimension ? this.parent : this;
		const modelView = new THREE.Matrix4 ().multiplyMatrices (camera.matrixWorldInverse, model.matrixWorld);
		const matrix = new THREE.Matrix3 ().getNormalMatrix (modelView);
		const {planeNormal, pivotNormal} = this.userData;
		// 正交转到距锚点平面约 2.38° 以内时，eDrawings 隐去压成细线的数字，仍保留引线和箭头。
		const edgeOn = camera.isOrthographicCamera && (
			(planeNormal && Math.abs (planeNormal.clone ().applyNormalMatrix (matrix).z) < 1e-6) ||
			(pivotNormal !== undefined && Math.abs (pivotNormal.clone ().applyNormalMatrix (matrix).z) < 0.0415)
		);
		if (this.userData.independentArrow) {
			// 正交侧视时三角形投影面积为零，绘制三条边才能保留完整线段。
			material.wireframe = edgeOn;
		} else {
			geometry.setDrawRange (0, edgeOn ? 0 : Infinity);
		}
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  从明细表的两组正交网格线恢复半透明底板，保持表格与模型的遮挡顺序。
	//Params: [IN] meshInstance 表格所属的模型实例
	//        [IN/OUT] lines 同一明细表的全部网格线
	//Result: 位于表格文字和网格线下方的底板，缺少两个方向的边界时为空
	function CreateTableBackground (meshInstance, lines)
	{
		const points = lines.geometry.attributes.position;
		const start = new THREE.Vector3 ();
		const delta = new THREE.Vector3 ();
		let y = null;
		let x = null;
		for (let i = 0; i < points.count; i += 2) {
			start.fromBufferAttribute (points, i);
			delta.fromBufferAttribute (points, i + 1).sub (start).normalize ();
			if (!delta.lengthSq ()) continue;
			if (!y) y = delta.clone ();
			else if (Math.abs (delta.dot (y)) < 1e-6) {
				x = delta.clone ();
				break;
			}
		}
		if (!x) return null;
		const basis = new THREE.Matrix4 ().makeBasis (x, y, new THREE.Vector3 ().crossVectors (x, y));
		const inverse = basis.clone ().invert ();
		const bounds = new THREE.Box3 ();
		for (let i = 0; i < points.count; i++) {
			bounds.expandByPoint (start.fromBufferAttribute (points, i).applyMatrix4 (inverse));
		}
		const size = bounds.getSize (new THREE.Vector3 ());
		const center = bounds.getCenter (new THREE.Vector3 ()).applyMatrix4 (basis).add (lines.position);
		const geometry = new THREE.PlaneGeometry (size.x, size.y);
		geometry.applyMatrix4 (basis.setPosition (center));
		const background = CreateThreeAnnotation (meshInstance, geometry, 0xffffff, null);
		Object.assign (background.material[0], {transparent : true, opacity : 0.5, depthTest : false, depthWrite : false});
		background.renderOrder = 1;
		// 表格按底板、格线和文字的顺序覆盖模型，不改动其他草图共享的线材质。
		lines.material = lines.material.map (material => Object.assign (material.clone (), {
			transparent : true, depthTest : false, depthWrite : false
		}));
		lines.userData.defaultThreeMaterials = lines.material.slice ();
		lines.renderOrder = 2;
		return background;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  按 SolidWorks 中心线或基准轴的长划长度，在间隔内保留一段或两段短划。
	//Params: [IN] source 原有线色和透明度
	//        [IN] dashSize 每个周期中长划的长度，单位为毫米
	//        [IN] phantom 双点划线使用 6.35 mm 间隔，单点划线使用 3.81 mm 间隔
	//Result: 按毫米制线长着色的独立材质，不改变共用原材质的实线
	function CreateChainMaterial (source, dashSize, phantom)
	{
		// 长划后的间隔与短划各为 1.27 mm，PHANTOM 比 CHAIN 多一个短划和间隔。
		// 按沿线距离裁掉空隙，不随模型长度增加线段数量。
		const material = new THREE.LineDashedMaterial ({
			color : source.color, opacity : source.opacity, transparent : source.transparent,
			dashSize, gapSize : phantom ? 6.35 : 3.81
		});
		// 正交视图按短边首末像素中心之间的间隔排布点划。长构造线从视口外
		// 起划，少计这一像素的比例差会在可见区累积成整段错位。
		const viewport = new THREE.Vector4 ();
		material.onBeforeRender = (renderer, scene, camera) => {
			renderer.getCurrentViewport (viewport);
			const span = Math.min (viewport.z, viewport.w);
			material.scale = camera.isOrthographicCamera && span > 1 ? (span - 1) / span : 1;
		};
		material.onBeforeCompile = shader => {
			shader.fragmentShader = shader.fragmentShader.replace (
				'mod( vLineDistance, totalSize ) > dashSize',
				'mod( vLineDistance, totalSize ) > dashSize && abs(mod(vLineDistance, totalSize) - dashSize - 1.905) > 0.635' +
				' && (totalSize - dashSize < 5.0 || abs(mod(vLineDistance, totalSize) - dashSize - 4.445) > 0.635)'
			);
		};
		return material;
	}

	// 线条和填充三角形使用相同的尺寸局部坐标，翻面时保持符号和文字的相对位置。
	function SetDimensionPivot (object, dimensionPivot, center, planeNormal)
	{
		const x = new THREE.Vector3 ().fromArray (dimensionPivot, 3);
		const z = new THREE.Vector3 ().fromArray (dimensionPivot, 6);
		const y = new THREE.Vector3 ().crossVectors (z, x);
		object.position.fromArray (dimensionPivot);
		const frame = new THREE.Matrix4 ().makeBasis (x, y, z);
		object.quaternion.setFromRotationMatrix (frame);
		// 远处小符号的顶点已减去中心，转到锚点坐标系时只扣除两者的差值。
		frame.setPosition (object.position.clone ().sub (center));
		object.geometry.applyMatrix4 (frame.invert ());
		object.userData.dimension = true;
		// 无标注平面的旧版引线在侧向投影仍可见。
		if (planeNormal) object.userData.pivotNormal = z;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  展开同一显示方向的线段端点，保留各端点的颜色及透明度。
	//Params: [IN] meshInstance 模型实例
	//        [IN] materialHandler 材质缓存
	//        [IN/OUT] lineIndices 本组非空的折线下标，按材质排序
	//Result: 线段对象
	function CreateThreeLineMesh (meshInstance, materialHandler, lineIndices)
	{
		let mesh = meshInstance.mesh;
		const {planeNormal, chainDash, phantom, pixelWidth, dimensionPivot} = mesh.GetLine (lineIndices[0]);
		const chainEnds = [];
		lineIndices.sort ((a, b) => {
			let aLine = mesh.GetLine (a);
			let bLine = mesh.GetLine (b);
			return aLine.mat - bLine.mat;
		});

		let threeGeometry = new THREE.BufferGeometry ();
		let meshMaterialHandler = new ThreeMeshMaterialHandler (threeGeometry, MaterialGeometryType.Line, materialHandler);

		let vertices = [];
		let colors = [];
		let hasAnyVertexColors = false;
		for (let i of lineIndices) {
			if (mesh.GetLine (i).HasVertexColors ()) {
				hasAnyVertexColors = true;
				break;
			}
		}

		let segmentCount = 0;
		for (let i = 0; i < lineIndices.length; i++) {
			let line = mesh.GetLine (lineIndices[i]);
			let lineVertices = line.GetVertices ();
			let lineColors = line.HasVertexColors () ? line.GetVertexColors () : null;
			for (let j = 0; j < lineVertices.length; j++) {
				let vertex = mesh.GetVertex (lineVertices[j]);
				let pushColor = () => {
					if (!hasAnyVertexColors) return;
					if (lineColors !== null) {
						let vc = ConvertColorToThreeColor (mesh.GetVertexColor (lineColors[j]));
						colors.push (vc.r, vc.g, vc.b);
						if (mesh.HasVertexColorAlpha ()) colors.push (mesh.GetVertexColorAlpha (lineColors[j]));
					} else {
						colors.push (1.0, 1.0, 1.0);
						if (mesh.HasVertexColorAlpha ()) colors.push (1.0);
					}
				};
				vertices.push (vertex.x, vertex.y, vertex.z);
				pushColor ();
				if (j > 0 && j < lineVertices.length - 1) {
					vertices.push (vertex.x, vertex.y, vertex.z);
					pushColor ();
				}
			}
			if (chainDash) chainEnds.push (vertices.length / 3);
			meshMaterialHandler.ProcessItem (segmentCount, line.mat, line.variantMaterials);
			segmentCount += line.SegmentCount ();
		}
		meshMaterialHandler.Finalize (segmentCount);

		const center = CenterDistantVertices (vertices);
		threeGeometry.setAttribute ('position', new THREE.Float32BufferAttribute (vertices, 3));
		if (colors.length > 0) {
			threeGeometry.setAttribute ('color', new THREE.Float32BufferAttribute (colors, mesh.HasVertexColorAlpha () ? 4 : 3));
		}

		let hasVariants = meshMaterialHandler.meshVariantMaterials.some ((v) => v !== null);
		if (chainDash) {
			threeGeometry.setAttribute ('lineDistance', new THREE.Float32BufferAttribute (vertices.length / 3, 1));
		}
		const materials = meshMaterialHandler.meshThreeMaterials;
		let threeLine = new THREE.LineSegments (threeGeometry, chainDash ? materials.map (source => CreateChainMaterial (source, chainDash, phantom)) : materials);
		threeLine.position.copy (center);
		threeLine.userData = {
			chainEnds : chainDash ? chainEnds : null,
			originalMeshInstance : meshInstance,
			originalMaterials : meshMaterialHandler.meshOriginalMaterials,
			threeMaterials : null,
			defaultThreeMaterials : threeLine.material.slice (),
			variantMaterialGroups : hasVariants ? meshMaterialHandler.meshVariantMaterials : null,
			geometryType : MaterialGeometryType.Line,
			hasTangents : false
		};
		if (dimensionPivot) SetDimensionPivot (threeLine, dimensionPivot, center, planeNormal);
		if (planeNormal || dimensionPivot) {
			if (planeNormal) threeLine.userData.planeNormal = new THREE.Vector3 ().fromArray (planeNormal);
			threeLine.onBeforeRender = UpdateAnnotationProjection;
		}
		if (pixelWidth > 1) {
			// WebGL 不能保证支持大于 1 的线宽。保留中心线用于拾取、测量和隐藏线，
			// 同色同宽线段用屏幕空间的实例化笔画绘制，不计入模型三角面。
			const source = materials[0];
			const hidden = source.clone ();
			hidden.visible = false;
			threeLine.material = [hidden];
			threeLine.userData.defaultThreeMaterials = threeLine.material.slice ();
			const stroke = new LineMaterial ({color : source.color, linewidth : pixelWidth});
			// 正交粗线按首末像素间距投影，横向以左边界为原点，纵向以视口中心为原点。
			// 先定位中心线再展开笔画，保持线宽、深度以及拾取几何不变。
			AddOnBeforeCompileHook (stroke, 'swz-sketch-stroke', shader => {
				const end = 'vec4 clipEnd = projectionMatrix * end;';
				shader.vertexShader = shader.vertexShader.replace (end, end + `
					if (!perspective) {
						clipStart.xy -= (clipStart.xy + vec2(clipStart.w, 0.0)) / resolution;
						clipEnd.xy -= (clipEnd.xy + vec2(clipEnd.w, 0.0)) / resolution;
					}
				`);
			});
			const geometry = new LineSegmentsGeometry ().setPositions (threeGeometry.attributes.position.array);
			geometry.addGroup (0, geometry.index.count, 0);
			const strip = new THREE.Mesh (geometry, [stroke]);
			strip.userData = {
				originalMeshInstance : meshInstance, originalMaterials : [], threeMaterials : null,
				defaultThreeMaterials : [stroke], annotation : true
			};
			strip.raycast = () => {};
			const viewport = new THREE.Vector4 ();
			strip.onBeforeRender = function (renderer, scene, camera, geometry, material) {
				renderer.getCurrentViewport (viewport);
				stroke.resolution.set (viewport.z, viewport.w);
				stroke.color.copy (threeLine.material[0].color);
				if (planeNormal) UpdateAnnotationProjection.call (this, renderer, scene, camera, geometry, material);
			};
			if (planeNormal) strip.userData.planeNormal = threeLine.userData.planeNormal;
			threeLine.add (strip);
		}
		return threeLine;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  为每个点集创建带颜色和透明度的点云对象。
	//Params: [IN] meshInstance 模型实例
	//        [IN] materialHandler 材质缓存
	//Result: 点云对象数组
	function CreateThreePointMeshes (meshInstance, materialHandler)
	{
		let mesh = meshInstance.mesh;
		let psCount = mesh.PointSetCount ();
		if (psCount === 0) {
			return [];
		}

		let results = [];
		for (let i = 0; i < psCount; i++) {
			let ps = mesh.GetPointSet (i);
			if (!ps || ps.vertices.length === 0) {
				continue;
			}
			let threeGeometry = new THREE.BufferGeometry ();
			let vertices = [];
			let colors = [];
			let hasColors = (ps.colors !== null && ps.colors.length === ps.vertices.length);
			for (let j = 0; j < ps.vertices.length; j++) {
				let v = mesh.GetVertex (ps.vertices[j]);
				vertices.push (v.x, v.y, v.z);
				if (hasColors) {
					let c = ConvertColorToThreeColor (mesh.GetVertexColor (ps.colors[j]));
					colors.push (c.r, c.g, c.b);
					if (mesh.HasVertexColorAlpha ()) colors.push (mesh.GetVertexColorAlpha (ps.colors[j]));
				}
			}
			const center = CenterDistantVertices (vertices);
			threeGeometry.setAttribute ('position', new THREE.Float32BufferAttribute (vertices, 3));
			if (colors.length > 0) {
				threeGeometry.setAttribute ('color', new THREE.Float32BufferAttribute (colors, mesh.HasVertexColorAlpha () ? 4 : 3));
			}
			threeGeometry.computeBoundingSphere ();

			let threeMat = materialHandler.GetThreeMaterial (ps.mat, MaterialGeometryType.Point, false);
			let threePoints = new THREE.Points (threeGeometry, threeMat);
			threePoints.position.copy (center);
			threePoints.name = mesh.GetName ();
			threePoints.userData = {
				originalMeshInstance : meshInstance,
				originalMaterials : [ps.mat],
				threeMaterials : null,
				defaultThreeMaterials : [threeMat],
				variantMaterialGroups : ps.variantMaterials ? [ps.variantMaterials] : null,
				geometryType : MaterialGeometryType.Point,
				hasTangents : false
			};
			results.push (threePoints);
		}
		return results;
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  转换实例并登记蒙皮、形变及变体绑定。
	//Params: [IN/OUT] threeRootNode 场景根
	//        [IN/OUT] threeObject 原始节点
	//        [IN] meshInstance 网格实例
	//        [IN] materialHandler 材质缓存
	//        [OUT] pendingSkinnedMeshes 待绑定蒙皮
	//        [OUT] nodeIdToMorphMeshes 形变对象映射
	//        [OUT] variantTargets 变体对象列表
	function ConvertMesh (threeRootNode, threeObject, meshInstance, materialHandler, pendingSkinnedMeshes, nodeIdToMorphMeshes, variantTargets)
	{
		if (IsEmptyMesh (meshInstance.mesh)) {
			return;
		}

		let nodeId = meshInstance.node.GetId ();
		let skin = meshInstance.node.GetSkin ();
		let triangleMeshes = CreateThreeTriangleMeshes (meshInstance, materialHandler);
		for (let triangleMesh of triangleMeshes) {
			// 等深曲面需要遵循源文件的图层顺序，不能交由材质创建顺序决定。
			triangleMesh.renderOrder = meshInstance.mesh.renderOrder;
			if (triangleMesh.isSkinnedMesh && skin !== null) {
				// Per glTF 2.0 section 3.7.3.1, 蒙皮网格忽略自身节点变换，挂至模型根节点避免节点零缩放导致 bindMatrixInverse 奇异
				// 独立的父组只继承可见性，不继承变换，也不覆盖用户对网格的显隐选择。
				const visibilityGroup = new THREE.Group ();
				visibilityGroup.__swzVisibilityNode = threeObject;
				Object.defineProperty (visibilityGroup, 'visible', { get : () => IsObjectVisible (threeObject) });
				visibilityGroup.add (triangleMesh);
				threeRootNode.add (visibilityGroup);
				pendingSkinnedMeshes.push ({
					nodeId : nodeId,
					skinnedMesh : triangleMesh,
					skin : skin
				});
			} else {
				threeObject.add (triangleMesh);
			}
			if (Array.isArray (triangleMesh.morphTargetInfluences) && triangleMesh.morphTargetInfluences.length > 0) {
				if (!nodeIdToMorphMeshes.has (nodeId)) {
					nodeIdToMorphMeshes.set (nodeId, []);
				}
				nodeIdToMorphMeshes.get (nodeId).push (triangleMesh);
			}
			if (triangleMesh.userData.variantMaterialGroups !== null) {
				variantTargets.push (triangleMesh);
			}
		}

		// 普通草图始终合批，标注按平面法向分组，以便转动相机时独立显隐。
		const welds = [];
		const lineGroups = new Map ();
		for (let i = 0; i < meshInstance.mesh.LineCount (); i++) {
			const line = meshInstance.mesh.GetLine (i);
			if (line.weldRadius > 0) {
				welds.push (line);
				continue;
			}
			let key = line.table ? 'table' + line.table : (line.phantom ? 'phantom' : line.chainDash) + '/' + (line.planeNormal?.join (',') ?? '');
			if (line.dimensionPivot) key += '/pivot/' + line.dimensionPivot.join (',');
			if (line.pixelWidth > 1) key += '/' + line.pixelWidth + '/' + line.mat;
			if (!lineGroups.has (key)) {
				lineGroups.set (key, []);
			}
			lineGroups.get (key).push (i);
		}
		if (welds.length > 0) {
			threeObject.add (CreateThreeWelds (meshInstance, welds));
		}
		for (const indices of lineGroups.values ()) {
			const lineMesh = CreateThreeLineMesh (meshInstance, materialHandler, indices);
			if (meshInstance.mesh.GetLine (indices[0]).table) {
				const background = CreateTableBackground (meshInstance, lineMesh);
				if (background) threeObject.add (background);
			}
			threeObject.add (lineMesh);
			if (lineMesh.userData.variantMaterialGroups !== null) {
				variantTargets.push (lineMesh);
			}
		}

		for (const marker of meshInstance.mesh.markers) {
			threeObject.add (CreateThreeMarker (meshInstance, marker));
		}
		for (const arrow of meshInstance.mesh.arrows) {
			const vertices = arrow.vertices.map (index => meshInstance.mesh.GetVertex (index));
			const geometry = new THREE.BufferGeometry ().setFromPoints (vertices);
			const mesh = CreateThreeAnnotation (meshInstance, geometry, arrow.color, null);
			mesh.userData.independentArrow = !arrow.planeNormal;
			mesh.userData.planeNormal = arrow.planeNormal ? new THREE.Vector3 ().fromArray (arrow.planeNormal) :
				THREE.Triangle.getNormal (vertices[0], vertices[1], vertices[2], new THREE.Vector3 ());
			if (arrow.dimensionPivot) SetDimensionPivot (mesh, arrow.dimensionPivot, new THREE.Vector3 (), arrow.planeNormal);
			mesh.onBeforeRender = UpdateAnnotationProjection;
			threeObject.add (mesh);
		}
		for (const image of meshInstance.mesh.screenImages) {
			threeObject.add (CreateScreenImage (meshInstance, image, materialHandler));
		}
		for (const label of meshInstance.mesh.labels) {
			threeObject.add (CreateThreeLabel (meshInstance, label));
		}

		let pointMeshes = CreateThreePointMeshes (meshInstance, materialHandler);
		for (let pm of pointMeshes) {
			threeObject.add (pm);
			if (pm.userData.variantMaterialGroups !== null) {
				variantTargets.push (pm);
			}
		}
	}

	function BindSkinnedMeshes (threeRootNode, nodeTree, pendingSkinnedMeshes)
	{
		if (pendingSkinnedMeshes.length === 0) {
			return;
		}
		threeRootNode.updateMatrixWorld (true);
		let skeletonByNodeId = new Map ();
		for (let entry of pendingSkinnedMeshes) {
			let skeleton = skeletonByNodeId.get (entry.nodeId);
			if (!skeleton) {
				let bones = [];
				let boneInverses = [];
				let jointIds = entry.skin.jointNodeIds;
				let ibms = entry.skin.inverseBindMatrices;
				for (let i = 0; i < jointIds.length; i++) {
					let bone = nodeTree.GetThreeNode (jointIds[i]);
					if (bone === null) {
						bone = new THREE.Bone ();
						threeRootNode.add (bone);
					}
					bones.push (bone);
					boneInverses.push (new THREE.Matrix4 ().fromArray (ibms[i]));
				}
				skeleton = new THREE.Skeleton (bones, boneInverses);
				skeletonByNodeId.set (entry.nodeId, skeleton);
			}
			entry.skinnedMesh.bindMode = THREE.AttachedBindMode;
			entry.skinnedMesh.bind (skeleton, new THREE.Matrix4 ());
		}
		threeRootNode.updateMatrixWorld (true);
		for (let skeleton of skeletonByNodeId.values ()) {
			skeleton.update ();
		}
	}

	//////////////////////////////////////////////////////////////////////////
	//Desc:  切换材质变体，高亮期间只替换取消高亮时恢复的材质。
	//Params: [IN] model 源模型
	//        [IN] variantTargets 支持切换的对象
	//        [IN] materialHandler 材质缓存
	//Result: 变体控制器，无可用变体时为 null
	function CreateMaterialVariantController (model, variantTargets, materialHandler)
	{
		let variants = model.GetMaterialVariants ();
		if (!Array.isArray (variants) || variants.length === 0) {
			return null;
		}
		let activeVariant = -1;
		return {
			getVariants : () => variants.map ((v) => ({ index : v.index, name : v.name })),
			getActiveVariant : () => activeVariant,
			setVariant : (variantIndex) => {
				activeVariant = (variantIndex === null || variantIndex === undefined || variantIndex < 0 || variantIndex >= variants.length)
					? -1
					: variantIndex;
				for (let obj of variantTargets) {
					let groups = obj.userData.variantMaterialGroups;
					let defaults = obj.userData.defaultThreeMaterials;
					let origMats = obj.userData.originalMaterials;
					let geomType = obj.userData.geometryType;
					let hasTan = obj.userData.hasTangents;
					let nextMats = defaults.map ((defMat, gIdx) => {
						if (activeVariant === -1) {
							return defMat;
						}
						let vMap = groups[gIdx];
						if (vMap && vMap[activeVariant] !== undefined) {
							return materialHandler.GetThreeMaterial (vMap[activeVariant], geomType, hasTan);
						}
						return materialHandler.GetThreeMaterial (origMats[gIdx], geomType, hasTan);
					});
					const next = Array.isArray (obj.material) ? nextMats : nextMats[0];
					if (obj.userData.threeMaterials !== null) {
						obj.userData.threeMaterials = next;
					} else {
						obj.material = next;
					}
				}
				return activeVariant;
			}
		};
	}

	function ConvertNodeHierarchy (threeRootNode, model, materialHandler, stateHandler)
	{
		let nodeTree = new ThreeNodeTree (model, threeRootNode);
		let threeNodeItems = nodeTree.GetNodeItems ();
		let pendingSkinnedMeshes = [];
		let nodeIdToMorphMeshes = new Map ();
		let variantTargets = [];

		RunTasksBatch (threeNodeItems.length, 100, {
			runTask : (firstMeshInstanceIndex, lastMeshInstanceIndex, onReady) => {
				for (let meshInstanceIndex = firstMeshInstanceIndex; meshInstanceIndex <= lastMeshInstanceIndex; meshInstanceIndex++) {
					let nodeItem = threeNodeItems[meshInstanceIndex];
					ConvertMesh (threeRootNode, nodeItem.threeNode, nodeItem.meshInstance, materialHandler, pendingSkinnedMeshes, nodeIdToMorphMeshes, variantTargets);
				}
				onReady ();
			},
			onReady : () => {
				BindSkinnedMeshes (threeRootNode, nodeTree, pendingSkinnedMeshes);
				NormalizePunctualLightExposure (threeRootNode, nodeTree.lightIndexToThreeLights);
				let convertedAnimations = ConvertModelAnimationsToThreeClips (model, nodeTree, nodeIdToMorphMeshes, materialHandler);
				if (convertedAnimations.clips.length > 0) {
					threeRootNode.userData.animations = convertedAnimations.clips;
					threeRootNode.userData.animationRestTransforms = convertedAnimations.restTransforms;
					threeRootNode.userData.animationRestMorphMeshes = convertedAnimations.restMorphMeshes;
					if (convertedAnimations.pointerDriver !== null) {
						threeRootNode.userData.animationPointerDriver = convertedAnimations.pointerDriver;
					}
				}
				if (nodeTree.gltfCameras.length > 0) {
					threeRootNode.userData.gltfCameras = nodeTree.gltfCameras;
				}
				if (nodeTree.lightIndexToThreeLights.size > 0) {
					threeRootNode.userData.hasPunctualLights = true;
					threeRootNode.userData.lightIndexToThreeLights = nodeTree.lightIndexToThreeLights;
				}
				let variantController = CreateMaterialVariantController (model, variantTargets, materialHandler);
				if (variantController !== null) {
					threeRootNode.userData.materialVariantController = variantController;
				}
				stateHandler.OnModelLoaded (threeRootNode);
			}
		});
	}

	let stateHandler = new ThreeConversionStateHandler (callbacks);
	let materialHandler = new ThreeMaterialHandler (model, stateHandler, conversionParams, conversionOutput);
	let threeObject = new THREE.Object3D ();
	if (model.assemblyLights) {
		AddAssemblyLights (threeObject, model.assemblyLights);
	}
	// 保留缓存引用以覆盖后续按需创建、切换后已不在场景中的变体材质。
	threeObject.__swzMaterialCaches = [
		materialHandler.modelToThreeMaterial, materialHandler.modelToThreeMaterialNoTangent,
		materialHandler.modelToThreeLineMaterial, materialHandler.modelToThreePointMaterial
	];
	ConvertNodeHierarchy (threeObject, model, materialHandler, stateHandler);
}
