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
import {PhongMaterial, PhysicalMaterial} from '../../source/engine/model/material.js';
import {Mesh} from '../../source/engine/model/mesh.js';
import {Model} from '../../source/engine/model/model.js';
import {Triangle} from '../../source/engine/model/triangle.js';
import {FinalizeModel} from '../../source/engine/model/modelfinalization.js';
import {
  ConvertModelToThreeObject,
  ModelToThreeConversionOutput,
  ModelToThreeConversionParams,
} from '../../source/engine/threejs/threeconverter.js';
import {ImporterThree3mf} from '../../source/engine/import/importerthree.js';
import {ImporterFcstd} from '../../source/engine/import/importerfcstd.js';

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
