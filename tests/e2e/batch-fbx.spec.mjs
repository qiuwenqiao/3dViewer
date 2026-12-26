//////////////////////////////////////////////////////////////////////////
//Desc:  逐个核对 MotionBuilder、Maya、3ds Max 及 Unity FBX 的连接、姿态和实际着色材质。
import {test, expect} from '@playwright/test';
import {loadSample, measure} from './batch-model.mjs';

for (const [id, x] of [['006', 0], ['014', 17.7919788360596], ['023', 0], ['032', 0]]) {
  test('new900 FBX ' + id + ' MotionBuilder 字符串中的花括号不截断立方体连接', async ({page}) => {
    const parts = await measure(await loadSample(page, 'new900/' + id + '.fbx'));
    expect(parts).toHaveLength(1);
    expect(parts[0].triangles).toBe(12);
    expect(parts[0].bounds).toEqual([expect.closeTo(x - 0.5, 4), -0.5, -0.5, expect.closeTo(x + 0.5, 4), 0.5, 0.5]);
  });
}

test('new900 FBX 022 空间四边形投影交叉仍保留每一片三角面', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new900/022.fbx'));
  expect(parts.map(p => p.triangles)).toEqual(Array(8).fill(2));
  expect(parts.reduce((a, p) => a + p.area, 0)).toBeCloseTo(52.25236, 4);
});

for (const [id, encoding] of [['025', 'ASCII'], ['035', '二进制']]) {
  test('new900 FBX ' + id + ' ' + encoding + ' 按节点旋转开关应用前置和局部旋转', async ({page}) => {
    const parts = await measure(await loadSample(page, 'new900/' + id + '.fbx'));
    expect(parts).toHaveLength(120);
    // 总包围盒不随这些节点的姿态变化。分别检查关闭前置旋转及保留组合旋转的实例。
    expect(parts.find(p => p.name === 'Node_00_02').bounds).toEqual([8, 0, -1.5, 9.5, 1, 1.5]);
    expect(parts.find(p => p.name === 'Node_00_07').bounds)
      .toEqual([27.13397, -1.125, -1.29904, 28.75, 1.375, 0.77452].map(v => expect.closeTo(v, 4)));
  });
}

test('new900 FBX 028 动画起始前的蒙皮保留原始方形截面', async ({page}) => {
  const [skin] = await measure(await loadSample(page, 'new900/028.fbx'));
  expect(skin.bounds).toEqual([-0.5, 0.01821, -0.5, 0.5, 3.35006, 0.5].map(v => expect.closeTo(v, 4)));
  expect(skin.volume).toBeCloseTo(3.33186, 4);
});

for (const [id, part] of [['046', '整车'], ['050', '天线'], ['054', '底盘'], ['059', '车轮']]) {
  test('new900 FBX ' + id + ' ' + part + ' 继承材质模板的漫反射和镜面参数', async ({page}) => {
    const model = await loadSample(page, 'new900/' + id + '.fbx');
    const paint = await model.evaluate(model => {
      const mat = model.GetMaterial(model.GetMesh(0).GetTriangle(0).mat);
      return [mat.color, mat.specular, mat.shininess];
    });
    expect(paint).toEqual([{r: 204, g: 204, b: 204}, {r: 51, g: 51, b: 51}, 0.2]);
  });
}

for (const [batch, id, part, triangles] of [
  [900, '067', '飞机机身', 12694], [500, '043', '方块', 12], [500, '044', '内接件', 16],
  [500, '046', '外接件', 16], [500, '047', '平台', 12], [500, '051', '台阶', 68]
]) {
  test('new' + batch + ' FBX ' + id + ' ' + part + ' 白色表面保留高光层次', async ({page}) => {
    const model = await loadSample(page, 'new' + batch + '/' + id + '.fbx');
    const result = await model.evaluate(async model => {
      const e = window.OV.Engine;
      const root = await new Promise(resolve => e.ConvertModelToThreeObject(model,
        new e.ModelToThreeConversionParams(), new e.ModelToThreeConversionOutput(),
        {onTextureLoaded: () => {}, onModelLoaded: resolve}));
      const materials = [];
      root.traverse(mesh => {
        if (!mesh.isMesh) return;
        for (const m of mesh.material) {
          materials.push({rgb: m.color.toArray(), peak: m.specular.r * (m.shininess / 2 + 1) / 4});
        }
      });
      return {materials, triangles: model.TriangleCount(), source: model.GetMaterial(0).specular.r};
    });
    expect.soft(result.triangles).toBe(triangles);
    expect(result.source).toBe(batch === 900 ? 161 : 128);
    expect(result.materials.length).toBeGreaterThan(0);
    for (const {rgb, peak} of result.materials) {
      expect(rgb).toEqual([1, 1, 1]);
      // 默认环境光 126、方向光 100，白面仍有镜面反射且合成峰值低于饱和。
      expect(peak).toBeGreaterThan(0);
      expect(126 + 100 * (1 + peak)).toBeLessThan(255);
    }
  });
}

test('new500 FBX 064 四个共享网格实例各自使用几何变换且不向子节点传递', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new500/064.fbx'));
  expect(parts).toHaveLength(4);
  for (const [i, bounds] of [
    [30, 0, -10, 50, 20, 10], [-10, 0, -50, 10, 30, -30],
    [-50, 0, -10, -30, 40, 10], [-10, 0, 30, 10, 50, 50]
  ].entries()) {
    expect(parts.find(p => p.name === 'Box00' + (i + 1)).bounds).toEqual(bounds.map(v => expect.closeTo(v, 4)));
  }
});
