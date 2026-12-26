//////////////////////////////////////////////////////////////////////////
//Desc:  运行原生转换器，检查实际 GLB 的装配位置、三角带、圆锥和离散面材质。
//Note:  从仓库根目录运行 node native/step/geometry.test.mjs <swz-step 可执行文件路径>。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {standalone, linked, mapped, strips, occurrence} from '../../tests/fixtures/step-samples.mjs';
import {ImporterGltf} from '../../source/engine/import/importergltf.js';
import {RGBColor} from '../../source/engine/model/color.js';
import {CalculateSurfaceArea} from '../../source/engine/model/quantities.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  用服务端启动协议执行转换并读取实际的二进制 glTF。
//Params: [IN] source STEP 样本原文
//        [IN] sandbox 是否通过多文件沙盒的根文件入口加载
//Result: 以米为单位的模型，转换失败或 GLB 无效时测试失败
async function convert(source, sandbox = false) {
  const cwd = resolve('target/step/geometry-test');
  mkdirSync(cwd, {recursive: true});
  const name = sandbox ? 'part.step' : 'input';
  writeFileSync(resolve(cwd, name), source);
  const args = sandbox ? ['--root-file', name, '--out', 'part.glb'] : [];
  const output = resolve(cwd, sandbox ? 'part.glb' : 'preview.glb');
  writeFileSync(output, '');
  execFileSync(resolve(process.argv[2]), args, {cwd, input: '1', windowsHide: true});
  const bytes = readFileSync(output);
  const importer = new ImporterGltf();
  await new Promise((resolve, reject) => importer.Import('preview.glb', 'glb',
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), {
      getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
      onSuccess: resolve,
      onError: () => reject(new Error(importer.GetErrorMessage())),
      onComplete: () => {},
    }));
  return importer.GetModel();
}

test('无产品定义的独立曲面仍能导出完整外表面', async () => {
  const model = await convert(standalone);
  assert.ok(Math.abs(CalculateSurfaceArea(model) * 1e6 - 150 - 50 * Math.sqrt(3)) < 0.001);
});

test('无材质的单层开放面从背面也能看到', async () => {
  const sheet = standalone.replace('(#20,#21,#22,#23)', '(#20)').replace(/#32=[\s\S]*?#50=/, '#50=');
  const model = await convert(sheet);
  assert.equal(model.TriangleCount(), 1);
  const material = model.GetMaterial(model.GetMesh(0).GetTriangle(0).mat);
  assert.equal(material.doubleSided, true);
});

test('制图关系指向的实体能从产品入口导出', async () => {
  assert.equal((await convert(linked)).TriangleCount(), 4);
});

test('分面体共用错误平面时，保留映射实例和实际位置', async () => {
  const model = await convert(mapped, true);
  const xs = new Set();
  model.EnumerateVertices(p => xs.add(Math.round(p.x * 1000)));
  assert.deepEqual([...xs].sort((a, b) => a - b), [0, 10, 20]);
  assert.equal(model.TriangleCount(), 8);
});

test('圆锥网格覆盖接缝另一侧的凸台顶边', async () => {
  const model = await convert(readFileSync('tests/fixtures/cone-seam.step'));
  let maxY = -Infinity;
  // GLB 可包含没有被三角形索引引用的顶点，只有实际绘制的顶边才算完整。
  model.EnumerateTriangleVertices((a, b, c) => { maxY = Math.max(maxY, a.y * 1000, b.y * 1000, c.y * 1000); });
  assert.ok(Math.abs(maxY - 13.19537) < 0.0001, '实际顶边 Y = ' + maxY);
});

test('不等长三角带的末端不能丢失', async () => {
  const model = await convert(strips, true);
  assert.equal(model.TriangleCount(), 5);
  // 样本的面法向指向 -Z，两条带中的奇偶三角形均应维持相同的绕序。
  model.EnumerateTriangleVertices((a, b, c) => {
    assert.ok((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) < 0, '三角形绕序与法向不符');
  });
  assert.ok(Math.abs(CalculateSurfaceArea(model) * 1e6 - 2.5) < 0.0001);
});

test('AP242 离散面的颜色覆盖实体底色', async () => {
  const model = await convert(strips);
  const triangle = model.GetMesh(0).GetTriangle(0);
  const {r, g, b} = model.GetMaterial(triangle.mat).color;
  assert.deepEqual([r, g, b], [5, 204, 255]);
});

test('无产品定义的混合单位装配分别保留子件和父件的实际尺寸与位置', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-mixed-units.step'), true);
  const xs = new Set();
  model.EnumerateTriangleVertices((...vertices) => {
    for (const p of vertices) xs.add(+(p.x * 1000).toFixed(3));
  });
  assert.deepEqual([...xs].sort((a, b) => a - b), [0, 25.4, 50.8, 60.8]);
});

test('装配实例的表面覆盖色传入 GLB', async () => {
  const model = await convert(occurrence);
  const mesh = model.GetMesh(0);
  for (let i = 0; i < mesh.TriangleCount(); ++i) {
    const {r, g, b} = model.GetMaterial(mesh.GetTriangle(i).mat).color;
    assert.deepEqual([r, g, b], [5, 204, 255]);
  }
});

test('重合双边合并为公共边，相邻曲面与非零宽的裁剪带均能导出', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-slivers.step'));
  // 导出器会合并同色面，按三处独立的空间范围累加实际三角面积（平方毫米）。
  const areas = [0, 0, 0];
  model.EnumerateTriangleVertices((a, b, c) => {
    const group = a.x < 0 ? 0 : a.y < -0.025 ? 1 : 2;
    const ab = [b.x - a.x, b.y - a.y, b.z - a.z];
    const ac = [c.x - a.x, c.y - a.y, c.z - a.z];
    areas[group] += 5e5 * Math.hypot(ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]);
  });
  assert.ok(areas[0] > 0 && areas[0] < 0.001, '未保留窄曲面');
  assert.ok(areas[1] > 0.01 && areas[1] < 0.025, '未保留窄平面');
  assert.ok(areas[2] > 3.2 && areas[2] < 3.3, '重合边两侧的面应保留');
});

test('反向共线的圆柱面双边合并后保留相邻矩形', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-coincident-lines.step'));
  assert.ok(Math.abs(CalculateSurfaceArea(model) * 1e6 - 0.3 * 0.21857) < 0.00001);
});

test('分离的小裁剪面按局部尺度网格化并保留两侧面积', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-small-trims.step'));
  const areas = [0, 0];
  model.EnumerateTriangleVertices((a, b, c) => {
    areas[a.x < 0.03 ? 0 : 1] += 5e5 * Math.abs((b.y - a.y) * (c.z - a.z) - (b.z - a.z) * (c.y - a.y));
  });
  for (const area of areas) assert.ok(Math.abs(area - 0.02315) < 0.001, '裁剪面积异常 ' + area);
});

test('缺少面边界记录的立方体仍有六个完整的面', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-orphan-loop.step'));
  const area = CalculateSurfaceArea(model) * 1e6;
  assert.ok(Math.abs(area - 2400) < 0.01, '实测值 ' + area);
});

test('紧凑变换的平移副本保留箱体与圆角面积', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-replicas.step'));
  const area = CalculateSurfaceArea(model) * 1e6;
  assert.ok(Math.abs(area - 1583.708) < 0.15, '实测值 ' + area);
});

test('按裁剪后尺寸划分椭圆孔，保留孔的半长轴', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-oversized-support.step'));
  let extent = -Infinity;
  model.EnumerateTriangleVertices((a, b, c) => { extent = Math.max(extent, a.y * 1000, b.y * 1000, c.y * 1000); });
  assert.ok(Math.abs(extent - 12.7) < 0.03, '实测值 ' + extent);
});

test('偏离支撑圆的端点附近没有向外突出的尖条', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-offset-arc.step'));
  let extent = -Infinity;
  model.EnumerateTriangleVertices((a, b, c) => { extent = Math.max(extent, a.x * 1000, b.x * 1000, c.x * 1000); });
  assert.ok(Math.abs(extent + 6.8255584) < 0.0001, '实测值 ' + extent);
});

test('公差超过短边时仍保留相邻窄面', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-tight-trim.step'));
  const area = CalculateSurfaceArea(model) * 1e6;
  assert.ok(Math.abs(area - 4748.33) < 1, '实测值 ' + area);
});

test('相反方向定义的窄带边界在两侧都有实际面积', async () => {
  const model = await convert(readFileSync('tests/fixtures/step-reversed-strip.step'));
  const area = CalculateSurfaceArea(model) * 1e6;
  assert.ok(Math.abs(area - 9.8e-7) < 2.5e-7, '实测值 ' + area);
});
