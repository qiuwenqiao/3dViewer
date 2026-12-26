//////////////////////////////////////////////////////////////////////////
//Desc:  验证镜像、测量、节点可见性、动画切换和 glTF 往返数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {ImporterGltf} from '../../source/engine/import/importergltf.js';
import {Importer, ImportSettings} from '../../source/engine/import/importer.js';
import {ImporterFile, ImporterFileList, InputFilesFromUrls} from '../../source/engine/import/importerfiles.js';
import {ExporterModel} from '../../source/engine/export/exportermodel.js';
import {ExporterGltf} from '../../source/engine/export/exportergltf.js';
import {ExporterObj} from '../../source/engine/export/exporterobj.js';
import {ExporterStl} from '../../source/engine/export/exporterstl.js';
import {FileFormat, FileSource} from '../../source/engine/io/fileutils.js';
import {RGBColor} from '../../source/engine/model/color.js';
import {CalculateVolume} from '../../source/engine/model/quantities.js';
import {IsTwoManifold} from '../../source/engine/model/modelutils.js';
import {ConvertModelToThreeObject, ModelToThreeConversionParams, ModelToThreeConversionOutput} from '../../source/engine/threejs/threeconverter.js';
import {Viewer} from '../../source/engine/viewer/viewer.js';
import {ViewerMainModel, EdgeSettings, IntersectionMode} from '../../source/engine/viewer/viewermodel.js';
import {MeasureTool} from '../../source/website/measuretool.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  构造多个节点共享网格的 glTF，默认使用单位直角三角形。
//Params: [IN] nodes 场景根节点列表
//        [IN] positions 按三角形排列的顶点坐标，分量范围为 0 到 1
//Result: 返回场景和追加浮点访问器的方法
function fixture(nodes = [{mesh: 0}], positions = [0,0,0, 1,0,0, 0,1,0]) {
  const gltf = {
    asset: {version: '2.0'}, scene: 0, scenes: [{nodes: nodes.map((_, i) => i)}], nodes,
    meshes: [{primitives: [{attributes: {POSITION: 0}, material: 0}]}], materials: [{}],
    bufferViews: [], accessors: [], buffers: [],
  };

  //////////////////////////////////////////////////////////////////////////
  //Desc:  追加一个独立内嵌缓冲区并建立访问器。
  //Params: [IN] values 浮点数据
  //        [IN] type 访问器类型
  //        [IN] bounds 坐标或时间范围
  //Result: 访问器索引
  function add(values, type, bounds = {}) {
    const bytes = Buffer.from(new Float32Array(values).buffer);
    const index = gltf.buffers.length;
    gltf.buffers.push({byteLength: bytes.length, uri: 'data:application/octet-stream;base64,' + bytes.toString('base64')});
    gltf.bufferViews.push({buffer: index, byteLength: bytes.length});
    gltf.accessors.push({bufferView: index, componentType: 5126, type, count: values.length / (type === 'SCALAR' ? 1 : Number(type.at(-1))), ...bounds});
    return index;
  }
  add(positions, 'VEC3', {min: [0,0,0], max: [1,1,positions.length === 9 ? 0 : 1]});
  return {gltf, add};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  通过正式导入器读取内存模型。
//Params: [IN] data glTF 对象或 GLB 二进制
//Result: 完成解析和网格整理的模型，解析失败时拒绝
function read(data) {
  const importer = new ImporterGltf();
  const ext = data instanceof ArrayBuffer ? 'glb' : 'gltf';
  const bytes = ext === 'glb' ? data : new TextEncoder().encode(JSON.stringify(data)).buffer;
  return new Promise((resolve, reject) => importer.Import('test.' + ext, ext, bytes, {
    getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
    getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
    getFileBuffer: () => null,
    onSuccess: () => resolve(importer.GetModel()),
    onError: () => reject(new Error(importer.GetErrorMessage())),
    onComplete: () => {},
  }));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  生成可供拾取及动画测试的场景树。
//Params: [IN] model 解析后的模型
//Result: 转换完成的 Three.js 根节点
function convert(model) {
  return new Promise(resolve => ConvertModelToThreeObject(model, new ModelToThreeConversionParams(),
    new ModelToThreeConversionOutput(), {onTextureLoaded: () => {}, onModelLoaded: resolve}));
}

test('URL 中编码的百分号只解码一次', () => {
  const files = new ImporterFileList();
  files.FillFromInputFiles(InputFilesFromUrls(['https://example.org/100%25.glb', 'https://example.org/x%2520y.glb']));
  assert.deepEqual(files.GetFiles().map(f => f.name), ['100%.glb', 'x%20y.glb']);
});

test('镜像封闭件体积相加，导出 STL 后两个底面均朝外', async () => {
  const vertices = [[0,0,0], [1,0,0], [0,1,0], [0,0,1]];
  const {gltf} = fixture([{mesh: 0}, {mesh: 0, translation: [3,0,0], scale: [-1,1,1]}],
    [0,2,1, 0,1,3, 0,3,2, 1,2,3].flatMap(i => vertices[i]));
  const model = await read(gltf);
  assert.ok(IsTwoManifold(model));
  const files = [];
  new ExporterStl().ExportContent(new ExporterModel(model), FileFormat.Binary, files, () => {});
  const stl = new DataView(files[0].GetBufferContent());
  assert.deepEqual([CalculateVolume(model).toFixed(6), stl.getFloat32(92, true), stl.getFloat32(292, true)], ['0.333333', -1, -1]);
});

test('拉伸斜面后测量面夹角使用世界坐标下的实际法线', t => {
  const V = THREE.Vector3;
  const tool = new MeasureTool(null, {backgroundIsEnvMap: true});
  const values = [];
  const original = globalThis.document;
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  globalThis.document = {createElement: () => ({classList: {add() {}}, appendChild() {}})};
  tool.panel = {style: {}, appendChild(el) { if (el.innerHTML) values.push(el.innerHTML); }};
  for (const pts of [[new V(), new V(0,1,0), new V(-1,0,1)], [new V(), new V(1,0,0), new V(0,1,0)]]) {
    const mesh = new THREE.Mesh(new THREE.BufferGeometry().setFromPoints(pts), new THREE.MeshBasicMaterial());
    mesh.scale.x = 2;
    mesh.updateMatrixWorld();
    const tri = new THREE.Triangle(...pts.map(p => p.clone().applyMatrix4(mesh.matrixWorld)));
    const n = tri.getNormal(new V());
    const ray = new THREE.Raycaster(tri.getMidpoint(new V()).addScaledVector(n, 3), n.clone().negate());
    const hit = ray.intersectObject(mesh)[0];
    tool.markers.push({GetIntersection: () => hit});
  }
  tool.UpdatePanel();
  assert.equal(values.at(-1), '26.6°');
});

test('父节点隐藏的构件不遮挡拾取、不扩大取景范围、没有可见边线', async () => {
  const extensions = {KHR_node_visibility: {visible: false}};
  const {gltf} = fixture([{mesh: 0, translation: [0,0,1], extensions}, {mesh: 0}, {mesh: 0, translation: [100,0,0], extensions}]);
  gltf.extensionsUsed = ['KHR_node_visibility'];
  const vm = new ViewerMainModel(new THREE.Scene());
  vm.SetMainObject(await convert(await read(gltf)));
  vm.SetEdgeSettings(new EdgeSettings(true, new RGBColor(0,0,0), 1));
  vm.UpdateWorldMatrix();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 20);
  camera.position.set(0.2, 0.2, 4);
  camera.updateMatrixWorld();
  const hit = vm.GetMeshIntersectionUnderMouse(IntersectionMode.MeshOnly, {x: 50, y: 50}, camera, 100, 100);
  const edges = [];
  vm.EnumerateEdges(edge => edges.push(edge.visible));
  assert.deepEqual([hit.point.z, vm.GetBoundingBox(() => true).max.x, edges.filter(Boolean).length], [0, 1, 1]);
});

test('从隐藏动画切换到平移动画时恢复节点和边线可见性', async () => {
  const {gltf, add} = fixture([{mesh: 0, extensions: {KHR_node_visibility: {visible: true}}}]);
  gltf.extensionsUsed = ['KHR_node_visibility', 'KHR_animation_pointer'];
  const input = add([0,1], 'SCALAR', {min: [0], max: [1]});
  gltf.animations = [{
    samplers: [{input, output: add([0,1], 'SCALAR'), interpolation: 'STEP'}],
    channels: [{sampler: 0, target: {path: 'pointer', extensions: {KHR_animation_pointer: {pointer: '/nodes/0/extensions/KHR_node_visibility/visible'}}}}],
  }, {
    samplers: [{input, output: add([0,0,0,1,0,0], 'VEC3')}],
    channels: [{sampler: 0, target: {node: 0, path: 'translation'}}],
  }];
  const viewer = new Viewer();
  viewer.mainModel = new ViewerMainModel(new THREE.Scene());
  viewer.shadingModel = {SetShadingType() {}};
  viewer.Render = () => {};
  viewer.SetMainObject(await convert(await read(gltf)));
  viewer.mainModel.SetEdgeSettings(new EdgeSettings(true, new RGBColor(0,0,0), 1));
  let node, edge;
  viewer.mainModel.EnumerateMeshes(m => { node = m.parent; });
  viewer.mainModel.EnumerateEdges(e => { edge = e; });
  viewer.SetActiveAnimation(0);
  viewer.SetAnimationTime(0.5);
  const hidden = [node.visible, edge.visible];
  viewer.SetActiveAnimation(1);
  viewer.SetAnimationTime(0.5);
  assert.deepEqual([hidden, node.visible, edge.visible, node.position.x], [[false, false], true, true, 0.5]);
});

test('GLB 保留四套纹理坐标、钳位采样和顶点透明度', async () => {
  const {gltf, add} = fixture();
  const attrs = gltf.meshes[0].primitives[0].attributes;
  for (let i = 0; i < 4; i++) {
    attrs['TEXCOORD_' + i] = add([i / 4,0.25, 1,0, 0,1], 'VEC2');
  }
  attrs.COLOR_0 = add([1,0,0,0.25, 0,1,0,0.5, 0,0,1,1], 'VEC4');
  gltf.materials = [{alphaMode: 'BLEND', pbrMetallicRoughness: {baseColorTexture: {index: 0}}, occlusionTexture: {index: 0, texCoord: 1}}];
  gltf.samplers = [{wrapT: 33071}];
  gltf.textures = [{source: 0, sampler: 0}];
  gltf.images = [{uri: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='}];
  const files = [];
  new ExporterGltf().ExportContent(new ExporterModel(await read(gltf)), FileFormat.Binary, files, () => {});
  const result = await read(files[0].GetBufferContent());
  const mesh = result.GetMesh(0);
  assert.equal(result.GetMaterial(0).diffuseMap.wrapT, 33071);
  assert.deepEqual([mesh.GetTextureUV(0).y, mesh.TextureUV1Count(), mesh.TextureUV2Count(), mesh.TextureUV3Count(),
    mesh.GetVertexColorAlpha(0)], [0.25, 3, 3, 3, 0.25]);
  assert.deepEqual([mesh.GetTextureUV1(0).x, mesh.GetTextureUV2(0).x, mesh.GetTextureUV3(0).x], [0.25, 0.5, 0.75]);
});

test('点和线的顶点透明度经过 GLB 往返后保持原值', async () => {
  const {gltf, add} = fixture();
  const attributes = {POSITION: 0, COLOR_0: add([1,0,0,0.25, 0,1,0,0.5, 0,0,1,1], 'VEC4')};
  gltf.materials[0].alphaMode = 'BLEND';
  gltf.meshes[0].primitives = [0, 3].map(mode => ({mode, material: 0, attributes}));
  const files = [];
  new ExporterGltf().ExportContent(new ExporterModel(await read(gltf)), FileFormat.Binary, files, () => {});
  const mesh = (await read(files[0].GetBufferContent())).GetMesh(0);
  assert.equal(mesh.GetVertexColorAlpha(mesh.GetPointSet(0).colors[0]), 0.25);
  assert.equal(mesh.GetVertexColorAlpha(mesh.GetLine(0).GetVertexColors()[1]), 0.5);
});

test('OBJ 引用的两份 MTL 各自解析同名贴图，导出 GLB 后仍是两张图', async () => {
  const importer = new Importer();
  const entries = {
    'model.obj': 'mtllib left/a.mtl\nmtllib right/b.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl A\nf 1 2 3\nusemtl B\nf 3 2 1',
    'left/a.mtl': 'newmtl A\nmap_Kd paint.png',
    'right/b.mtl': 'newmtl B\nmap_Kd paint.png',
    'left/paint.png': 'left pixels',
    'right/paint.png': 'right pixels',
  };
  for (const [path, data] of Object.entries(entries)) {
    const file = new ImporterFile(path, FileSource.Decompressed, null);
    file.SetContent(new TextEncoder().encode(data).buffer);
    importer.GetFileList().AddFile(file);
  }
  const model = await new Promise((resolve, reject) => importer.ImportLoadedFiles(new ImportSettings(), {
    onImportSuccess: result => resolve(result.model), onImportError: reject,
  }));
  const files = [];
  new ExporterGltf().ExportContent(new ExporterModel(model), FileFormat.Binary, files, () => {});
  const result = await read(files[0].GetBufferContent());
  for (const exporter of [new ExporterGltf(), new ExporterObj()]) {
    const output = [];
    exporter.ExportContent(new ExporterModel(model), FileFormat.Text, output, () => {});
    const images = output.filter(file => file.GetName().endsWith('.png'));
    assert.deepEqual(images.map(file => file.GetTextContent()), ['left pixels', 'right pixels']);
    assert.equal(new Set(images.map(file => file.GetName())).size, 2);
    for (const image of images) {
      assert.ok(output[0].GetTextContent().includes(image.GetName()));
    }
  }
  for (const obj of [model, result]) {
    const pixels = [0, 1].map(i => new TextDecoder().decode(obj.GetMaterial(i).diffuseMap.buffer));
    assert.deepEqual(pixels, ['left pixels', 'right pixels']);
  }
});
