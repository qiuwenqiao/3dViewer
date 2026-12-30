//////////////////////////////////////////////////////////////////////////
//Desc:  验证守望者三维查看器的 OpenCascade GLB 毫米换算、材质颜色、侧栏弹性布局、明暗主题与缩略图采集。
import {test, expect} from '@playwright/test';

test('显示样式切换保留面色并分别消除、虚绘或实绘被遮挡的边', async ({page}) => {
  const {PNG} = await import('pngjs');
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  await page.evaluate(async () => {
    const obj = ['v -1 -1 0', 'v 1 -1 0', 'v 1 1 0', 'v -1 1 0', 'f 1 2 3 4',
      'v -0.5 -0.5 -0.3', 'v 0.5 -0.5 -0.3', 'v 0.5 0.5 -0.3', 'v -0.5 0.5 -0.3', 'f 5 6 7 8'];
    await window.modelViewer.openFile(new File([obj.join('\n')], 'plates.obj'));
  });
  const menu = page.getByRole('combobox', {name: '显示样式', includeHidden: true});
  await expect(menu).toBeVisible();
  await expect(menu.locator('option')).toHaveText(['带边线上色', '上色', '消除隐藏线', '隐藏线可见', '线架图']);
  await page.evaluate(() => window.modelViewerTest.setOrthographicView({
    center: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], space: 'scene',
    size: [256, 256], unit: 1 / 100, background: [255, 255, 255, 255],
  }));
  const frames = {};
  for (const value of ['shaded', 'shaded-edges', 'hidden-removed', 'hidden-visible', 'wireframe', 'shaded']) {
    await menu.selectOption(value, {force: true});
    const image = PNG.sync.read(await page.screenshot({clip: {x: 0, y: 0, width: 256, height: 256}}));
    // 统计一条水平边的覆盖列数，容许栅格化时落在相邻像素行。
    function coverage(y, x0, x1) {
      let count = 0;
      for (let x = x0; x < x1; x++) {
        if ([y - 1, y, y + 1].some(row => image.data[4 * (row * 256 + x)] < 245)) count++;
      }
      return count;
    }
    const frame = {rear: coverage(78, 82, 174), front: coverage(28, 50, 206),
      face: image.data[4 * (110 * 256 + 123)], pixels: image.data};
    if (frames[value]) expect(frame.pixels.equals(frames[value].pixels)).toBe(true);
    frames[value] = frame;
  }
  expect(frames.shaded.face).toBeLessThan(245);
  expect(frames['shaded-edges'].face).toBe(frames.shaded.face);
  expect(frames['shaded-edges'].pixels.equals(frames.shaded.pixels)).toBe(false);
  for (const style of ['hidden-removed', 'hidden-visible', 'wireframe']) {
    expect(frames[style].face).toBe(255);
    expect(frames[style].front).toBeGreaterThan(145);
  }
  expect(frames['hidden-removed'].rear).toBe(0);
  expect(frames['hidden-visible'].rear).toBeGreaterThan(25);
  expect(frames['hidden-visible'].rear).toBeLessThan(70);
  expect(frames.wireframe.rear).toBeGreaterThan(85);
});

test('光滑圆柱只在侧面轮廓处描边，转动后不显示正面的三角片接缝', async ({page}) => {
  const {PNG} = await import('pngjs');
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  await page.evaluate(async () => {
    const vertices = [], normals = [], faces = [];
    for (let i = 0; i < 12; i++) {
      const angle = i * Math.PI / 6;
      const x = Math.sin(angle), z = Math.cos(angle);
      for (const y of [-1, 1]) vertices.push('v ' + [x, y, z].join(' '));
      normals.push('vn ' + [x, 0, z].join(' '));
      const j = (i + 1) % 12;
      const corner = (side, top) => (2 * side + 1 + top) + '//' + (side + 1);
      faces.push('f ' + [corner(i, 0), corner(j, 0), corner(j, 1), corner(i, 1)].join(' '));
    }
    await window.modelViewer.openFile(new File([[...vertices, ...normals, ...faces].join('\n')], 'tube.obj'));
  });
  const menu = page.getByRole('combobox', {name: '显示样式', includeHidden: true});
  for (const angle of [0, Math.PI / 12]) {
    await page.evaluate(a => window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0], up: [0, 1, 0], right: [Math.cos(a), 0, -Math.sin(a)],
      size: [256, 256], unit: 0.01, space: 'scene', background: [255, 255, 255, 255],
    }), angle);
    let shaded;
    for (const style of ['shaded', 'shaded-edges', 'hidden-removed']) {
      await menu.selectOption(style, {force: true});
      const {data} = PNG.sync.read(await page.screenshot({clip: {x: 0, y: 0, width: 256, height: 256}}));
      const row = Array.from({length: 256}, (_, x) => data[4 * (128 * 256 + x)]);
      if (style === 'hidden-removed') {
        expect(Math.min(...row.slice(45, 211))).toBe(255);
        expect(Math.min(...row.slice(24, 36))).toBeLessThan(240);
        expect(Math.min(...row.slice(220, 232))).toBeLessThan(240);
      } else if (style === 'shaded') {
        // 下一次截图用相同相机和材质核对实心曲面内部的像素。
        shaded = row.slice(45, 211);
      } else {
        expect(row.slice(45, 211)).toEqual(shaded);
      }
    }
  }
});

test('OpenCascade GLB 与普通 glTF 的尺寸单位、材质颜色、侧栏滚动及缩略图采集一致', async ({page}) => {
  for (const cad of [true, false]) {
    await page.goto('/3d/website/index.html');
    await page.waitForFunction(() => Boolean(window.modelViewer));
    await page.evaluate(async isCad => {
      const vertices = new Float32Array([0, 0, 0, 0.25, 0, 0, 0, 0.25, 0]);
      const data = btoa(String.fromCharCode(...new Uint8Array(vertices.buffer)));
      const model = {
        asset: {
          version: '2.0',
          generator: isCad ? 'Open CASCADE Technology 7.7 [dev.opencascade.org]' : 'other',
        },
        scenes: [{nodes: [0, 1]}],
        nodes: [{mesh: 0}, {mesh: 0, translation: [1, 0, 0]}],
        meshes: [{primitives: [{attributes: {POSITION: 0}, material: 0}]}],
        materials: [{name: 'paint', pbrMetallicRoughness: {baseColorFactor: [0.5, 0, 0, 1]}}],
        accessors: [{bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0.25, 0.25, 0]}],
        bufferViews: [{buffer: 0, byteLength: vertices.byteLength}],
        buffers: [{byteLength: vertices.byteLength, uri: 'data:application/octet-stream;base64,' + data}],
      };
      await window.modelViewer.openFile(
        new File([JSON.stringify(model)], 'model.gltf'),
        isCad ? '齿轮组件.stp' : undefined,
      );
    }, cad);

    const sourceName = cad ? '齿轮组件.stp' : 'model.gltf';
    await expect(page.locator('#swz-name')).toHaveText(sourceName);
    await expect(page.locator('.ov_panel_set_content:visible')).toHaveCount(cad ? 0 : 2);
    if (cad) {
      await page.getByRole('button', {name: '详情', exact: true}).click();
    }
    await page.getByRole('button', {name: '文件', exact: true}).click();
    await expect(page.locator('#main_navigator .ov_tree_item_name:visible').first()).toHaveText(sourceName);
    await page.getByRole('button', {name: '材质', exact: true}).click();

    const overflow = await page.locator('#main_navigator .ov_panel_set_content').evaluate(panel => {
      document.body.style.zoom = '90%';
      window.dispatchEvent(new Event('resize'));
      const diff = panel.scrollHeight - panel.clientHeight;
      document.body.style.zoom = '';
      window.dispatchEvent(new Event('resize'));
      return diff;
    });
    expect(overflow).toBe(0);

    await page.getByRole('button', {name: '网格', exact: true}).click();
    const values = await page.locator('.ov_property_table_value').allTextContents();
    expect(values.includes('毫米')).toBe(cad);
    expect(values.some(v => v.replaceAll(',', '') === (cad ? '1250.00' : '1.25'))).toBe(true);

    await page.getByText('材质 (1)', {exact: true}).click();
    await page.getByText('paint', {exact: true}).last().click();
    const matValues = await page.locator('.ov_property_table_value').allTextContents();
    // OCCT 和普通 glTF 都将纯色写成线性分量，0.5 对应的 sRGB 显示值是 188。
    expect.soft(matValues).toContain('#bc0000');
    const orders = await page.evaluate(() => window.modelViewerTest.getViewMetrics().renderOrders);
    expect(orders).toEqual(cad ? [0, 1] : [0, 0]);
  }

  // 验证主题切换与非空缩略图采集
  await page.evaluate(() => window.modelViewer.setTheme('dark'));
  await expect(page.locator('.swz-modes .selected .icon-dark_mode')).toHaveCount(1);
  await page.evaluate(() => window.modelViewer.setTheme('light'));
  await expect(page.locator('.swz-modes .selected .icon-light_mode')).toHaveCount(1);

  const thumbInk = await page.evaluate(async () => {
    const blob = await window.modelViewer.captureImage(640);
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let ink = 0;
    for (let i = 4; i < d.length; i += 4) {
      if (Math.abs(d[i] - d[0]) + Math.abs(d[i + 1] - d[1]) + Math.abs(d[i + 2] - d[2]) > 20) ink++;
    }
    return {width: bmp.width, height: bmp.height, ink};
  });
  expect(thumbInk.width).toBeGreaterThan(100);
  expect(thumbInk.ink).toBeGreaterThan(20);
});

test('glTF 2.0 COLOR_0 顶点色在三角形内部按线性空间插值并正确转换到 sRGB 输出', async ({page}) => {
  await page.setViewportSize({width: 256, height: 256});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));

  await page.evaluate(async () => {
    // 左右跨越 [-1, +1] 的正方形，左端纯红 (1,0,0)、右端纯蓝 (0,0,1)；中点 x=0 处线性插值为 (0.5, 0, 0.5) -> sRGB (188, 0, 188)
    const positions = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]);
    const colors = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const bin = new Uint8Array(positions.byteLength + colors.byteLength + indices.byteLength);
    bin.set(new Uint8Array(positions.buffer), 0);
    bin.set(new Uint8Array(colors.buffer), positions.byteLength);
    bin.set(new Uint8Array(indices.buffer), positions.byteLength + colors.byteLength);
    const b64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      scenes: [{nodes: [0]}],
      nodes: [{mesh: 0}],
      meshes: [{primitives: [{attributes: {POSITION: 0, COLOR_0: 1}, indices: 2, material: 0}]}],
      materials: [{pbrMetallicRoughness: {baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1}}],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0]},
        {bufferView: 1, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR'},
      ],
      bufferViews: [
        {buffer: 0, byteOffset: 0, byteLength: positions.byteLength},
        {buffer: 0, byteOffset: positions.byteLength, byteLength: colors.byteLength},
        {buffer: 0, byteOffset: positions.byteLength + colors.byteLength, byteLength: indices.byteLength},
      ],
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + b64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'vcol.gltf'));
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 2.2 / 256,
      size: [256, 256],
      unlit: true,
    });
  });

  const pngBytes = await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}});
  const {PNG} = await import('pngjs');
  const img = PNG.sync.read(pngBytes);
  const mid = (128 * 256 + 128) * 4;
  const [r, g, b] = [img.data[mid], img.data[mid + 1], img.data[mid + 2]];
  // LinearToSRGB(0.5) * 255 ≈ 188，旧实现按 sRGB 直接插值仅有 128
  expect(r).toBeGreaterThanOrEqual(178);
  expect(r).toBeLessThanOrEqual(196);
  expect(g).toBeLessThanOrEqual(8);
  expect(b).toBeGreaterThanOrEqual(178);
  expect(b).toBeLessThanOrEqual(196);
});

test('同一网格内多材质重叠半透明面随正交相机前后视角动态由远及近深度排序', async ({page}) => {
  await page.setViewportSize({width: 256, height: 256});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));

  await page.evaluate(async () => {
    // 同一 mesh 包含两个重叠半透明平面：前壁 z=+1 为纯蓝(alpha=0.55) 先列出，后壁 z=-1 为纯红(alpha=0.55) 后列出。
    // 若未拆分为独立 Mesh 或未关闭 depthWrite，从 +Z 正视时后列出的红色后壁会错误覆盖蓝色前壁。
    const positions = new Float32Array([
      -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1,
      -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1,
    ]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    const bin = new Uint8Array(positions.byteLength + indices.byteLength);
    bin.set(new Uint8Array(positions.buffer), 0);
    bin.set(new Uint8Array(indices.buffer), positions.byteLength);
    const b64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      scenes: [{nodes: [0]}],
      nodes: [{mesh: 0}],
      meshes: [
        {
          primitives: [
            {attributes: {POSITION: 0}, indices: 1, material: 0},
            {attributes: {POSITION: 2}, indices: 1, material: 1},
          ],
        },
      ],
      materials: [
        {alphaMode: 'BLEND', doubleSided: true, pbrMetallicRoughness: {baseColorFactor: [0, 0, 1, 0.55], metallicFactor: 0, roughnessFactor: 1}},
        {alphaMode: 'BLEND', doubleSided: true, pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 0.55], metallicFactor: 0, roughnessFactor: 1}},
      ],
      accessors: [
        {bufferView: 0, byteOffset: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-1, -1, 1], max: [1, 1, 1]},
        {bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR'},
        {bufferView: 0, byteOffset: 48, componentType: 5126, count: 4, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, -1]},
      ],
      bufferViews: [
        {buffer: 0, byteOffset: 0, byteLength: positions.byteLength},
        {buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength},
      ],
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + b64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'glass_planes.gltf'));
  });

  const {PNG} = await import('pngjs');

  // 1. 从 +Z 正视（right=[+1,0,0], up=[0,+1,0] -> normal=[0,0,+1]）：蓝色前壁在前，混合后蓝色分量必须显著大于红色分量
  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 2.4 / 256,
      size: [256, 256],
      unlit: true,
    });
  });
  const frontImg = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  const mid = (128 * 256 + 128) * 4;
  expect(frontImg.data[mid + 2]).toBeGreaterThan(frontImg.data[mid] + 40);

  // 2. 从 -Z 背视（right=[-1,0,0], up=[0,+1,0] -> normal=[0,0,-1]）：红色后壁在前，混合后红色分量必须显著大于蓝色分量
  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [-1, 0, 0],
      unit: 2.4 / 256,
      size: [256, 256],
      unlit: true,
    });
  });
  const backImg = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  expect(backImg.data[mid]).toBeGreaterThan(backImg.data[mid + 2] + 40);
});

test('glTF alphaMode=OPAQUE 保留 RGBA 贴图中 alpha=0 处的原始 RGB 像素，且单面材质在正负缩放下正确背面剔除', async ({page}) => {
  await page.setViewportSize({width: 256, height: 256});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));

  const {PNG} = await import('pngjs');
  // 构造一张 4x4 PNG：上半部分 y∈[0,1] 为纯亮洋红 (240, 40, 220, alpha=0)，下半部分 y∈[2,3] 为纯亮绿 (40, 240, 80, alpha=0)
  // 同时设置 sampler wrapT=33071 (CLAMP_TO_EDGE) 且 UV V∈[0,1]：若误将 UV.y 取反为 [-1,0]，整块都会被钳制到顶部洋红，下半部亮绿会消失！
  const texPng = new PNG({width: 4, height: 4});
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const i = (y * 4 + x) * 4;
      const isBottom = y >= 2;
      texPng.data[i] = isBottom ? 40 : 240;
      texPng.data[i + 1] = isBottom ? 240 : 40;
      texPng.data[i + 2] = isBottom ? 80 : 220;
      texPng.data[i + 3] = 0;
    }
  }
  const pngB64 = PNG.sync.write(texPng).toString('base64');

  await page.evaluate(async texDataB64 => {
    // 左半边 x∈[-1.1,-0.1]：正面朝 +Z，alphaMode=OPAQUE，贴图为 alpha=0 的纯亮绿（若误用预乘解码会变成全黑）
    // 右半边 x∈[+0.1,+1.1]：双层重叠平面（后层 z=-0.2 蓝色法向朝 +Z；前层 z=+0.2 红色原朝 +Z 经 scale=[1,1,-1] 镜像后法向朝 -Z，doubleSided=false 必须背面剔除露出后层蓝色）
    // glTF UV (0,0) 为贴图左上角、(1,1) 为右下角：屏幕下方 y=-0.4 对应 v=1（亮绿），屏幕上方 y=+0.4 对应 v=0（洋红）
    const quadPos = new Float32Array([-0.4, -0.4, 0, 0.4, -0.4, 0, 0.4, 0.4, 0, -0.4, 0.4, 0]);
    const quadUv = new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]);
    const quadIdx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const bin = new Uint8Array(quadPos.byteLength + quadUv.byteLength + quadIdx.byteLength);
    bin.set(new Uint8Array(quadPos.buffer), 0);
    bin.set(new Uint8Array(quadUv.buffer), quadPos.byteLength);
    bin.set(new Uint8Array(quadIdx.buffer), quadPos.byteLength + quadUv.byteLength);
    const binB64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_materials_unlit'],
      scenes: [{nodes: [0, 1, 2]}],
      nodes: [
        {mesh: 0, translation: [-0.6, 0, 0]},
        {mesh: 1, translation: [0.6, 0, -0.2]},
        {mesh: 2, translation: [0.6, 0, 0.2], scale: [1, 1, -1]},
      ],
      meshes: [
        {primitives: [{attributes: {POSITION: 0, TEXCOORD_0: 1}, indices: 2, material: 0}]},
        {primitives: [{attributes: {POSITION: 0}, indices: 2, material: 1}]},
        {primitives: [{attributes: {POSITION: 0}, indices: 2, material: 2}]},
      ],
      samplers: [{wrapS: 33071, wrapT: 33071}],
      images: [{uri: 'data:image/png;base64,' + texDataB64}],
      textures: [{sampler: 0, source: 0}],
      materials: [
        {
          alphaMode: 'OPAQUE',
          doubleSided: false,
          pbrMetallicRoughness: {baseColorTexture: {index: 0}},
          extensions: {KHR_materials_unlit: {}},
        },
        {
          doubleSided: false,
          pbrMetallicRoughness: {baseColorFactor: [0, 0.2, 1, 1]},
          extensions: {KHR_materials_unlit: {}},
        },
        {
          doubleSided: false,
          pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 1]},
          extensions: {KHR_materials_unlit: {}},
        },
      ],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-0.4, -0.4, 0], max: [0.4, 0.4, 0]},
        {bufferView: 1, componentType: 5126, count: 4, type: 'VEC2'},
        {bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR'},
      ],
      bufferViews: [
        {buffer: 0, byteOffset: 0, byteLength: quadPos.byteLength},
        {buffer: 0, byteOffset: quadPos.byteLength, byteLength: quadUv.byteLength},
        {buffer: 0, byteOffset: quadPos.byteLength + quadUv.byteLength, byteLength: quadIdx.byteLength},
      ],
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'opaque_cull.gltf'));
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 2.4 / 256,
      size: [256, 256],
      unlit: false,
    });
  }, pngB64);

  const shot = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  // 左侧方块上半部 (x=64, y=108 -> v<0.5) 应为洋红，下半部 (x=64, y=148 -> v>0.5) 在 CLAMP_TO_EDGE + OPAQUE(alpha=0) 下必须保持亮绿
  const leftTop = (108 * 256 + 64) * 4;
  const leftBot = (148 * 256 + 64) * 4;
  expect(shot.data[leftTop]).toBeGreaterThan(200);
  expect(shot.data[leftTop + 1]).toBeLessThan(80);
  expect(shot.data[leftBot + 1]).toBeGreaterThan(200);
  expect(shot.data[leftBot]).toBeLessThan(80);
  // 右侧方块中心 x≈192, y=128：scale=[-1,1,1] 翻转绕序的前层红面因 doubleSided=false 被背面剔除，应露出后层蓝面
  const rightIdx = (128 * 256 + 192) * 4;
  expect(shot.data[rightIdx + 2]).toBeGreaterThan(200);
  expect(shot.data[rightIdx]).toBeLessThan(30);
});

test('glTF SpecGloss 金属贴图正确转换不发黑，且 KHR_materials_transmission 透射后方红色背景', async ({page}) => {
  await page.setViewportSize({width: 256, height: 256});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));

  const {PNG} = await import('pngjs');
  const makeSolidPngB64 = (r, g, b, a) => {
    const img = new PNG({width: 4, height: 4});
    for (let i = 0; i < img.data.length; i += 4) {
      img.data[i] = r;
      img.data[i + 1] = g;
      img.data[i + 2] = b;
      img.data[i + 3] = a;
    }
    return PNG.sync.write(img).toString('base64');
  };
  const blackDiffB64 = makeSolidPngB64(0, 0, 0, 255);
  const goldSpecGlossB64 = makeSolidPngB64(235, 210, 80, 180);
  const mrWhiteB64 = makeSolidPngB64(255, 255, 255, 255);

  await page.evaluate(
    async ({diffB64, sgB64, mrB64}) => {
      const quadPos = new Float32Array([-0.4, -0.4, 0, 0.4, -0.4, 0, 0.4, 0.4, 0, -0.4, 0.4, 0]);
      const quadNorm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
      const quadUv = new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]);
      const quadIdx = new Uint16Array([0, 1, 2, 0, 2, 3]);
      const bin = new Uint8Array(quadPos.byteLength + quadNorm.byteLength + quadUv.byteLength + quadIdx.byteLength);
      let off = 0;
      const put = a => {
        const s = off;
        bin.set(new Uint8Array(a.buffer), off);
        off += a.byteLength;
        return s;
      };
      const pOff = put(quadPos);
      const nOff = put(quadNorm);
      const uOff = put(quadUv);
      const iOff = put(quadIdx);
      const binB64 = btoa(String.fromCharCode(...bin));

      const gltf = {
        asset: {version: '2.0'},
        extensionsUsed: ['KHR_materials_pbrSpecularGlossiness', 'KHR_materials_transmission', 'KHR_materials_unlit'],
        scenes: [{nodes: [0, 1, 2]}],
        nodes: [
          // 左侧：纯金属 SpecGloss 方块（diffuse=黑, specular=亮金）；若未转换则渲染为全黑
          {mesh: 0, translation: [-0.6, 0, 0]},
          // 右侧后层：亮红背景板
          {mesh: 1, translation: [0.6, 0, -0.3]},
          // 右侧前层：transmissionFactor=1 且 metallicFactor=0 + metallicRoughnessTexture(全白)；若误覆写 metalness=1 或缺失透射会挡住红色背景
          {mesh: 2, translation: [0.6, 0, 0.2]},
        ],
        meshes: [
          {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 3, material: 0}]},
          {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 3, material: 1}]},
          {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 3, material: 2}]},
        ],
        images: [
          {uri: 'data:image/png;base64,' + diffB64},
          {uri: 'data:image/png;base64,' + sgB64},
          {uri: 'data:image/png;base64,' + mrB64},
        ],
        textures: [{source: 0}, {source: 1}, {source: 2}],
        materials: [
          {
            extensions: {
              KHR_materials_pbrSpecularGlossiness: {
                diffuseTexture: {index: 0},
                specularGlossinessTexture: {index: 1},
              },
            },
          },
          {
            pbrMetallicRoughness: {baseColorFactor: [1, 0.05, 0.05, 1]},
            extensions: {KHR_materials_unlit: {}},
          },
          {
            pbrMetallicRoughness: {
              baseColorFactor: [1, 1, 1, 1],
              metallicFactor: 0,
              roughnessFactor: 0.05,
              metallicRoughnessTexture: {index: 2},
            },
            extensions: {
              KHR_materials_transmission: {transmissionFactor: 1.0},
            },
          },
        ],
        accessors: [
          {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-0.4, -0.4, 0], max: [0.4, 0.4, 0]},
          {bufferView: 1, componentType: 5126, count: 4, type: 'VEC3'},
          {bufferView: 2, componentType: 5126, count: 4, type: 'VEC2'},
          {bufferView: 3, componentType: 5123, count: 6, type: 'SCALAR'},
        ],
        bufferViews: [
          {buffer: 0, byteOffset: pOff, byteLength: quadPos.byteLength},
          {buffer: 0, byteOffset: nOff, byteLength: quadNorm.byteLength},
          {buffer: 0, byteOffset: uOff, byteLength: quadUv.byteLength},
          {buffer: 0, byteOffset: iOff, byteLength: quadIdx.byteLength},
        ],
        buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
      };

      await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'specgloss_trans.gltf'));
      window.modelViewerTest.setOrthographicView({
        center: [0, 0, 0],
        up: [0, 1, 0],
        right: [1, 0, 0],
        unit: 2.4 / 256,
        size: [256, 256],
        unlit: true,
      });
    },
    {diffB64: blackDiffB64, sgB64: goldSpecGlossB64, mrB64: mrWhiteB64},
  );

  const unlitShot = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  // 左侧 SpecGloss 金色金属中心 (x=64, y=128) 转换后的本征色必须为明亮金色而不是未转换时的纯黑 (0,0,0)
  const leftIdx = (128 * 256 + 64) * 4;
  expect(unlitShot.data[leftIdx]).toBeGreaterThan(200);
  expect(unlitShot.data[leftIdx + 1]).toBeGreaterThan(180);
  expect(unlitShot.data[leftIdx + 2]).toBeLessThan(120);

  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 0.95, -0.3122499],
      right: [1, 0, 0],
      unit: 2.4 / 256,
      size: [256, 256],
      unlit: false,
    });
  });

  const shot = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  expect(shot.data[leftIdx]).toBeGreaterThan(50);
  expect(shot.data[leftIdx + 1]).toBeGreaterThan(40);
  expect(shot.data[leftIdx]).toBeGreaterThan(shot.data[leftIdx + 2] + 15);

  // 右侧 Transmission 玻璃中心 (x=192, y=128) 必须透射出后方红色背景板（R 显著大于 G、B）
  const rightIdx = (128 * 256 + 192) * 4;
  expect(shot.data[rightIdx]).toBeGreaterThan(140);
  expect(shot.data[rightIdx]).toBeGreaterThan(shot.data[rightIdx + 1] + 80);
  expect(shot.data[rightIdx]).toBeGreaterThan(shot.data[rightIdx + 2] + 80);
});

test('glTF alphaMode=MASK(alphaCutoff=0.75) 按完全不透明输出且细黑边框不被 mipmap 裁切丢失', async ({page}) => {
  await page.setViewportSize({width: 256, height: 256});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));

  const {PNG} = await import('pngjs');
  // 构造 256x256 PNG：
  // - 顶部区域 y∈[0,127] 为透明背景 (alpha=0)，中央有一条 6px 宽纯黑不透明竖线 x∈[125,130] (alpha=255)
  //   在 64px 宽目标投影下（4:1 缩小），开启盒式 mipmap 会将 6px 黑线 alpha 稀释到 <0.75 而丢失
  // - 底部区域 y∈[128,255] 为纯绿 (0,240,0, alpha=204 ≈ 0.80 >= 0.75)，置于纯红背景板前：
  //   若误设 transparent=true 会混入 20% 后方纯红 (R≈48)，按 glTF 规范必须输出 100% 不透明纯绿 (R<15)
  const texPng = new PNG({width: 256, height: 256});
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const i = (y * 256 + x) * 4;
      if (y >= 128) {
        texPng.data[i] = 0;
        texPng.data[i + 1] = 240;
        texPng.data[i + 2] = 0;
        texPng.data[i + 3] = 204;
      } else if (x >= 125 && x <= 130) {
        texPng.data[i] = 0;
        texPng.data[i + 1] = 0;
        texPng.data[i + 2] = 0;
        texPng.data[i + 3] = 255;
      } else {
        texPng.data[i] = 255;
        texPng.data[i + 1] = 255;
        texPng.data[i + 2] = 255;
        texPng.data[i + 3] = 0;
      }
    }
  }
  const pngB64 = PNG.sync.write(texPng).toString('base64');

  await page.evaluate(async texDataB64 => {
    const quadPos = new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]);
    const quadUv = new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]);
    const quadIdx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const bin = new Uint8Array(quadPos.byteLength + quadUv.byteLength + quadIdx.byteLength);
    bin.set(new Uint8Array(quadPos.buffer), 0);
    bin.set(new Uint8Array(quadUv.buffer), quadPos.byteLength);
    bin.set(new Uint8Array(quadIdx.buffer), quadPos.byteLength + quadUv.byteLength);
    const binB64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_materials_unlit'],
      scenes: [{nodes: [0, 1]}],
      nodes: [
        {mesh: 0, translation: [0, 0, -0.2], scale: [1.5, 1.5, 1]},
        {mesh: 1, translation: [0, 0, 0.1]},
      ],
      meshes: [
        {primitives: [{attributes: {POSITION: 0}, indices: 2, material: 0}]},
        {primitives: [{attributes: {POSITION: 0, TEXCOORD_0: 1}, indices: 2, material: 1}]},
      ],
      images: [{uri: 'data:image/png;base64,' + texDataB64}],
      textures: [{source: 0}],
      materials: [
        {
          pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 1]},
          extensions: {KHR_materials_unlit: {}},
        },
        {
          alphaMode: 'MASK',
          alphaCutoff: 0.75,
          doubleSided: true,
          pbrMetallicRoughness: {baseColorTexture: {index: 0}},
          extensions: {KHR_materials_unlit: {}},
        },
      ],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0]},
        {bufferView: 1, componentType: 5126, count: 4, type: 'VEC2'},
        {bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR'},
      ],
      bufferViews: [
        {buffer: 0, byteOffset: 0, byteLength: quadPos.byteLength},
        {buffer: 0, byteOffset: quadPos.byteLength, byteLength: quadUv.byteLength},
        {buffer: 0, byteOffset: quadPos.byteLength + quadUv.byteLength, byteLength: quadIdx.byteLength},
      ],
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };

    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'mask_cutoff75.gltf'));
    // 使宽度 1.0 的 MASK 方块仅投影为 64px 宽（4:1 缩小），验证细黑线不被 mipmap 裁切
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 4.0 / 256,
      size: [256, 256],
      unlit: false,
    });
  }, pngB64);

  const shot = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  // 1. 下半部绿色 MASK 区域 (x=128, y=144)：alpha=0.80 >= 0.75 必须完全不透明，不透出后方红色背景
  const greenIdx = (144 * 256 + 128) * 4;
  expect(shot.data[greenIdx]).toBeLessThan(15);
  expect(shot.data[greenIdx + 1]).toBeGreaterThan(220);

  // 2. 上半部中央细黑线 (y=112, x∈[126..130]) 必须保留黑色像素（不被 mipmap 裁切露出纯红背景）
  let foundDarkBorder = false;
  for (let x = 126; x <= 130; x++) {
    const i = (112 * 256 + x) * 4;
    if (shot.data[i] < 40 && shot.data[i + 1] < 40 && shot.data[i + 2] < 40) {
      foundDarkBorder = true;
      break;
    }
  }
  expect(foundDarkBorder).toBe(true);
});

test('带关键帧动画的 glTF 模型默认自动循环播放、工具栏可暂停恢复，且无动画模型隐藏该按钮', async ({page}) => {
  await page.setViewportSize({width: 1280, height: 720});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));

  // 1. 打开一个带动画的 glTF：绿色方块在 0..1s 从 x=-1 平移到 x=+1，1..2s 返回 x=-1
  await page.evaluate(async () => {
    const pos = new Float32Array([-0.3, -0.3, 0, 0.3, -0.3, 0, 0.3, 0.3, 0, -0.3, 0.3, 0]);
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const times = new Float32Array([0, 1, 2]);
    const trans = new Float32Array([-1, 0, 0, 1, 0, 0, -1, 0, 0]);
    const arrays = [pos, idx, times, trans];
    const bin = new Uint8Array(arrays.reduce((s, a) => s + a.byteLength, 0));
    const offsets = [];
    let off = 0;
    for (const a of arrays) {
      offsets.push(off);
      bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), off);
      off += a.byteLength;
    }
    const binB64 = btoa(String.fromCharCode(...bin));
    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_materials_unlit'],
      scenes: [{nodes: [0]}],
      nodes: [{name: 'Mover', mesh: 0, translation: [-1, 0, 0]}],
      meshes: [{primitives: [{attributes: {POSITION: 0}, indices: 1, material: 0}]}],
      materials: [{pbrMetallicRoughness: {baseColorFactor: [0, 1, 0, 1]}, extensions: {KHR_materials_unlit: {}}}],
      animations: [
        {
          name: 'SlideX',
          channels: [{sampler: 0, target: {node: 0, path: 'translation'}}],
          samplers: [{input: 2, output: 3, interpolation: 'LINEAR'}],
        },
      ],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-0.3, -0.3, 0], max: [0.3, 0.3, 0]},
        {bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR'},
        {bufferView: 2, componentType: 5126, count: 3, type: 'SCALAR', min: [0], max: [2]},
        {bufferView: 3, componentType: 5126, count: 3, type: 'VEC3'},
      ],
      bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'animated_box.gltf'));
  });

  // 默认自动播放，且工具栏显示“暂停动画”按钮
  const pauseBtn = page.getByRole('button', {name: '暂停动画', exact: true});
  await expect(pauseBtn).toBeVisible();
  const state1 = await page.evaluate(() => window.modelViewerTest.getAnimationState());
  expect(state1.hasAnimation).toBe(true);
  expect(state1.isPlaying).toBe(true);
  expect(state1.names).toEqual(['SlideX']);

  // 等待动画真实推进
  await page.waitForFunction(() => window.modelViewerTest.getAnimationState().time > 0.08, {timeout: 3000});

  // 2. 点击暂停按钮后，按钮切换为“播放动画”且时间停止推进
  await pauseBtn.click();
  const playBtn = page.getByRole('button', {name: '播放动画', exact: true});
  await expect(playBtn).toBeVisible();
  const pausedTime = await page.evaluate(() => {
    const s = window.modelViewerTest.getAnimationState();
    return {isPlaying: s.isPlaying, time: s.time};
  });
  expect(pausedTime.isPlaying).toBe(false);
  await page.waitForTimeout(150);
  const pausedTimeLater = await page.evaluate(() => window.modelViewerTest.getAnimationState().time);
  expect(Math.abs(pausedTimeLater - pausedTime.time)).toBeLessThan(1e-6);

  // 3. 再次点击播放按钮，动画恢复推进
  await playBtn.click();
  await expect(pauseBtn).toBeVisible();
  await page.waitForFunction(
    prev => window.modelViewerTest.getAnimationState().time !== prev,
    pausedTime.time,
    {timeout: 3000},
  );

  // 4. 验证动画帧渲染到真实画布：在 t=1.0 时方块移动到右侧 x=+1，而 setOrthographicView 默认复位到静态初始姿态 x=-1
  const {PNG} = await import('pngjs');
  await page.setViewportSize({width: 256, height: 256});
  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 3.0 / 256,
      size: [256, 256],
      unlit: true,
      keepAnimation: true,
    });
    window.modelViewerTest.setAnimationPlaying(false);
    window.modelViewerTest.setAnimationTime(1.0);
  });
  const atEnd = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  // x=+1 投影在像素 x = 128 + 1 / (3/256) ≈ 213
  const rightPx = (128 * 256 + 213) * 4;
  const leftPx = (128 * 256 + 43) * 4;
  expect(atEnd.data[rightPx + 1]).toBeGreaterThan(200);
  expect(atEnd.data[leftPx + 1]).toBeLessThan(80);

  // 不传 keepAnimation 时，setOrthographicView 应自动复位到初始静态姿态 x=-1
  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 3.0 / 256,
      size: [256, 256],
      unlit: true,
    });
  });
  const atRest = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  expect(atRest.data[leftPx + 1]).toBeGreaterThan(200);
  expect(atRest.data[rightPx + 1]).toBeLessThan(80);

  // 5. 切回无动画模型时，动画按钮自动隐藏
  await page.setViewportSize({width: 1280, height: 720});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
  await page.evaluate(async () => {
    const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const b64 = btoa(String.fromCharCode(...new Uint8Array(pos.buffer)));
    const gltf = {
      asset: {version: '2.0'},
      scenes: [{nodes: [0]}],
      nodes: [{mesh: 0}],
      meshes: [{primitives: [{attributes: {POSITION: 0}}]}],
      accessors: [{bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'}],
      bufferViews: [{buffer: 0, byteLength: pos.byteLength}],
      buffers: [{byteLength: pos.byteLength, uri: 'data:application/octet-stream;base64,' + b64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'static_tri.gltf'));
  });
  const staticState = await page.evaluate(() => window.modelViewerTest.getAnimationState());
  expect(staticState.hasAnimation).toBe(false);
  await expect(page.getByRole('button', {name: '暂停动画', exact: true})).toBeHidden();
  await expect(page.getByRole('button', {name: '播放动画', exact: true})).toBeHidden();
});

test('glTF 骨骼蒙皮实时动画（SkinnedMesh）与形变目标权重动画（weights）在 WebGL 画布实时变形并支持静态复位', async ({page}) => {
  await page.setViewportSize({width: 256, height: 256});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
  const {PNG} = await import('pngjs');

  // 1. 实时 SkinnedMesh 骨骼动画：绿色方块绑定关节 0，t=0 在 x=-1，t=1 移至 x=+1，t=2 回 x=-1
  await page.evaluate(async () => {
    const pos = new Float32Array([-0.3, -0.3, 0, 0.3, -0.3, 0, 0.3, 0.3, 0, -0.3, 0.3, 0]);
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const joints = new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const weights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    const ibm = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const times = new Float32Array([0, 1, 2]);
    const jTrans = new Float32Array([-1, 0, 0, 1, 0, 0, -1, 0, 0]);
    const arrays = [pos, idx, joints, weights, ibm, times, jTrans];
    const pad4 = n => (n + 3) & ~3;
    let off = 0;
    const offsets = [];
    for (const a of arrays) {
      offsets.push(off);
      off += pad4(a.byteLength);
    }
    const bin = new Uint8Array(off);
    arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));
    const binB64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_materials_unlit'],
      scenes: [{nodes: [0, 1]}],
      nodes: [
        {name: 'SkinnedQuad', mesh: 0, skin: 0, translation: [999, 0, 0]},
        {name: 'DriveBone', translation: [-1, 0, 0]},
      ],
      skins: [{joints: [1], inverseBindMatrices: 4}],
      meshes: [{primitives: [{attributes: {POSITION: 0, JOINTS_0: 2, WEIGHTS_0: 3}, indices: 1, material: 0}]}],
      materials: [{pbrMetallicRoughness: {baseColorFactor: [0, 1, 0, 1]}, extensions: {KHR_materials_unlit: {}}}],
      animations: [
        {
          name: 'BoneSlide',
          channels: [{sampler: 0, target: {node: 1, path: 'translation'}}],
          samplers: [{input: 5, output: 6, interpolation: 'LINEAR'}],
        },
      ],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR'},
        {bufferView: 2, componentType: 5123, count: 4, type: 'VEC4'},
        {bufferView: 3, componentType: 5126, count: 4, type: 'VEC4'},
        {bufferView: 4, componentType: 5126, count: 1, type: 'MAT4'},
        {bufferView: 5, componentType: 5126, count: 3, type: 'SCALAR', min: [0], max: [2]},
        {bufferView: 6, componentType: 5126, count: 3, type: 'VEC3'},
      ],
      bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'skinned_slide.gltf'));
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 3.0 / 256,
      size: [256, 256],
      unlit: true,
      keepAnimation: true,
    });
    window.modelViewerTest.setAnimationPlaying(false);
    window.modelViewerTest.setAnimationTime(1.0);
  });

  const skinMoved = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  const rightPx = (128 * 256 + 213) * 4;
  const leftPx = (128 * 256 + 43) * 4;
  expect(skinMoved.data[rightPx + 1]).toBeGreaterThan(200);
  expect(skinMoved.data[leftPx + 1]).toBeLessThan(80);

  // 2. 实时 weights 形变动画：红色方块初始在 y∈[-1.2, -0.6]，morph target 0 把整个方块沿 +Y 偏移 +1.8，t=1 时到达 y∈[+0.6, +1.2]
  await page.evaluate(async () => {
    const pos = new Float32Array([-0.3, -1.2, 0, 0.3, -1.2, 0, 0.3, -0.6, 0, -0.3, -0.6, 0]);
    const dPos = new Float32Array([0, 1.8, 0, 0, 1.8, 0, 0, 1.8, 0, 0, 1.8, 0]);
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const times = new Float32Array([0, 1, 2]);
    const wVals = new Float32Array([0, 1, 0]);
    const arrays = [pos, dPos, idx, times, wVals];
    const pad4 = n => (n + 3) & ~3;
    let off = 0;
    const offsets = [];
    for (const a of arrays) {
      offsets.push(off);
      off += pad4(a.byteLength);
    }
    const bin = new Uint8Array(off);
    arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));
    const binB64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_materials_unlit'],
      scenes: [{nodes: [0]}],
      nodes: [{name: 'MorphQuad', mesh: 0}],
      meshes: [
        {
          weights: [0],
          primitives: [{attributes: {POSITION: 0}, indices: 2, material: 0, targets: [{POSITION: 1}]}],
        },
      ],
      materials: [{pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 1]}, extensions: {KHR_materials_unlit: {}}}],
      animations: [
        {
          name: 'MorphLift',
          channels: [{sampler: 0, target: {node: 0, path: 'weights'}}],
          samplers: [{input: 3, output: 4, interpolation: 'LINEAR'}],
        },
      ],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 1, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR'},
        {bufferView: 3, componentType: 5126, count: 3, type: 'SCALAR', min: [0], max: [2]},
        {bufferView: 4, componentType: 5126, count: 3, type: 'SCALAR'},
      ],
      bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'morph_lift.gltf'));
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 3.0 / 256,
      size: [256, 256],
      unlit: true,
      keepAnimation: true,
    });
    window.modelViewerTest.setAnimationPlaying(false);
    window.modelViewerTest.setAnimationTime(1.0);
  });

  const morphUp = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  // y=+0.9 投影在像素 y = 128 - 0.9 / (3/256) ≈ 51，y=-0.9 投影在像素 y ≈ 205
  const topPx = (51 * 256 + 128) * 4;
  const botPx = (205 * 256 + 128) * 4;
  expect(morphUp.data[topPx]).toBeGreaterThan(200);
  expect(morphUp.data[botPx]).toBeLessThan(80);

  // 默认 setOrthographicView 应自动复位 morphTargetInfluences 回初始值 0（方块回到下方 y=-0.9）
  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 3.0 / 256,
      size: [256, 256],
      unlit: true,
    });
  });
  const morphRest = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  expect(morphRest.data[botPx]).toBeGreaterThan(200);
  expect(morphRest.data[topPx]).toBeLessThan(80);
});

test('glTF KHR_animation_pointer 实时驱动颜色与可见性、KHR_materials_variants 切换材质变体及内置相机生效', async ({page}) => {
  await page.setViewportSize({width: 1280, height: 720});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
  const {PNG} = await import('pngjs');

  await page.evaluate(async () => {
    const pos = new Float32Array([-0.6, -0.6, 0, 0.6, -0.6, 0, 0.6, 0.6, 0, -0.6, 0.6, 0]);
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const times = new Float32Array([0, 1, 2]);
    // 颜色动画：t=0 纯红，t=1 纯绿，t=2 纯红
    const colVals = new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1]);
    // 可见性动画：t=0 可见，t=1 不可见，t=2 可见
    const visVals = new Float32Array([1, 0, 1]);
    const arrays = [pos, idx, times, colVals, visVals];
    const pad4 = n => (n + 3) & ~3;
    let off = 0;
    const offsets = [];
    for (const a of arrays) {
      offsets.push(off);
      off += pad4(a.byteLength);
    }
    const bin = new Uint8Array(off);
    arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));
    const binB64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_materials_unlit', 'KHR_materials_variants', 'KHR_node_visibility', 'KHR_animation_pointer'],
      extensions: {
        KHR_materials_variants: {
          variants: [{name: 'OceanBlue'}],
        },
      },
      cameras: [
        {name: 'FrontOrtho', type: 'orthographic', orthographic: {xmag: 1.5, ymag: 1.5, znear: 0.1, zfar: 100}},
      ],
      scenes: [{nodes: [0, 1, 2]}],
      nodes: [
        {name: 'ColorQuad', mesh: 0, translation: [-0.7, 0, 0]},
        {name: 'VisQuad', mesh: 1, translation: [0.7, 0, 0], extensions: {KHR_node_visibility: {visible: true}}},
        {name: 'CamNode', camera: 0, translation: [0, 0, 5]},
      ],
      meshes: [
        {
          primitives: [
            {
              attributes: {POSITION: 0},
              indices: 1,
              material: 0,
              extensions: {KHR_materials_variants: {mappings: [{material: 1, variants: [0]}]}},
            },
          ],
        },
        {primitives: [{attributes: {POSITION: 0}, indices: 1, material: 2}]},
      ],
      materials: [
        {name: 'AnimRed', pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 1]}, extensions: {KHR_materials_unlit: {}}},
        {name: 'BlueVariant', pbrMetallicRoughness: {baseColorFactor: [0, 0, 1, 1]}, extensions: {KHR_materials_unlit: {}}},
        {name: 'YellowVis', pbrMetallicRoughness: {baseColorFactor: [1, 1, 0, 1]}, extensions: {KHR_materials_unlit: {}}},
      ],
      animations: [
        {
          name: 'PointerColorAndVis',
          channels: [
            {sampler: 0, target: {path: 'pointer', extensions: {KHR_animation_pointer: {pointer: '/materials/0/pbrMetallicRoughness/baseColorFactor'}}}},
            {sampler: 1, target: {path: 'pointer', extensions: {KHR_animation_pointer: {pointer: '/nodes/1/extensions/KHR_node_visibility/visible'}}}},
          ],
          samplers: [
            {input: 2, output: 3, interpolation: 'LINEAR'},
            {input: 2, output: 4, interpolation: 'STEP'},
          ],
        },
      ],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR'},
        {bufferView: 2, componentType: 5126, count: 3, type: 'SCALAR', min: [0], max: [2]},
        {bufferView: 3, componentType: 5126, count: 3, type: 'VEC4'},
        {bufferView: 4, componentType: 5126, count: 3, type: 'SCALAR'},
      ],
      bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'pointer_variant_cam.gltf'));
  });

  // 1. 工具栏显示材质变体按钮与内置相机按钮
  await expect(page.getByRole('button', {name: '材质变体', exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: '内置相机', exact: true})).toBeVisible();

  const meta = await page.evaluate(() => ({
    variants: window.modelViewerTest.getMaterialVariants(),
    cameras: window.modelViewerTest.getGltfCameras(),
    appliedCam: window.modelViewerTest.applyGltfCamera(0),
  }));
  expect(meta.variants.map(v => v.name)).toEqual(['OceanBlue']);
  expect(meta.cameras.map(c => c.name)).toEqual(['FrontOrtho']);
  expect(meta.appliedCam).toBe(true);

  // 2. 验证 KHR_animation_pointer 在 t=1.0 时左方块变为纯绿、右方块因 visible=false 消失
  await page.setViewportSize({width: 256, height: 256});
  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 3.0 / 256,
      size: [256, 256],
      unlit: false,
      keepAnimation: true,
    });
    window.modelViewerTest.setAnimationPlaying(false);
    window.modelViewerTest.setAnimationTime(1.0);
  });

  const atT1 = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  const leftPx = (128 * 256 + 68) * 4;
  const rightPx = (128 * 256 + 188) * 4;
  expect(atT1.data[leftPx + 1]).toBeGreaterThan(200);
  expect(atT1.data[leftPx]).toBeLessThan(40);
  // 右方块不可见，露出背景 (30,41,59)
  expect(atT1.data[rightPx]).toBeLessThan(80);
  expect(atT1.data[rightPx + 1]).toBeLessThan(80);

  // 3. 复位并切换到 OceanBlue 材质变体，左方块变为纯蓝，右方块恢复黄色可见
  await page.evaluate(() => {
    window.modelViewerTest.resetAnimationToRest();
    window.modelViewerTest.setMaterialVariant(0);
  });
  const atVariant = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  expect(atVariant.data[leftPx + 2]).toBeGreaterThan(200);
  expect(atVariant.data[leftPx]).toBeLessThan(40);
  expect(atVariant.data[rightPx]).toBeGreaterThan(200);
  expect(atVariant.data[rightPx + 1]).toBeGreaterThan(200);
});

test('KHR_materials_scatter 支持零红基底色散射、高密度体积次表面着色及 alpha 通道强度贴图', async ({page}) => {
  await page.setViewportSize({width: 300, height: 150});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
  const {PNG} = await import('pngjs');

  // 构造 2x1 PNG：左像素 RGBA=(255,255,255,0) 表示 scatterStrength=0，右像素 RGBA=(255,255,255,255) 表示 scatterStrength=1
  const strengthPng = new PNG({width: 2, height: 1});
  strengthPng.data.set([255, 255, 255, 0, 255, 255, 255, 255]);
  const strengthPngBase64 = PNG.sync.write(strengthPng).toString('base64');

  await page.evaluate(async pngB64 => {
    const pos = new Float32Array([-0.45, -0.45, 0, 0.45, -0.45, 0, 0.45, 0.45, 0, -0.45, 0.45, 0]);
    const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const arrays = [pos, nrm, uv, idx];
    const pad4 = n => (n + 3) & ~3;
    let off = 0;
    const offsets = [];
    for (const a of arrays) {
      offsets.push(off);
      off += pad4(a.byteLength);
    }
    const bin = new Uint8Array(off);
    arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));
    const binB64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_materials_transmission', 'KHR_materials_volume', 'KHR_materials_scatter'],
      scenes: [{nodes: [0, 1, 2]}],
      nodes: [
        {name: 'TealToRedScatter', mesh: 0, translation: [-1.0, 0, 0]},
        {name: 'DenseYellowVolumeScatter', mesh: 1, translation: [0.0, 0, 0]},
        {name: 'AlphaStrengthTexScatter', mesh: 2, translation: [1.0, 0, 0]},
      ],
      meshes: [
        {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 3, material: 0}]},
        {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 3, material: 1}]},
        {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 3, material: 2}]},
      ],
      samplers: [{magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071}],
      textures: [{sampler: 0, source: 0}],
      images: [{uri: 'data:image/png;base64,' + pngB64, mimeType: 'image/png'}],
      materials: [
        {
          name: 'TealBaseRedScatter',
          pbrMetallicRoughness: {baseColorFactor: [0, 0.25, 0.25, 1], metallicFactor: 0, roughnessFactor: 0.5},
          extensions: {
            KHR_materials_transmission: {transmissionFactor: 1.0},
            KHR_materials_scatter: {multiscatterColorFactor: [1, 0, 0], scatterStrengthFactor: 1.0},
          },
        },
        {
          name: 'DenseVolumeYellowScatter',
          pbrMetallicRoughness: {baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.8},
          extensions: {
            KHR_materials_transmission: {transmissionFactor: 1.0},
            KHR_materials_volume: {attenuationDistance: 0.00005, attenuationColor: [0.99, 0.9141, 0.9141], thicknessFactor: 1.0},
            KHR_materials_scatter: {multiscatterColorFactor: [0.85, 0.85, 0.05], scatterStrengthFactor: 1.0},
          },
        },
        {
          name: 'StrengthAlphaTexMat',
          pbrMetallicRoughness: {baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.8},
          extensions: {
            KHR_materials_transmission: {transmissionFactor: 1.0},
            KHR_materials_volume: {attenuationDistance: 0.00005, attenuationColor: [0.99, 0.9141, 0.9141], thicknessFactor: 1.0},
            KHR_materials_scatter: {
              multiscatterColorFactor: [0.85, 0.85, 0.05],
              scatterStrengthFactor: 1.0,
              scatterStrengthTexture: {index: 0},
            },
          },
        },
      ],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 1, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 2, componentType: 5126, count: 4, type: 'VEC2'},
        {bufferView: 3, componentType: 5123, count: 6, type: 'SCALAR'},
      ],
      bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'scatter_regression.gltf'));
  }, strengthPngBase64);

  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 3.0 / 300,
      size: [300, 150],
      unlit: false,
    });
  });

  const img = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 300, height: 150}}));
  const sampleRgb = (x, y) => {
    const i = (y * 300 + x) * 4;
    return [img.data[i], img.data[i + 1], img.data[i + 2]];
  };

  // 左块 (x=-1 -> px=50): 青色基底(R=0)叠加纯红 multiscatterColor 必须输出鲜明红色而非黑褐
  const [lr, lg, lb] = sampleRgb(50, 75);
  expect(lr).toBeGreaterThan(150);
  expect(lr).toBeGreaterThan(lg * 2);
  expect(lr).toBeGreaterThan(lb * 2);

  // 中块 (x=0 -> px=150): 极短 attenuationDistance=50um 叠加黄散射必须输出亮暖黄而非全黑吸收
  const [mr, mg, mb] = sampleRgb(150, 75);
  expect(mr).toBeGreaterThan(140);
  expect(mg).toBeGreaterThan(130);
  expect(mr - mb).toBeGreaterThan(80);

  // 右块 (x=+1 -> px=205..295): 左侧 alpha=0（暗红吸收玻璃）与右侧 alpha=1（亮黄散射）差异必须清晰
  const [rlr, rlg] = sampleRgb(230, 75);
  const [rrr, rrg] = sampleRgb(270, 75);
  expect(rrg - rlg).toBeGreaterThan(60);
  expect(rrr).toBeGreaterThan(rlr);
});

test('KHR_materials_diffuse_transmission 正确衰减正面漫反射并采样背光颜色与 alpha 透射贴图', async ({page}) => {
  await page.setViewportSize({width: 240, height: 120});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
  const {PNG} = await import('pngjs');

  // 2x1 PNG: 左像素 alpha=0（无漫透射，保持青色），右像素 alpha=255（满漫透射，透出背光红色）
  const dtPng = new PNG({width: 2, height: 1});
  dtPng.data.set([255, 255, 255, 0, 255, 255, 255, 255]);
  const dtPngBase64 = PNG.sync.write(dtPng).toString('base64');

  await page.evaluate(async pngB64 => {
    const pos = new Float32Array([-0.45, -0.45, 0, 0.45, -0.45, 0, 0.45, 0.45, 0, -0.45, 0.45, 0]);
    const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const arrays = [pos, nrm, uv, idx];
    const pad4 = n => (n + 3) & ~3;
    let off = 0;
    const offsets = [];
    for (const a of arrays) {
      offsets.push(off);
      off += pad4(a.byteLength);
    }
    const bin = new Uint8Array(off);
    arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));
    const binB64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_materials_diffuse_transmission', 'KHR_lights_punctual'],
      extensions: {
        KHR_lights_punctual: {
          lights: [{name: 'BackLight', type: 'directional', color: [1, 1, 1], intensity: 2.0}],
        },
      },
      scenes: [{nodes: [0, 1, 2]}],
      nodes: [
        {name: 'RedDiffTrans', mesh: 0, translation: [-0.6, 0, 0]},
        {name: 'AlphaTexDiffTrans', mesh: 1, translation: [0.6, 0, 0]},
        // 旋转 180° 使方向光从背面 (-Z) 照向正面 (+Z)
        {name: 'BackLightNode', rotation: [0, 1, 0, 0], extensions: {KHR_lights_punctual: {light: 0}}},
      ],
      meshes: [
        {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 3, material: 0}]},
        {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 3, material: 1}]},
      ],
      samplers: [{magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071}],
      textures: [{sampler: 0, source: 0}],
      images: [{uri: 'data:image/png;base64,' + pngB64, mimeType: 'image/png'}],
      materials: [
        {
          name: 'TealToRedDiffTrans',
          pbrMetallicRoughness: {baseColorFactor: [0, 0.25, 0.25, 1], metallicFactor: 0, roughnessFactor: 0.9},
          extensions: {
            KHR_materials_diffuse_transmission: {
              diffuseTransmissionFactor: 1.0,
              diffuseTransmissionColorFactor: [1, 0, 0],
            },
          },
        },
        {
          name: 'AlphaTexDiffTransMat',
          pbrMetallicRoughness: {baseColorFactor: [0, 0.25, 0.25, 1], metallicFactor: 0, roughnessFactor: 0.9},
          extensions: {
            KHR_materials_diffuse_transmission: {
              diffuseTransmissionFactor: 1.0,
              diffuseTransmissionColorFactor: [1, 0, 0],
              diffuseTransmissionTexture: {index: 0},
            },
          },
        },
      ],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 1, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 2, componentType: 5126, count: 4, type: 'VEC2'},
        {bufferView: 3, componentType: 5123, count: 6, type: 'SCALAR'},
      ],
      bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'diffuse_transmission_regression.gltf'));
  }, dtPngBase64);

  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 2.4 / 240,
      size: [240, 120],
      unlit: false,
    });
  });

  const img = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 240, height: 120}}));
  const sampleRgb = (x, y) => {
    const i = (y * 240 + x) * 4;
    return [img.data[i], img.data[i + 1], img.data[i + 2]];
  };

  // 左块 (x=-0.6 -> px=60): 零红青色基底 + 纯红背光漫透射，必须呈鲜明红色且正面青色被衰减
  const [lr, lg, lb] = sampleRgb(60, 60);
  expect(lr).toBeGreaterThan(120);
  expect(lr).toBeGreaterThan(lg * 2);
  expect(lr).toBeGreaterThan(lb * 2);

  // 右块 (x=+0.6 -> px=135..225): 左侧 alpha=0 保持青色 (G>R)，右侧 alpha=1 呈红色 (R>G)
  const [rlr, rlg] = sampleRgb(155, 60);
  const [rrr, rrg] = sampleRgb(205, 60);
  expect(rlg - rlr).toBeGreaterThan(40);
  expect(rrr - rrg).toBeGreaterThan(80);
});

test('KHR_lights_punctual 高强物理灯光（512 lux + 1500 cd）不会导致蓝色平面过曝死白', async ({page}) => {
  await page.setViewportSize({width: 200, height: 200});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
  const {PNG} = await import('pngjs');

  await page.evaluate(async () => {
    const pos = new Float32Array([-0.6, -0.6, 0, 0.6, -0.6, 0, 0.6, 0.6, 0, -0.6, 0.6, 0]);
    const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const arrays = [pos, nrm, idx];
    const pad4 = n => (n + 3) & ~3;
    let off = 0;
    const offsets = [];
    for (const a of arrays) {
      offsets.push(off);
      off += pad4(a.byteLength);
    }
    const bin = new Uint8Array(off);
    arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));
    const binB64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_lights_punctual'],
      extensions: {
        KHR_lights_punctual: {
          lights: [
            {name: 'Sun', type: 'directional', color: [1, 1, 1], intensity: 512.25},
            {name: 'LED', type: 'point', color: [1, 1, 1], intensity: 1500.0},
          ],
        },
      },
      scenes: [{nodes: [0, 1, 2]}],
      nodes: [
        {name: 'BlueMat', mesh: 0},
        {name: 'SunNode', translation: [0, 0, 1], extensions: {KHR_lights_punctual: {light: 0}}},
        {name: 'LedNode', translation: [0.25, 0.25, 0.15], extensions: {KHR_lights_punctual: {light: 1}}},
      ],
      meshes: [{primitives: [{attributes: {POSITION: 0, NORMAL: 1}, indices: 2, material: 0}]}],
      materials: [{pbrMetallicRoughness: {baseColorFactor: [0.1, 0.4, 0.8, 1], metallicFactor: 0, roughnessFactor: 0.9}}],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 1, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR'},
      ],
      bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'hdr_light_regression.gltf'));
  });

  await page.evaluate(() => {
    window.modelViewerTest.setOrthographicView({
      center: [0, 0, 0],
      up: [0, 1, 0],
      right: [1, 0, 0],
      unit: 1.6 / 200,
      size: [200, 200],
      unlit: false,
    });
  });

  const img = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 200, height: 200}}));
  const i = (100 * 200 + 100) * 4;
  const [r, g, b] = [img.data[i], img.data[i + 1], img.data[i + 2]];
  // 必须保留清晰蓝色而非过曝死白 (255,255,255)
  expect(b).toBeGreaterThan(120);
  expect(b - r).toBeGreaterThan(40);
  expect(r).toBeLessThan(230);
});

test('KHR_materials_variants 连续切换带懒加载贴图的材质变体不会重复销毁模型或崩溃', async ({page}) => {
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.setViewportSize({width: 160, height: 160});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
  const {PNG} = await import('pngjs');

  const makeSolidPngB64 = (r, g, b) => {
    const png = new PNG({width: 2, height: 2});
    for (let i = 0; i < 4; i++) {
      png.data[i * 4] = r;
      png.data[i * 4 + 1] = g;
      png.data[i * 4 + 2] = b;
      png.data[i * 4 + 3] = 255;
    }
    return PNG.sync.write(png).toString('base64');
  };
  const greenB64 = makeSolidPngB64(0, 220, 0);
  const blueB64 = makeSolidPngB64(0, 80, 240);

  await page.evaluate(async ([gB64, bB64]) => {
    const pos = new Float32Array([-0.6, -0.6, 0, 0.6, -0.6, 0, 0.6, 0.6, 0, -0.6, 0.6, 0]);
    const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const arrays = [pos, uv, idx];
    const pad4 = n => (n + 3) & ~3;
    let off = 0;
    const offsets = [];
    for (const a of arrays) {
      offsets.push(off);
      off += pad4(a.byteLength);
    }
    const bin = new Uint8Array(off);
    arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));
    const binB64 = btoa(String.fromCharCode(...bin));

    const gltf = {
      asset: {version: '2.0'},
      extensionsUsed: ['KHR_materials_unlit', 'KHR_materials_variants'],
      extensions: {
        KHR_materials_variants: {
          variants: [{name: 'GreenTex'}, {name: 'BlueTex'}],
        },
      },
      scenes: [{nodes: [0]}],
      nodes: [{mesh: 0}],
      meshes: [
        {
          primitives: [
            {
              attributes: {POSITION: 0, TEXCOORD_0: 1},
              indices: 2,
              material: 0,
              extensions: {
                KHR_materials_variants: {
                  mappings: [
                    {material: 1, variants: [0]},
                    {material: 2, variants: [1]},
                  ],
                },
              },
            },
          ],
        },
      ],
      textures: [{source: 0}, {source: 1}],
      images: [
        {uri: 'data:image/png;base64,' + gB64, mimeType: 'image/png'},
        {uri: 'data:image/png;base64,' + bB64, mimeType: 'image/png'},
      ],
      materials: [
        {name: 'DefaultRed', pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 1]}, extensions: {KHR_materials_unlit: {}}},
        {name: 'VarGreen', pbrMetallicRoughness: {baseColorTexture: {index: 0}}, extensions: {KHR_materials_unlit: {}}},
        {name: 'VarBlue', pbrMetallicRoughness: {baseColorTexture: {index: 1}}, extensions: {KHR_materials_unlit: {}}},
      ],
      accessors: [
        {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3'},
        {bufferView: 1, componentType: 5126, count: 4, type: 'VEC2'},
        {bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR'},
      ],
      bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
      buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
    };
    await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'textured_variants.gltf'));
  }, [greenB64, blueB64]);

  const setView = () =>
    page.evaluate(() => {
      window.modelViewerTest.setOrthographicView({
        center: [0, 0, 0],
        up: [0, 1, 0],
        right: [1, 0, 0],
        unit: 1.6 / 160,
        size: [160, 160],
        unlit: false,
      });
    });

  const centerRgb = async () => {
    const img = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 160, height: 160}}));
    const i = (80 * 160 + 80) * 4;
    return [img.data[i], img.data[i + 1], img.data[i + 2]];
  };

  await setView();
  // 切换至带懒加载贴图的变体 0（绿）
  await page.evaluate(() => window.modelViewerTest.setMaterialVariant(0));
  await page.waitForTimeout(200);
  const [gr, gg, gb] = await centerRgb();
  expect(gg).toBeGreaterThan(180);
  expect(gr).toBeLessThan(40);
  expect(gb).toBeLessThan(40);

  // 连续切换至带懒加载贴图的变体 1（蓝），旧实现会因重复触发 onModelLoaded 导致 userData=null 崩溃
  await page.evaluate(() => window.modelViewerTest.setMaterialVariant(1));
  await page.waitForTimeout(200);
  const [br, bg, bb] = await centerRgb();
  expect(bb).toBeGreaterThan(180);
  expect(br).toBeLessThan(40);
  expect(bg).toBeLessThan(120);

  // 切回默认变体（红）
  await page.evaluate(() => window.modelViewerTest.setMaterialVariant(-1));
  const [rr, rg] = await centerRgb();
  expect(rr).toBeGreaterThan(180);
  expect(rg).toBeLessThan(40);
  expect(pageErrors).toEqual([]);
});

test('KHR_texture_basisu(KTX2) 在线性管线不二次变暗、叠加 SpecGloss 不变镜面，且高纵横比贴图启用各向异性过滤', async ({page}) => {
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.setViewportSize({width: 256, height: 256});
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
  const {PNG} = await import('pngjs');

  // 构造极简合法 2x2 未压缩 VK_FORMAT_R8G8B8A8_SRGB KTX2 纹理（transfer=SRGB）
  const makeSolidKtx2B64 = (r, g, b, a) => {
    const dfdBytes = 44; // totalSize(4) + basic header(24) + 1*sample? 4 channels = 16*4=64 -> 24+64=88, total=92
    const dfdTotal = 92;
    const headerSize = 80;
    const levelIndexSize = 24;
    const dfdOffset = headerSize + levelIndexSize; // 104
    const dataOffset = (dfdOffset + dfdTotal + 15) & ~15; // 208 (16-byte aligned)
    const pixelBytes = 2 * 2 * 4;
    const buf = new Uint8Array(dataOffset + pixelBytes);
    const dv = new DataView(buf.buffer);
    // KTX2 magic
    buf.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    dv.setUint32(12, 43, true); // VK_FORMAT_R8G8B8A8_SRGB
    dv.setUint32(16, 1, true); // typeSize
    dv.setUint32(20, 2, true); // pixelWidth
    dv.setUint32(24, 2, true); // pixelHeight
    dv.setUint32(28, 0, true); // pixelDepth
    dv.setUint32(32, 0, true); // layerCount
    dv.setUint32(36, 1, true); // faceCount
    dv.setUint32(40, 1, true); // levelCount
    dv.setUint32(44, 0, true); // supercompressionScheme = NONE
    dv.setUint32(48, dfdOffset, true);
    dv.setUint32(52, dfdTotal, true);
    dv.setUint32(56, 0, true); // kvdByteOffset
    dv.setUint32(60, 0, true); // kvdByteLength
    // Level 0 index (64-bit little endian: byteOffset, byteLength, uncompressedByteLength)
    dv.setUint32(80, dataOffset, true);
    dv.setUint32(88, pixelBytes, true);
    dv.setUint32(96, pixelBytes, true);
    // DFD block
    dv.setUint32(dfdOffset + 0, dfdTotal, true);
    dv.setUint16(dfdOffset + 4, 0, true); // vendorId
    dv.setUint16(dfdOffset + 6, 0, true); // descriptorType = BASICFORMAT
    dv.setUint16(dfdOffset + 8, 2, true); // versionNumber
    dv.setUint16(dfdOffset + 10, dfdTotal - 4, true); // descriptorBlockSize
    buf[dfdOffset + 12] = 1; // colorModel = RGBSDA
    buf[dfdOffset + 13] = 1; // colorPrimaries = BT709
    buf[dfdOffset + 14] = 2; // transferFunction = SRGB
    buf[dfdOffset + 15] = 0; // flags
    buf[dfdOffset + 20] = 4; // bytesPlane[0] = 4
    // 4 channel sample descriptors (R=0, G=1, B=2, A=15)
    const chIds = [0, 1, 2, 15];
    for (let c = 0; c < 4; c++) {
      const s = dfdOffset + 28 + c * 16;
      dv.setUint16(s + 0, c * 8, true); // bitOffset
      buf[s + 2] = 7; // bitLength - 1
      buf[s + 3] = chIds[c]; // channelType
      dv.setUint32(s + 8, 0, true); // lower
      dv.setUint32(s + 12, 255, true); // upper
    }
    for (let i = 0; i < 4; i++) {
      buf[dataOffset + i * 4 + 0] = r;
      buf[dataOffset + i * 4 + 1] = g;
      buf[dataOffset + i * 4 + 2] = b;
      buf[dataOffset + i * 4 + 3] = a;
    }
    return Buffer.from(buf).toString('base64');
  };

  // 16x256 高纵横比条纹图：每 8 行交替红/绿，用于检验各向异性过滤避免窄长 UV 贴图模糊成灰
  const stripePng = new PNG({width: 16, height: 256});
  for (let y = 0; y < 256; y++) {
    const isRed = Math.floor(y / 8) % 2 === 0;
    for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 4;
      stripePng.data[i] = isRed ? 240 : 20;
      stripePng.data[i + 1] = isRed ? 20 : 240;
      stripePng.data[i + 2] = 20;
      stripePng.data[i + 3] = 255;
    }
  }
  const stripeB64 = PNG.sync.write(stripePng).toString('base64');

  const grayKtx2B64 = makeSolidKtx2B64(180, 180, 180, 255);
  const redKtx2B64 = makeSolidKtx2B64(230, 30, 30, 255);
  const dielectricSgKtx2B64 = makeSolidKtx2B64(56, 56, 56, 180);

  await page.evaluate(
    async ([grayB64, redB64, sgB64, stripB64]) => {
      const quadPos = new Float32Array([-0.35, -0.35, 0, 0.35, -0.35, 0, 0.35, 0.35, 0, -0.35, 0.35, 0]);
      const quadNorm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
      const quadUv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
      // 模拟 road gap 窄长 UV 条带（U 跨度 1.0 对应 16px，V 跨度 0.25 对应 64px，高纵横比压缩）
      const anisoUv = new Float32Array([0, 0, 1, 0, 1, 0.125, 0, 0.125]);
      const quadIdx = new Uint16Array([0, 1, 2, 0, 2, 3]);
      const arrays = [quadPos, quadNorm, quadUv, anisoUv, quadIdx];
      const pad4 = n => (n + 3) & ~3;
      let off = 0;
      const offsets = [];
      for (const a of arrays) {
        offsets.push(off);
        off += pad4(a.byteLength);
      }
      const bin = new Uint8Array(off);
      arrays.forEach((a, i) => bin.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offsets[i]));
      const binB64 = btoa(String.fromCharCode(...bin));

      const gltf = {
        asset: {version: '2.0'},
        extensionsUsed: ['KHR_texture_basisu', 'KHR_materials_pbrSpecularGlossiness', 'KHR_materials_unlit'],
        scenes: [{nodes: [0, 1, 2]}],
        nodes: [
          // 左上：KTX2 sRGB 纹理（180,180,180），若误保持 SRGBColorSpace 会二次变暗至 ~116
          {mesh: 0, translation: [-0.55, 0.5, 0]},
          // 右上：KTX2 + KHR_materials_pbrSpecularGlossiness 红色绝缘体，若解码失败会渲染成银白镜面
          {mesh: 1, translation: [0.55, 0.5, 0]},
          // 下方：窄长高纵横比条纹图，验证各向异性过滤保留清晰红绿条纹
          {mesh: 2, translation: [0, -0.5, 0], scale: [1.5, 1.0, 1.0]},
        ],
        meshes: [
          {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 4, material: 0}]},
          {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 2}, indices: 4, material: 1}]},
          {primitives: [{attributes: {POSITION: 0, NORMAL: 1, TEXCOORD_0: 3}, indices: 4, material: 2}]},
        ],
        samplers: [{magFilter: 9729, minFilter: 9987}],
        images: [
          {uri: 'data:image/ktx2;base64,' + grayB64, mimeType: 'image/ktx2'},
          {uri: 'data:image/ktx2;base64,' + redB64, mimeType: 'image/ktx2'},
          {uri: 'data:image/ktx2;base64,' + sgB64, mimeType: 'image/ktx2'},
          {uri: 'data:image/png;base64,' + stripB64, mimeType: 'image/png'},
        ],
        textures: [
          {extensions: {KHR_texture_basisu: {source: 0}}},
          {extensions: {KHR_texture_basisu: {source: 1}}},
          {extensions: {KHR_texture_basisu: {source: 2}}},
          {sampler: 0, source: 3},
        ],
        materials: [
          {
            pbrMetallicRoughness: {baseColorTexture: {index: 0}},
            extensions: {KHR_materials_unlit: {}},
          },
          {
            extensions: {
              KHR_materials_pbrSpecularGlossiness: {
                diffuseTexture: {index: 1},
                specularGlossinessTexture: {index: 2},
              },
            },
          },
          {
            pbrMetallicRoughness: {baseColorTexture: {index: 3}},
            extensions: {KHR_materials_unlit: {}},
          },
        ],
        accessors: [
          {bufferView: 0, componentType: 5126, count: 4, type: 'VEC3'},
          {bufferView: 1, componentType: 5126, count: 4, type: 'VEC3'},
          {bufferView: 2, componentType: 5126, count: 4, type: 'VEC2'},
          {bufferView: 3, componentType: 5126, count: 4, type: 'VEC2'},
          {bufferView: 4, componentType: 5123, count: 6, type: 'SCALAR'},
        ],
        bufferViews: arrays.map((a, i) => ({buffer: 0, byteOffset: offsets[i], byteLength: a.byteLength})),
        buffers: [{byteLength: bin.byteLength, uri: 'data:application/octet-stream;base64,' + binB64}],
      };
      await window.modelViewer.openFile(new File([JSON.stringify(gltf)], 'ktx2_specgloss_aniso.gltf'));
      window.modelViewerTest.setOrthographicView({
        center: [0, 0, 0],
        up: [0, 1, 0],
        right: [1, 0, 0],
        unit: 2.4 / 256,
        size: [256, 256],
        unlit: false,
      });
    },
    [grayKtx2B64, redKtx2B64, dielectricSgKtx2B64, stripeB64],
  );

  const shot = PNG.sync.read(await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 256, height: 256}}));
  // 左上 KTX2 sRGB(180,180,180) 中心 (x=69, y=74)：必须保持 ~180，不得因 SRGBColorSpace 二次线性化变暗至 ~116
  const ktxIdx = (74 * 256 + 69) * 4;
  expect(shot.data[ktxIdx]).toBeGreaterThanOrEqual(168);
  expect(shot.data[ktxIdx]).toBeLessThanOrEqual(192);
  expect(Math.abs(shot.data[ktxIdx] - shot.data[ktxIdx + 1])).toBeLessThan(8);

  // 右上 KTX2 + SpecGloss 红色方块中心 (x=186, y=74)：必须呈鲜明红色，不得因解码失败回退成灰白镜面
  const sgIdx = (74 * 256 + 186) * 4;
  expect(shot.data[sgIdx]).toBeGreaterThan(150);
  expect(shot.data[sgIdx + 1]).toBeLessThan(70);
  expect(shot.data[sgIdx + 2]).toBeLessThan(70);

  // 下方高纵横比条纹带 (x=128, y=160..205)：各向异性过滤开启时必须同时存在高饱和红行与高饱和绿行
  let maxRedMinusGreen = 0;
  let maxGreenMinusRed = 0;
  for (let y = 160; y <= 205; y++) {
    const i = (y * 256 + 128) * 4;
    maxRedMinusGreen = Math.max(maxRedMinusGreen, shot.data[i] - shot.data[i + 1]);
    maxGreenMinusRed = Math.max(maxGreenMinusRed, shot.data[i + 1] - shot.data[i]);
  }
  expect(maxRedMinusGreen).toBeGreaterThan(150);
  expect(maxGreenMinusRed).toBeGreaterThan(150);
  expect(pageErrors).toEqual([]);
});
