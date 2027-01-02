//////////////////////////////////////////////////////////////////////////
//Desc:  验证宿主连续加载、压缩包依赖解析、正交视口及切换文件后的状态隔离。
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

test('等待宿主传入模型时隐藏空欢迎区', async ({page}) => {
  await expect(page.locator('#intro')).toBeHidden();
});

for (const extension of ['STLA', 'stlb']) {
  test(extension + ' 从本地打开后按 STL 保留三角面与尺寸', async ({page}) => {
    const summary = await page.evaluate(async ext => {
      const data = new ArrayBuffer(134);
      const view = new DataView(data);
      view.setUint32(80, 1, true);
      [0,0,0, 4,0,0, 0,3,0].forEach((v, i) => view.setFloat32(96 + i * 4, v, true));
      const text = ['solid A', 'facet normal 0 0 1', 'outer loop', 'vertex 0 0 0',
        'vertex 4 0 0', 'vertex 0 3 0', 'endloop', 'endfacet', 'endsolid A'].join('\n');
      await window.modelViewer.openFile(new File([ext === 'STLA' ? text : data], 'part.' + ext));
      return window.modelViewerTest.getModelSummary();
    }, extension);
    expect(summary.triangleCount).toBe(1);
    expect(summary.sceneBox.size[0]).toBe(4);
    expect(Math.max(...summary.sceneBox.size.slice(1))).toBeCloseTo(3, 6);
  });
}

test('薄片 STL 的宽幅正交视口不受桌面画布边距和边框影响', async ({page}) => {
  await page.setViewportSize({width: 1280, height: 512});
  const projection = await page.evaluate(async () => {
    const stl = ['solid Wing', 'facet normal 0 -1 0', 'outer loop',
      'vertex 0 0 0', 'vertex 10 0 0', 'vertex 0 0 0.01', 'endloop', 'endfacet', 'endsolid Wing'].join('\n');
    await window.modelViewer.openFile(new File([stl], 'wing.stl'));
    return window.modelViewerTest.setOrthographicView({
      center: [5, 0, 0.005], up: [0, 0, 1], right: [1, 0, 0], unit: 0.01, size: [1280, 512],
    });
  });
  expect(projection.size).toEqual([1280, 512]);
  expect(projection.rect).toEqual([0, 0, 1280, 512]);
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

for (const [name, data] of [
  ['short.stl', 'solid demo\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nendloop\nendfacet\nendsolid demo'],
  ['short.gltf', triangle(1, 'data:application/octet-stream;base64,AAAAAA==')],
  ['short.ply', 'ply\nformat binary_little_endian 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n'],
]) {
  test(name + ' 截断后拒绝加载，排队的正常模型仍能打开', async ({page}) => {
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const result = await page.evaluate(async ([name, data, good]) => {
      const first = window.modelViewer.openFile(new File([data], name));
      const second = window.modelViewer.openFile(new File([good], 'ok.gltf'));
      const settled = await Promise.allSettled([first, second]);
      return [settled.map(r => r.status), window.modelViewerTest.getModelSummary()?.triangleCount];
    }, [name, data, triangle(1)]);
    expect(result).toEqual([['rejected', 'fulfilled'], 1]);
    expect(errors).toEqual([]);
  });
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为浏览器夹具增加独立的浮点访问器。
//Params: [IN/OUT] model glTF 对象
//        [IN] values 浮点分量
//        [IN] type 标量或二维坐标
//Result: 新增访问器索引
function addData(model, values, type) {
  const bytes = Buffer.from(new Float32Array(values).buffer);
  const index = model.buffers.length;
  model.buffers.push({byteLength: bytes.length, uri: 'data:application/octet-stream;base64,' + bytes.toString('base64')});
  model.bufferViews.push({buffer: index, byteLength: bytes.length});
  model.accessors.push({bufferView: index, componentType: 5126, type, count: values.length / (type === 'SCALAR' ? 1 : 2)});
  return index;
}

test('极小与极大模型自动取景时全部顶点均在裁剪范围内', async ({page}) => {
  const depths = await page.evaluate(async model => {
    const result = [];
    for (const scale of [0.001, 1e6]) {
      model.nodes[0].scale = [scale, scale, scale];
      await window.modelViewer.openFile(new File([JSON.stringify(model)], 'scale.gltf'));
      result.push(window.modelViewerTest.getViewMetrics().depths);
    }
    return result;
  }, JSON.parse(triangle(1)));
  expect(depths.map(values => values.length === 3 && values.every(z => Math.abs(z) <= 1))).toEqual([true, true]);
});

test('初始全隐藏的模型在动画显示后位于画面中央', async ({page}) => {
  const model = JSON.parse(triangle(1));
  model.nodes[0] = {mesh: 0, translation: [500,0,0], extensions: {KHR_node_visibility: {visible: false}}};
  model.extensionsUsed = ['KHR_animation_pointer', 'KHR_node_visibility'];
  const input = addData(model, [0,0.5,1], 'SCALAR');
  Object.assign(model.accessors[input], {min: [0], max: [1]});
  const output = addData(model, [0,1,1], 'SCALAR');
  model.animations = [{
    samplers: [{input, output, interpolation: 'STEP'}],
    channels: [{sampler: 0, target: {path: 'pointer', extensions: {
      KHR_animation_pointer: {pointer: '/nodes/0/extensions/KHR_node_visibility/visible'},
    }}}],
  }];
  const result = await page.evaluate(async text => {
    await window.modelViewer.openFile(new File([text], 'show.gltf'));
    window.modelViewerTest.setAnimationPlaying(false);
    window.modelViewerTest.setAnimationTime(0.75);
    return [window.modelViewerTest.getModelSummary().sceneBox.center, window.modelViewerTest.getViewMetrics().focus];
  }, JSON.stringify(model));
  expect(result[0][0]).toBeCloseTo(500.5);
  expect(result[1]).toEqual(result[0]);
});

test('反复替换贴图模型并打开无贴图模型后释放 GPU 纹理', async ({page}) => {
  const model = JSON.parse(triangle(1));
  model.meshes[0].primitives[0].attributes.TEXCOORD_0 = addData(model, [0,0,1,0,0,1], 'VEC2');
  const counts = await page.evaluate(async model => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    const ctx = canvas.getContext('2d');
    const counts = [];
    const plain = JSON.stringify(model);
    model.materials = [{pbrMetallicRoughness: {baseColorTexture: {index: 0}}}];
    model.meshes[0].primitives[0].material = 0;
    model.textures = [{source: 0}];
    for (let i = 0; i < 5; i++) {
      ctx.fillStyle = 'rgb(' + (i * 30) + ',100,200)';
      ctx.fillRect(0,0,16,16);
      model.images = [{uri: canvas.toDataURL()}];
      const text = i === 0 || i === 4 ? plain : JSON.stringify(model);
      await window.modelViewer.openFile(new File([text], i + '.gltf'));
      counts.push(window.modelViewerTest.getViewMetrics().textures);
    }
    return counts;
  }, model);
  expect(counts[1]).toBeGreaterThan(counts[0]);
  expect(counts).toEqual([counts[0], counts[1], counts[1], counts[1], counts[0]]);
});
