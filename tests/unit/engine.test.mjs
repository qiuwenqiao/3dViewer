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
import {ExporterGltf} from '../../source/engine/export/exportergltf.js';
import {ExporterModel, ExporterSettings} from '../../source/engine/export/exportermodel.js';
import {FileFormat} from '../../source/engine/io/fileutils.js';
import {Line} from '../../source/engine/model/line.js';
import {GetShadingTypeOfObject} from '../../source/engine/viewer/viewer.js';
import {CreateHighlightMaterial, ShadingType} from '../../source/engine/threejs/threeutils.js';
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

test('ImporterGltf 完整支持 POINTS/LINES/LINE_LOOP/LINE_STRIP 拓扑、COLOR_0 VEC4、TEXCOORD_2/3、默认 PBR 材质、OPAQUE 忽略 alpha 及未知 GLB chunk', async () => {
  const pos = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ]);
  // VEC4 COLOR_0: alpha 分别为 0.25, 0.5, 0.75
  const col4 = new Float32Array([
    1, 0, 0, 0.25,
    0, 1, 0, 0.5,
    0, 0, 1, 0.75,
  ]);
  const uv0 = new Float32Array([0, 0, 1, 0, 0, 1]);
  const uv2 = new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
  const uv3 = new Float32Array([0.9, 0.8, 0.7, 0.6, 0.5, 0.4]);
  const sparseIdx = new Uint16Array([1]);
  const sparseVal = new Uint8Array([255, 0, 0, 255]); // normalized UNSIGNED_BYTE -> [1, 0, 0, 1]

  const arrays = [pos, col4, uv0, uv2, uv3, sparseIdx, sparseVal];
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
    asset: {version: '2.0', minVersion: '2.0'},
    scenes: [{nodes: [0, 1, 2, 3, 4]}],
    nodes: [
      {name: 'TriDefaultMat', mesh: 0},
      {name: 'PointsNode', mesh: 1},
      {name: 'LinesNode', mesh: 2},
      {name: 'LineLoopNode', mesh: 3},
      {name: 'LineStripNode', mesh: 4},
    ],
    meshes: [
      // 无 primitive.material 时使用默认 PBR 材质；同时携带 COLOR_0(VEC4), TEXCOORD_0/2/3
      {primitives: [{mode: 4, attributes: {POSITION: 0, COLOR_0: 1, TEXCOORD_0: 2, TEXCOORD_2: 3, TEXCOORD_3: 4}}]},
      {primitives: [{mode: 0, attributes: {POSITION: 0, COLOR_0: 5}, material: 0}]},
      {primitives: [{mode: 1, attributes: {POSITION: 0, COLOR_0: 1}, material: 0}]},
      {primitives: [{mode: 2, attributes: {POSITION: 0}, material: 0}]},
      {primitives: [{mode: 3, attributes: {POSITION: 0}, material: 0}]},
    ],
    materials: [
      // alphaMode=OPAQUE 时必须忽略 baseColorFactor[3]=0.2
      {name: 'OpaqueWithLowAlpha', alphaMode: 'OPAQUE', pbrMetallicRoughness: {baseColorFactor: [1, 0.5, 0, 0.2]}},
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC4'},
      {bufferView: 2, componentType: 5126, count: 3, type: 'VEC2'},
      {bufferView: 3, componentType: 5126, count: 3, type: 'VEC2'},
      {bufferView: 4, componentType: 5126, count: 3, type: 'VEC2'},
      // 稀疏 normalized UNSIGNED_BYTE VEC4，无基础 bufferView
      {
        componentType: 5121,
        count: 3,
        type: 'VEC4',
        normalized: true,
        sparse: {
          count: 1,
          indices: {bufferView: 5, componentType: 5123},
          values: {bufferView: 6},
        },
      },
    ],
    bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
    buffers: [{byteLength: bin.byteLength}],
  };

  // 手动封装 GLB 并追加一个自定义未知 chunk（规范 §4.4.2 要求安全忽略）
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const unknownChunkLen = 4;
  const totalLen = 12 + 8 + jsonBytes.byteLength + jsonPad + 8 + bin.byteLength + binPad + 8 + unknownChunkLen;
  const glb = new ArrayBuffer(totalLen);
  const dv = new DataView(glb);
  const u8 = new Uint8Array(glb);
  let p = 0;
  dv.setUint32(p, 0x46546C67, true); p += 4;
  dv.setUint32(p, 2, true); p += 4;
  dv.setUint32(p, totalLen, true); p += 4;
  dv.setUint32(p, jsonBytes.byteLength + jsonPad, true); p += 4;
  dv.setUint32(p, 0x4E4F534A, true); p += 4;
  u8.set(jsonBytes, p); p += jsonBytes.byteLength;
  for (let i = 0; i < jsonPad; i++) u8[p++] = 0x20;
  dv.setUint32(p, bin.byteLength + binPad, true); p += 4;
  dv.setUint32(p, 0x004E4942, true); p += 4;
  u8.set(bin, p); p += bin.byteLength + binPad;
  // 未知 chunk
  dv.setUint32(p, unknownChunkLen, true); p += 4;
  dv.setUint32(p, 0x54534554, true); p += 4; // 'TEST'
  dv.setUint32(p, 0x12345678, true);

  const importer = new ImporterGltf();
  const model = await new Promise((resolve, reject) => {
    importer.Import('full_core.glb', 'glb', glb, {
      getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
      getFileBuffer: () => null,
      getTextureBuffer: () => null,
      onSuccess: () => resolve(importer.GetModel()),
      onError: () => reject(new Error(importer.GetErrorMessage())),
      onComplete: () => {},
    });
  });

  // OPAQUE 材质忽略 alpha=0.2 -> opacity=1.0
  const opaqueMat = model.GetMaterial(0);
  assert.equal(opaqueMat.opacity, 1.0);
  assert.equal(opaqueMat.transparent, false);

  // 未指定材质的三角形自动分配默认 PBR 材质（metalness=1, roughness=1, doubleSided=false）
  const defaultMat = model.GetMaterial(1);
  assert.equal(defaultMat.type, MaterialType.Physical);
  assert.equal(defaultMat.metalness, 1.0);
  assert.equal(defaultMat.roughness, 1.0);
  assert.equal(defaultMat.doubleSided, false);

  // 验证 4 种图元模式与顶点属性
  assert.equal(model.PointCount(), 3);
  assert.equal(model.LineSegmentCount(), 1 + 3 + 2); // LINES(1) + LINE_LOOP(3) + LINE_STRIP(2)

  // 验证稀疏 normalized UNSIGNED_BYTE 顶点色：索引 1 为纯红 (255,0,0)
  const ptsMesh = model.GetMesh(1);
  assert.equal(ptsMesh.GetVertexColor(1).r, 255);
  assert.equal(ptsMesh.GetVertexColor(1).g, 0);

  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: obj => resolve(obj),
    });
  });

  let triMesh = null, pointsObj = null, lineCount = 0;
  threeObj.traverse(o => {
    if (o.isMesh) triMesh = o;
    if (o.isPoints) pointsObj = o;
    if (o.isLineSegments) lineCount++;
  });
  assert.ok(triMesh !== null);
  assert.equal(triMesh.geometry.attributes.color.itemSize, 4, 'COLOR_0 VEC4 应生成 4 分量 color attribute');
  assert.ok(Math.abs(triMesh.geometry.attributes.color.array[3] - 0.25) < 1e-5);
  assert.ok(triMesh.geometry.attributes.uv2 !== undefined, '应生成 uv2 (TEXCOORD_2)');
  assert.ok(triMesh.geometry.attributes.uv3 !== undefined, '应生成 uv3 (TEXCOORD_3)');
  assert.ok(pointsObj !== null, 'POINTS 图元应生成 THREE.Points');
  assert.equal(pointsObj.geometry.attributes.position.count, 3);
  assert.equal(lineCount, 3, 'LINES / LINE_LOOP / LINE_STRIP 均应生成 THREE.LineSegments');

  // CreateHighlightMaterial 对 MeshPhysicalMaterial / MeshBasicMaterial / PointsMaterial 均不返回 null
  assert.ok(CreateHighlightMaterial(new THREE.MeshPhysicalMaterial(), new RGBColor(255, 0, 0), false) !== null);
  assert.ok(CreateHighlightMaterial(new THREE.MeshBasicMaterial(), new RGBColor(255, 0, 0), false) !== null);
  assert.ok(CreateHighlightMaterial(new THREE.PointsMaterial(), new RGBColor(255, 0, 0), false) !== null);
});

test('ImporterGltf 与 ConvertModelToThreeObject 完整解析并映射全部 Khronos 材质扩展、灯光、相机、可见性、变体、XMP 与指针动画', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const times = new Float32Array([0, 1]);
  const colorVals = new Float32Array([1, 0, 0, 1, 0, 1, 0, 1]);
  const visVals = new Float32Array([0, 1]);
  const intensityVals = new Float32Array([2, 10]);

  const arrays = [pos, times, colorVals, visVals, intensityVals];
  let off = 0;
  const offsets = [];
  for (const a of arrays) {
    offsets.push(off);
    off += a.byteLength;
  }
  const bin = new Uint8Array(off);
  arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));

  const gltf = {
    asset: {version: '2.0', extensions: {KHR_xmp_json_ld: {packet: 0}}},
    extensionsUsed: [
      'KHR_materials_volume', 'KHR_materials_specular', 'KHR_materials_sheen',
      'KHR_materials_iridescence', 'KHR_materials_anisotropy', 'KHR_materials_dispersion',
      'KHR_materials_emissive_strength', 'KHR_materials_diffuse_transmission', 'KHR_materials_scatter',
      'KHR_lights_punctual', 'KHR_node_visibility', 'KHR_materials_variants',
      'KHR_animation_pointer', 'KHR_xmp_json_ld',
    ],
    extensionsRequired: [
      'KHR_materials_volume', 'KHR_materials_specular', 'KHR_materials_iridescence',
      'KHR_materials_emissive_strength', 'KHR_lights_punctual', 'KHR_node_visibility',
    ],
    extensions: {
      KHR_xmp_json_ld: {
        packets: [{'dc:title': {'@value': 'SpecTestAsset'}, 'dc:creator': {'@list': ['Khronos']}}],
      },
      KHR_lights_punctual: {
        lights: [
          {name: 'Sun', type: 'directional', color: [1, 0.9, 0.8], intensity: 3.5},
          {name: 'Spot', type: 'spot', color: [1, 1, 1], intensity: 50, range: 20, spot: {innerConeAngle: 0.2, outerConeAngle: 0.6}},
        ],
      },
      KHR_materials_variants: {
        variants: [{name: 'Ruby'}, {name: 'Emerald'}],
      },
    },
    cameras: [
      {name: 'MainCam', type: 'perspective', perspective: {yfov: Math.PI / 3, znear: 0.1, zfar: 500}},
    ],
    scenes: [{nodes: [0, 1, 2, 3]}],
    nodes: [
      {name: 'MeshNode', mesh: 0, extensions: {KHR_node_visibility: {visible: false}}},
      {name: 'SunNode', extensions: {KHR_lights_punctual: {light: 0}}},
      {name: 'SpotNode', extensions: {KHR_lights_punctual: {light: 1}}, translation: [0, 5, 0]},
      {name: 'CamNode', camera: 0, translation: [0, 0, 5]},
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: {POSITION: 0},
            material: 0,
            extensions: {
              KHR_materials_variants: {
                mappings: [
                  {material: 1, variants: [0]},
                  {material: 2, variants: [1]},
                ],
              },
            },
          },
        ],
      },
    ],
    materials: [
      {
        name: 'FullPhysical',
        pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 1], metallicFactor: 0.1, roughnessFactor: 0.2},
        emissiveFactor: [0.5, 0.5, 0.5],
        extensions: {
          KHR_materials_emissive_strength: {emissiveStrength: 4.5},
          KHR_materials_transmission: {transmissionFactor: 0.8},
          KHR_materials_ior: {ior: 1.45},
          KHR_materials_volume: {thicknessFactor: 1.2, attenuationDistance: 2.5, attenuationColor: [0.2, 0.8, 0.4]},
          KHR_materials_specular: {specularFactor: 0.6, specularColorFactor: [0.9, 0.8, 0.7]},
          KHR_materials_sheen: {sheenColorFactor: [0.5, 0.2, 0.8], sheenRoughnessFactor: 0.35},
          KHR_materials_iridescence: {iridescenceFactor: 0.9, iridescenceIor: 1.6, iridescenceThicknessMinimum: 120, iridescenceThicknessMaximum: 480},
          KHR_materials_anisotropy: {anisotropyStrength: 0.7, anisotropyRotation: 0.5},
          KHR_materials_dispersion: {dispersion: 0.3},
          KHR_materials_diffuse_transmission: {diffuseTransmissionFactor: 0.4, diffuseTransmissionColorFactor: [0.4, 0.9, 0.3]},
          KHR_materials_scatter: {multiscatterColor: [0.8, 0.2, 0.2], scatterDistance: 0.5, scatterAnisotropy: 0.25},
        },
      },
      {name: 'RubyMat', pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 1]}},
      {name: 'EmeraldMat', pbrMetallicRoughness: {baseColorFactor: [0, 1, 0, 1]}},
    ],
    animations: [
      {
        name: 'PointerAnim',
        channels: [
          {sampler: 0, target: {path: 'pointer', extensions: {KHR_animation_pointer: {pointer: '/materials/0/pbrMetallicRoughness/baseColorFactor'}}}},
          {sampler: 1, target: {path: 'pointer', extensions: {KHR_animation_pointer: {pointer: '/nodes/0/extensions/KHR_node_visibility/visible'}}}},
          {sampler: 2, target: {path: 'pointer', extensions: {KHR_animation_pointer: {pointer: '/extensions/KHR_lights_punctual/lights/0/intensity'}}}},
        ],
        samplers: [
          {input: 1, output: 2, interpolation: 'LINEAR'},
          {input: 1, output: 3, interpolation: 'STEP'},
          {input: 1, output: 4, interpolation: 'LINEAR'},
        ],
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1]},
      {bufferView: 2, componentType: 5126, count: 2, type: 'VEC4'},
      {bufferView: 3, componentType: 5126, count: 2, type: 'SCALAR'},
      {bufferView: 4, componentType: 5126, count: 2, type: 'SCALAR'},
    ],
    bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
    buffers: [{byteLength: bin.byteLength}],
  };

  const model = await importGlbFromJsonAndBin(gltf, bin);
  assert.equal(model.LightCount(), 2);
  assert.equal(model.CameraCount(), 1);
  assert.equal(model.MaterialVariantCount(), 2);

  // XMP 元数据解析为属性组
  let foundXmp = false;
  for (let i = 0; i < model.PropertyGroupCount(); i++) {
    const pg = model.GetPropertyGroup(i);
    if (pg.name === 'XMP Metadata') {
      foundXmp = true;
      assert.equal(pg.GetProperty(0).value, 'SpecTestAsset');
    }
  }
  assert.equal(foundXmp, true);

  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: obj => resolve(obj),
    });
  });

  // 验证 MeshPhysicalMaterial 全部扩展属性
  let meshObj = null, meshParent = null, dirLight = null, spotLight = null;
  threeObj.traverse(o => {
    if (o.isMesh) {
      meshObj = o;
      meshParent = o.parent;
    }
    if (o.isDirectionalLight) dirLight = o;
    if (o.isSpotLight) spotLight = o;
  });
  assert.ok(meshObj !== null);
  assert.equal(meshParent.visible, false, 'KHR_node_visibility visible=false 应生效');
  const mat = meshObj.material[0];
  assert.equal(mat.type, 'MeshPhysicalMaterial');
  assert.ok(Math.abs(mat.emissiveIntensity - 4.5) < 1e-5);
  assert.ok(Math.abs(mat.thickness - 1.2) < 1e-5);
  assert.ok(Math.abs(mat.attenuationDistance - 2.5) < 1e-5);
  assert.ok(Math.abs(mat.specularIntensity - 0.6) < 1e-5);
  assert.equal(mat.sheen, 1.0);
  assert.ok(Math.abs(mat.sheenRoughness - 0.35) < 1e-5);
  assert.ok(Math.abs(mat.iridescence - 0.9) < 1e-5);
  assert.ok(Math.abs(mat.iridescenceIOR - 1.6) < 1e-5);
  assert.deepEqual(mat.iridescenceThicknessRange, [120, 480]);
  assert.ok(Math.abs(mat.anisotropy - 0.7) < 1e-5);
  assert.ok(Math.abs(mat.anisotropyRotation - 0.5) < 1e-5);
  assert.ok(Math.abs(mat.dispersion - 0.3) < 1e-5);
  assert.equal(mat.userData.diffuseTransmission, 0.4);

  // 验证灯光与相机
  assert.ok(dirLight !== null && dirLight.target.position.z === -1);
  assert.ok(spotLight !== null && Math.abs(spotLight.angle - 0.6) < 1e-5 && spotLight.distance === 20);
  assert.equal(threeObj.userData.gltfCameras.length, 1);

  // 验证 KHR_materials_variants 切换与恢复
  const vc = threeObj.userData.materialVariantController;
  assert.ok(vc !== null);
  vc.setVariant(1); // Emerald (绿)
  assert.ok(meshObj.material[0].color.g > 0.9 && meshObj.material[0].color.r < 0.1);
  vc.setVariant(-1); // 恢复默认
  assert.equal(meshObj.material[0], mat);

  // 验证 KHR_animation_pointer 驱动颜色、可见性与灯光强度，并在 Reset 后恢复
  const driver = threeObj.userData.animationPointerDriver;
  assert.ok(driver !== null);
  driver.Apply(0, 1.0);
  assert.equal(meshParent.visible, true, 't=1.0 时可见性指针应切换为 true');
  assert.ok(mat.color.g > 0.9 && mat.color.r < 0.1, 't=1.0 时 baseColorFactor 指针应切换为绿色');
  assert.ok(Math.abs(dirLight.intensity - 10.0) < 1e-4, 't=1.0 时灯光强度应插值为 10');

  driver.Reset();
  assert.equal(meshParent.visible, false, 'Reset 后可见性应恢复为 false');
  assert.ok(mat.color.r > 0.9 && mat.color.g < 0.1, 'Reset 后颜色应恢复为红色');
  assert.ok(Math.abs(dirLight.intensity - 3.5) < 1e-4, 'Reset 后灯光强度应恢复为 3.5');
});

test('ExporterGltf 完整导出物理扩展材质、MASK/doubleSided、POINTS/LINES、灯光、相机并无损往返 GLB 导入', async () => {
  const model = new Model();
  const mat = new PhysicalMaterial();
  mat.name = 'AdvancedGlass';
  mat.color = new RGBColor(200, 100, 50);
  mat.metalness = 0.25;
  mat.roughness = 0.15;
  mat.doubleSided = false;
  mat.alphaTest = 0.6;
  mat.emissiveIntensity = 3.0;
  mat.clearcoat = 0.8;
  mat.transmission = 0.7;
  mat.ior = 1.65;
  mat.thickness = 0.9;
  mat.attenuationDistance = 4.0;
  mat.specularIntensity = 0.75;
  mat.sheen = 1.0;
  mat.sheenColor = new RGBColor(128, 64, 255);
  mat.sheenRoughness = 0.4;
  mat.iridescence = 0.6;
  mat.anisotropy = 0.5;
  mat.dispersion = 0.2;
  const matIdx = model.AddMaterial(mat);

  model.AddLight({name: 'KeyLight', type: 'point', color: [1, 0.8, 0.6], intensity: 25, range: 15, spot: null});
  model.AddCamera({name: 'ExportCam', type: 'orthographic', perspective: null, orthographic: {xmag: 2, ymag: 2, znear: 0.1, zfar: 100}});

  const mesh = new Mesh();
  mesh.SetName('RoundTripMesh');
  mesh.AddVertex(new Coord3D(0, 0, 0));
  mesh.AddVertex(new Coord3D(1, 0, 0));
  mesh.AddVertex(new Coord3D(0, 1, 0));
  const tri = new Triangle(0, 1, 2);
  tri.SetMaterial(matIdx);
  mesh.AddTriangle(tri);
  mesh.AddLine(new Line([0, 1]).SetMaterial(matIdx));
  mesh.AddPointSet({vertices: [0, 1, 2], colors: null, mat: matIdx, variantMaterials: null});

  const root = model.GetRootNode();
  const meshIdx = model.AddMesh(mesh);
  root.AddMeshIndex(meshIdx);
  const lightNode = new (root.constructor)();
  lightNode.SetName('LightNode');
  lightNode.SetLightIndex(0);
  root.AddChildNode(lightNode);
  const camNode = new (root.constructor)();
  camNode.SetName('CamNode');
  camNode.SetCameraIndex(0);
  root.AddChildNode(camNode);

  FinalizeModel(model);

  const exporter = new ExporterGltf();
  const expModel = new ExporterModel(model, new ExporterSettings());
  const files = [];
  await new Promise(resolve => {
    exporter.ExportContent(expModel, FileFormat.Binary, files, resolve);
  });
  assert.equal(files.length, 1);
  const glbBuf = files[0].GetBufferContent();

  const importer = new ImporterGltf();
  const reimported = await new Promise((resolve, reject) => {
    importer.Import('roundtrip.glb', 'glb', glbBuf, {
      getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
      getFileBuffer: () => null,
      getTextureBuffer: () => null,
      onSuccess: () => resolve(importer.GetModel()),
      onError: () => reject(new Error(importer.GetErrorMessage())),
      onComplete: () => {},
    });
  });

  const m2 = reimported.GetMaterial(0);
  assert.equal(m2.doubleSided, false);
  assert.ok(Math.abs(m2.alphaTest - 0.6) < 1e-5);
  assert.ok(Math.abs(m2.metalness - 0.25) < 1e-5);
  assert.ok(Math.abs(m2.roughness - 0.15) < 1e-5);
  assert.ok(Math.abs(m2.emissiveIntensity - 3.0) < 1e-5);
  assert.ok(Math.abs(m2.clearcoat - 0.8) < 1e-5);
  assert.ok(Math.abs(m2.transmission - 0.7) < 1e-5);
  assert.ok(Math.abs(m2.ior - 1.65) < 1e-5);
  assert.ok(Math.abs(m2.thickness - 0.9) < 1e-5);
  assert.ok(Math.abs(m2.specularIntensity - 0.75) < 1e-5);
  assert.equal(m2.sheen, 1.0);
  assert.ok(Math.abs(m2.iridescence - 0.6) < 1e-5);
  assert.ok(Math.abs(m2.anisotropy - 0.5) < 1e-5);
  assert.ok(Math.abs(m2.dispersion - 0.2) < 1e-5);
  assert.equal(reimported.TriangleCount(), 1);
  assert.equal(reimported.LineSegmentCount(), 1);
  assert.equal(reimported.PointCount(), 3);
  assert.equal(reimported.LightCount(), 1);
  assert.equal(reimported.CameraCount(), 1);
  assert.equal(reimported.GetCamera(0).type, 'orthographic');
});

test('ImporterGltf 与 ThreeMaterialHandler 解析 KHR_materials_scatter 规范字段并挂载散射着色器钩子', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const idx = new Uint16Array([0, 1, 2]);
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const pad4 = n => (n + 3) & ~3;
  const chunks = [
    new Uint8Array(pos.buffer),
    new Uint8Array(uv.buffer),
    new Uint8Array(idx.buffer),
    new Uint8Array(png1x1),
  ];
  let off = 0;
  const views = chunks.map(c => {
    const bv = {buffer: 0, byteOffset: off, byteLength: c.byteLength};
    off += pad4(c.byteLength);
    return bv;
  });
  const bin = new Uint8Array(off);
  chunks.forEach((c, i) => bin.set(c, views[i].byteOffset));

  const gltf = {
    asset: {version: '2.0'},
    extensionsUsed: ['KHR_materials_transmission', 'KHR_materials_volume', 'KHR_materials_scatter', 'KHR_texture_transform'],
    scenes: [{nodes: [0]}],
    nodes: [{mesh: 0}],
    meshes: [{primitives: [{attributes: {POSITION: 0, TEXCOORD_0: 1}, indices: 2, material: 0}]}],
    textures: [{source: 0}],
    images: [{bufferView: 3, mimeType: 'image/png'}],
    materials: [
      {
        name: 'ScatterMat',
        pbrMetallicRoughness: {baseColorFactor: [0, 0.25, 0.25, 1], metallicFactor: 0, roughnessFactor: 0.3},
        extensions: {
          KHR_materials_transmission: {transmissionFactor: 1.0},
          KHR_materials_volume: {attenuationDistance: 0.00005, thicknessFactor: 1.0},
          KHR_materials_scatter: {
            multiscatterColorFactor: [0.8, 0.8, 0.1],
            multiscatterColorTexture: {index: 0},
            scatterStrengthFactor: 0.75,
            scatterStrengthTexture: {
              index: 0,
              extensions: {KHR_texture_transform: {offset: [0.25, 0.5], rotation: 1.5707963, scale: [1, 1]}},
            },
            scatterAnisotropy: -0.5,
          },
        },
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC2'},
      {bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR'},
    ],
    bufferViews: views,
    buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + Buffer.from(bin).toString('base64')}],
  };

  const importer = new ImporterGltf();
  const model = await new Promise((resolve, reject) => {
    importer.Import('scatter.gltf', 'gltf', Buffer.from(JSON.stringify(gltf), 'utf8'), {
      getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
      getFileBuffer: () => null,
      getTextureBuffer: () => null,
      onSuccess: () => resolve(importer.GetModel()),
      onError: () => reject(new Error(importer.GetErrorMessage())),
      onComplete: () => {},
    });
  });

  const mat = model.GetMaterial(0);
  assert.equal(mat.type, MaterialType.Physical);
  assert.ok(Math.abs(mat.scatterStrength - 0.75) < 1e-6);
  assert.ok(Math.abs(mat.scatterAnisotropy - -0.5) < 1e-6);
  assert.ok(mat.scatterColor !== null);
  assert.ok(mat.scatterColor.r > 220 && mat.scatterColor.g > 220 && mat.scatterColor.b < 110);
  assert.ok(mat.scatterStrengthMap !== null);
  assert.ok(Math.abs(mat.scatterStrengthMap.rotation - 1.5707963) < 1e-5);
  assert.ok(mat.scatterColorMap !== null);

  const output = new ModelToThreeConversionOutput();
  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), output, {
      onTextureLoaded: () => {},
      onModelLoaded: resolve,
    });
  });
  let meshMat = null;
  threeObj.traverse(obj => {
    if (obj.isMesh && !meshMat) {
      meshMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    }
  });
  assert.ok(meshMat instanceof THREE.MeshPhysicalMaterial);
  assert.ok(meshMat.customProgramCacheKey().includes('swz-scatter'));
  assert.ok(Math.abs(meshMat.userData.scatterStrength - 0.75) < 1e-6);
  assert.ok(Math.abs(meshMat.userData.scatterAnisotropy - -0.5) < 1e-6);
});

test('KHR_materials_specular 保留大于 1 的 HDR specularColorFactor 并无损往返 GLB 导出', async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const idx = new Uint16Array([0, 1, 2]);
  const pad4 = n => (n + 3) & ~3;
  const bin = new Uint8Array(pad4(pos.byteLength) + pad4(idx.byteLength));
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(idx.buffer), pad4(pos.byteLength));

  const gltf = {
    asset: {version: '2.0'},
    extensionsUsed: ['KHR_materials_specular'],
    scenes: [{nodes: [0]}],
    nodes: [{mesh: 0}],
    meshes: [{primitives: [{attributes: {POSITION: 0}, indices: 1, material: 0}]}],
    materials: [
      {
        name: 'HdrSpec',
        pbrMetallicRoughness: {baseColorFactor: [0.1, 0.1, 0.1, 1], metallicFactor: 0, roughnessFactor: 0.4},
        extensions: {
          KHR_materials_specular: {specularFactor: 1.0, specularColorFactor: [1.0, 0.25, 2.0]},
        },
      },
    ],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR'},
    ],
    bufferViews: [
      {buffer: 0, byteOffset: 0, byteLength: pos.byteLength},
      {buffer: 0, byteOffset: pad4(pos.byteLength), byteLength: idx.byteLength},
    ],
    buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + Buffer.from(bin).toString('base64')}],
  };

  const importBuf = buf =>
    new Promise((resolve, reject) => {
      const imp = new ImporterGltf();
      imp.Import('hdr_spec.gltf', 'gltf', buf, {
        getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
        getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
        getFileBuffer: () => null,
        getTextureBuffer: () => null,
        onSuccess: () => resolve(imp.GetModel()),
        onError: () => reject(new Error(imp.GetErrorMessage())),
        onComplete: () => {},
      });
    });

  const model = await importBuf(Buffer.from(JSON.stringify(gltf), 'utf8'));
  const mat = model.GetMaterial(0);
  assert.deepEqual(mat.specularColorFactor, [1.0, 0.25, 2.0]);

  const threeObj = await new Promise(resolve => {
    ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: resolve,
    });
  });
  let meshMat = null;
  threeObj.traverse(obj => {
    if (obj.isMesh && !meshMat) meshMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
  });
  assert.ok(meshMat instanceof THREE.MeshPhysicalMaterial);
  assert.ok(Math.abs(meshMat.specularColor.r - 1.0) < 1e-5);
  assert.ok(Math.abs(meshMat.specularColor.g - 0.25) < 1e-5);
  assert.ok(Math.abs(meshMat.specularColor.b - 2.0) < 1e-5);

  const exporter = new ExporterGltf();
  const files = [];
  await new Promise(resolve => {
    exporter.ExportContent(new ExporterModel(model, new ExporterSettings()), FileFormat.Binary, files, resolve);
  });
  const roundtripped = await new Promise((resolve, reject) => {
    const imp = new ImporterGltf();
    imp.Import('hdr_spec.glb', 'glb', files[0].GetBufferContent(), {
      getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
      getFileBuffer: () => null,
      getTextureBuffer: () => null,
      onSuccess: () => resolve(imp.GetModel()),
      onError: () => reject(new Error(imp.GetErrorMessage())),
      onComplete: () => {},
    });
  });
  const rtFactor = roundtripped.GetMaterial(0).specularColorFactor;
  assert.ok(Math.abs(rtFactor[0] - 1.0) < 1e-5);
  assert.ok(Math.abs(rtFactor[1] - 0.25) < 1e-5);
  assert.ok(Math.abs(rtFactor[2] - 2.0) < 1e-5);
});

test('KHR_lights_punctual 对物理光度高强灯光执行统一曝光归一化并保持常规强度灯光不变', async () => {
  const buildGltf = lights => {
    const pos = new Float32Array([-0.6, 0, -0.6, 0.6, 0, -0.6, 0.6, 0, 0.6, -0.6, 0, 0.6]);
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const pad4 = n => (n + 3) & ~3;
    const bin = new Uint8Array(pad4(pos.byteLength) + pad4(idx.byteLength));
    bin.set(new Uint8Array(pos.buffer), 0);
    bin.set(new Uint8Array(idx.buffer), pad4(pos.byteLength));
    return {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_lights_punctual'],
      extensions: {KHR_lights_punctual: {lights}},
      scenes: [{nodes: [0, ...lights.map((_, i) => i + 1)]}],
      nodes: [
        {mesh: 0},
        ...lights.map((l, i) => ({
          translation: l.type === 'point' ? [0.1, 0.12, 0.0] : [0, 1, 0],
          extensions: {KHR_lights_punctual: {light: i}},
        })),
      ],
      meshes: [{primitives: [{attributes: {POSITION: 0}, indices: 1, material: 0}]}],
      materials: [{pbrMetallicRoughness: {baseColorFactor: [0.2, 0.5, 0.8, 1], metallicFactor: 0, roughnessFactor: 0.8}}],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR'},
      ],
      bufferViews: [
        {buffer: 0, byteOffset: 0, byteLength: pos.byteLength},
        {buffer: 0, byteOffset: pad4(pos.byteLength), byteLength: idx.byteLength},
      ],
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + Buffer.from(bin).toString('base64')}],
    };
  };

  const loadLights = async lights => {
    const imp = new ImporterGltf();
    const model = await new Promise((resolve, reject) => {
      imp.Import('lights.gltf', 'gltf', Buffer.from(JSON.stringify(buildGltf(lights)), 'utf8'), {
        getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
        getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
        getFileBuffer: () => null,
        getTextureBuffer: () => null,
        onSuccess: () => resolve(imp.GetModel()),
        onError: () => reject(new Error(imp.GetErrorMessage())),
        onComplete: () => {},
      });
    });
    const threeObj = await new Promise(resolve => {
      ConvertModelToThreeObject(model, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
        onTextureLoaded: () => {},
        onModelLoaded: resolve,
      });
    });
    const out = [];
    threeObj.traverse(o => {
      if (o.isLight) out.push(o);
    });
    return out;
  };

  // 高强物理光度灯光（如 PlaysetLightTest: dir 512.25 + point 1500）必须按统一系数等比缩放，避免死白过曝
  const hdrLights = await loadLights([
    {type: 'directional', color: [1, 1, 1], intensity: 512.25},
    {type: 'point', color: [1, 1, 1], intensity: 1500.0},
  ]);
  assert.equal(hdrLights.length, 2);
  assert.ok(hdrLights[0].userData.exposureScale < 0.01);
  assert.equal(hdrLights[0].userData.exposureScale, hdrLights[1].userData.exposureScale);
  assert.ok(Math.abs(hdrLights[1].intensity / hdrLights[0].intensity - 1500.0 / 512.25) < 1e-4);

  // 常规单位强度灯光（dir 2.0 + point 1.0）必须保持原值不受缩放
  const normalLights = await loadLights([
    {type: 'directional', color: [1, 1, 1], intensity: 2.0},
    {type: 'point', color: [1, 1, 1], intensity: 1.0},
  ]);
  assert.equal(normalLights[0].userData.exposureScale, 1.0);
  assert.equal(normalLights[0].intensity, 2.0);
  assert.equal(normalLights[1].intensity, 1.0);

  // 大场景偏心高亮局部点光（如 pirateFort: 场景因远端几何体半径很大，但 50 cd 提灯紧贴小屋墙面）必须按最近网格表面距离触发归一化
  const farPos = new Float32Array([-30, -30, -30, -29, -30, -30, -30, -29, -30]);
  const cabinPos = new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0]);
  const triIdx = new Uint16Array([0, 1, 2]);
  const pad4 = n => (n + 3) & ~3;
  const offBin = new Uint8Array(pad4(farPos.byteLength) + pad4(cabinPos.byteLength) + pad4(triIdx.byteLength));
  offBin.set(new Uint8Array(farPos.buffer), 0);
  offBin.set(new Uint8Array(cabinPos.buffer), pad4(farPos.byteLength));
  offBin.set(new Uint8Array(triIdx.buffer), pad4(farPos.byteLength) + pad4(cabinPos.byteLength));
  const offGltf = {
    asset: {version: '2.0'},
    extensionsUsed: ['KHR_lights_punctual'],
    extensions: {
      KHR_lights_punctual: {
        lights: [
          {type: 'directional', color: [1, 1, 1], intensity: 2.0},
          {type: 'point', color: [1, 1, 1], intensity: 50.0},
        ],
      },
    },
    scenes: [{nodes: [0, 1, 2, 3]}],
    nodes: [
      {mesh: 0},
      {mesh: 1},
      {extensions: {KHR_lights_punctual: {light: 0}}},
      {translation: [0.5, 0.5, 0.3], extensions: {KHR_lights_punctual: {light: 1}}},
    ],
    meshes: [
      {primitives: [{attributes: {POSITION: 0}, indices: 2, material: 0}]},
      {primitives: [{attributes: {POSITION: 1}, indices: 2, material: 0}]},
    ],
    materials: [{pbrMetallicRoughness: {baseColorFactor: [0.6, 0.4, 0.2, 1], metallicFactor: 0, roughnessFactor: 0.8}}],
    accessors: [
      {bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 1, componentType: 5126, count: 3, type: 'VEC3'},
      {bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR'},
    ],
    bufferViews: [
      {buffer: 0, byteOffset: 0, byteLength: farPos.byteLength},
      {buffer: 0, byteOffset: pad4(farPos.byteLength), byteLength: cabinPos.byteLength},
      {buffer: 0, byteOffset: pad4(farPos.byteLength) + pad4(cabinPos.byteLength), byteLength: triIdx.byteLength},
    ],
    buffers: [{byteLength: offBin.byteLength, uri: 'data:application/octet-stream;base64,' + Buffer.from(offBin).toString('base64')}],
  };
  const offImp = new ImporterGltf();
  const offModel = await new Promise((resolve, reject) => {
    offImp.Import('offcenter_lantern.gltf', 'gltf', Buffer.from(JSON.stringify(offGltf), 'utf8'), {
      getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
      getFileBuffer: () => null,
      getTextureBuffer: () => null,
      onSuccess: () => resolve(offImp.GetModel()),
      onError: () => reject(new Error(offImp.GetErrorMessage())),
      onComplete: () => {},
    });
  });
  const offThree = await new Promise(resolve => {
    ConvertModelToThreeObject(offModel, new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(), {
      onTextureLoaded: () => {},
      onModelLoaded: resolve,
    });
  });
  const offLights = [];
  offThree.traverse(o => {
    if (o.isLight) offLights.push(o);
  });
  assert.equal(offLights.length, 2);
  assert.ok(offLights[1].userData.exposureScale < 0.25, `偏心紧贴小屋的 50 cd 提灯应被归一化，实际 scale=${offLights[1].userData.exposureScale}`);
});

test('ThreeConversionStateHandler 在材质变体懒加载贴图完成后不得重复触发 onModelLoaded 销毁模型', async () => {
  const {ThreeConversionStateHandler} = await import('../../source/engine/threejs/threeconverter.js');
  let modelLoadedCount = 0;
  let textureLoadedCount = 0;
  const handler = new ThreeConversionStateHandler({
    onTextureLoaded: () => {
      textureLoadedCount += 1;
    },
    onModelLoaded: () => {
      modelLoadedCount += 1;
    },
  });

  handler.OnTextureNeeded();
  handler.OnModelLoaded({isGroup: true});
  assert.equal(modelLoadedCount, 0);

  handler.OnTextureLoaded();
  assert.equal(modelLoadedCount, 1);
  assert.equal(textureLoadedCount, 1);

  // 模拟切换 KHR_materials_variants 后新材质触发懒加载贴图
  handler.OnTextureNeeded();
  handler.OnTextureLoaded();
  assert.equal(textureLoadedCount, 2);
  assert.equal(modelLoadedCount, 1);
});

test('ShadingModel.UpdateByCamera 将主方向光偏离相机视线轴避免正视光滑平面镜面过曝', async () => {
  const {ShadingModel} = await import('../../source/engine/viewer/shadingmodel.js');
  const {Camera} = await import('../../source/engine/viewer/camera.js');
  const scene = new THREE.Scene();
  const shading = new ShadingModel(scene);
  const camera = new Camera(new Coord3D(0, 0, 10), new Coord3D(0, 0, 0), new Coord3D(0, 1, 0), 45);
  shading.UpdateByCamera(camera);

  const viewDir = new THREE.Vector3(0, 0, 1);
  const lightDir = shading.directionalLight.position.clone().normalize();
  const cosAngle = viewDir.dot(lightDir);
  // 必须保持正向照明（cos > 0.85），同时严格偏离视线轴（cos < 0.96，夹角约 23°）避免 L=V 触发 GGX 全平面过曝
  assert.ok(cosAngle > 0.85 && cosAngle < 0.96, `预期主光与视线夹角约 23°，实际 cos=${cosAngle}`);
  assert.ok(lightDir.x > 0.15 && lightDir.y > 0.25);
});

test('Draco COLOR_0 已归一化整数字段不得重复除以 255，未归一化整数字段需正确归一化', async () => {
  const heap = new ArrayBuffer(4096);
  const heapF32 = new Float32Array(heap);
  const heapU32 = new Uint32Array(heap);
  let allocPtr = 0;

  // mesh 0: normalized=true，Draco DT_FLOAT32 已输出 [1, 1, 1, 1]（模拟 Deep Space Network 70-meter 底座）
  // mesh 1: normalized=false，Draco DT_FLOAT32 输出原始 uint8 [255, 128, 0, 255]
  const mockMeshes = [
    {
      normalized: true,
      color: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    },
    {
      normalized: false,
      color: [255, 128, 0, 255, 255, 128, 0, 255, 255, 128, 0, 255],
    },
  ];
  let decodeIdx = 0;

  const mockDraco = {
    TRIANGULAR_MESH: 1,
    DT_UINT8: 2,
    DT_UINT16: 4,
    DT_FLOAT32: 9,
    HEAPF32: heapF32,
    HEAPU32: heapU32,
    _malloc(bytes) {
      const p = allocPtr;
      allocPtr += (bytes + 15) & ~15;
      return p;
    },
    _free() {},
    destroy() {},
    DecoderBuffer: class {
      Init() {}
    },
    Mesh: class {
      constructor() {
        this.cfg = null;
      }
      num_points() {
        return 3;
      }
      num_faces() {
        return 1;
      }
    },
    Decoder: class {
      GetEncodedGeometryType() {
        return 1;
      }
      DecodeBufferToMesh(_buf, mesh) {
        mesh.cfg = mockMeshes[decodeIdx++];
        return {ok: () => true};
      }
      GetAttributeByUniqueId(mesh, id) {
        if (id === 0) {
          return {num_components: () => 3, data_type: () => 9, normalized: () => false};
        }
        return {num_components: () => 4, data_type: () => 2, normalized: () => mesh.cfg.normalized};
      }
      GetAttributeDataArrayForAllPoints(mesh, attr, _dt, _size, ptr) {
        const vals = attr.num_components() === 3 ? [0, 0, 0, 1, 0, 0, 0, 1, 0] : mesh.cfg.color;
        heapF32.set(vals, ptr / 4);
      }
      GetTrianglesUInt32Array(_mesh, _size, ptr) {
        heapU32.set([0, 1, 2], ptr / 4);
      }
    },
  };

  const dummyBin = Buffer.from([1, 2, 3, 4]).toString('base64');
  const gltf = {
    asset: {version: '2.0'},
    extensionsUsed: ['KHR_draco_mesh_compression'],
    extensionsRequired: ['KHR_draco_mesh_compression'],
    scenes: [{nodes: [0, 1]}],
    nodes: [{mesh: 0}, {mesh: 1}],
    meshes: [
      {
        name: 'NormalizedWhite',
        primitives: [
          {
            attributes: {POSITION: 0, COLOR_0: 1},
            extensions: {KHR_draco_mesh_compression: {bufferView: 0, attributes: {POSITION: 0, COLOR_0: 1}}},
          },
        ],
      },
      {
        name: 'UnnormalizedOrange',
        primitives: [
          {
            attributes: {POSITION: 0, COLOR_0: 1},
            extensions: {KHR_draco_mesh_compression: {bufferView: 0, attributes: {POSITION: 0, COLOR_0: 1}}},
          },
        ],
      },
    ],
    accessors: [
      {componentType: 5126, count: 3, type: 'VEC3'},
      {componentType: 5121, count: 3, type: 'VEC4', normalized: true},
    ],
    bufferViews: [{buffer: 0, byteOffset: 0, byteLength: 4}],
    buffers: [{byteLength: 4, uri: 'data:application/octet-stream;base64,' + dummyBin}],
  };

  const imp = new ImporterGltf();
  imp.gltfExtensions.draco = mockDraco;
  imp.gltfExtensions.LoadLibraries = (_g, cb) => cb.onSuccess();
  const model = await new Promise((resolve, reject) => {
    imp.Import('draco_vcol.gltf', 'gltf', Buffer.from(JSON.stringify(gltf), 'utf8'), {
      getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
      getFileBuffer: () => null,
      getTextureBuffer: () => null,
      onSuccess: () => resolve(imp.GetModel()),
      onError: () => reject(new Error(imp.GetErrorMessage())),
      onComplete: () => {},
    });
  });

  const cNorm = model.GetMesh(0).GetVertexColor(0);
  assert.deepEqual([cNorm.r, cNorm.g, cNorm.b], [255, 255, 255], '已归一化的 Draco UINT8 白色顶点色不得二次除以 255 变黑');

  const cRaw = model.GetMesh(1).GetVertexColor(0);
  assert.equal(cRaw.r, 255);
  assert.ok(cRaw.g >= 180 && cRaw.g <= 195, `未归一化 Draco UINT8 128 经线性转 sRGB 应约 188，实际 ${cRaw.g}`);
  assert.equal(cRaw.b, 0);
});

test('Phong 白色漫反射面在正对光源时仍有高光余量', async () => {
  const {ShadingModel} = await import('../../source/engine/viewer/shadingmodel.js');
  const previous = THREE.ColorManagement.enabled;
  try {
    THREE.ColorManagement.enabled = false;
    const lights = new ShadingModel(new THREE.Scene());
    lights.UpdateShading();
    const peak = [lights.ambientLight, lights.directionalLight]
      .reduce((sum, light) => sum + light.color.r * light.intensity / Math.PI, 0);
    // Three.js 默认 Phong 镜面色为 0x111111，光泽度 30，半程向量与法向平行时取得峰值。
    const specular = lights.directionalLight.color.r * (17 / 255) * (30 / 2 + 1) / 4;
    assert.ok(peak + specular < 1 && peak > 0.8);
  } finally {
    THREE.ColorManagement.enabled = previous;
  }
});

test('高反光白色 Phong 材质的镜面峰值保留表面层次且不改写本征色', async () => {
  const model = new Model(), mesh = new Mesh();
  const material = new PhongMaterial();
  material.color = new RGBColor(255, 255, 255);
  material.specular = new RGBColor(161, 161, 161);
  material.shininess = 0.197;
  for (const p of [[0,0,0], [1,0,0], [0,1,0]]) mesh.AddVertex(new Coord3D(...p));
  const face = new Triangle(0, 1, 2);
  face.SetMaterial(model.AddMaterial(material));
  mesh.AddTriangle(face);
  model.AddMeshToRootNode(mesh);
  FinalizeModel(model);
  const root = await new Promise(resolve => ConvertModelToThreeObject(model,
    new ModelToThreeConversionParams(), new ModelToThreeConversionOutput(),
    {onTextureLoaded: () => {}, onModelLoaded: resolve}));
  const rendered = root.children[0].material[0];
  const {PhongLight} = await import('../../source/engine/threejs/threeutils.js');
  const specular = rendered.specular.r * (rendered.shininess / 2 + 1) / 4;
  assert.ok(specular > 0 && (PhongLight.ambient + PhongLight.directional * (1 + specular)) / 255 < 1);
  assert.equal(material.specular.r, 161);
  assert.equal(rendered.color.r, 1);
});
