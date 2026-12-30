import {test, expect} from '@playwright/test';
import {loadSample, measure} from './batch-model.mjs';
import {faceColors} from './batch-colors.mjs';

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
