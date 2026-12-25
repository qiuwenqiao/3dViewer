//////////////////////////////////////////////////////////////////////////
//Desc:  验证守望者三维查看器的 OpenCascade GLB 毫米换算、材质颜色、侧栏弹性布局、明暗主题与缩略图采集。
import {test, expect} from '@playwright/test';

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
    expect(matValues.includes(cad ? '#800000' : '#bc0000')).toBe(true);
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
        {alphaMode: 'BLEND', pbrMetallicRoughness: {baseColorFactor: [0, 0, 1, 0.55], metallicFactor: 0, roughnessFactor: 1}},
        {alphaMode: 'BLEND', pbrMetallicRoughness: {baseColorFactor: [1, 0, 0, 0.55], metallicFactor: 0, roughnessFactor: 1}},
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
