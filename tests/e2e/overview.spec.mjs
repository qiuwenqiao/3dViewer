import {test, expect} from '@playwright/test';
import {PNG} from 'pngjs';
import {assembly} from '../fixtures/step-samples.mjs';

test('STEP 先交付可见装配轮廓，内存恢复后才完成精细模型', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => window.modelViewer);
  await page.evaluate(text => {
    window.available = 0;
    window.samples = 0;
    const file = new File([text], 'assembly.step');
    window.finished = window.modelViewer.openFile(file, file.name, {
      getAvailableMemory: () => { window.samples++; return window.available; }
    });
  }, assembly.replace('#12=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));', `
#12=(CONVERSION_BASED_UNIT('INCH',#202)LENGTH_UNIT()NAMED_UNIT(#201));
#201=DIMENSIONAL_EXPONENTS(1.,0.,0.,0.,0.,0.,0.);
#202=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(25.4),#203);
#203=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));`));
  await expect(page.locator('[data-overview="waiting"]')).toBeVisible();
  await expect(page.locator('#main_viewer canvas')).toBeVisible();
  expect(await page.evaluate(() => window.modelViewerTest.getModelSummary())).toBeNull();
  await expect(page.evaluate(() => window.modelViewer.captureImage(200))).rejects.toThrow(/不完整/);
  const canvas = page.locator('#main_viewer canvas');
  const before = await canvas.screenshot();
  const {data} = PNG.sync.read(before);
  let ink = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i + 2] - data[i] > 40) ink++;
  expect(ink).toBeGreaterThan(200);
  const box = await canvas.boundingBox();
  await page.mouse.move(box.x + 220, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 280, {steps: 4});
  await page.mouse.up();
  expect((await canvas.screenshot()).equals(before)).toBe(false);
  await page.evaluate(async () => {
    window.available = 2 ** 32;
    await window.finished;
  });
  expect(await page.evaluate(() => window.samples)).toBeGreaterThan(1);
  expect(await page.evaluate(() => window.modelViewerTest.getModelSummary().triangleCount)).toBe(4);
  const {focus, depths} = await page.evaluate(() => window.modelViewerTest.getViewMetrics());
  // 轮廓的焦点为英寸 (15,5,5)，完成时 OCCT 已把装配位置与尺寸统一换算为毫米。
  expect(focus.map(Math.round)).toEqual([381, 127, 127]);
  expect(depths.every(z => z >= -1 && z <= 1)).toBe(true);
  await expect(page.locator('[data-overview]')).toHaveCount(0);
});

test('同一面上有密集孔时，文件虽小也要在网格化前等候可用内存', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => window.modelViewer);
  // 三角形底面上的一百个独立内环。
  const bounds = [], entities = [];
  for (let i = 0; i < 100; ++i) {
    const n = 1000 + 5 * i, x = 1 + 0.3 * (i % 10), y = 1 + 0.3 * Math.floor(i / 10);
    bounds.push('#' + n);
    entities.push(`#${n}=FACE_BOUND('',#${n+1},.T.);
#${n+1}=POLY_LOOP('',(#${n+2},#${n+3},#${n+4}));
#${n+2}=CARTESIAN_POINT('',(${x},${y},0.));
#${n+3}=CARTESIAN_POINT('',(${x+0.1},${y},0.));
#${n+4}=CARTESIAN_POINT('',(${x},${y+0.1},0.));`);
  }
  const text = assembly.replace('(#24),#50', '(#24,' + bounds.join(',') + '),#50')
    .replace('#24=FACE_OUTER_BOUND', entities.join('\n') + '\n#24=FACE_OUTER_BOUND');
  await page.evaluate(input => {
    const file = new File([input], 'perforated.stp');
    window.release = [];
    window.finished = window.modelViewer.openFile(file, file.name, {
      getAvailableMemory: () => {
        const level = document.querySelector('[data-overview]').dataset.level;
        return level === 'medium' || window.release.includes(level) ? 8 * 1024 ** 2 : 0;
      }
    }).then(() => 'loaded', error => error.message);
  }, text);
  const images = [];
  for (const level of ['outline', 'coarse', 'medium']) {
    await expect(page.locator(`[data-overview="waiting"][data-level="${level}"]`)).toBeVisible();
    images.push(await page.locator('#main_viewer canvas').screenshot());
    expect(await page.evaluate(() => window.modelViewerTest.getModelSummary())).toBeNull();
    if (level !== 'medium') await page.evaluate(value => window.release.push(value), level);
  }
  expect(images[1].equals(images[0])).toBe(false);
  expect(images[2].equals(images[1])).toBe(false);
  await page.locator('[data-overview] button').click();
  expect(await page.evaluate(() => window.finished)).toContain('已取消');
});
