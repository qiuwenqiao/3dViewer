//////////////////////////////////////////////////////////////////////////
//Desc:  用原始 STEP、SolidWorks 和 3MF 模型检查装配配色、零件精度和构建结果。
import {test, expect} from '@playwright/test';
import {loadSample, measure} from './batch-model.mjs';

//////////////////////////////////////////////////////////////////////////
//Desc:  按实例统计实际引用每种颜色和透明度的三角面，避免未使用的材质造成误判。
//Params: [IN] model 浏览器中的模型句柄
//Result: 按装配顺序排列的各实例名称及颜色面数
async function faceColors(model) {
  return model.evaluate(model => {
    const parts = [];
    model.EnumerateMeshInstances(({mesh}) => {
      const counts = {};
      for (let i = 0; i < mesh.TriangleCount(); i++) {
        const {color, opacity} = model.GetMaterial(mesh.GetTriangle(i).mat);
        const key = [color.r, color.g, color.b, Math.round(opacity * 255)].join(',');
        counts[key] = (counts[key] || 0) + 1;
      }
      parts.push({name: mesh.GetName(), counts});
    });
    return parts;
  });
}

test('new900 STEP 006 机体和头部继承黄色，头部前片保留局部红色', async ({page}) => {
  const model = await loadSample(page, 'new900/006.stp');
  const parts = await faceColors(model);
  const front = (await measure(model)).find(p => p.name === 'head_front');
  expect(front.size.map(n => Number(n.toFixed(3)))).toEqual([60, 119.942, 119.974]);
  expect(front.area).toBeCloseTo(44779.276, 2);
  expect(parts).toHaveLength(11);
  for (const {name, counts} of parts) {
    if (name === 'head_front') {
      // OCCT 8.0.2 对继承黄色的曲面多剖分 10 个三角形，局部红色区域的划分不变。
      expect(counts).toEqual({'255,255,0,255': 3253, '255,0,0,255': 2963});
    } else {
      expect(Object.keys(counts)).toEqual(['255,255,0,255']);
    }
  }
  expect(parts.some(p => p.name === 'head_front')).toBe(true);
});

test('new500 STEP 071 实体蓝色优先于总样式', async ({page}) => {
  const parts = await faceColors(await loadSample(page, 'new500/071.step'));
  expect(parts).toEqual([{name: '1071-Z1P-A', counts: {'1,60,210,255': 938}}]);
});

for (const id of ['096', '097']) {
  test('new500 STEP ' + id + ' 多条表示关系保留编码器、开关和面板的独立颜色', async ({page}) => {
    test.setTimeout(240_000);
    const parts = await faceColors(await loadSample(page, 'new500/' + id + '.step.gz'));
    // 编码器及面板中有多个同名或匿名实体，按文件装配顺序区分。
    const colors = parts.map(p => Object.keys(p.counts).sort().join('|'));
    expect(colors[95]).toBe('0,191,161,255|128,128,128,255|211,214,211,255');
    const switches = id === '096'
      ? ['136,60,0', '210,209,199', '219,188,126', '136,60,0', '219,188,126']
      : ['136,60,0', '136,60,0', '210,209,199', '219,188,126', '219,188,126'];
    for (const start of [118, 125, 132]) {
      expect(colors.slice(start, start + 7)).toEqual([...switches, '255,255,255', '25,25,25'].map(c => c + ',255'));
    }
    if (id === '097') {
      for (const button of [140, 147, 163, 170, 171]) expect(colors[button]).toBe('255,90,31,255');
      for (const [start, count] of [[141, 6], [148, 11], [160, 1], [164, 5]]) {
        expect(colors.slice(start, start + count)).toEqual(Array(count).fill('242,242,238,255'));
      }
      expect(colors[172]).toBe('169,175,183,255');
    }
  });
}

test('new900 SLDPRT ROB-12107 深灰底座与半透明白色外壳分别着色', async ({page}) => {
  const parts = await faceColors(await loadSample(page, 'new900/rob-12107.sldprt'));
  expect(parts).toHaveLength(1);
  // 外壳同时记录白色基础色和黄色渲染色。50% 透明时使用基础色，设为不透明才呈黄色。
  expect(parts[0].counts).toEqual({'64,64,64,255': 568, '255,255,255,128': 1220});
});

for (const [id, name, size] of [
  ['028', 'Fujikoki Coil', [50.5, 39.39723, 37]],
  ['030', 'Grommet Isolator', [20, 22.7, 20]],
  ['032', 'Tank Main', [60.325, 88.9, 60.325]],
  ['033', 'Top Cap Insert', [54.7624, 15.24, 54.7624]]
]) {
  test('new500 SLDPRT ' + id + ' ' + name + ' 保持零件尺寸且无精度告警', async ({page}) => {
    const parts = await measure(await loadSample(page, 'new500/' + id + '.sldprt'));
    expect(parts).toHaveLength(1);
    expect(parts[0].size).toEqual(size.map(v => expect.closeTo(v, 4)));
    expect(await page.locator('#part_warning').textContent()).toBe('');
  });
}

test('new900 3MF 066 金字塔按构建变换显示六条底边、六条辐条和六条斜梁', async ({page}) => {
  const model = await loadSample(page, 'new900/066.3mf');
  const parts = await measure(model);
  expect(parts).toHaveLength(1);
  // 文件同时附带预览网格。原生梁格应以构建项平移后的八个节点为中心，端帽半径为 1.5 mm。
  expect(parts[0].bounds).toEqual([38.5, 38.5, 48.5, 121.5, 110.78204, 101.5].map(v => expect.closeTo(v, 4)));
  const {edges, radiusError} = await model.evaluate(model => {
    const nodes = [
      [120, 74.64101, 50], [100, 109.28204, 50], [59.99999, 109.28203, 50], [40, 74.64101, 50],
      [60, 40, 50], [99.99999, 40, 50], [80, 74.64101, 100], [80, 74.64101, 50]
    ];
    const edges = new Set();
    let radiusError = 0;
    // 梁侧面的三角形跨两个端点，端帽只接触一个。按最近节点区分它们，无需依赖环向细分数。
    model.EnumerateMeshInstances(part => part.EnumerateTriangleVertices((a, b, c) => {
      const ends = new Set([a, b, c].map(p => {
        const distances = nodes.map(([x, y, z]) => Math.hypot(p.x - x, p.y - y, p.z - z));
        const radius = Math.min(...distances);
        radiusError = Math.max(radiusError, Math.abs(radius - 1.5));
        return distances.indexOf(radius);
      }));
      if (ends.size > 1) edges.add([...ends].sort().join('-'));
    }));
    return {edges: [...edges].sort(), radiusError};
  });
  expect(radiusError).toBeLessThan(0.0001);
  expect(edges).toEqual([
    '0-1', '0-5', '0-6', '0-7', '1-2', '1-6', '1-7', '2-3', '2-6', '2-7',
    '3-4', '3-6', '3-7', '4-5', '4-6', '4-7', '5-6', '5-7'
  ]);
});

for (const [file, description, triangles, bounds, volume] of [
  ['new900/041', '布尔交保留相交区域', 40, [46.9335, 48.44797, 36, 114.03108, 112.10489, 116.90171], 128766.60716],
  ['new900/051', '混合加密包保留可读部件并标记内容不完整', 792, [40, 40, 120, 154.999, 59.75, 140]],
  ['new900/052', '布尔并集和另一构建实例分别定位', 8688, [45.79349, 49.19402, 36, 121.76235, 77.01536, 93.50787], 56698.42229],
  ['new500/053', '嵌套布尔并集应用四个球的逐层变换', 3342, [96.25737, 46.60086, 36.28883, 119.05215, 65.82585, 57.9661]]
]) {
  test(file.replace('/', ' 3MF ') + ' ' + description, async ({page}) => {
    const model = await loadSample(page, file + '.3mf');
    const parts = await measure(model);
    expect(parts.map(p => p.triangles)).toEqual(file === 'new900/052' ? [2896, 5792] : [triangles]);
    const box = await model.evaluate(model => {
      const {min, max} = window.OV.Engine.GetBoundingBox(model);
      return [min.x, min.y, min.z, max.x, max.y, max.z];
    });
    expect(box).toEqual(bounds.map(v => expect.closeTo(v, 4)));
    if (volume !== undefined) expect(parts.reduce((sum, p) => sum + p.volume, 0)).toBeCloseTo(volume, 3);
    expect(await model.evaluate(model => Boolean(model.hasEncryptedParts))).toBe(file === 'new900/051');
  });
}
