//////////////////////////////////////////////////////////////////////////
//Desc:  验证宿主连续加载、压缩包依赖解析及切换文件后的状态隔离。
import {test, expect} from '@playwright/test';
import {zipSync, strToU8} from 'fflate';

//////////////////////////////////////////////////////////////////////////
//Desc:  构造边长可辨识的三角形，便于核对实际打开的文件。
//Params: [IN] width 三角形在 X 方向的长度
//Result: glTF 位置缓冲区字节
function positions(width) {
  return new Uint8Array(new Float32Array([0, 0, 0, width, 0, 0, 0, 1, 0]).buffer);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  生成含内嵌或外部顶点数据的 glTF 文本。
//Params: [IN] width 模型宽度
//        [IN] uri 外部缓冲区路径，省略时内嵌
//Result: 可直接写入 File 的 glTF 文本
function triangle(width, uri = 'data:application/octet-stream;base64,' + Buffer.from(positions(width)).toString('base64')) {
  return JSON.stringify({
    asset: {version: '2.0'}, scene: 0, scenes: [{nodes: [0]}], nodes: [{mesh: 0}],
    meshes: [{primitives: [{attributes: {POSITION: 0}}]}],
    accessors: [{bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [width, 1, 0]}],
    bufferViews: [{buffer: 0, byteLength: 36}], buffers: [{uri, byteLength: 36}],
  });
}

test.beforeEach(async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
});

test('同时打开两个文件时按顺序完成，标题与实际模型一致', async ({page}) => {
  const loaded = await page.evaluate(async models => {
    const result = [];
    await Promise.all(models.map((text, i) =>
      window.modelViewer.openFile(new File([text], i + '.gltf')).then(() => {
        result.push([i, document.querySelector('#swz-name').textContent, window.modelViewerTest.getModelSummary().sceneBox.size[0]]);
      })));
    return result;
  }, [triangle(1), triangle(7)]);
  expect(loaded).toEqual([[0, '0.gltf', 1], [1, '1.gltf', 7]]);
});

test('损坏 ZIP 拒绝加载并释放加载状态，随后可以打开正常模型', async ({page}) => {
  const result = await page.evaluate(async text => {
    const failed = await window.modelViewer.openFile(new File(['broken'], 'bad.zip')).then(() => false, () => true);
    await window.modelViewer.openFile(new File([text], 'good.gltf'));
    return [failed, window.modelViewerTest.getModelSummary().triangleCount];
  }, triangle(1));
  expect(result).toEqual([true, 1]);
});

test('ZIP 中相对路径定位主文件所在目录下的同名依赖', async ({page}) => {
  const data = zipSync({
    'A/mesh.bin': positions(1),
    'project/model.gltf': strToU8(triangle(7, './B/mesh.bin')),
    'project/B/mesh.bin': positions(7),
  });
  const width = await page.evaluate(async bytes => {
    await window.modelViewer.openFile(new File([new Uint8Array(bytes)], 'model.zip'));
    return window.modelViewerTest.getModelSummary().sceneBox.size[0];
  }, Array.from(data));
  expect(width).toBe(7);
});

test('零件告警在打开正常 glTF 后清除', async ({page}) => {
  // 固定工作线程返回的精度告警，避免依赖本机零件样本和特定版本的网格精度。
  await page.route('**/part-worker.js*', route => route.fulfill({
    contentType: 'application/javascript',
    body: `self.onmessage = () => self.postMessage({
      positions: new Float32Array([0,0,0,1,0,0,0,1,0]), normals: [], indices: new Uint32Array([0,1,2]),
      warning: '有 1 个面的预览精度未确认。'
    });`,
  }));
  await page.evaluate(() => window.modelViewer.openFile(new File(['part'], 'part.sldprt')));
  await expect(page.locator('#part_warning')).toBeVisible();
  const result = await page.evaluate(async text => {
    await window.modelViewer.openFile(new File([text], 'normal.gltf'));
    return window.modelViewerTest.getModelSummary().warning;
  }, triangle(1));
  expect(result).toBe('');
  await expect(page.locator('#part_warning')).toBeHidden();
});

test('本地百分号文件名保持原文', async ({page}) => {
  const names = await page.evaluate(async text => {
    const names = [];
    for (const name of ['100%.gltf', 'part%20A.gltf']) {
      await window.modelViewer.openFile(new File([text], name));
      names.push(document.querySelector('#main_file_name').textContent);
    }
    return names;
  }, triangle(1));
  expect(names).toEqual(['100%.gltf', 'part%20A.gltf']);
});
