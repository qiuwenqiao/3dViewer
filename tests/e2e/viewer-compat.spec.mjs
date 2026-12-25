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
