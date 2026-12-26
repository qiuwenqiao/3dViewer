//////////////////////////////////////////////////////////////////////////
//Desc:  逐个核对两批 IFC 原件的局部构件、截面、裁剪和装配变换，长度单位为米。
import {test, expect} from '@playwright/test';
import {loadSample, measure} from './batch-model.mjs';

//////////////////////////////////////////////////////////////////////////
//Desc:  验证单构件文件没有多画或漏画实例。
//Params: [IN] page 当前测试页面
//        [IN] file 原始 IFC 的夹具路径
//Result: 唯一构件的世界坐标量测结果
async function singlePart(page, file) {
  const parts = await measure(await loadSample(page, file));
  expect(parts).toHaveLength(1);
  return parts[0];
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按源文件实体编号定位构件，防止整栋建筑的统计值掩盖局部错误。
//Params: [IN] parts 装配中的全部实例
//        [IN] id IFC 实体编号
//Result: 指定构件的量测结果，找不到时报告编号
function element(parts, id) {
  const part = parts.find(p => p.name === 'Mesh ' + id);
  expect(part, '缺少 IFC 实体 #' + id).toBeDefined();
  return part;
}

for (const [file, direction] of [['new900/008', '正向'], ['new500/014', '反向']]) {
  test(file.replace('/', ' IFC ') + ' ' + direction + '椭圆边按拓扑端点截取短弧', async ({page}) => {
    const part = await singlePart(page, file + '.ifc');
    // 长短半轴为 4 和 1，弦高为 0.5。离散弓形面积应接近扇形减去三角形。
    expect(part.size).toEqual([expect.closeTo(Math.sqrt(48), 4), 0, expect.closeTo(0.5, 4)]);
    expect(Math.abs(part.area - 4 * (Math.PI / 3 - Math.sqrt(3) / 4))).toBeLessThan(0.01);
  });
}

test('new900 IFC 007 三扇镜像窗保持相同实体体积和内外表面', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new900/007.ifc.gz'));
  for (const id of [27834, 27853, 27872]) {
    expect(element(parts, id).volume).toBeCloseTo(0.0585, 6);
    expect(element(parts, id).area).toBeCloseTo(18.0324, 4);
  }
});

test('new900 IFC 011 三处灭火器实例保留曲面并且镜像后朝向正确', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new900/011.ifc.gz'));
  for (const id of [209435, 209521, 209607]) {
    expect(element(parts, id).volume).toBeGreaterThan(0);
    expect(element(parts, id).area).toBeCloseTo(0.261697, 5);
  }
});

test('new900 IFC 029 钢筋笼保留完整弯折路径和镜像杆件', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new900/029.ifc'));
  expect(parts).toHaveLength(18);
  const bent = element(parts, 19560);
  expect(bent.size).toEqual([2.18, 1.17, 1.962].map(v => expect.closeTo(v, 4)));
  expect(bent.area).toBeCloseTo(2.50775, 4);
  for (const [id, volume] of [[21105, 0.00156827], [21320, 0.00250896], [21535, 0.00262658]]) {
    expect(element(parts, id).volume).toBeCloseTo(volume, 7);
  }
  expect(parts.reduce((sum, p) => sum + p.area, 0)).toBeCloseTo(45.9334, 3);
});

test('new900 IFC 030 圆弧空心管按弧度截断，保留内壁和两端环面', async ({page}) => {
  const pipe = await singlePart(page, 'new900/030.ifc');
  const length = 38.1 * 0.79;
  const section = Math.PI * (16.7 ** 2 - 12.15 ** 2);
  const area = 2 * Math.PI * (16.7 + 12.15) * length + 2 * section;
  expect(pipe.volume * 1e9 / (section * length)).toBeCloseTo(1, 2);
  expect(pipe.area * 1e6 / area).toBeCloseTo(1, 2);
});

for (const [id, area, volume, size] of [
  ['031', 0.4230522, 0.00105048, [2.71738, 0.126, 1.50819]],
  ['032', 0.09847055, 0.00024392, [0.16854, 0.22099, 0.16827]]
]) {
  test('new900 IFC ' + id + ' 连续弯曲钢筋不截短、不折返重扫', async ({page}) => {
    const bar = await singlePart(page, 'new900/' + id + '.ifc');
    expect.soft(bar.size).toEqual(size.map(v => expect.closeTo(v, 4)));
    expect(bar.area).toBeCloseTo(area, 5);
    expect(bar.volume).toBeCloseTo(volume, 7);
    // 重复绕行曾生成 25 万和 100 万个三角面，部分重叠段的有向体积会相互抵消。
    expect(bar.triangles).toBeLessThan(100000);
  });
}

test('new900 IFC 053 变截面道路按里程定位各层和开放路面', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new900/053.ifc'));
  expect(parts).toHaveLength(8);
  expect(element(parts, 2334).bounds[4]).toBeCloseTo(23, 3);
  expect(element(parts, 2371).volume).toBeCloseTo(5575.68, 1);
  const surface = element(parts, 2409);
  expect(surface.bounds[5]).toBeCloseTo(4.25, 3);
  expect(surface.area).toBeCloseTo(10206.51, 1);
  expect(element(parts, 2421).volume).toBeCloseTo(600 * 1.5, 1);
});

test('new900 IFC 075 固定参考方向扫掠只覆盖 300 至 600 米区间', async ({page}) => {
  const part = await singlePart(page, 'new900/075.ifc');
  expect(part.size[0]).toBeCloseTo(299.88043, 3);
  expect(part.volume).toBeCloseTo(300 * 9, 1);
});

test('new900 IFC 094 墙体镜像后立柱和墙板法向仍然向外', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new900/094.ifc'));
  expect(parts).toHaveLength(4);
  expect(element(parts, 130).volume).toBeCloseTo(0.03097155, 7);
  expect(element(parts, 133).volume).toBeCloseTo(0.122854, 6);
  for (const id of [145, 146]) expect(element(parts, id).volume).toBeCloseTo(0.1064504, 6);
});

test('new900 IFC 061 不同型钢保留各自的翼缘、腹板和圆角', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new900/061.ifc'));
  // 比较六个构件的世界坐标，截面整体偏移时体积仍然可能正确。
  for (const [id, z] of [[1, -0.01588], [40, -0.00953], [52, 0.06985], [67, 5.02602], [81, 0.07064], [155, -19.2024]]) {
    expect.soft(element(parts, id).bounds[2]).toBeCloseTo(z, 4);
  }
  for (const [id, volume] of [[1, 0.00159109], [40, 0.00046777], [52, 0.00067113], [81, 0.00067113]]) {
    expect(element(parts, id).volume).toBeCloseTo(volume, 7);
  }
});

test('new900 IFC 043 毫米单位的九根 IPE220 和九根半截 IPE300 保留正确截面和比例', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new900/043.ifc'));
  expect(parts).toHaveLength(18);
  expect(parts.filter(p => Math.abs(p.volume - 0.00667446) < 1e-7)).toHaveLength(9);
  expect(parts.filter(p => Math.abs(p.volume - 0.00807223) < 1e-7)).toHaveLength(9);
  const span = Math.max(...parts.map(p => p.bounds[5])) - Math.min(...parts.map(p => p.bounds[2]));
  expect(span).toBeCloseTo(12.49006, 4);
});

// IPE200 截面由上下翼缘、腹板及四处半径为 12 mm 的内圆角组成。
const ipe200 = (2 * 100 * 8.5 + (200 - 17) * 5.6 + 4 * 12 ** 2 * (1 - Math.PI / 4)) / 1e6;

test('new900 IFC 073 两米 IPE200 圆角不过度填充', async ({page}) => {
  const part = await singlePart(page, 'new900/073.ifc');
  expect(part.volume).toBeCloseTo(2 * ipe200, 6);
  expect(part.area).toBeCloseTo(1.54208, 4);
});

test('new500 IFC 055 工字钢恢复内圆角且相邻空心圆管不受影响', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new500/055.ifc'));
  expect(element(parts, 210).volume).toBeCloseTo(ipe200, 6);
  expect(element(parts, 307).volume).toBeCloseTo(0.004205, 6);
});

test('new500 IFC 067 四个不同放置方向的 IPE200 实例截面一致', async ({page}) => {
  const parts = await measure(await loadSample(page, 'new500/067.ifc'));
  expect(parts).toHaveLength(4);
  for (const part of parts) expect(part.volume).toBeCloseTo(ipe200, 6);
});

test('new500 IFC 100 带孔工字梁保留圆角和切口', async ({page}) => {
  const part = await singlePart(page, 'new500/100.ifc');
  expect(part.area).toBeCloseTo(14.88712, 4);
  expect(part.volume).toBeCloseTo(0.19601669, 6);
});

test('new500 IFC 002 开窗后保留洞口背面薄层的两侧表面', async ({page}) => {
  const wall = await singlePart(page, 'new500/002.ifc');
  expect(wall.area).toBeCloseTo(123.83487, 3);
  expect(wall.volume).toBeCloseTo(11.16108, 5);
});

test('new500 IFC 034 直径九毫米钢筋的短弧段保留两端封口', async ({page}) => {
  const bar = await singlePart(page, 'new500/034.ifc');
  expect(bar.area).toBeCloseTo(0.8118813, 5);
  expect(bar.volume).toBeCloseTo(0.00181825, 7);
});

test('new500 IFC 035 洗手盆弯管和斜切出水口按空间边界裁剪', async ({page}) => {
  const part = await singlePart(page, 'new500/035.ifc');
  expect(part.size).toEqual([0.496982, 0.202329, 0.538142].map(v => expect.closeTo(v, 5)));
  expect(part.area).toBeCloseTo(0.686674, 5);
  expect(part.volume).toBeCloseTo(0.00870835, 7);
});

test('new500 IFC 058 柜体斜向拉伸面保留裁剪轮廓和薄壁', async ({page}) => {
  const part = await singlePart(page, 'new500/058.ifc');
  expect(part.size).toEqual([0.197229, 0.6205, 0.4].map(v => expect.closeTo(v, 5)));
  expect(part.area).toBeCloseTo(1.915753, 5);
  expect(part.volume).toBeCloseTo(0.00138861, 7);
});
