import {test, expect} from '@playwright/test';
import {PNG} from 'pngjs';
import {captureModelPng} from '../../tools/model-visual/replay.mjs';

test('正交回放仅截模型层，同时保留解析告警供审计', async ({page}) => {
  await page.setContent('<body style="margin:0;background:#1e293b"><div id="part_warning" style="background:#ff0;height:30px">预览精度未确认</div>');
  const image = PNG.sync.read(await captureModelPng(page, 64, 64));
  expect([...image.data.subarray(0, 4)]).toEqual([30, 41, 59, 255]);
  await expect(page.locator('#part_warning')).toBeVisible();
  await expect(page.locator('#part_warning')).toHaveText('预览精度未确认');
});

test('大型装配网格按原始字节交给浏览器，后续页面仍可用', async ({page, baseURL}, testInfo) => {
  const {openSync, closeSync, writeSync, readFileSync} = await import('node:fs');
  const {sha256Bytes} = await import('../../tools/model-visual/library.mjs');
  const {replayModel} = await import('../../tools/model-visual/replay.mjs');
  const meshPath = testInfo.outputPath('scene.stl');
  const triangles = 2006412;
  const length = 84 + triangles * 50;
  const fd = openSync(meshPath, 'wx');
  try {
    const header = Buffer.alloc(84);
    header.writeUInt32LE(triangles, 80);
    writeSync(fd, header);
    writeSync(fd, Buffer.from([73]), 0, 1, length - 1);
  } finally {
    closeSync(fd);
  }
  await page.route('**/3d/website/index.html', route => route.fulfill({
    contentType: 'text/html',
    body: `<script>
      let summary;
      window.modelViewer = {async openFile(file, name) {
        const tail = new Uint8Array(await file.slice(-1).arrayBuffer());
        summary = {name, size: file.size, last: tail[0]};
      }};
      window.modelViewerTest = {getModelSummary: () => summary};
    </script>`,
  }));
  const meshHash = sha256Bytes(readFileSync(meshPath));
  const result = await replayModel(page, baseURL, {file: 'assembly.iam', sha256: meshHash},
    {meshPath, meshHash, frames: []}, testInfo.outputDir);
  expect(result.summary).toMatchObject({name: 'scene.stl', size: length, last: 73});
  await page.goto('about:blank');
  expect(page.isClosed()).toBe(false);
});
