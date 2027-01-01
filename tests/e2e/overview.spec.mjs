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

function perforatedAssembly(side) {
  const bounds = [], entities = [], step = 3 / side;
  for (let i = 0; i < side * side; ++i) {
    const n = 1000 + 5 * i, x = 1 + step * (i % side), y = 1 + step * Math.floor(i / side);
    bounds.push('#' + n);
    entities.push(`#${n}=FACE_BOUND('',#${n+1},.T.);
#${n+1}=POLY_LOOP('',(#${n+2},#${n+3},#${n+4}));
#${n+2}=CARTESIAN_POINT('',(${x},${y},0.));
#${n+3}=CARTESIAN_POINT('',(${x+0.1},${y},0.));
#${n+4}=CARTESIAN_POINT('',(${x},${y+0.1},0.));`);
  }
  return assembly.replace('(#24),#50', '(#24,' + bounds.join(',') + '),#50')
    .replace('#24=FACE_OUTER_BOUND', entities.join('\n') + '\n#24=FACE_OUTER_BOUND');
}

test('同一面上有密集孔时，文件虽小也要在网格化前等候可用内存', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => window.modelViewer);
  // 三角形底面上的一百个独立内环。
  const text = perforatedAssembly(10);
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

test('STEP 低内存下按视野细化实例，移出视野回收，余量恢复后完成整模', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => window.modelViewer);
  const text = perforatedAssembly(20).replace('ENDSEC;\nEND-ISO', `#90=CARTESIAN_POINT('',(110.,0.,0.));
#91=AXIS2_PLACEMENT_3D('',#90,#58,#62);
#92=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#93,#95);
#93=(REPRESENTATION_RELATIONSHIP('','',#9,#75)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#94)SHAPE_REPRESENTATION_RELATIONSHIP());
#94=ITEM_DEFINED_TRANSFORMATION('','',#54,#91);
#95=PRODUCT_DEFINITION_SHAPE('','',#96);
#96=NEXT_ASSEMBLY_USAGE_OCCURRENCE('2','T','',#72,#6,$);
ENDSEC;
END-ISO`).replace('(#54,#76)', '(#54,#76,#91)');
  await page.evaluate(input => {
    const post = Worker.prototype.postMessage;
    window.parsed = new Set();
    window.duplicates = [];
    Worker.prototype.postMessage = function (message, ...args) {
      if (Number.isInteger(message?.index) && message.limit && window.parsed.has(message.index)) {
        window.duplicates.push(message.index);
      }
      return post.call(this, message, ...args);
    };
    const proto = window.OV.Engine.Viewer.prototype;
    const add = proto.AddExtraObject;
    proto.AddExtraObject = function (object) {
      window.viewer = this;
      window.preview = object;
      return add.call(this, object);
    };
    window.available = 96 * 1024 ** 2;
    window.aim = x => {
      const camera = viewer.GetCamera().Clone();
      Object.assign(camera.center, {x, y: 5, z: 5});
      Object.assign(camera.eye, {x, y: 5, z: 24});
      viewer.SetCamera(camera);
    };
    window.parts = () => preview.children.map(group => group.matrix.elements[12]);
    const file = new File([input], 'instances.step');
    window.finished = window.modelViewer.openFile(file, file.name, {getAvailableMemory: () => window.available});
  }, text);
  await expect(page.locator('[data-overview="waiting"]')).toBeVisible();
  await page.evaluate(() => window.aim(15));
  await page.waitForFunction(() => window.parts().includes(10));
  expect(await page.evaluate(() => window.modelViewerTest.getModelSummary())).toBeNull();
  const count = await page.evaluate(() => {
    const geometry = preview.geometry;
    for (const group of preview.children) window.parsed.add(group.userData.regionIndex);
    window.disposed = false;
    preview.children[0].children[0].geometry.addEventListener('dispose', () => { window.disposed = true; });
    return [geometry.drawRange.count, geometry.attributes.position.count];
  });
  expect(count[0]).toBeLessThan(count[1]);
  await page.evaluate(() => window.aim(115));
  await page.waitForFunction(() => window.disposed && window.parts().includes(110) && !window.parts().includes(10));
  await page.evaluate(() => window.aim(15));
  await page.waitForFunction(() => preview.children.some(group => window.parsed.has(group.userData.regionIndex)));
  expect(await page.evaluate(() => window.duplicates)).toEqual([]);
  await page.evaluate(() => { window.available = 0; });
  await page.waitForFunction(() => !window.parts().length && preview.geometry.drawRange.count === preview.geometry.attributes.position.count);
  await page.evaluate(() => { window.available = 96 * 1024 ** 2; });
  await page.waitForFunction(() => window.parts().includes(10));
  await page.evaluate(async () => {
    window.available = 2 ** 32;
    await window.finished;
  });
  await expect(page.locator('[data-overview]')).toHaveCount(0);
  expect(await page.evaluate(() => window.modelViewerTest.getModelSummary().triangleCount)).toBe(4008);
  await expect.poll(() => page.evaluate(async () =>
    (await indexedDB.databases()).filter(db => db.name.startsWith('step-regions-')).length)).toBe(0);
});
