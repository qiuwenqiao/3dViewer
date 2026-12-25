import { RunTasksBatch } from '../core/taskrunner.js';
import { IsEqual } from '../geometry/geometry.js';
import { CreateObjectUrl, CreateObjectUrlWithMimeType } from '../io/bufferutils.js';
import { ConvertSpecGlossFactorsToMetalRough } from '../import/importergltf.js';
import { LinearToSRGB, SRGBToLinear } from '../model/color.js';
import { MaterialSource, MaterialType } from '../model/material.js';
import { MeshInstance, MeshInstanceId } from '../model/meshinstance.js';
import { IsEmptyMesh } from '../model/meshutils.js';
import { ConvertColorToThreeColor, GetShadingType, ShadingType } from './threeutils.js';

import * as THREE from 'three';

const SRGB_BYTE_TO_LINEAR = new Float32Array (256);
for (let i = 0; i < 256; i++) {
	SRGB_BYTE_TO_LINEAR[i] = SRGBToLinear (i / 255.0);
}

export const MaterialGeometryType =
{
	Line : 1,
	Face : 2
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
		if (this.threeObject !== null && this.texturesNeeded === this.texturesLoaded) {
			this.callbacks.onModelLoaded (this.threeObject);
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
		this.AddNode (model.GetRootNode (), threeRootNode);
	}

	AddNode (node, threeNode)
	{
		this.nodeIdToThreeNode.set (node.GetId (), threeNode);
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
		}

		for (let childNode of node.GetChildNodes ()) {
			let threeChildNode = childNode.IsJoint () ? new THREE.Bone () : new THREE.Object3D ();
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

function ConvertModelAnimationsToThreeClips (model, nodeTree, nodeIdToMorphMeshes)
{
	let modelAnimations = model.GetAnimations ();
	if (!Array.isArray (modelAnimations) || modelAnimations.length === 0) {
		return { clips : [], restTransforms : [], restMorphMeshes : [] };
	}

	let clips = [];
	let restNodeMap = new Map ();
	let restMorphMap = new Map ();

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
		for (let track of anim.tracks) {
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

		if (threeTracks.length > 0) {
			clips.push (new THREE.AnimationClip (anim.name, -1, threeTracks));
		}
	}

	return {
		clips : clips,
		restTransforms : Array.from (restNodeMap.values ()),
		restMorphMeshes : Array.from (restMorphMap.values ())
	};
}

export function ApplyLinearVertexColorShader (threeMaterial)
{
	threeMaterial.userData.linearVertexColors = true;
	threeMaterial.customProgramCacheKey = () => 'swz-linear-vcol';
	threeMaterial.onBeforeCompile = (shader) => {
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
	};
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
		this.modelToThreeMaterial = new Map ();
		this.modelToThreeMaterialNoTangent = new Map ();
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
		} else {
			return null;
		}
	}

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
				threeMaterial.shininess = material.shininess * 100.0;
				this.LoadFaceTexture (threeMaterial, material.specularMap, (threeTexture) => {
					threeMaterial.specularMap = threeTexture;
				});
			}
		} else if (this.shadingType === ShadingType.Physical) {
			let usePhysicalExt = (
				material.type === MaterialType.Physical && (
					material.clearcoat > 0.0 ||
					material.clearcoatMap !== null ||
					material.transmission > 0.0 ||
					material.transmissionMap !== null ||
					!IsEqual (material.ior, 1.5)
				)
			);
			threeMaterial = usePhysicalExt
				? new THREE.MeshPhysicalMaterial (materialParams)
				: new THREE.MeshStandardMaterial (materialParams);
			if (material.vertexColors) {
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
				}
			}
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
			opacity : material.opacity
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

	LoadFaceTexture (threeMaterial, texture, onTextureLoaded)
	{
		function ToThreeWrapping (wrapMode)
		{
			if (wrapMode === 33071) {
				return THREE.ClampToEdgeWrapping;
			} else if (wrapMode === 33648) {
				return THREE.MirroredRepeatWrapping;
			}
			return THREE.RepeatWrapping;
		}

		function SetTextureParameters (texture, threeTexture)
		{
			threeTexture.wrapS = ToThreeWrapping (texture.wrapS);
			threeTexture.wrapT = ToThreeWrapping (texture.wrapT);
			threeTexture.channel = texture.texCoord || 0;
			threeTexture.rotation = texture.rotation;
			threeTexture.offset.x = texture.offset.x;
			threeTexture.offset.y = texture.offset.y;
			threeTexture.repeat.x = texture.scale.x;
			threeTexture.repeat.y = texture.scale.y;
		}

		if (texture === null || !texture.IsValid ()) {
			return;
		}
		this.stateHandler.OnTextureNeeded ();
		const loadWithFallbackLoader = () => {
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
		const toThreeWrapping = (wrapMode) => {
			if (wrapMode === 33071) return THREE.ClampToEdgeWrapping;
			if (wrapMode === 33648) return THREE.MirroredRepeatWrapping;
			return THREE.RepeatWrapping;
		};
		const applyTexParams = (srcTex, dstTex) => {
			if (!srcTex) return;
			dstTex.wrapS = toThreeWrapping (srcTex.wrapS);
			dstTex.wrapT = toThreeWrapping (srcTex.wrapT);
			dstTex.channel = srcTex.texCoord || 0;
			dstTex.rotation = srcTex.rotation;
			dstTex.offset.x = srcTex.offset.x;
			dstTex.offset.y = srcTex.offset.y;
			dstTex.repeat.x = srcTex.scale.x;
			dstTex.repeat.y = srcTex.scale.y;
		};
		const decodeBitmap = async (tex) => {
			if (!tex || !tex.IsValid ()) return null;
			let blob = new Blob ([tex.buffer], { type : tex.mimeType || 'application/octet-stream' });
			return createImageBitmap (blob, {
				premultiplyAlpha : 'none',
				colorSpaceConversion : 'none',
				imageOrientation : tex.flipY === false ? 'none' : 'flipY'
			});
		};
		const extractRgba = (bitmap, width, height) => {
			let canvas = (typeof OffscreenCanvas === 'function')
				? new OffscreenCanvas (width, height)
				: document.createElement ('canvas');
			canvas.width = width;
			canvas.height = height;
			let ctx = canvas.getContext ('2d', { willReadFrequently : true });
			ctx.clearRect (0, 0, width, height);
			ctx.drawImage (bitmap, 0, 0, width, height);
			return ctx.getImageData (0, 0, width, height).data;
		};

		if (typeof createImageBitmap !== 'function' || typeof Blob !== 'function') {
			return;
		}

		this.stateHandler.OnTextureNeeded ();
		Promise.all ([
			decodeBitmap (specGlossParams.diffuseMap),
			decodeBitmap (specGlossParams.specularGlossinessMap)
		]).then (([diffBmp, sgBmp]) => {
			if (!diffBmp && !sgBmp) {
				this.stateHandler.OnTextureLoaded ();
				return;
			}
			let width = Math.max (diffBmp ? diffBmp.width : 1, sgBmp ? sgBmp.width : 1);
			let height = Math.max (diffBmp ? diffBmp.height : 1, sgBmp ? sgBmp.height : 1);
			let diffData = diffBmp ? extractRgba (diffBmp, width, height) : null;
			let sgData = sgBmp ? extractRgba (sgBmp, width, height) : null;
			if (diffBmp && typeof diffBmp.close === 'function') diffBmp.close ();
			if (sgBmp && typeof sgBmp.close === 'function') sgBmp.close ();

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
		}

		this.meshThreeMaterials = [];
		this.meshOriginalMaterials = [];

		this.groupStart = null;
		this.previousMaterialIndex = null;
	}

	ProcessItem (itemIndex, materialIndex)
	{
		if (this.previousMaterialIndex !== materialIndex) {
			if (this.groupStart !== null) {
				this.AddGroup (this.groupStart, itemIndex - 1);
			}
			this.groupStart = itemIndex;

			let threeMaterial = this.materialHandler.GetThreeMaterial (materialIndex, this.geometryType, this.hasTangents);
			this.meshThreeMaterials.push (threeMaterial);
			this.meshOriginalMaterials.push (materialIndex);

			this.previousMaterialIndex = materialIndex;
		}
	}

	Finalize (itemCount)
	{
		this.AddGroup (this.groupStart, itemCount - 1);
	}

	AddGroup (start, end)
	{
		let materialIndex = this.meshThreeMaterials.length - 1;
		this.threeGeometry.addGroup (start * this.itemVertexCount, (end - start + 1) * this.itemVertexCount, materialIndex);
	}
}

export function ConvertModelToThreeObject (model, conversionParams, conversionOutput, callbacks)
{
	function IsAlphaBlendedMaterial (materialIndex)
	{
		let mat = model.GetMaterial (materialIndex);
		return Boolean (mat && mat.transparent && !(mat.alphaTest > 0.0));
	}

	function BuildThreeTriangleMeshFromSubset (meshInstance, subsetIndices, materialHandler)
	{
		if (subsetIndices.length === 0) {
			return null;
		}
		let mesh = meshInstance.mesh;
		let threeGeometry = new THREE.BufferGeometry ();

		let vertices = [];
		let vertexColors = [];
		let normals = [];
		let tangents = [];
		let uvs = [];
		let uvs1 = [];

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
				vertexColors.push (
					vc0.r, vc0.g, vc0.b,
					vc1.r, vc1.g, vc1.b,
					vc2.r, vc2.g, vc2.b
				);
			} else if (subsetNeedsVertexColors) {
				vertexColors.push (
					1.0, 1.0, 1.0,
					1.0, 1.0, 1.0,
					1.0, 1.0, 1.0
				);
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

			meshMaterialHandler.ProcessItem (processedTriangleCount, triangle.mat);
			processedTriangleCount += 1;
		}
		meshMaterialHandler.Finalize (processedTriangleCount);

		threeGeometry.setAttribute ('position', new THREE.Float32BufferAttribute (vertices, 3));
		if (vertexColors.length !== 0) {
			threeGeometry.setAttribute ('color', new THREE.Float32BufferAttribute (vertexColors, 3));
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

		let threeMesh = isSkinned
			? new THREE.SkinnedMesh (threeGeometry, meshMaterialHandler.meshThreeMaterials)
			: new THREE.Mesh (threeGeometry, meshMaterialHandler.meshThreeMaterials);
		threeMesh.name = mesh.GetName ();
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
		threeMesh.userData = {
			originalMeshInstance : meshInstance,
			originalMaterials : meshMaterialHandler.meshOriginalMaterials,
			threeMaterials : null
		};

		return threeMesh;
	}

	function CreateThreeTriangleMeshes (meshInstance, materialHandler)
	{
		let mesh = meshInstance.mesh;
		let triangleCount = mesh.TriangleCount ();
		if (triangleCount === 0) {
			return [];
		}

		let opaqueIndices = [];
		let translucentByMat = new Map ();
		for (let i = 0; i < triangleCount; i++) {
			let matIndex = mesh.GetTriangle (i).mat;
			if (IsAlphaBlendedMaterial (matIndex)) {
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
		// 将不同半透明材质拆分为独立 THREE.Mesh，交由 Three.js 渲染队列按每帧相机空间包围球中心自动由远及近排序
		for (let subset of translucentByMat.values ()) {
			let transMesh = BuildThreeTriangleMeshFromSubset (meshInstance, subset, materialHandler);
			if (transMesh !== null) {
				resultMeshes.push (transMesh);
			}
		}
		return resultMeshes;
	}

	function CreateThreeLineMesh (meshInstance, materialHandler)
	{
		let mesh = meshInstance.mesh;
		let lineCount = mesh.LineCount ();
		if (lineCount === 0) {
			return null;
		}

		let lineIndices = [];
		for (let i = 0; i < lineCount; i++) {
			lineIndices.push (i);
		}
		lineIndices.sort ((a, b) => {
			let aLine = mesh.GetLine (a);
			let bLine = mesh.GetLine (b);
			return aLine.mat - bLine.mat;
		});

		let threeGeometry = new THREE.BufferGeometry ();
		let meshMaterialHandler = new ThreeMeshMaterialHandler (threeGeometry, MaterialGeometryType.Line, materialHandler);

		let vertices = [];
		let segmentCount = 0;
		for (let i = 0; i < lineIndices.length; i++) {
			let line = mesh.GetLine (lineIndices[i]);
			let lineVertices = line.GetVertices ();
			for (let i = 0; i < lineVertices.length; i++) {
				let vertexIndex = lineVertices[i];
				let vertex = mesh.GetVertex (vertexIndex);
				vertices.push (vertex.x, vertex.y, vertex.z);
				if (i > 0 && i < lineVertices.length - 1) {
					vertices.push (vertex.x, vertex.y, vertex.z);
				}
			}
			meshMaterialHandler.ProcessItem (segmentCount, line.mat);
			segmentCount += line.SegmentCount ();
		}
		meshMaterialHandler.Finalize (segmentCount);

		threeGeometry.setAttribute ('position', new THREE.Float32BufferAttribute (vertices, 3));

		let threeLine = new THREE.LineSegments (threeGeometry, meshMaterialHandler.meshThreeMaterials);
		threeLine.userData = {
			originalMeshInstance : meshInstance,
			originalMaterials : meshMaterialHandler.meshOriginalMaterials,
			threeMaterials : null
		};
		return threeLine;
	}

	function ConvertMesh (threeRootNode, threeObject, meshInstance, materialHandler, pendingSkinnedMeshes, nodeIdToMorphMeshes)
	{
		if (IsEmptyMesh (meshInstance.mesh)) {
			return;
		}

		let nodeId = meshInstance.node.GetId ();
		let skin = meshInstance.node.GetSkin ();
		let triangleMeshes = CreateThreeTriangleMeshes (meshInstance, materialHandler);
		for (let triangleMesh of triangleMeshes) {
			if (triangleMesh.isSkinnedMesh && skin !== null) {
				// Per glTF 2.0 section 3.7.3.1, 蒙皮网格忽略自身节点变换，挂至模型根节点避免节点零缩放导致 bindMatrixInverse 奇异
				threeRootNode.add (triangleMesh);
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
		}

		let lineMesh = CreateThreeLineMesh (meshInstance, materialHandler);
		if (lineMesh !== null) {
			threeObject.add (lineMesh);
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

	function ConvertNodeHierarchy (threeRootNode, model, materialHandler, stateHandler)
	{
		let nodeTree = new ThreeNodeTree (model, threeRootNode);
		let threeNodeItems = nodeTree.GetNodeItems ();
		let pendingSkinnedMeshes = [];
		let nodeIdToMorphMeshes = new Map ();

		RunTasksBatch (threeNodeItems.length, 100, {
			runTask : (firstMeshInstanceIndex, lastMeshInstanceIndex, onReady) => {
				for (let meshInstanceIndex = firstMeshInstanceIndex; meshInstanceIndex <= lastMeshInstanceIndex; meshInstanceIndex++) {
					let nodeItem = threeNodeItems[meshInstanceIndex];
					ConvertMesh (threeRootNode, nodeItem.threeNode, nodeItem.meshInstance, materialHandler, pendingSkinnedMeshes, nodeIdToMorphMeshes);
				}
				onReady ();
			},
			onReady : () => {
				BindSkinnedMeshes (threeRootNode, nodeTree, pendingSkinnedMeshes);
				let convertedAnimations = ConvertModelAnimationsToThreeClips (model, nodeTree, nodeIdToMorphMeshes);
				if (convertedAnimations.clips.length > 0) {
					threeRootNode.userData.animations = convertedAnimations.clips;
					threeRootNode.userData.animationRestTransforms = convertedAnimations.restTransforms;
					threeRootNode.userData.animationRestMorphMeshes = convertedAnimations.restMorphMeshes;
				}
				stateHandler.OnModelLoaded (threeRootNode);
			}
		});
	}

	let stateHandler = new ThreeConversionStateHandler (callbacks);
	let materialHandler = new ThreeMaterialHandler (model, stateHandler, conversionParams, conversionOutput);
	let threeObject = new THREE.Object3D ();
	ConvertNodeHierarchy (threeObject, model, materialHandler, stateHandler);
}
