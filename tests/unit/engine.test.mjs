//////////////////////////////////////////////////////////////////////////
//Desc:  验证三维引擎核心包围盒计算、变换矩阵与本地化术语规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import * as fflate from 'fflate';
import {Coord3D} from '../../source/engine/geometry/coord3d.js';
import {Matrix} from '../../source/engine/geometry/matrix.js';
import {Transformation} from '../../source/engine/geometry/transformation.js';
import {Loc, SetLanguageCode, SetLocalizedStrings} from '../../source/engine/core/localization.js';
import {RGBColor} from '../../source/engine/model/color.js';
import {MaterialType, PhongMaterial, PhysicalMaterial} from '../../source/engine/model/material.js';
import {Mesh} from '../../source/engine/model/mesh.js';
import {Model} from '../../source/engine/model/model.js';
import {Triangle} from '../../source/engine/model/triangle.js';
import {FinalizeModel} from '../../source/engine/model/modelfinalization.js';
import {
  ConvertModelToThreeObject,
  MaterialGeometryType,
  ModelToThreeConversionOutput,
  ModelToThreeConversionParams,
  ThreeMaterialHandler,
} from '../../source/engine/threejs/threeconverter.js';
import {ImporterThree3mf} from '../../source/engine/import/importerthree.js';
import {ImporterFcstd} from '../../source/engine/import/importerfcstd.js';
import {ImporterGltf, ConvertSpecGlossFactorsToMetalRough} from '../../source/engine/import/importergltf.js';
import {GetShadingTypeOfObject} from '../../source/engine/viewer/viewer.js';
import {ShadingType} from '../../source/engine/threejs/threeutils.js';
import {ImportSettings} from '../../source/engine/import/importer.js';

test('Matrix 毫米缩放同时作用于网格顶点与装配平移分量', () => {
  const localTranslate = new Matrix().CreateTranslation(1.0, 0.0, 0.0);
  const rootScale = new Matrix().CreateScale(1000, 1000, 1000);
  const combined = localTranslate.MultiplyMatrix(rootScale);
  const tr = new Transformation(combined);
  const p = tr.TransformCoord3D(new Coord3D(0.25, 0.0, 0.0));
  assert.equal(p.x, 1250);
  assert.equal(p.y, 0);
  assert.equal(p.z, 0);
});

test('本地化模块按页面语言代码切换简体中文术语', () => {
  SetLocalizedStrings({
    'Orthographic camera': {'zh-CN': '正交'},
    'Reset to Default': {'zh-CN': '恢复默认设置'},
  });
  SetLanguageCode('zh-CN');
  assert.equal(Loc('Orthographic camera'), '正交');
  assert.equal(Loc('Reset to Default'), '恢复默认设置');
});

test('ConvertModelToThreeObject 将不透明与各半透明材质拆分为独立网格以支持按视角深度排序并关闭半透明深度写入', async () => {
  const model = new Model();
  const blueGlass = new PhongMaterial();
  blueGlass.color = new RGBColor(0, 0, 255);
  blueGlass.opacity = 0.37;
  blueGlass.transparent = true;
  const blueIdx = model.AddMaterial(blueGlass);

  const redGlass = new PhongMaterial();
  redGlass.color = new RGBColor(255, 0, 0);
  redGlass.opacity = 0.37;
  redGlass.transparent = true;
  const redIdx = model.AddMaterial(redGlass);

  const metalMat = new PhongMaterial();
  metalMat.color = new RGBColor(251, 205, 68);
  metalMat.opacity = 1.0;
  metalMat.transparent = false;
  const metalIdx = model.AddMaterial(metalMat);

  const mesh = new Mesh();
  mesh.AddVertex(new Coord3D(0, 0, 10));
  mesh.AddVertex(new Coord3D(10, 0, 10));
  mesh.AddVertex(new Coord3D(0, 10, 10));
  mesh.AddVertex(new Coord3D(0, 0, -10));
  mesh.AddVertex(new Coord3D(10, 0, -10));
  mesh.AddVertex(new Coord3D(0, 10, -10));
  mesh.AddVertex(new Coord3D(0, 0, 0));
  mesh.AddVertex(new Coord3D(10, 0, 0));
  mesh.AddVertex(new Coord3D(0, 10, 0));

  const tBlue = new Triangle(0, 1, 2);
  tBlue.SetMaterial(blueIdx);
  mesh.AddTriangle(tBlue);

  const tRed = new Triangle(3, 4, 5);
  tRed.SetMaterial(redIdx);
  mesh.AddTriangle(tRed);

  const tMetal = new Triangle(6, 7, 8);
  tMetal.SetMaterial(metalIdx);
  mesh.AddTriangle(tMetal);

  model.AddMeshToRootNode(mesh);
  FinalizeModel(model);

  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(
      model,
      new ModelToThreeConversionParams(),
      new ModelToThreeConversionOutput(),
      {
        onTextureLoaded: () => {},
        onModelLoaded: obj => resolve(obj),
      },
    );
  });

  // 不透明支架为第 1 个 Mesh，两个半透明玻璃面各自为独立 Mesh 且具备独立包围球，供 Three.js 按每帧视角由远及近排序
  assert.equal(threeObj.children.length, 3);
  const [opaqueMesh, glassA, glassB] = threeObj.children;
  assert.equal(opaqueMesh.material[0].transparent, false);
  assert.equal(opaqueMesh.material[0].depthWrite, true);
  assert.equal(glassA.material[0].transparent, true);
  assert.equal(glassA.material[0].depthWrite, false);
  assert.equal(glassB.material[0].transparent, true);
  assert.equal(glassB.material[0].depthWrite, false);
  assert.ok(glassA.geometry.boundingSphere.center.z > glassB.geometry.boundingSphere.center.z);
});

test('ImporterThree3mf 在 ColorManagement 开启与关闭下均保持 3MF 规范原始 sRGB 颜色不变暗', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <m:colorgroup id="2">
      <m:color color="#FF8040FF" />
      <m:color color="#0000A0FF" />
    </m:colorgroup>
    <object id="1" type="model">
      <mesh>
        <vertices>
          <vertex x="0" y="0" z="0" />
          <vertex x="10" y="0" z="0" />
          <vertex x="0" y="10" z="0" />
        </vertices>
        <triangles>
          <triangle v1="0" v2="1" v3="2" pid="2" p1="0" />
        </triangles>
      </mesh>
    </object>
  </resources>
  <build><item objectid="1" /></build>
</model>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />
</Relationships>`;
  const enc = s => new TextEncoder().encode(s);
  const zipped = fflate.zipSync({
    '_rels/.rels': enc(rels),
    '3D/3dmodel.model': enc(xml),
  });
  const buf = zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength);

  if (typeof globalThis.DOMParser === 'undefined') {
    // Node 环境用轻量 XML 桩或仅在有 DOMParser 时运行；此处检查 ThreeMFLoader 所需的颜色转换器
  }
  const prev = THREE.ColorManagement.enabled;
  try {
    for (const cmEnabled of [false, true]) {
      THREE.ColorManagement.enabled = cmEnabled;
      const importer = new ImporterThree3mf();
      const threeColor = new THREE.Color();
      threeColor.setStyle('#FF8040', THREE.SRGBColorSpace);
      const converted = importer.ConvertThreeColor(threeColor);
      assert.ok(
        Math.abs(converted.r - 255) <= 1 &&
          Math.abs(converted.g - 128) <= 1 &&
          Math.abs(converted.b - 64) <= 1,
        `ColorManagement.enabled=${cmEnabled} 时 #FF8040 应保持 (255,128,64)，实测 (${converted.r},${converted.g},${converted.b})`,
      );
    }
  } finally {
    THREE.ColorManagement.enabled = prev;
  }
});

test('ImporterFcstd 解析 FreeCAD 1.0 App::Link 装配体变换、被引用可见构件与 ShapeAppearance 外观色', () => {
  // 构造最小 .fcstd：含隐藏模板 Shape001 + 两个 App::Link 实例 + 被标注引用的可见构件 Beam001 + 二进制 ShapeAppearance/DiffuseColor
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<Document SchemaVersion="4">
  <Objects Count="5">
    <Object type="Part::Feature" name="Shape001" />
    <Object type="Assembly::AssemblyObject" name="Assembly" />
    <Object type="App::Link" name="LinkA" />
    <Object type="App::Link" name="LinkB" />
    <Object type="Part::FeaturePython" name="Beam001" />
    <Object type="App::FeaturePython" name="Label001" />
  </Objects>
  <ObjectData Count="6">
    <Object name="Shape001">
      <Properties Count="3">
        <Property name="Label" type="App::PropertyString"><String value="TemplatePart"/></Property>
        <Property name="Visibility" type="App::PropertyBool"><Bool value="false"/></Property>
        <Property name="Shape" type="Part::PropertyPartShape"><Part file="Shape001.brp"/></Property>
      </Properties>
    </Object>
    <Object name="Assembly">
      <Properties Count="2">
        <Property name="Visibility" type="App::PropertyBool"><Bool value="true"/></Property>
        <Property name="Placement" type="App::PropertyPlacement"><PropertyPlacement Px="10" Py="0" Pz="0" Q0="0" Q1="0" Q2="0" Q3="1"/></Property>
      </Properties>
    </Object>
    <Object name="LinkA">
      <Properties Count="3">
        <Property name="Visibility" type="App::PropertyBool"><Bool value="true"/></Property>
        <Property name="LinkedObject" type="App::PropertyXLink"><XLink file="" stamp="" name="Shape001"/></Property>
        <Property name="Placement" type="App::PropertyPlacement"><PropertyPlacement Px="100" Py="20" Pz="5" Q0="0" Q1="0" Q2="0" Q3="1"/></Property>
      </Properties>
    </Object>
    <Object name="LinkB">
      <Properties Count="3">
        <Property name="Visibility" type="App::PropertyBool"><Bool value="true"/></Property>
        <Property name="LinkedObject" type="App::PropertyXLink"><XLink file="" stamp="" name="Shape001"/></Property>
        <Property name="Placement" type="App::PropertyPlacement"><PropertyPlacement Px="-50" Py="40" Pz="0" Q0="0" Q1="0" Q2="0" Q3="1"/></Property>
      </Properties>
    </Object>
    <Object name="Beam001">
      <Properties Count="3">
        <Property name="Label" type="App::PropertyString"><String value="ArchBeam"/></Property>
        <Property name="Visibility" type="App::PropertyBool"><Bool value="true"/></Property>
        <Property name="Shape" type="Part::PropertyPartShape"><Part file="Beam001.brp"/></Property>
      </Properties>
    </Object>
    <Object name="Label001">
      <Properties Count="1">
        <Property name="Target" type="App::PropertyLink"><Link value="Beam001"/></Property>
      </Properties>
    </Object>
  </ObjectData>
</Document>`;

  const guiXml = `<?xml version="1.0" encoding="UTF-8"?>
<Document SchemaVersion="1">
  <ViewProviderData Count="2">
    <ViewProvider name="Shape001">
      <Properties Count="2">
        <Property name="Visibility" type="App::PropertyBool"><Bool value="false"/></Property>
        <Property name="ShapeAppearance" type="App::PropertyMaterialList"><MaterialList file="ShapeAppearance"/></Property>
      </Properties>
    </ViewProvider>
    <ViewProvider name="Beam001">
      <Properties Count="2">
        <Property name="Visibility" type="App::PropertyBool"><Bool value="true"/></Property>
        <Property name="DiffuseColor" type="App::PropertyColorList"><ColorList file="DiffuseColor"/></Property>
      </Properties>
    </ViewProvider>
  </ViewProviderData>
</Document>`;

  // ShapeAppearance: count=1 (u32), ambient=0x333333ff, diffuse=0x139d13ff (#139d13 green), spec=0, emis=0, shin=0.2, transp=0.0
  const saBuf = Buffer.alloc(40);
  saBuf.writeUInt32LE(1, 0);
  saBuf.writeUInt32LE(0x333333ff, 4);
  saBuf.writeUInt32LE(0x139d13ff, 8);
  saBuf.writeFloatLE(0.2, 20);
  saBuf.writeFloatLE(0.0, 24);

  // DiffuseColor: count=1 (u32), color=0xcc1a1a00 (#cc1a1a red)
  const dcBuf = Buffer.alloc(8);
  dcBuf.writeUInt32LE(1, 0);
  dcBuf.writeUInt32LE(0xcc1a1a00, 4);

  const enc = s => new TextEncoder().encode(s);
  const zipped = fflate.zipSync({
    'Document.xml': enc(docXml),
    'GuiDocument.xml': enc(guiXml),
    'Shape001.brp': enc('DBRep_DrawableShape\n'),
    'Beam001.brp': enc('DBRep_DrawableShape\n'),
    ShapeAppearance: new Uint8Array(saBuf),
    DiffuseColor: new Uint8Array(dcBuf),
  });

  const importer = new ImporterFcstd();
  importer.ResetContent();
  const instances = importer.ExtractRenderInstances(
    zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength),
  );
  assert.equal(instances.length, 3, '应提取出 LinkA、LinkB 两个装配实例与被标注引用的 Beam001');
  const linkA = instances.find(it => it.instanceName === 'LinkA');
  const beam = instances.find(it => it.instanceName === 'Beam001');
  assert.ok(linkA);
  assert.deepEqual([linkA.color.r, linkA.color.g, linkA.color.b], [0x13, 0x9d, 0x13]);
  assert.equal(linkA.matrix.Get()[12], 100);
  assert.ok(beam);
  assert.deepEqual([beam.color.r, beam.color.g, beam.color.b], [0xcc, 0x1a, 0x1a]);
});

test('物理材质开启 COLOR_0 顶点色时注入线性插值着色器钩子', async () => {
  const model = new Model();
  const mat = new PhysicalMaterial();
  mat.vertexColors = true;
  const matIdx = model.AddMaterial(mat);

  const mesh = new Mesh();
  mesh.AddVertex(new Coord3D(0, 0, 0));
  mesh.AddVertex(new Coord3D(1, 0, 0));
  mesh.AddVertex(new Coord3D(0, 1, 0));
  mesh.AddVertexColor(new RGBColor(255, 0, 0));
  mesh.AddVertexColor(new RGBColor(0, 0, 255));
  mesh.AddVertexColor(new RGBColor(0, 255, 0));
  const tri = new Triangle(0, 1, 2);
  tri.SetVertexColors(0, 1, 2);
  tri.SetMaterial(matIdx);
  mesh.AddTriangle(tri);
  model.AddMeshToRootNode(mesh);
  FinalizeModel(model);

  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(
      model,
      new ModelToThreeConversionParams(),
      new ModelToThreeConversionOutput(),
      {
        onTextureLoaded: () => {},
        onModelLoaded: obj => resolve(obj),
      },
    );
  });

  const threeMat = threeObj.children[0].material[0];
  assert.equal(threeMat.userData.linearVertexColors, true);
});

function importGlbFromJsonAndBin(gltfObj, binBytes = new Uint8Array(0)) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfObj));
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const binPad = (4 - (binBytes.byteLength % 4)) % 4;
  const totalLen = 12 + 8 + jsonBytes.byteLength + jsonPad + (binBytes.byteLength > 0 ? 8 + binBytes.byteLength + binPad : 0);
  const out = new ArrayBuffer(totalLen);
  const dv = new DataView(out);
  const u8 = new Uint8Array(out);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonBytes.byteLength + jsonPad, true);
  dv.setUint32(16, 0x4e4f534a, true);
  u8.set(jsonBytes, 20);
  for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytes.byteLength + i] = 0x20;
  if (binBytes.byteLength > 0) {
    const binChunkOffset = 20 + jsonBytes.byteLength + jsonPad;
    dv.setUint32(binChunkOffset, binBytes.byteLength + binPad, true);
    dv.setUint32(binChunkOffset + 4, 0x004e4942, true);
    u8.set(binBytes, binChunkOffset + 8);
  }
  return new Promise((resolve, reject) => {
    const importer = new ImporterGltf();
    importer.Import('sample.glb', 'glb', out, {
      getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
      getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
      getFileBuffer: () => null,
      onSuccess: () => {
        const model = importer.GetModel();
        FinalizeModel(model);
        resolve(model);
      },
      onError: () => reject(new Error(importer.GetErrorMessage() || 'GLB import failed')),
    });
  });
}

test('ImporterGltf 支持 KHR_materials_unlit 必选扩展、无 pbr 块顶层透明属性与 alphaCutoff=0', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const gltf = {
    asset: {version: '2.0'},
    extensionsUsed: ['KHR_materials_unlit'],
    extensionsRequired: ['KHR_materials_unlit'],
    scenes: [{nodes: [0, 1]}],
    nodes: [{mesh: 0}, {mesh: 1}],
    meshes: [
      {primitives: [{attributes: {POSITION: 0}, material: 0}]},
      {primitives: [{attributes: {POSITION: 0}, material: 1}]},
    ],
    materials: [
      {
        name: 'unlitRed',
        pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 1]},
        extensions: {KHR_materials_unlit: {}},
      },
      {
        name: 'maskZeroNoPbr',
        alphaMode: 'MASK',
        alphaCutoff: 0.0,
        emissiveFactor: [0, 1, 0],
      },
    ],
    accessors: [{bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'}],
    bufferViews: [{buffer: 0, byteOffset: 0, byteLength: pos.byteLength}],
    buffers: [{byteLength: pos.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, new Uint8Array(pos.buffer));
  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: obj => resolve(obj),
    });
  });

  const unlitThreeMat = threeObj.children[0].children[0].material[0];
  assert.equal(unlitThreeMat.type, 'MeshBasicMaterial');
  assert.equal(unlitThreeMat.side, THREE.FrontSide);

  const maskMat = model.GetMaterial(1);
  assert.equal(maskMat.transparent, false, 'glTF alphaMode=MASK 按规范必须以不透明裁切渲染，不得开启 alpha 混合');
  assert.equal(maskMat.alphaTest, 0.0);
  assert.equal(maskMat.emissive.g, 255);
});

test('ImporterGltf 解析 doubleSided、sampler wrapS/wrapT、TEXCOORD_1 多套 UV 与 occlusionTexture', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uv0 = new Float32Array([0, 0, 1, 0, 0, 1]);
  const uv1 = new Float32Array([0.25, 0.75, 0.5, 0.75, 0.25, 0.5]);
  // 1x1 PNG 占位字节
  const png1x1 = new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
    137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 255, 255, 63, 0, 5, 254, 2, 254, 167, 53, 129, 132, 0, 0, 0,
    0, 73, 69, 78, 68, 174, 66, 96, 130,
  ]);
  const bin = new Uint8Array(pos.byteLength + uv0.byteLength + uv1.byteLength + png1x1.byteLength);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(uv0.buffer), pos.byteLength);
  bin.set(new Uint8Array(uv1.buffer), pos.byteLength + uv0.byteLength);
  bin.set(png1x1, pos.byteLength + uv0.byteLength + uv1.byteLength);

  const gltf = {
    asset: {version: '2.0'},
    extensionsUsed: ['KHR_texture_transform'],
    scenes: [{nodes: [0]}],
    nodes: [{mesh: 0}],
    meshes: [{primitives: [{attributes: {POSITION: 0, TEXCOORD_0: 1, TEXCOORD_1: 2}, material: 0}]}],
    samplers: [{wrapS: 33071, wrapT: 33648}],
    images: [{bufferView: 3, mimeType: 'image/png'}],
    textures: [{sampler: 0, source: 0}],
    materials: [
      {
        doubleSided: false,
        occlusionTexture: {index: 0, texCoord: 1, strength: 0.65},
        pbrMetallicRoughness: {
          baseColorTexture: {
            index: 0,
            texCoord: 0,
            extensions: {KHR_texture_transform: {texCoord: 1, scale: [0.5, 0.5]}},
          },
        },
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC2'},
      {bufferView: 2, componentType: 5126, count: 3, type: 'VEC2'},
    ],
    bufferViews: [
      {buffer: 0, byteOffset: 0, byteLength: pos.byteLength},
      {buffer: 0, byteOffset: pos.byteLength, byteLength: uv0.byteLength},
      {buffer: 0, byteOffset: pos.byteLength + uv0.byteLength, byteLength: uv1.byteLength},
      {buffer: 0, byteOffset: pos.byteLength + uv0.byteLength + uv1.byteLength, byteLength: png1x1.byteLength},
    ],
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  const mat = model.GetMaterial(0);
  assert.equal(mat.doubleSided, false);
  assert.equal(mat.diffuseMap.flipY, false, 'glTF 贴图必须保持左上角原点 flipY=false 以兼容 ClampToEdge/MirroredRepeat');
  assert.equal(mat.diffuseMap.wrapS, 33071);
  assert.equal(mat.diffuseMap.wrapT, 33648);
  assert.equal(mat.diffuseMap.texCoord, 1, 'KHR_texture_transform.texCoord 应覆盖外层 texCoord');
  assert.ok(mat.aoMap);
  assert.equal(mat.aoMap.texCoord, 1);
  assert.ok(Math.abs(mat.aoMapIntensity - 0.65) < 1e-6);

  const mesh = model.GetMesh(0);
  assert.equal(mesh.TextureUV1Count(), 3);
  assert.ok(Math.abs(mesh.GetTextureUV1(0).x - 0.25) < 1e-6);
  assert.ok(Math.abs(mesh.GetTextureUV1(0).y - 0.75) < 1e-6, 'glTF UV V 分量应保持非负 [0,1] 原值不取反');
});

test('共享材质在部分网格含 COLOR_0 时保留顶点色且不抹除 baseColorFactor，贴图 BLEND(opacity=1) 关闭 depthWrite', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const col = new Float32Array([1, 0.2, 0.1, 0.1, 1, 0.2, 0.2, 0.1, 1]);
  const bin = new Uint8Array(pos.byteLength + col.byteLength);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(col.buffer), pos.byteLength);

  const gltf = {
    asset: {version: '2.0'},
    scenes: [{nodes: [0, 1]}],
    nodes: [{mesh: 0}, {mesh: 1}],
    meshes: [
      {primitives: [{attributes: {POSITION: 0}, material: 0}]},
      {primitives: [{attributes: {POSITION: 0, COLOR_0: 1}, material: 0}]},
    ],
    materials: [
      {
        alphaMode: 'BLEND',
        doubleSided: true,
        pbrMetallicRoughness: {baseColorFactor: [0.5, 0.25, 1.0, 1.0]},
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC3'},
    ],
    bufferViews: [
      {buffer: 0, byteOffset: 0, byteLength: pos.byteLength},
      {buffer: 0, byteOffset: pos.byteLength, byteLength: col.byteLength},
    ],
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  assert.equal(model.GetMaterial(0).vertexColors, true);

  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: obj => resolve(obj),
    });
  });

  const meshNoCol = threeObj.children[0].children[0];
  const meshWithCol = threeObj.children[1].children[0];
  const noColAttr = meshNoCol.geometry.getAttribute('color');
  assert.ok(noColAttr, '共享顶点色材质的无顶点色网格必须补齐 (1,1,1) 单位顶点色属性');
  assert.deepEqual([noColAttr.getX(0), noColAttr.getY(0), noColAttr.getZ(0)], [1, 1, 1]);

  const threeMat = meshWithCol.material[0];
  assert.equal(threeMat.depthWrite, false, 'alphaMode=BLEND 即便 opacity=1 也必须关闭 depthWrite');
  assert.equal(threeMat.side, THREE.DoubleSide);
  assert.ok(threeMat.color.g < 0.8 && threeMat.color.b > 0.95, 'PhysicalMaterial 必须保留 baseColorFactor 不被重置为纯白');
});

test('ImporterGltf 支持 Morph Targets 静态权重（含无 bufferView 稀疏访问器）与 EXT_mesh_gpu_instancing 多实例变换', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const sparseIdx = new Uint16Array([1]);
  const sparsePad = new Uint16Array([0]); // 4-byte align
  const sparseVal = new Float32Array([0, 2.0, 0]);
  const instTrans = new Float32Array([0, 0, 0, 10, 5, -3, 20, 0, 4]);
  const instScale = new Float32Array([1, 1, 1, 2, 2, 2, 0.5, 0.5, 0.5]);

  const total =
    pos.byteLength +
    sparseIdx.byteLength +
    sparsePad.byteLength +
    sparseVal.byteLength +
    instTrans.byteLength +
    instScale.byteLength;
  const bin = new Uint8Array(total);
  let off = 0;
  const append = arr => {
    const start = off;
    bin.set(new Uint8Array(arr.buffer), off);
    off += arr.byteLength;
    return start;
  };
  const posOff = append(pos);
  const sIdxOff = append(sparseIdx);
  append(sparsePad);
  const sValOff = append(sparseVal);
  const trOff = append(instTrans);
  const scOff = append(instScale);

  const gltf = {
    asset: {version: '2.0'},
    extensionsUsed: ['EXT_mesh_gpu_instancing'],
    scenes: [{nodes: [0]}],
    nodes: [
      {
        mesh: 0,
        extensions: {
          EXT_mesh_gpu_instancing: {attributes: {TRANSLATION: 2, SCALE: 3}},
        },
      },
    ],
    meshes: [
      {
        weights: [0.5],
        primitives: [{attributes: {POSITION: 0}, targets: [{POSITION: 1}]}],
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {
        // 无基础 bufferView 的稀疏 morph target：仅第 1 号顶点向 +Y 偏移 2.0，乘权重 0.5 后 y=1.0
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        sparse: {
          count: 1,
          indices: {bufferView: 1, componentType: 5123},
          values: {bufferView: 2},
        },
      },
      {bufferView: 3, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 4, componentType: 5126, count: 3, type: 'VEC3'},
    ],
    bufferViews: [
      {buffer: 0, byteOffset: posOff, byteLength: pos.byteLength},
      {buffer: 0, byteOffset: sIdxOff, byteLength: sparseIdx.byteLength},
      {buffer: 0, byteOffset: sValOff, byteLength: sparseVal.byteLength},
      {buffer: 0, byteOffset: trOff, byteLength: instTrans.byteLength},
      {buffer: 0, byteOffset: scOff, byteLength: instScale.byteLength},
    ],
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  assert.equal(model.MeshInstanceCount(), 3, 'EXT_mesh_gpu_instancing 应展开为 3 个网格实例');
  const v1 = model.GetMesh(0).GetVertex(1);
  assert.ok(Math.abs(v1.y - 1.0) < 1e-5, `Morph Target 稀疏权重作用后顶点 1 的 Y 应为 1.0，实测 ${v1.y}`);
});

test('ImporterGltf 遵循 glTF metallicFactor 默认 1.0、保留贴图因子并映射 Clearcoat/Transmission/IOR 至 MeshPhysicalMaterial', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const bin = new Uint8Array(pos.byteLength + uv.byteLength + png1x1.byteLength);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(uv.buffer), pos.byteLength);
  bin.set(png1x1, pos.byteLength + uv.byteLength);

  const gltf = {
    asset: {version: '2.0'},
    extensionsUsed: ['KHR_materials_clearcoat', 'KHR_materials_transmission', 'KHR_materials_ior'],
    scenes: [{nodes: [0, 1]}],
    nodes: [{mesh: 0}, {mesh: 1}],
    meshes: [
      {primitives: [{attributes: {POSITION: 0, TEXCOORD_0: 1}, material: 0}]},
      {primitives: [{attributes: {POSITION: 0, TEXCOORD_0: 1}, material: 1}]},
    ],
    images: [{bufferView: 2, mimeType: 'image/png'}],
    textures: [{source: 0}],
    materials: [
      {
        name: 'GoldDefaultMetal',
        pbrMetallicRoughness: {baseColorFactor: [0.9, 0.6, 0.2, 1], roughnessFactor: 0.2},
      },
      {
        name: 'GlassClearcoat',
        pbrMetallicRoughness: {
          metallicFactor: 0,
          roughnessFactor: 0.35,
          metallicRoughnessTexture: {index: 0},
        },
        extensions: {
          KHR_materials_clearcoat: {clearcoatFactor: 0.9, clearcoatRoughnessFactor: 0.05},
          KHR_materials_transmission: {transmissionFactor: 1.0},
          KHR_materials_ior: {ior: 1.45},
        },
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC2'},
    ],
    bufferViews: [
      {buffer: 0, byteOffset: 0, byteLength: pos.byteLength},
      {buffer: 0, byteOffset: pos.byteLength, byteLength: uv.byteLength},
      {buffer: 0, byteOffset: pos.byteLength + uv.byteLength, byteLength: png1x1.byteLength},
    ],
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  const goldMat = model.GetMaterial(0);
  assert.equal(goldMat.metalness, 1.0, '省略 metallicFactor 时 glTF 2.0 规范默认应为 1.0');
  assert.ok(Math.abs(goldMat.roughness - 0.2) < 1e-6);

  const glassMat = model.GetMaterial(1);
  assert.equal(glassMat.metalness, 0.0);
  assert.ok(Math.abs(glassMat.roughness - 0.35) < 1e-6);
  assert.ok(Math.abs(glassMat.clearcoat - 0.9) < 1e-6);
  assert.ok(Math.abs(glassMat.clearcoatRoughness - 0.05) < 1e-6);
  assert.ok(Math.abs(glassMat.transmission - 1.0) < 1e-6);
  assert.ok(Math.abs(glassMat.ior - 1.45) < 1e-6);

  // 在无 createImageBitmap 的纯 Node 环境下使用 ThreeMaterialHandler 验证材质映射与着色模式识别
  const dummyState = {OnTextureNeeded() {}, OnTextureLoaded() {}, OnModelLoaded() {}};
  const handler = new ThreeMaterialHandler(
    model,
    dummyState,
    new ModelToThreeConversionParams(),
    new ModelToThreeConversionOutput(),
  );
  // 绕过无 DOM 的 TextureLoader 异步加载，仅验证材质创建与属性映射
  handler.LoadFaceTexture = (_mat, tex, onLoaded) => {
    if (tex && tex.IsValid()) onLoaded(new THREE.Texture());
  };
  const threeGlass = handler.GetThreeMaterial(1, MaterialGeometryType.Face, true);
  assert.equal(threeGlass.type, 'MeshPhysicalMaterial');
  assert.equal(threeGlass.metalness, 0.0, '加载 metallicRoughnessTexture 时不得覆盖 metallicFactor=0');
  assert.ok(Math.abs(threeGlass.roughness - 0.35) < 1e-6, '加载 metallicRoughnessTexture 时不得覆盖 roughnessFactor');
  assert.ok(Math.abs(threeGlass.transmission - 1.0) < 1e-6);
  assert.ok(Math.abs(threeGlass.clearcoat - 0.9) < 1e-6);
  assert.ok(Math.abs(threeGlass.ior - 1.45) < 1e-6);

  const testMesh = new THREE.Mesh(new THREE.BufferGeometry(), threeGlass);
  assert.equal(GetShadingTypeOfObject(testMesh), ShadingType.Physical, 'GetShadingTypeOfObject 必须识别 MeshPhysicalMaterial');
});

test('KHR_materials_pbrSpecularGlossiness 按物理公式转换为 PhysicalMaterial 且保留法线/自发光/AO 顶层属性', async () => {
  // 1. 纯金属金色（diffuse=0, specular=[0.85, 0.65, 0.2], glossiness=0.8）
  const metalConv = ConvertSpecGlossFactorsToMetalRough([0, 0, 0, 1], [0.85, 0.65, 0.2], 0.8);
  assert.ok(metalConv.metalness > 0.95, `金属 SpecGloss 的 metalness 应接近 1，实测 ${metalConv.metalness}`);
  assert.ok(Math.abs(metalConv.roughness - 0.2) < 1e-6);
  assert.ok(metalConv.baseColor[0] > 0.8 && metalConv.baseColor[1] > 0.6 && metalConv.baseColor[2] > 0.15);

  // 2. 纯非金属电介质（diffuse=[0.6, 0.1, 0.1], specular=[0.02, 0.02, 0.02], glossiness=0.25）
  const dielConv = ConvertSpecGlossFactorsToMetalRough([0.6, 0.1, 0.1, 1], [0.02, 0.02, 0.02], 0.25);
  assert.equal(dielConv.metalness, 0.0);
  assert.ok(Math.abs(dielConv.roughness - 0.75) < 1e-6);

  // 3. GLB 导入验证保留顶层 normalMap/aoMap/emissiveMap/doubleSided 且记录 specGlossParams
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const bin = new Uint8Array(pos.byteLength + uv.byteLength + png1x1.byteLength);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(uv.buffer), pos.byteLength);
  bin.set(png1x1, pos.byteLength + uv.byteLength);

  const gltf = {
    asset: {version: '2.0'},
    extensionsUsed: ['KHR_materials_pbrSpecularGlossiness'],
    extensionsRequired: ['KHR_materials_pbrSpecularGlossiness'],
    scenes: [{nodes: [0]}],
    nodes: [{mesh: 0}],
    meshes: [{primitives: [{attributes: {POSITION: 0, TEXCOORD_0: 1}, material: 0}]}],
    images: [{bufferView: 2, mimeType: 'image/png'}],
    textures: [{source: 0}],
    materials: [
      {
        name: 'BottleSpecGloss',
        doubleSided: false,
        normalTexture: {index: 0, scale: 0.8},
        occlusionTexture: {index: 0, strength: 0.7},
        emissiveFactor: [0.5, 0.5, 0.5],
        emissiveTexture: {index: 0},
        extensions: {
          KHR_materials_pbrSpecularGlossiness: {
            diffuseTexture: {index: 0},
            specularGlossinessTexture: {index: 0},
          },
        },
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC2'},
    ],
    bufferViews: [
      {buffer: 0, byteOffset: 0, byteLength: pos.byteLength},
      {buffer: 0, byteOffset: pos.byteLength, byteLength: uv.byteLength},
      {buffer: 0, byteOffset: pos.byteLength + uv.byteLength, byteLength: png1x1.byteLength},
    ],
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  const mat = model.GetMaterial(0);
  assert.equal(mat.type, MaterialType.Physical, 'SpecGloss 材质应转为 PhysicalMaterial 避免在 PBR 场景被丢弃');
  assert.equal(mat.doubleSided, false);
  assert.ok(mat.normalMap && Math.abs(mat.normalScale - 0.8) < 1e-6);
  assert.ok(mat.aoMap && Math.abs(mat.aoMapIntensity - 0.7) < 1e-6);
  assert.ok(mat.emissiveMap);
  assert.ok(mat.specGlossParams && mat.specGlossParams.specularGlossinessMap);
});

test('ImporterGltf 导入顶点 TANGENT 与 normalScale，无切线网格对 flipY=false 法线贴图自动反转 normalScale.y', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const norm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const tan = new Float32Array([1, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0, -1]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const bin = new Uint8Array(pos.byteLength + norm.byteLength + tan.byteLength + uv.byteLength + png1x1.byteLength);
  let off = 0;
  const push = a => {
    const s = off;
    bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), off);
    off += a.byteLength;
    return s;
  };
  const pOff = push(pos);
  const nOff = push(norm);
  const tOff = push(tan);
  const uOff = push(uv);
  const imgOff = push(png1x1);

  const gltf = {
    asset: {version: '2.0'},
    scenes: [{nodes: [0, 1]}],
    nodes: [{mesh: 0}, {mesh: 1}],
    meshes: [
      {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TANGENT: 2, TEXCOORD_0: 3}, material: 0}]},
      {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 3}, material: 0}]},
    ],
    images: [{bufferView: 4, mimeType: 'image/png'}],
    textures: [{source: 0}],
    materials: [{normalTexture: {index: 0, scale: 1.5}}],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 2, componentType: 5126, count: 3, type: 'VEC4'},
      {bufferView: 3, componentType: 5126, count: 3, type: 'VEC2'},
    ],
    bufferViews: [
      {buffer: 0, byteOffset: pOff, byteLength: pos.byteLength},
      {buffer: 0, byteOffset: nOff, byteLength: norm.byteLength},
      {buffer: 0, byteOffset: tOff, byteLength: tan.byteLength},
      {buffer: 0, byteOffset: uOff, byteLength: uv.byteLength},
      {buffer: 0, byteOffset: imgOff, byteLength: png1x1.byteLength},
    ],
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  const mWithTan = model.GetMesh(0);
  const mNoTan = model.GetMesh(1);
  assert.equal(mWithTan.TangentCount(), 3);
  assert.equal(mWithTan.GetTangent(0).w, -1, '应完整保留切线手性分量 w=-1');
  assert.equal(mNoTan.TangentCount(), 0);

  const dummyState = {OnTextureNeeded() {}, OnTextureLoaded() {}, OnModelLoaded() {}};
  const handler = new ThreeMaterialHandler(
    model,
    dummyState,
    new ModelToThreeConversionParams(),
    new ModelToThreeConversionOutput(),
  );
  handler.LoadFaceTexture = (_mat, tex, onLoaded) => {
    if (tex && tex.IsValid()) onLoaded(new THREE.Texture());
  };
  const matWithTan = handler.GetThreeMaterial(0, MaterialGeometryType.Face, true);
  const matNoTan = handler.GetThreeMaterial(0, MaterialGeometryType.Face, false);
  assert.notEqual(matWithTan, matNoTan, '同材质共享于有/无切线网格时应分别维护 normalScale.y 符号');
  assert.ok(Math.abs(matWithTan.normalScale.x - 1.5) < 1e-6 && Math.abs(matWithTan.normalScale.y - 1.5) < 1e-6);
  assert.ok(Math.abs(matNoTan.normalScale.x - 1.5) < 1e-6 && Math.abs(matNoTan.normalScale.y + 1.5) < 1e-6);
});

test('ImporterGltf 按 glTF 2.0 规范静态求值骨骼蒙皮（JOINTS_0/WEIGHTS_0/inverseBindMatrices）并忽略蒙皮节点自身变换', async () => {
  // 顶点初始在 (0,0,0), (1,0,0), (0,1,0)；关节 0 的世界矩阵为平移 (10,20,30)，IBM 为平移 (-1,0,0)
  // 因此 jointWorld * IBM = 平移 (9,20,30)。同时故意在蒙皮网格节点上加 translation=[999,0,0] 验证其被规范忽略！
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const norm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const joints = new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const weights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  const ibm = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    -1, 0, 0, 1,
  ]);

  const bin = new Uint8Array(pos.byteLength + norm.byteLength + joints.byteLength + weights.byteLength + ibm.byteLength);
  let off = 0;
  const push = a => {
    const s = off;
    bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), off);
    off += a.byteLength;
    return s;
  };
  const pOff = push(pos);
  const nOff = push(norm);
  const jOff = push(joints);
  const wOff = push(weights);
  const iOff = push(ibm);

  const gltf = {
    asset: {version: '2.0'},
    scenes: [{nodes: [0, 1]}],
    nodes: [
      {name: 'SkinnedMeshNode', mesh: 0, skin: 0, translation: [999, 0, 0]},
      {name: 'JointRoot', translation: [10, 20, 30]},
    ],
    skins: [{joints: [1], inverseBindMatrices: 4}],
    meshes: [
      {
        primitives: [
          {attributes: {POSITION: 0, NORMAL: 1, JOINTS_0: 2, WEIGHTS_0: 3}},
        ],
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 2, componentType: 5123, count: 3, type: 'VEC4'},
      {bufferView: 3, componentType: 5126, count: 3, type: 'VEC4'},
      {bufferView: 4, componentType: 5126, count: 1, type: 'MAT4'},
    ],
    bufferViews: [
      {buffer: 0, byteOffset: pOff, byteLength: pos.byteLength},
      {buffer: 0, byteOffset: nOff, byteLength: norm.byteLength},
      {buffer: 0, byteOffset: jOff, byteLength: joints.byteLength},
      {buffer: 0, byteOffset: wOff, byteLength: weights.byteLength},
      {buffer: 0, byteOffset: iOff, byteLength: ibm.byteLength},
    ],
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  assert.equal(model.MeshInstanceCount(), 1);
  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: obj => resolve(obj),
    });
  });
  threeObj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(threeObj);
  // 原 [0..1, 0..1, 0] 经 jointWorld(10,20,30) * IBM(-1,0,0) = (9,20,30) 后应落在 [9..10, 20..21, 30]
  assert.ok(Math.abs(box.min.x - 9) < 1e-4 && Math.abs(box.max.x - 10) < 1e-4, `期望 x∈[9,10]，实测 [${box.min.x}, ${box.max.x}]`);
  assert.ok(Math.abs(box.min.y - 20) < 1e-4 && Math.abs(box.max.y - 21) < 1e-4);
  assert.ok(Math.abs(box.min.z - 30) < 1e-4);
});

test('ImporterGltf 与 ConvertModelToThreeObject 解析并驱动 glTF 2.0 节点动画（LINEAR/STEP/CUBICSPLINE 与初始零缩放保护）', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const times = new Float32Array([0, 2]);
  // LINEAR 平移: t=0 -> (0,0,0), t=2 -> (10,0,0)，在 t=1 应精确为 (5,0,0)
  const transVals = new Float32Array([0, 0, 0, 10, 0, 0]);
  // STEP 缩放: t=0 -> (1,1,1), t=2 -> (3,3,3)，在 t=1 应保持 (1,1,1)
  const scaleVals = new Float32Array([1, 1, 1, 3, 3, 3]);
  // CUBICSPLINE 旋转: t=0 单位四元数 (0,0,0,1), t=2 绕 Z 转 90° (0,0,sin45,cos45)，零切线
  const s45 = Math.SQRT1_2;
  const rotCubicVals = new Float32Array([
    0, 0, 0, 0,  0, 0, 0, 1,    0, 0, 0, 0,
    0, 0, 0, 0,  0, 0, s45, s45, 0, 0, 0, 0,
  ]);

  const arrays = [pos, times, transVals, scaleVals, rotCubicVals];
  const totalBytes = arrays.reduce((s, a) => s + a.byteLength, 0);
  const bin = new Uint8Array(totalBytes);
  const offsets = [];
  let off = 0;
  for (const a of arrays) {
    offsets.push(off);
    bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), off);
    off += a.byteLength;
  }

  // 故意给节点一个含特殊字符的名称以及 scale=[0,0,0] 与非单位初始旋转，验证 UUID 绑定与初始 TRS 不丢失
  const initRot = [0, s45, 0, s45];
  const gltf = {
    asset: {version: '2.0'},
    scenes: [{nodes: [0]}],
    nodes: [
      {
        name: 'piston.001/left:arm[0]',
        mesh: 0,
        translation: [1, 2, 3],
        rotation: initRot,
        scale: [0, 0, 0],
      },
    ],
    meshes: [{primitives: [{attributes: {POSITION: 0}}]}],
    animations: [
      {
        name: 'EngineCycle',
        channels: [
          {sampler: 0, target: {node: 0, path: 'translation'}},
          {sampler: 1, target: {node: 0, path: 'scale'}},
          {sampler: 2, target: {node: 0, path: 'rotation'}},
        ],
        samplers: [
          {input: 1, output: 2, interpolation: 'LINEAR'},
          {input: 1, output: 3, interpolation: 'STEP'},
          {input: 1, output: 4, interpolation: 'CUBICSPLINE'},
        ],
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [2]},
      {bufferView: 2, componentType: 5126, count: 2, type: 'VEC3'},
      {bufferView: 3, componentType: 5126, count: 2, type: 'VEC3'},
      {bufferView: 4, componentType: 5126, count: 6, type: 'VEC4'},
    ],
    bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  assert.equal(model.AnimationCount(), 1);
  assert.equal(model.GetAnimation(0).name, 'EngineCycle');
  assert.equal(model.GetAnimation(0).tracks.length, 3);

  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: obj => resolve(obj),
    });
  });

  const clips = threeObj.userData.animations;
  assert.equal(clips.length, 1);
  assert.equal(clips[0].name, 'EngineCycle');
  assert.ok(Math.abs(clips[0].duration - 2.0) < 1e-6);

  const targetNode = threeObj.children[0];
  // 初始静态姿态即使 scale=[0,0,0] 也完整保留初始旋转
  assert.ok(Math.abs(targetNode.quaternion.y - s45) < 1e-5 && Math.abs(targetNode.quaternion.w - s45) < 1e-5);
  assert.equal(threeObj.userData.animationRestTransforms.length, 1);

  const mixer = new THREE.AnimationMixer(threeObj);
  const action = mixer.clipAction(clips[0]);
  action.play();
  mixer.setTime(1.0);

  // t=1.0: LINEAR translation=(5,0,0), STEP scale=(1,1,1), CUBICSPLINE rotation 为归一化四元数且绕 Z 约 45°
  assert.ok(Math.abs(targetNode.position.x - 5.0) < 1e-4, `期望 x=5，实测 ${targetNode.position.x}`);
  assert.ok(Math.abs(targetNode.scale.x - 1.0) < 1e-4 && Math.abs(targetNode.scale.y - 1.0) < 1e-4);
  const qLen = Math.hypot(
    targetNode.quaternion.x,
    targetNode.quaternion.y,
    targetNode.quaternion.z,
    targetNode.quaternion.w,
  );
  assert.ok(Math.abs(qLen - 1.0) < 1e-4, `CUBICSPLINE 旋转四元数必须单位化，实测模长 ${qLen}`);
  assert.ok(targetNode.quaternion.z > 0.3 && targetNode.quaternion.z < 0.45, `期望绕 Z 约 45° (z≈0.3827)，实测 ${targetNode.quaternion.z}`);
});

test('ImporterGltf 与 ConvertModelToThreeObject 构建实时 THREE.SkinnedMesh 并保留叶子骨骼节点驱动骨骼动画', async () => {
  // 顶点在 [0..1, 0..1, 0]，完全绑定到关节 1（叶子关节，无 mesh 也无 children，验证 FinalizeNodes 不误删）
  // 关节 0 为根关节在原点，关节 1 为其子节点，动画在 t=0..2 把关节 1 从 (0,0,0) 平移到 (0,10,0)
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const joints = new Uint8Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  // 使用 UNSIGNED_BYTE normalized 权重（255 -> 1.0）
  const weights = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0]);
  const ibms = new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
  ]);
  const times = new Float32Array([0, 2]);
  const jointTrans = new Float32Array([0, 0, 0, 0, 10, 0]);

  const arrays = [pos, joints, weights, ibms, times, jointTrans];
  const pad4 = n => (n + 3) & ~3;
  let off = 0;
  const offsets = [];
  for (const a of arrays) {
    offsets.push(off);
    off += pad4(a.byteLength);
  }
  const bin = new Uint8Array(off);
  arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));

  const gltf = {
    asset: {version: '2.0'},
    scenes: [{nodes: [0, 1]}],
    nodes: [
      {name: 'SkinnedMeshNode', mesh: 0, skin: 0, translation: [500, 0, 0]},
      {name: 'RootJoint', children: [2]},
      {name: 'LeafJoint', translation: [0, 0, 0]},
    ],
    skins: [{joints: [1, 2], inverseBindMatrices: 3}],
    meshes: [{primitives: [{attributes: {POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2}}]}],
    animations: [
      {
        name: 'LiftBone',
        channels: [{sampler: 0, target: {node: 2, path: 'translation'}}],
        samplers: [{input: 4, output: 5, interpolation: 'LINEAR'}],
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5121, count: 3, type: 'VEC4'},
      {bufferView: 2, componentType: 5121, count: 3, type: 'VEC4', normalized: true},
      {bufferView: 3, componentType: 5126, count: 2, type: 'MAT4'},
      {bufferView: 4, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [2]},
      {bufferView: 5, componentType: 5126, count: 2, type: 'VEC3'},
    ],
    bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  assert.equal(model.AnimationCount(), 1);
  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: obj => resolve(obj),
    });
  });

  let skinnedMesh = null;
  threeObj.traverse(o => {
    if (o.isSkinnedMesh) skinnedMesh = o;
  });
  assert.ok(skinnedMesh !== null, '蒙皮节点应转换为 THREE.SkinnedMesh');
  assert.equal(skinnedMesh.skeleton.bones.length, 2, '应保留全部 2 个骨骼节点（含叶子关节）');
  assert.equal(threeObj.userData.animations.length, 1);

  const mixer = new THREE.AnimationMixer(threeObj);
  mixer.clipAction(threeObj.userData.animations[0]).play();
  mixer.setTime(1.0);
  threeObj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(threeObj, true);
  // t=1.0 时叶子关节平移到 (0,5,0)，顶点应落在 y∈[5,6]，且忽略蒙皮节点自身 translation=[500,0,0]
  assert.ok(Math.abs(box.min.x - 0) < 1e-4 && Math.abs(box.max.x - 1) < 1e-4, `期望 x∈[0,1]，实测 [${box.min.x}, ${box.max.x}]`);
  assert.ok(Math.abs(box.min.y - 5) < 1e-4 && Math.abs(box.max.y - 6) < 1e-4, `期望 y∈[5,6]，实测 [${box.min.y}, ${box.max.y}]`);
});

test('ImporterGltf 与 ConvertModelToThreeObject 解析并驱动形变目标权重动画（weights + 多材质拆分同步）', async () => {
  // 同一 mesh 有 2 个 primitive（一个不透明、一个半透明，会被拆分为 2 个 THREE.Mesh），各有 2 个 morph targets
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const dPos0 = new Float32Array([0, 0, 0, 0, 0, 0, 0, 4, 0]); // target 0 把顶点 2 的 Y +4
  const dPos1 = new Float32Array([0, 0, 0, 2, 0, 0, 0, 0, 0]); // target 1 把顶点 1 的 X +2
  const times = new Float32Array([0, 2]);
  const weightsAnim = new Float32Array([0, 0, 1, 0.5]);

  const arrays = [pos, dPos0, dPos1, times, weightsAnim];
  let off = 0;
  const offsets = [];
  for (const a of arrays) {
    offsets.push(off);
    off += a.byteLength;
  }
  const bin = new Uint8Array(off);
  arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));

  const gltf = {
    asset: {version: '2.0'},
    scenes: [{nodes: [0]}],
    nodes: [{name: 'MorphNode', mesh: 0}],
    meshes: [
      {
        weights: [0.25, 0.0],
        primitives: [
          {attributes: {POSITION: 0}, material: 0, targets: [{POSITION: 1}, {POSITION: 2}]},
          {attributes: {POSITION: 0}, material: 1, targets: [{POSITION: 1}, {POSITION: 2}]},
        ],
      },
    ],
    materials: [
      {pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 1]}},
      {alphaMode: 'BLEND', pbrMetallicRoughness: {baseColorFactor: [0, 0, 1, 0.5]}},
    ],
    animations: [
      {
        name: 'MorphPulse',
        channels: [{sampler: 0, target: {node: 0, path: 'weights'}}],
        samplers: [{input: 3, output: 4, interpolation: 'LINEAR'}],
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 2, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 3, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [2]},
      {bufferView: 4, componentType: 5126, count: 4, type: 'SCALAR'},
    ],
    bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: obj => resolve(obj),
    });
  });

  const morphMeshes = [];
  threeObj.traverse(o => {
    if (o.isMesh && Array.isArray(o.morphTargetInfluences)) morphMeshes.push(o);
  });
  assert.equal(morphMeshes.length, 2, '不透明与半透明拆分的 2 个 Mesh 均应携带 morphTargetInfluences');
  assert.deepEqual(morphMeshes[0].morphTargetInfluences, [0.25, 0.0]);
  assert.equal(threeObj.userData.animations[0].tracks.length, 2, '2 个拆分 Mesh 均应绑定 weights 轨道');
  assert.equal(threeObj.userData.animationRestMorphMeshes.length, 2);

  const mixer = new THREE.AnimationMixer(threeObj);
  mixer.clipAction(threeObj.userData.animations[0]).play();
  mixer.setTime(1.0);
  // t=1.0 时权重插值为 [0.5, 0.25] -> max.y = 1 + 4*0.5 = 3.0, max.x = 1 + 2*0.25 = 1.5
  assert.ok(Math.abs(morphMeshes[0].morphTargetInfluences[0] - 0.5) < 1e-5);
  assert.ok(Math.abs(morphMeshes[1].morphTargetInfluences[1] - 0.25) < 1e-5);
  threeObj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(threeObj, true);
  assert.ok(Math.abs(box.max.y - 3.0) < 1e-4, `期望 max.y=3.0，实测 ${box.max.y}`);
  assert.ok(Math.abs(box.max.x - 1.5) < 1e-4, `期望 max.x=1.5，实测 ${box.max.x}`);
});
