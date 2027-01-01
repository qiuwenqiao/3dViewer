//////////////////////////////////////////////////////////////////////////
//Desc:  验证网格导入、镜像、测量、节点可见性、动画切换和 glTF 往返数据。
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
import {ImporterObj} from '../../source/engine/import/importerobj.js';
import {ImporterOcct} from '../../source/engine/import/importerocct.js';
import {ColorToMaterialConverter} from '../../source/engine/import/importerutils.js';
import {Model} from '../../source/engine/model/model.js';
import {ImporterPly} from '../../source/engine/import/importerply.js';
import {ImporterOff} from '../../source/engine/import/importeroff.js';
import {ImporterStl} from '../../source/engine/import/importerstl.js';
import {CalculateSurfaceArea, CalculateVolume} from '../../source/engine/model/quantities.js';
import {GetBoundingBox, IsTwoManifold} from '../../source/engine/model/modelutils.js';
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
//Params: [IN] data glTF 对象、文本或二进制数据
//        [IN] ext 文件扩展名
//Result: 完成解析和网格整理的模型，解析失败时拒绝
function read(data, ext = data instanceof ArrayBuffer ? 'glb' : 'gltf') {
  const importer = new ({glb: ImporterGltf, gltf: ImporterGltf, obj: ImporterObj, off: ImporterOff, ply: ImporterPly, stl: ImporterStl})[ext]();
  const bytes = data instanceof ArrayBuffer ? data : new TextEncoder().encode(typeof data === 'string' ? data : JSON.stringify(data)).buffer;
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

test('零件网格保留共享顶点索引、法线和各面材质，避免按三角形重复展开', async () => {
  const model = new Model();
  const source = {
    attributes: {
      position: {array: new Float32Array([0,0,0, 2,0,0, 2,3,0, 0,3,0])},
      normal: {array: new Float32Array([0,0,1, 0,0,1, 0,0,1, 0,0,1])},
    },
    index: {array: new Uint32Array([0,1,2, 0,2,3])},
    brep_faces: [{first: 0, last: 0, color: [1,0,0]}, {first: 1, last: 1, color: [0,1,0]}],
  };
  const colors = new ColorToMaterialConverter(model);
  colors.GetMaterialIndex(0, 255, 0);
  const mesh = new ImporterOcct().ImportMesh(source, colors);
  model.GetRootNode().AddMeshIndex(model.AddMesh(mesh));
  assert.equal(CalculateSurfaceArea(mesh), 6);
  assert.equal(mesh.GetTriangle(1).n2, 3);
  assert.equal(mesh.GetNormal(3).z, 1);
  assert.equal(mesh.Clone().GetTriangle(1).mat, 0);
  const root = await convert(model);
  const surfaces = [];
  root.traverse(o => { if (o.isMesh) surfaces.push(o); });
  assert.equal(surfaces.length, 1);
  const {geometry, material} = surfaces[0];
  assert.equal(geometry.attributes.position.count, 4);
  assert.deepEqual([...geometry.index.array], [0,2,3, 0,1,2]);
  assert.deepEqual([...source.index.array], [0,1,2, 0,2,3]);
  assert.deepEqual([...geometry.attributes.normal.array], [...source.attributes.normal.array]);
  assert.deepEqual(geometry.groups.map(g => [g.start, g.count, material[g.materialIndex].color.getHex()]),
    [[0,3,0x00ff00], [3,3,0xff0000]]);
});

test('URL 中编码的百分号只解码一次', () => {
  const files = new ImporterFileList();
  files.FillFromInputFiles(InputFilesFromUrls(['https://example.org/100%25.glb', 'https://example.org/x%2520y.glb']));
  assert.deepEqual(files.GetFiles().map(f => f.name), ['100%.glb', 'x%20y.glb']);
});

test('纯 CR 换行的 ASCII STL 完整加载 20 毫米立方体', async () => {
  const corners = ['0 0 0', '20 0 0', '20 20 0', '0 20 0', '0 0 20', '20 0 20', '20 20 20', '0 20 20'];
  const lines = ['solid cube'];
  for (const [a,b,c,d] of [[0,3,2,1], [4,5,6,7], [0,1,5,4], [1,2,6,5], [2,3,7,6], [3,0,4,7]]) {
    for (const face of [[a,b,c], [a,c,d]]) {
      lines.push('facet normal 0 0 0', 'outer loop', ...face.map(i => 'vertex ' + corners[i]), 'endloop', 'endfacet');
    }
  }
  lines.push('endsolid cube');
  const mesh = (await read(lines.join('\r'), 'stl')).GetMesh(0);
  const {min, max} = GetBoundingBox(mesh);
  assert.deepEqual([mesh.TriangleCount(), mesh.VertexCount()], [12, 36]);
  assert.deepEqual([min.x, min.y, min.z, max.x, max.y, max.z], [0, 0, 0, 20, 20, 20]);
});

test('ASCII STL 的 HalfDonut 混用大小写时保留末尾两面和实体名原文', async () => {
  const model = await read([
    'SoLiD HalfDonut.stl',
    'facet normal 0 -1 0', 'outer loop', 'vertex 0 0 0', 'vertex 1 0 0', 'vertex 0 0 1', 'ENDLOOP', 'ENDFACET',
    'FACET NORMAL 0 -1 0', 'outer loop', 'vertex 1 0 0', 'VERTEX 1 0 1', 'vertex 0 0 1', 'ENDLOOP', 'ENDFACET',
    'ENDSOLID HalfDonut.stl',
  ].join('\n'), 'stl');
  const mesh = model.GetMesh(0);
  assert.equal(mesh.GetName(), 'HalfDonut.stl');
  assert.equal(mesh.TriangleCount(), 2);
  assert.ok(Math.abs(CalculateSurfaceArea(model) - 1) < 1e-12);
  assert.equal(mesh.GetNormal(mesh.GetTriangle(1).n0).y, -1);
});

test('ASCII STL 的多个 solid 保留各自名称、网格和顶点范围', async () => {
  const lines = [];
  for (const [name, z] of [['left foot', 0], ['head', 12]]) {
    lines.push('solid ' + name, 'facet normal 0 0 1', 'outer loop',
      'vertex 0 0 ' + z, 'vertex 1 0 ' + z, 'vertex 0 1 ' + z,
      'endloop', 'endfacet', 'endsolid ' + name);
  }
  const model = await read(lines.join('\n'), 'stl');
  assert.equal(model.MeshCount(), 2);
  assert.equal(model.MeshInstanceCount(), 2);
  for (const [i, name] of ['left foot', 'head'].entries()) {
    const mesh = model.GetMesh(i);
    assert.equal(mesh.GetName(), name);
    assert.equal(mesh.TriangleCount(), 1);
    assert.equal(GetBoundingBox(mesh).min.z, i * 12);
  }
});

test('ASCII STL 的四顶点 facet 完整覆盖竖直矩形，两侧不重叠且法线一致', async () => {
  const model = await read([
    'solid panel', 'facet normal 1 0 0',
    'vertex 10 20 0', 'vertex 10 20 10', 'vertex 10 10 10', 'vertex 10 10 0',
    'endfacet', 'endsolid panel',
  ].join('\n'), 'stl');
  const mesh = model.GetMesh(0);
  assert.equal(mesh.TriangleCount(), 2);
  assert.equal(CalculateSurfaceArea(model), 100);
  const used = new Set();
  for (let i = 0; i < 2; ++i) {
    const t = mesh.GetTriangle(i);
    assert.equal(mesh.GetNormal(t.n0).x, 1);
    for (const v of [t.v0, t.v1, t.v2]) used.add(v);
  }
  assert.equal(used.size, 4);
});

test('ASCII STL 未闭合的面不能被下一个 facet 或 solid 覆盖', async () => {
  for (const next of ['', 'solid next\n']) {
    const text = 'solid part\nfacet normal 0 0 1\nvertex 0 0 0\n' + next +
      'facet normal 0 0 1\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendfacet\nendsolid';
    await assert.rejects(read(text, 'stl'), /Incomplete STL facet/);
  }
});

//////////////////////////////////////////////////////////////////////////
//Desc:  生成含指定坐标和属性字的 STL，便于同一组几何条件覆盖两种编码。
//Params: [IN] faces 每面依次为三个顶点的九个坐标
//        [IN] binary 为 true 时写入小端二进制记录
//        [IN] attributes 各面的二进制属性字，默认值为零
//Result: 可供导入的文本或二进制缓冲区
function stlFacets(faces, binary, attributes = []) {
  if (!binary) {
    return ['solid Test', ...faces.flatMap(coords => [
      'facet normal 0 0 1', 'outer loop',
      ...[0, 3, 6].map(i => 'vertex ' + coords.slice(i, i + 3).join(' ')),
      'endloop', 'endfacet',
    ]), 'endsolid Test'].join('\n');
  }
  const bytes = new ArrayBuffer(84 + faces.length * 50);
  const view = new DataView(bytes);
  view.setUint32(80, faces.length, true);
  for (const [i, coords] of faces.entries()) {
    coords.forEach((value, j) => view.setFloat32(96 + i * 50 + j * 4, value, true));
    view.setUint16(132 + i * 50, attributes[i] ?? 0, true);
  }
  return bytes;
}

for (const binary of [false, true]) {
  const kind = binary ? '二进制' : 'ASCII';
  test(kind + ' STL 的共线面不产生伪边线、孤立顶点或错误的取景范围', async () => {
    const bytes = stlFacets([
      [10,20,30, 20,40,60, 15,30,45],
      [0,0,0, 2,0,0, 0,1,0],
    ], binary, [31, 31 << 10]);
    if (binary) new Uint8Array(bytes).set([...new TextEncoder().encode('COLOR='), 90,100,110,255]);
    const model = await read(bytes, 'stl');
    const mesh = model.GetMesh(0);
    assert.equal(mesh.TriangleCount(), 1);
    assert.equal(mesh.VertexCount(), 3);
    assert.equal(GetBoundingBox(mesh).max.x, 2);
    assert.equal(mesh.GetNormal(mesh.GetTriangle(0).n0).z, 1);
    if (binary) assert.deepEqual(model.GetMaterial(mesh.GetTriangle(0).mat).color, new RGBColor(0,0,255));
    const root = await convert(model);
    let edges = 0;
    root.traverse(obj => {
      if (obj.isMesh) edges += new THREE.EdgesGeometry(obj.geometry).attributes.position.count / 2;
    });
    assert.equal(edges, 3);
  });

  test(kind + ' STL 的重复外壳只计一次面积和体积，起始顶点轮换也不重复绘制', async () => {
    // 037 的两份闭合网格完全相同，202 还存在首个顶点不同的同向重复面。
    const faces = [
      [0,0,0, 0,1,0, 1,0,0], [0,0,0, 1,0,0, 0,0,1],
      [0,0,0, 0,0,1, 0,1,0], [1,0,0, 0,1,0, 0,0,1],
    ];
    const model = await read(stlFacets([...faces, ...faces, [0,1,0, 1,0,0, 0,0,0]], binary), 'stl');
    assert.equal(model.TriangleCount(), 4);
    assert.equal(model.GetMesh(0).VertexCount(), 12);
    assert.ok(Math.abs(CalculateSurfaceArea(model) - (3 + Math.sqrt(3)) / 2) < 1e-12);
    assert.equal(CalculateVolume(model), 1 / 6);
  });

  test(kind + ' STL 的非法坐标不能进入网格并污染测量结果', async () => {
    const bad = binary ? NaN : 'blah';
    const input = stlFacets([[0,0,0, 1,0,0, 0,1,0], [0,0,1, 0,0,bad, 0,1,1]], binary);
    await assert.rejects(read(input, 'stl'), /Invalid STL vertex/);
  });

  test(kind + ' STL 跳过重合顶点面且保留后续微小面、包围盒和面色', async () => {
    const input = stlFacets([
      [90,0,0, 90,0,0, 20,0,0], [0,0,0, 1,0,0, 0,1e-10,0],
    ], binary, [31, 31 << 10]);
    if (binary) new Uint8Array(input).set([...new TextEncoder().encode('COLOR='), 1, 2, 3, 255]);
    const model = await read(input, 'stl');
    const mesh = model.GetMesh(0);
    assert.deepEqual([mesh.TriangleCount(), mesh.VertexCount(), GetBoundingBox(mesh).max.x], [1, 3, 1]);
    assert.ok(Math.abs(mesh.GetNormal(mesh.GetTriangle(0).n0).z - 1) < 1e-12);
    if (binary) {
      assert.equal(model.MaterialCount(), 1);
      assert.deepEqual(model.GetMaterial(mesh.GetTriangle(0).mat).color, new RGBColor(0, 0, 255));
    }
  });
}

test('058 号二进制 STL 的极薄有效面保留法线和实际面积', async () => {
  // 三条边长度已无法区分窄三角形与直线，但第三个顶点仍有可表示的高度差。
  const model = await read(stlFacets([[
    0.2030373364686966, 0.36000001430511475, 0.03200000151991844,
    0.35200002789497375, 0.36000001430511475, 0.03200000151991844,
    -0.20303331315517426, 0.36000001430511475, 0.03199999779462814,
  ]], true), 'stl');
  const mesh = model.GetMesh(0);
  assert.equal(mesh.TriangleCount(), 1);
  assert.equal(mesh.GetNormal(mesh.GetTriangle(0).n0).y, 1);
  assert.ok(Math.abs(CalculateSurfaceArea(model) - 2.77464634601543e-10) < 1e-22);
});

test('ASCII STL 完全共线的多边形不扩大后续有效面的包围盒', async () => {
  const text = stlFacets([[0,0,0, 1,0,0, 0,1,0]], false);
  const panel = ['facet normal 0 0 0', 'vertex 8 0 0', 'vertex 9 0 0', 'vertex 10 0 0',
    'vertex 11 0 0', 'endfacet'].join('\n');
  const model = await read(text.replace('facet normal', panel + '\nfacet normal'), 'stl');
  assert.equal(model.TriangleCount(), 1);
  assert.equal(model.GetMesh(0).VertexCount(), 3);
  assert.equal(GetBoundingBox(model).max.x, 1);
});

test('ASCII STL 紧凑面记录保留同一行的多个面、混合大小写和实体名称', async () => {
  const text = [
    'solid QFN facet 20',
    'facet normal 0 0 1 outer loop vertex 0 0 0 vertex 2 0 0 vertex 0 1 0 endloop endfacet FACET normal 0 0 1',
    'outer loop VERTEX 0 0 1 vertex 2 0 1 # vertex 100 100 100',
    'vertex 0 1 1 endloop ENDFACET',
    'endsolid QFN facet 20',
  ].join('\n');
  const model = await read(text, 'stl');
  const mesh = model.GetMesh(0);
  assert.equal(mesh.GetName(), 'QFN facet 20');
  assert.equal(mesh.TriangleCount(), 2);
  assert.equal(GetBoundingBox(mesh).max.z, 1);
  assert.equal(CalculateSurfaceArea(model), 2);
  assert.equal(mesh.GetNormal(mesh.GetTriangle(1).n0).z, 1);
});

test('ASCII STL 紧凑写法遇到截断面必须报错，不能只交付前一个完整面', async () => {
  const text = stlFacets([[0,0,0, 2,0,0, 0,1,0]], false);
  await assert.rejects(read(text.replace('endfacet', 'endfacet facet normal 0 0 1 vertex 0 0 0'), 'stl'),
    /Incomplete STL facet/);
});

test('二进制 STL 仅被零面积面引用的全零整体色不能让其余面消失', async () => {
  const bytes = stlFacets([[0,0,0, 1,0,0, 0,1,0], [1,1,1, 2,2,2, 3,3,3]], true, [3614, 0x8000]);
  new Uint8Array(bytes).set(new TextEncoder().encode('COLOR='));
  const model = await read(bytes, 'stl');
  assert.equal(model.TriangleCount(), 1);
  const material = model.GetMaterial(model.GetMesh(0).GetTriangle(0).mat);
  assert.deepEqual(material.color, new RGBColor(247,132,25));
  assert.equal(material.opacity, 1);
  const root = await convert(model);
  const visible = [];
  root.traverse(obj => {
    if (obj.isMesh) for (const m of [obj.material].flat()) visible.push([m.opacity, m.transparent]);
  });
  assert.deepEqual(visible, [[1, false]]);
});

test('二进制 STL 的退化面不能把普通属性误判为 VisCAM 面色', async () => {
  const bytes = stlFacets([[0,0,0, 0,0,0, 0,1,0], [0,0,0, 2,0,0, 0,1,0]], true, [0x801f, 0xfc00]);
  const model = await read(bytes, 'stl');
  assert.equal(model.TriangleCount(), 1);
  assert.deepEqual(model.GetMaterial(model.GetMesh(0).GetTriangle(0).mat).color, new RGBColor(200,200,200));
});

test('ASCII STL 同一位置的反向面和其他实体不能合并', async () => {
  const face = [0,0,0, 1,0,0, 0,1,0];
  const first = stlFacets([face, face, [0,0,0, 0,1,0, 1,0,0]], false);
  const model = await read(first + '\n' + stlFacets([face], false), 'stl');
  assert.equal(model.MeshCount(), 2);
  const mesh = model.GetMesh(0);
  assert.equal(mesh.TriangleCount(), 2);
  assert.equal(mesh.GetNormal(mesh.GetTriangle(0).n0).z, 1);
  assert.equal(mesh.GetNormal(mesh.GetTriangle(1).n0).z, -1);
  assert.equal(model.GetMesh(1).TriangleCount(), 1);
});

test('二进制 STL 同一位置的不同面色保留，同色重复面不再叠加透明度', async () => {
  const face = [0,0,0, 1,0,0, 0,1,0];
  const input = stlFacets([face, face, face], true, [31, 31, 31 << 10]);
  new Uint8Array(input).set([...new TextEncoder().encode('COLOR='), 10, 20, 30, 128]);
  const model = await read(input, 'stl');
  assert.equal(model.TriangleCount(), 2);
  const mesh = model.GetMesh(0);
  for (const [i, rgb] of [[255,0,0], [0,0,255]].entries()) {
    const mat = model.GetMaterial(mesh.GetTriangle(i).mat);
    assert.deepEqual(mat.color, new RGBColor(...rgb));
    assert.equal(mat.opacity, 128 / 255);
  }
});

test('ASCII STL 的 ZeroSizeCube 全部顶点重合时报告空模型', async () => {
  await assert.rejects(read(stlFacets([Array(9).fill(0)], false), 'stl'), /contain any meshes/);
});

for (const separator of [',', '']) {
  test('二进制 STL 的 COLOR=RGBA' + separator + 'MATERIAL= 保留反射材质和逐面覆盖', async () => {
    const bytes = stlFacets([[0,0,0, 1,0,0, 0,1,0], [0,0,1, 1,0,1, 0,1,1]], true, [0xffff, 31]);
    const enc = new TextEncoder();
    new Uint8Array(bytes).set([...enc.encode('COLOR='), 158,158,158,128, ...enc.encode(separator + 'MATERIAL='),
      127,126,125,255, 60,50,40,255, 10,20,30,255]);
    const model = await read(bytes, 'stl');
    const mesh = model.GetMesh(0);
    for (const [index, rgb] of [[127,126,125], [255,0,0]].entries()) {
      const mat = model.GetMaterial(mesh.GetTriangle(index).mat);
      assert.deepEqual(mat.color, new RGBColor(...rgb));
      assert.equal(mat.opacity, 128 / 255);
      assert.deepEqual(mat.specular, new RGBColor(60,50,40));
      assert.equal(mat.useAmbientColor, true);
      assert.deepEqual(mat.ambient, new RGBColor(10,20,30));
    }
    const root = await convert(model);
    const renderMaterials = [];
    root.traverse(obj => {
      if (obj.isMesh) renderMaterials.push(...[obj.material].flat());
    });
    assert.equal(renderMaterials.length, 2);
    assert.ok(renderMaterials.every(mat => mat.specular.r > mat.specular.b && mat.shininess > 0));
  });
}

test('478 号空文件头 STL 的红色插片与灰色部件在渲染时保持各自面色', async () => {
  // 同一装配的两种颜色经 5 位量化后分别为 0x003a 与 0x4e73。
  const faces = [0,1].map(z => [0,0,z, 1,0,z, 0,1,z]);
  const model = await read(stlFacets(faces, true, [58, 20083]), 'stl');
  const mesh = model.GetMesh(0);
  const colors = [0,1].map(i => model.GetMaterial(mesh.GetTriangle(i).mat).color);
  assert.deepEqual(colors, [new RGBColor(214,8,0), new RGBColor(156,156,156)]);
  const root = await convert(model);
  const rendered = [];
  root.traverse(obj => {
    if (obj.isMesh) for (const m of [obj.material].flat()) rendered.push([m.color.getHex(THREE.LinearSRGBColorSpace), m.opacity]);
  });
  assert.deepEqual(rendered.sort(), [[0xd60800,1], [0x9c9c9c,1]].sort());
});

test('二进制 STL 的单一属性、零填充、带标识头或退化面均不能触发无头分色', async () => {
  const faces = [0,1,2].map(z => [0,0,z, 1,0,z, 0,1,z]);
  for (const [header, words] of [['', [58,58,58]], ['', [58,0,20083]], ['CAD', [58,20083,58]]]) {
    const bytes = stlFacets(faces, true, words);
    new Uint8Array(bytes).set(new TextEncoder().encode(header));
    const model = await read(bytes, 'stl');
    assert.equal(model.MaterialCount(), 1);
    assert.deepEqual(model.GetMaterial(0).color, new RGBColor(200,200,200));
  }
  const bytes = stlFacets([faces[0], Array(9).fill(0)], true, [58,20083]);
  assert.deepEqual((await read(bytes, 'stl')).GetMaterial(0).color, new RGBColor(200,200,200));
});

test('二进制 STL 的 Radio dishes 全零整体色未被引用时仍能显示逐面颜色', async () => {
  const bytes = stlFacets([[0,0,0, 1,0,0, 0,1,0]], true, [26391]);
  new Uint8Array(bytes).set(new TextEncoder().encode('COLOR='));
  const model = await read(bytes, 'stl');
  const mat = model.GetMaterial(model.GetMesh(0).GetTriangle(0).mat);
  assert.deepEqual(mat.color, new RGBColor(189, 197, 206));
  const root = await convert(model);
  const visible = [];
  root.traverse(obj => {
    if (obj.isMesh) {
      for (const m of [obj.material].flat()) visible.push([m.opacity, m.transparent]);
    }
  });
  assert.deepEqual(visible, [[1, false]]);
});

test('二进制 STL 显式全透明的整体色或带颜色的零 Alpha 不得强制显示', async () => {
  const face = [0,0,0, 1,0,0, 0,1,0];
  for (const [color, attributes] of [[[0,0,0,0], [31, 0x8000]], [[12,34,56,0], [31, 0x7c00]]]) {
    const bytes = stlFacets([face, [0,0,1, 1,0,1, 0,1,1]], true, attributes);
    new Uint8Array(bytes).set([...new TextEncoder().encode('COLOR='), ...color]);
    const model = await read(bytes, 'stl');
    for (let j = 0; j < 2; j++) {
      const mat = model.GetMaterial(model.GetMesh(0).GetTriangle(j).mat);
      assert.deepEqual([mat.opacity, mat.transparent], [0, true]);
    }
  }
});

test('二进制 STL 的 MATERIAL= 不得跨过文件头读取面数和法线', async () => {
  const bytes = stlFacets([[0,0,0, 1,0,0, 0,1,0]], true, [0x8000]);
  const enc = new TextEncoder();
  new Uint8Array(bytes).set([...enc.encode('COLOR='), 20,40,80,255, ...enc.encode(',MATERIAL=')], 60);
  const model = await read(bytes, 'stl');
  assert.deepEqual(model.GetMaterial(0).color, new RGBColor(20,40,80));
  assert.equal(model.GetMaterial(0).useAmbientColor, false);
});

test('VisCAM 与 SolidView 的有效面色从高位读取红色，无效属性保留默认材质', async () => {
  const faces = [0,1,2,3,4].map(z => [0,0,z, 1,0,z, 0,1,z]);
  const input = stlFacets(faces, true, [0xfc00, 0x801f, 0x8200, 0x8000, 0x001f]);
  const model = await read(input, 'stl');
  const mesh = model.GetMesh(0);
  const expected = [[255,0,0], [0,0,255], [0,132,0], [0,0,0], [200,200,200]];
  for (const [i, rgb] of expected.entries()) {
    const mat = model.GetMaterial(mesh.GetTriangle(i).mat);
    assert.deepEqual(mat.color, new RGBColor(...rgb));
    assert.equal(mat.transparent, false);
  }
  const root = await convert(model);
  const colors = [];
  root.traverse(obj => {
    if (obj.isMesh) {
      for (const mat of obj.material) colors.push(mat.color.getHexString(THREE.LinearSRGBColorSpace));
    }
  });
  assert.deepEqual(colors.sort(), ['000000', '0000ff', '008400', 'c8c8c8', 'ff0000']);
});

test('单一高位属性需要明确的颜色约定，Magics 文件头优先于 VisCAM', async () => {
  const faces = [0,1].map(z => [0,0,z, 1,0,z, 0,1,z]);
  for (const name of ['VisCAM', 'SolidView']) {
    const input = stlFacets(faces, true, [0xe9c0, 0xe9c0]);
    const header = new Uint8Array(input);
    assert.deepEqual((await read(input, 'stl')).GetMaterial(0).color, new RGBColor(200,200,200));
    header.set(new TextEncoder().encode(name));
    assert.deepEqual((await read(input, 'stl')).GetMaterial(0).color, new RGBColor(214,115,0));
    header.set([...new TextEncoder().encode('COLOR='), 11, 22, 33, 255], 18);
    assert.deepEqual((await read(input, 'stl')).GetMaterial(0).color, new RGBColor(11,22,33));
  }
});

test('二进制 STL 的 COLOR= 默认色、面色和透明度传入渲染材质，普通属性不误作面色', async () => {
  const bytes = new ArrayBuffer(84 + 3 * 50);
  const view = new DataView(bytes);
  view.setUint32(80, 3, true);
  for (const [i, attribute] of [0x8000, 0x001f, 0x7e00].entries()) {
    const pos = 84 + i * 50;
    [0,0,i, 1,0,i, 0,1,i].forEach((value, j) => view.setFloat32(pos + 12 + 4 * j, value, true));
    view.setUint16(pos + 48, attribute, true);
  }
  const plain = await read(bytes, 'stl');
  assert.equal(plain.MaterialCount(), 1);
  assert.deepEqual(plain.GetMaterial(0).color, new RGBColor(200, 200, 200));
  new Uint8Array(bytes).set([...new TextEncoder().encode('COLOR='), 120, 110, 70, 128], 18);
  const model = await read(bytes, 'stl');
  const mesh = model.GetMesh(0);
  for (const [i, rgb] of [[120,110,70], [255,0,0], [0,132,255]].entries()) {
    const material = model.GetMaterial(mesh.GetTriangle(i).mat);
    assert.deepEqual(material.color, new RGBColor(...rgb));
    assert.equal(material.opacity, 128 / 255);
    assert.equal(material.transparent, true);
  }
  const root = await convert(model);
  const colors = [];
  root.traverse(obj => {
    if (obj.isMesh) {
      // 使用查看器的输出色彩空间，避免 Node 默认的 sRGB 转换再次提亮材质。
      for (const mat of [obj.material].flat()) colors.push(mat.color.getHexString(THREE.LinearSRGBColorSpace));
    }
  });
  assert.deepEqual(colors.sort(), ['0084ff', '786e46', 'ff0000']);
});

for (const binary of [false, true]) {
  test((binary ? '二进制' : 'ASCII') + ' STL 按顶点绕序纠正反向和偏斜的面法线', async () => {
    // 底面朝 +Z，侧面朝 +X，文件分别给出反向法线和仍在同一半球的偏斜法线。
    const faces = [
      [[0,0,-1], [0,0,0], [2,0,0], [0,3,0]],
      [[0.6,0,0.8], [0,0,0], [0,3,0], [0,0,2]],
    ];
    const bytes = new ArrayBuffer(84 + faces.length * 50);
    const view = new DataView(bytes);
    view.setUint32(80, faces.length, true);
    const lines = ['solid part'];
    for (const [i, face] of faces.entries()) {
      face.flat().forEach((value, j) => view.setFloat32(84 + 50 * i + 4 * j, value, true));
      const [normal, ...vertices] = face;
      lines.push('facet normal ' + normal.join(' '), 'outer loop', ...vertices.map(v => 'vertex ' + v.join(' ')), 'endloop', 'endfacet');
    }
    lines.push('endsolid part');
    const mesh = (await read(binary ? bytes : lines.join('\r\n'), 'stl')).GetMesh(0);
    assert.equal(mesh.TriangleCount(), 2);
    for (const [i, axis] of ['z', 'x'].entries()) {
      const t = mesh.GetTriangle(i);
      for (const index of [t.n0, t.n1, t.n2]) {
        const n = mesh.GetNormal(index);
        assert.ok(Math.abs(n[axis] - 1) < 1e-6 && Math.abs(n.Length() - 1) < 1e-6);
      }
    }
  });
}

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

for (const [ext, data] of [
  ['obj', 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 2 2 2\nv 3 3 3\nv 4 4 4\nf 1 2 3\nf 4 5 6'],
  ['off', 'OFF\n6 2 0\n0 0 0\n1 0 0\n0 1 0\n2 2 2\n3 3 3\n4 4 4\n3 0 1 2\n3 3 4 5'],
  ['ply', ['ply', 'format ascii 1.0', 'element vertex 6', 'property float x', 'property float y',
    'property float z', 'element face 2', 'property list uchar int vertex_indices', 'end_header',
    '0 0 0', '1 0 0', '0 1 0', '2 2 2', '3 3 3', '4 4 4', '3 0 1 2', '3 3 4 5'].join('\n')],
  ['gltf', fixture([{mesh: 0}], [0,0,0, 1,0,0, 0,1,0, 2,2,2, 3,3,3, 4,4,4]).gltf],
]) {
  test(ext + ' 开启边线时不绘制共线三角形的伪轮廓', async () => {
    const vm = new ViewerMainModel(new THREE.Scene());
    vm.SetMainObject(await convert(await read(data, ext)));
    vm.SetEdgeSettings(new EdgeSettings(true, new RGBColor(0,0,0), 1));
    const positions = [];
    vm.EnumerateEdges(edge => positions.push(...edge.geometry.attributes.position.array));
    assert.equal(positions.length, 18);
    assert.equal(Math.max(...positions), 1);
  });
}

test('索引网格形变到共线时隐藏伪轮廓，恢复姿态后仍有三条边', () => {
  const vm = new ViewerMainModel(new THREE.Scene());
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 2,1,0], 3));
  geometry.setIndex([0,1,2]);
  geometry.morphAttributes.position = [new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 2,0,0], 3)];
  const mesh = new THREE.Mesh(geometry);
  mesh.morphTargetInfluences[0] = 1;
  const collapsed = vm.GetEdgeGeometry(mesh);
  assert.equal(collapsed.attributes.position.count, 0);
  mesh.morphTargetInfluences[0] = 0;
  assert.equal(vm.GetEdgeGeometry(mesh, {geometry: collapsed}).attributes.position.count, 6);
  assert.equal(geometry.index.count, 3);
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
    'left/a.mtl': 'newmtl A\rmap_Kd paint.png',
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

const plyHeader = 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n';

const objTriangle = 'v 0 0 0\nv 1 0 0\nv 0 1 0\n';

test('OBJ 缺少法线表时仍保留有效 UV 并生成面法线', async () => {
  const mesh = (await read(objTriangle + 'vt 0 0\nvt 1 0\nvt 0 1\nf 1/1/1 2/2/2 3/3/3', 'obj')).GetMesh(0);
  const face = mesh.GetTriangle(0);
  assert.equal(mesh.GetTextureUV(face.u1).x, 1);
  assert.equal(mesh.GetNormal(face.n0).z, 1);
});

test('OBJ 缺少 UV 表或单个 UV 越界时保留文件指定的法线', async () => {
  for (const uv of ['', 'vt 0 0\nvt 1 0\n']) {
    const mesh = (await read(objTriangle + uv + 'vn 0 1 0\nf 1/1/-1 2/2/-1 3/3/-1', 'obj')).GetMesh(0);
    assert.equal(mesh.TextureUVCount(), 0);
    assert.equal(mesh.GetNormal(mesh.GetTriangle(0).n2).y, 1);
  }
});

test('OBJ 非法索引只舍弃所在图元，重复面角不产生零面积三角形', async () => {
  const bad = 'f 1 2 12 3\nf 0 2 3\nf 1 -4 3\nl 1 2 7\n';
  const model = await read(objTriangle + bad + 'f -3 -2 -2 -1\nl 2 3', 'obj');
  assert.equal(model.TriangleCount(), 1);
  assert.equal(model.LineCount(), 1);
  assert.ok(Math.abs(CalculateSurfaceArea(model) - 0.5) < 1e-12);
  await assert.rejects(read(objTriangle + bad, 'obj'));
});

test('OBJ 顶点颜色只将非有限分量置零，保留相邻顶点的渐变', async () => {
  const mesh = (await read('v 0 0 0 nan 0.5 Infinity\nv 1 0 0 0.65 1 0\nv 0 1 0 1 0 0\nf 1 2 3', 'obj')).GetMesh(0);
  assert.deepEqual(mesh.GetVertexColor(0), new RGBColor(0, 128, 0));
  assert.deepEqual(mesh.GetVertexColor(1), new RGBColor(166, 255, 0));
});

test('OBJ 字节顶点色保留暗部和灰阶，MTL 继续使用归一化色值', async () => {
  const model = await read('newmtl plate\nKd 1 0.5 0\nusemtl plate\nv 0 0 0 1 0 1\nv 1 0 0 188 188 188\nv 0 1 0 300 -1 8\nf 1 2 3', 'obj');
  const mesh = model.GetMesh(0);
  assert.deepEqual(mesh.GetVertexColor(0), new RGBColor(1, 0, 1));
  assert.deepEqual(mesh.GetVertexColor(1), new RGBColor(188, 188, 188));
  assert.deepEqual(mesh.GetVertexColor(2), new RGBColor(255, 0, 8));
  assert.deepEqual(model.GetMaterial(0).color, new RGBColor(255, 128, 0));
});

test('OBJ 曲面四边形保持首条内对角线，凹四边形不填平缺口', async () => {
  const mesh = (await read('v 0 0 0\nv 0 1 0\nv 1 1 0.5\nv 1 0 0\nf 1 2 3 4', 'obj')).GetMesh(0);
  for (let i = 0; i < 2; i++) {
    const t = mesh.GetTriangle(i);
    const shared = [t.v0, t.v1, t.v2].map(index => mesh.GetVertex(index)).filter(p => p.x === p.y);
    assert.equal(shared.length, 2);
    assert.ok(mesh.GetNormal(t.n0).z < 0);
  }
  const dart = await read('v 0 0 0\nv 1 10 0\nv 2 0 0\nv 1 1 0\nf 1 2 3 4', 'obj');
  assert.ok(Math.abs(CalculateSurfaceArea(dart) - 9) < 1e-12);
});

test('OBJ 自交五角星和交叉九边形覆盖中心并保留全部面角', async () => {
  const star = await read('v 0 10 0\nv 6 -8 0\nv -9 3 0\nv 9 3 0\nv -6 -8 0\nf 1 2 3 4 5', 'obj');
  assert.equal(star.TriangleCount(), 3);
  const ray = new THREE.Raycaster(new THREE.Vector3(0,0,1), new THREE.Vector3(0,0,-1));
  assert.ok(ray.intersectObject(await convert(star), true).length > 0);
  const ring = await read('v 199 196 9\nv 44 131 9\nv 109 96 9\nv 12 120 9\nv 16 26 9\nv 148 115 9\nv 195 25 9\nv 58 64 9\nv 61 38 9\nf 1 2 3 4 5 6 7 8 9', 'obj');
  assert.equal(ring.TriangleCount(), 7);
  assert.equal(ring.VertexCount(), 9);
  // 两翼的有向面积相互抵消，轮廓仍有实际覆盖范围。
  const eight = await read('v 0 0 1\nv 2 2 1\nv 4 0 1\nv 4 2 1\nv 2 0 1\nv 0 2 1\nf 1 2 3 4 5 6', 'obj');
  assert.equal(eight.TriangleCount(), 4);
});

test('OBJ 往返桥边连接的孔和孤岛保留空隙，不按自交轮廓补面', async () => {
  const vertices = [[0,0],[20,0],[20,20],[0,20], [4,4],[4,16],[16,16],[16,4], [8,8],[12,8],[12,12],[8,12]];
  const obj = vertices.map(([x,y]) => 'v ' + x + ' ' + y + ' 0').join('\n');
  const model = await read(obj + '\nf 1 2 3 4 1 5 6 7 8 5 9 10 11 12 9 5', 'obj');
  assert.ok(Math.abs(CalculateSurfaceArea(model) - (400 - 144 + 16)) < 1e-9);
  const root = await convert(model);
  const ray = new THREE.Raycaster(new THREE.Vector3(6, 5, 1), new THREE.Vector3(0,0,-1));
  assert.equal(ray.intersectObject(root, true).length, 0);
  ray.ray.origin.set(10, 9, 1);
  assert.ok(ray.intersectObject(root, true).length > 0);
});

test('OBJ 远原点面和线保留局部精度、世界取景和拾取坐标', async () => {
  const model = await read('v 123456 0 0\nv 123456.125 0 0\nv 123456 1 0\nv 123456.001 1 0\nf 1 2 3\nl 3 4', 'obj');
  const root = await convert(model);
  const bounds = new THREE.Box3().setFromObject(root, true);
  assert.equal(bounds.min.x, 123456);
  assert.equal(bounds.max.x, 123456.125);
  const mesh = root.getObjectByProperty('isMesh', true);
  const line = root.getObjectByProperty('isLine', true);
  assert.ok(Math.abs(mesh.geometry.attributes.position.getX(0)) < 1);
  assert.ok(Math.abs(new THREE.Box3().setFromObject(line, true).max.x - 123456.001) < 1e-8);
  const ray = new THREE.Raycaster(new THREE.Vector3(123456.05, 0.25, 1), new THREE.Vector3(0,0,-1));
  assert.deepEqual(ray.intersectObject(mesh)[0].point.toArray(), [123456.05, 0.25, 0]);
});

for (const ext of ['obj', 'off', 'ply']) {
  test(ext + ' 直角折叠四边形保留两个相互垂直的三角面', async () => {
    const vertices = ['0 0 0', '0 -1 0', '-1 -1 -1', '0 -1 -1'];
    const body = vertices.join('\n') + '\n4 0 1 2 3';
    const model = await read({
      obj: vertices.map(row => 'v ' + row).join('\n') + '\nf 1 2 3 4',
      off: 'OFF\n4 1 0\n' + body,
      ply: plyHeader.replace('vertex 3', 'vertex 4') + body,
    }[ext], ext);
    assert.equal(model.TriangleCount(), 2);
    assert.ok(Math.abs(CalculateSurfaceArea(model) - 1) < 1e-12);
  });

  test(ext + ' 纯 CR 换行保留注释后的顶点和末行三角面', async () => {
    const body = '0 0 0\r1 0 0\r0 1 0\r3 0 1 2';
    const model = await read({
      obj: '# triangle\rv 0 0 0\rv 1 0 0\rv 0 1 0\rf 1 2 3',
      off: 'OFF\r3 1 0\r# triangle\r' + body,
      ply: plyHeader.replaceAll('\n', '\r') + 'comment triangle\r' + body,
    }[ext], ext);
    assert.equal(model.TriangleCount(), 1);
    assert.ok(Math.abs(CalculateSurfaceArea(model) - 0.5) < 1e-12);
  });

  test(ext + ' 凹面三角化保留缺口、面积和绕序', async () => {
    const contour = [[0,0],[3,0],[3,3],[2,3],[2,1],[1,1],[1,3],[0,3]];
    for (const vertical of [false, true]) {
      const rows = contour.map(([x,y]) => vertical ? [0,x,y] : [x,y,0]);
      if (vertical) rows.reverse();
      const vertices = rows.map(row => row.join(' '));
      const body = vertices.join('\n') + '\n8 0 1 2 3 4 5 6 7';
      const model = await read({
        obj: vertices.map(row => 'v ' + row).join('\n') + '\nf 1 2 3 4 5 6 7 8',
        off: 'OFF\n8 1 0\n' + body,
        ply: plyHeader.replace('vertex 3', 'vertex 8') + body,
      }[ext], ext);
      assert.equal(model.TriangleCount(), 6);
      assert.ok(Math.abs(CalculateSurfaceArea(model) - 7) < 1e-6);
      const mesh = model.GetMesh(0);
      for (let i = 0; i < mesh.TriangleCount(); i++) {
        const n = mesh.GetNormal(mesh.GetTriangle(i).n0);
        assert.equal(vertical ? n.x : n.z, vertical ? -1 : 1);
      }
      const ray = new THREE.Raycaster(new THREE.Vector3(1.5,2,1), new THREE.Vector3(0,0,-1));
      if (!vertical) assert.equal(ray.intersectObject(await convert(model), true).length, 0);
    }
  });
}

test('PLY 顶点 Alpha 只开启受影响面的混合，保留渐变且不重复乘透明度', async () => {
  const header = plyHeader.replace('vertex 3', 'vertex 4').replace('element face 1',
    'property uchar red\nproperty uchar green\nproperty uchar blue\nproperty uchar alpha\nelement face 2');
  const model = await read(header + [
    '0 0 0 255 0 0 255', '1 0 0 0 255 0 255', '0 1 0 0 0 255 255', '0 0 1 255 255 255 32',
    '3 0 1 2', '3 1 0 3',
  ].join('\n'), 'ply');
  const mesh = model.GetMesh(0);
  assert.equal(model.GetMaterial(mesh.GetTriangle(0).mat).transparent, false);
  const translucent = model.GetMaterial(mesh.GetTriangle(1).mat);
  assert.equal(translucent.transparent, true);
  assert.equal(translucent.opacity, 1);
  const root = await convert(model);
  const alphas = [];
  root.traverse(obj => {
    if (obj.isMesh && obj.material[0].transparent) {
      assert.equal(obj.material[0].depthWrite, false);
      const color = obj.geometry.attributes.color;
      for (let i = 0; i < color.count; i++) alphas.push(Math.round(color.getW(i) * 255));
    }
  });
  assert.deepEqual(alphas, [255, 255, 32]);
});

test('ASCII PLY 按顶点和面读取颜色，跳过面纹理坐标列表', async () => {
  const rgb = 'property uchar red\nproperty uchar green\nproperty uchar blue\n';
  const body = '0 0 0 255 0 0\n1 0 0 0 255 0\n0 1 0 0 0 255\n3 0 1 2';
  const mesh = (await read(plyHeader.replace('element face', rgb + 'element face') + body, 'ply')).GetMesh(0);
  assert.deepEqual(mesh.GetVertexColor(mesh.GetTriangle(0).c1), new RGBColor(0,255,0));
  const header = plyHeader.replace('end_header', 'property list uchar float texcoord\n' + rgb + 'property uchar alpha\nend_header');
  const model = await read(header + '0 0 0\n1 0 0\n0 1 0\n3 0 1 2 6 0 0 1 0 0 1 25 50 75 128', 'ply');
  const material = model.GetMaterial(model.GetMesh(0).GetTriangle(0).mat);
  assert.deepEqual(material.color, new RGBColor(25,50,75));
  assert.equal(material.opacity, 128 / 255);
});

for (const binary of [false, true]) {
  test((binary ? '二进制' : 'ASCII') + ' PLY 按字段名识别坐标和面索引', async () => {
    const header = plyHeader.replace('property float x', 'property float quality\nproperty float x')
      .replace('property list', 'property uchar quality\nproperty list');
    const rows = [12,0,0,0, 13,1,0,0, 14,0,1,0];
    const bytes = Buffer.concat([Buffer.from(header.replace('ascii','binary_little_endian')),
      Buffer.from(new Float32Array(rows).buffer), Buffer.from([3,3]), Buffer.from(new Int32Array([0,1,2]).buffer)]);
    const mesh = (await read(binary ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) :
      header + '12 0 0 0\n13 1 0 0\n14 0 1 0\n3 3 0 1 2', 'ply')).GetMesh(0);
    assert.deepEqual([mesh.GetVertex(0).x, mesh.GetVertex(1).x, mesh.GetVertex(2).y, mesh.GetTriangle(0).v2], [0,1,1,2]);
  });
}

test('二进制 PLY 的不同文件头换行符不吞掉值为 0x0A 的正文首字节', async () => {
  const header = plyHeader.replace('ascii', 'binary_little_endian').replaceAll('float', 'uchar');
  const body = Buffer.from([10,0,0, 0,1,0, 0,0,1, 3, 0,0,0,0, 1,0,0,0, 2,0,0,0]);
  for (const newline of ['\r', '\r\n', '\n']) {
    const data = Buffer.concat([Buffer.from(header.replaceAll('\n', newline)), body]);
    const mesh = (await read(data.buffer.slice(data.byteOffset, data.byteOffset + data.length), 'ply')).GetMesh(0);
    assert.equal(mesh.GetVertex(0).x, 10);
    assert.equal(mesh.GetTriangle(0).v2, 2);
  }
});

test('UTF-8 中文 PLY 注释不截断首个顶点', async () => {
  const model = await read(plyHeader.replace('element vertex', 'comment 中文\nelement vertex') +
    '0 0 0\n1 0 0\n0 1 0\n3 0 1 2', 'ply');
  assert.equal(model.TriangleCount(), 1);
  assert.equal(model.GetMesh(0).GetVertex(0).x, 0);
});

//////////////////////////////////////////////////////////////////////////
//Desc:  用实际场景对象执行选中、可见性和动画操作，省略 WebGL 绘制。
//Params: [IN] gltf 场景数据
//Result: 查看器、场景根和最后一个图元
async function scene(gltf) {
  const viewer = new Viewer();
  viewer.mainModel = new ViewerMainModel(new THREE.Scene());
  viewer.shadingModel = {SetShadingType() {}};
  viewer.Render = () => {};
  const root = await convert(await read(gltf));
  viewer.SetMainObject(root);
  root.updateMatrixWorld(true);
  let mesh;
  viewer.mainModel.EnumerateMeshesAndLines(object => { mesh = object; });
  return {viewer, root, mesh};
}

test('共享几何的节点分别显示各自的序列号', async () => {
  const {gltf} = fixture([{mesh: 0, extras: {serial: 'LEFT'}}, {mesh: 0, extras: {serial: 'RIGHT'}}]);
  const model = await read(gltf);
  const props = [];
  model.EnumerateMeshInstances(instance => props.push(Array.from({length: instance.PropertyGroupCount()},
    (_, i) => instance.GetPropertyGroup(i).GetProperty(0).value)));
  assert.equal(model.MeshCount(), 1);
  assert.deepEqual(props, [['LEFT'], ['RIGHT']]);
});

test('隐藏节点下的蒙皮不参与绘制和取景', async () => {
  const {gltf, add} = fixture([{mesh: 0, skin: 0, extensions: {KHR_node_visibility: {visible: false}}}, {name: 'joint'}]);
  gltf.extensionsUsed = ['KHR_node_visibility'];
  gltf.skins = [{joints: [1]}];
  const attrs = gltf.meshes[0].primitives[0].attributes;
  attrs.JOINTS_0 = add(Array(12).fill(0), 'VEC4', {componentType: 5123});
  gltf.bufferViews[attrs.JOINTS_0].byteLength = 24;
  attrs.WEIGHTS_0 = add([1,0,0,0, 1,0,0,0, 1,0,0,0], 'VEC4');
  const {viewer, root, mesh} = await scene(gltf);
  assert.ok(mesh.isSkinnedMesh);
  const visible = [];
  root.traverseVisible(o => { if (o.isMesh) visible.push(o.type); });
  assert.deepEqual(visible, []);
  assert.equal(viewer.GetBoundingBox(() => true), null);
});

test('正视轮廓的面深度偏移在高亮和恢复后仍保留', async () => {
  const {viewer, mesh} = await scene(fixture().gltf);
  const edges = show => viewer.mainModel.SetEdgeSettings(new EdgeSettings(show, new RGBColor(0,0,0), 1));
  edges(true);
  viewer.SetMeshesHighlight(new RGBColor(0,255,0), () => true);
  for (const material of [...mesh.material, ...mesh.userData.threeMaterials]) {
    assert.equal(material.polygonOffset, true);
    assert.equal(material.polygonOffsetUnits, 1);
  }
  edges(false);
  viewer.SetMeshesHighlight(null, () => false);
  assert.equal(mesh.material[0].polygonOffset, false);
});

test('点云可以高亮并恢复原始单材质', async () => {
  const {gltf} = fixture();
  gltf.meshes[0].primitives[0].mode = 0;
  const {viewer, mesh} = await scene(gltf);
  const original = mesh.material;
  viewer.SetMeshesHighlight(new RGBColor(0,255,0), () => true);
  assert.ok(mesh.material.isPointsMaterial);
  assert.equal(mesh.material.color.getHex(), 0x00ff00);
  viewer.SetMeshesHighlight(null, () => false);
  assert.equal(mesh.material, original);
});

for (const mode of [0, 3]) {
  test((mode === 0 ? '点' : '线') + '渲染缓冲区保留逐顶点透明度', async () => {
    const {gltf, add} = fixture();
    const prim = gltf.meshes[0].primitives[0];
    prim.mode = mode;
    prim.attributes.COLOR_0 = add([1,0,0,0.25, 0,1,0,0.5, 0,0,1,1], 'VEC4');
    gltf.materials[0].alphaMode = 'BLEND';
    const {mesh} = await scene(gltf);
    const attr = mesh.geometry.attributes.color;
    assert.deepEqual([attr.itemSize, attr.getW(0), attr.getW(1)], [4, 0.25, 0.5]);
    assert.ok([mesh.material].flat()[0].transparent);
  });
}

//////////////////////////////////////////////////////////////////////////
//Desc:  构造支持红蓝切换且带顶点色的模型。
//Result: 可操作的场景和图元
function variantScene() {
  const {gltf, add} = fixture();
  const prim = gltf.meshes[0].primitives[0];
  gltf.extensionsUsed = ['KHR_materials_variants'];
  gltf.extensions = {KHR_materials_variants: {variants: [{name: 'blue'}]}};
  prim.extensions = {KHR_materials_variants: {mappings: [{material: 1, variants: [0]}]}};
  gltf.materials = [
    {pbrMetallicRoughness: {baseColorFactor: [1,0,0,1]}},
    {pbrMetallicRoughness: {baseColorFactor: [0,0,1,1]}},
  ];
  prim.attributes.COLOR_0 = add([1,0,0, 0,1,0, 0,0,1], 'VEC3');
  return scene(gltf);
}

test('高亮期间切换变体，取消高亮后显示新材质', async () => {
  const {viewer, mesh} = await variantScene();
  viewer.SetMeshesHighlight(new RGBColor(0,255,0), () => true);
  viewer.SetActiveMaterialVariant(0);
  const selected = mesh.material[0].color.getHex();
  viewer.SetMeshesHighlight(null, () => false);
  assert.deepEqual([selected, mesh.material[0].color.getHex()], [0x00ff00, 0x0000ff]);
});

test('切换材质变体后继续使用顶点色', async () => {
  const {viewer, mesh} = await variantScene();
  viewer.SetActiveMaterialVariant(0);
  assert.equal(mesh.material[0].vertexColors, true);
});

test('形变动画各帧的描边与面同步移动', async () => {
  const {gltf, add} = fixture();
  gltf.meshes[0].primitives[0].targets = [{POSITION: add([0,0,2, 0,0,2, 0,0,2], 'VEC3', {min: [0,0,2], max: [0,0,2]})}];
  gltf.meshes[0].weights = [0];
  gltf.animations = [{samplers: [{input: add([0,1], 'SCALAR', {min: [0], max: [1]}), output: add([0,1], 'SCALAR')}],
    channels: [{sampler: 0, target: {node: 0, path: 'weights'}}]}];
  const {viewer, mesh} = await scene(gltf);
  viewer.mainModel.SetEdgeSettings(new EdgeSettings(true, new RGBColor(0,0,0), 1));
  for (const time of [0,0.5,0.75,0]) {
    viewer.SetAnimationTime(time);
    viewer.mainModel.UpdateWorldMatrix();
    const face = mesh.getVertexPosition(0, new THREE.Vector3()).applyMatrix4(mesh.matrixWorld);
    assert.equal(face.z, time * 2);
    let edge;
    viewer.mainModel.EnumerateEdges(o => { edge = o; });
    const positions = edge.geometry.attributes.position;
    assert.equal(positions.count, 6);
    for (let i = 0; i < positions.count; i++) {
      assert.equal(new THREE.Vector3().fromBufferAttribute(positions, i).applyMatrix4(edge.matrixWorld).z, face.z);
    }
  }
});

test('有色和无色图元混合导出 GLB 后，无色顶点保持白色乘数', async () => {
  const {gltf, add} = fixture();
  const primitives = gltf.meshes[0].primitives;
  primitives[0].attributes.COLOR_0 = add([1,0,0, 0,1,0, 0,0,1], 'VEC3');
  primitives.push({attributes: {POSITION: 0}, material: 0});
  const files = [];
  new ExporterGltf().ExportContent(new ExporterModel(await read(gltf)), FileFormat.Binary, files, () => {});
  const mesh = (await read(files[0].GetBufferContent())).GetMesh(0);
  assert.deepEqual(mesh.GetVertexColor(mesh.GetTriangle(1).c0), new RGBColor(255,255,255));
});
