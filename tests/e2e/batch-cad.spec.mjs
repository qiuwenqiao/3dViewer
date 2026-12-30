import {test, expect} from '@playwright/test';
import {loadSample, measure} from './batch-model.mjs';
import {faceColors} from './batch-colors.mjs';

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
