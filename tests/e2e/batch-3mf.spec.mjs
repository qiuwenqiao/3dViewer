import {test, expect} from '@playwright/test';
import {loadSample, measure} from './batch-model.mjs';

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
