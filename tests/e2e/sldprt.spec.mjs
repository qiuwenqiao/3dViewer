//////////////////////////////////////////////////////////////////////////
//Desc:  用最小 SolidWorks 显示列表验证实际 WASM 解码、面外观和查看器材质。
import {test, expect} from '@playwright/test';
import {readFileSync, writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';
import {replayModel} from '../../tools/model-visual/replay.mjs';
import {ENGINES} from '../../tools/model-visual/formats.mjs';
import {sha256Bytes} from '../../tools/model-visual/library.mjs';
import {deflateSync} from 'fflate';
import {crc32, deflateSync as zlib, inflateRawSync, inflateSync} from 'node:zlib';

//////////////////////////////////////////////////////////////////////////
//Desc:  按零件记录的字节序写入整数。
//Params: [IN] values 32 位字段序列
//Result: 小端字节串
function words(...values) {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => bytes.writeUInt32LE(value, 4 * i));
  return bytes;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  写入原生零件中的命名压缩块。
//Params: [IN] path 流名
//        [IN] data 未压缩的流内容
//        [IN] padding 压缩数据尾部的预留字节
//        [IN] corrupt 是否故意写错校验和
//Result: 含块头、流名和数据的字节串
function block(path, data, padding = Buffer.alloc(0), corrupt = false) {
  const name = Buffer.from(path).map(x => (x << 4) | (x >> 4));
  const body = deflateSync(data);
  return Buffer.concat([
    Buffer.from([20, 0, 6, 0, 8, 0]),
    words(65, corrupt ? 0 : crc32(data), body.length + padding.length, data.length, name.length),
    name, body, padding,
  ]);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  构造复用面外观并继承带纹理名的半透明零件外观的显示列表。
//Params: [IN] padding 压缩流尾部填充
//        [IN] corrupt 是否写错校验和
//        [IN] multiple 是否包含两个实体和两个显示状态
//        [IN] legacy 旧版面记录的附加数据比新版本少四个字节
//        [IN] thread 是否为第一个面设置带轴向纹理坐标的英制装饰螺纹
//        [IN] transparency 默认材质的透明度，0 表示完全不透明
//Result: SLDPRT 文件字节
function displayPart(padding, corrupt = false, multiple = false, legacy = false, thread = false, transparency = 0.6) {
  const table = Buffer.concat([
    words(1, 1, 4, 8, 2, 1, 3, 12, 100, 2, 3),
    Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer),
    words(12, 100, 2, 0, 4, 8, 2, 0, 4, 8, 2, 1, 4, 1, 8, 2, 0),
  ]);
  const face = Buffer.concat([table, Buffer.alloc(legacy ? 192 : 196)]);
  const red = Buffer.concat([Buffer.from([1, 128]), words(0xc0, 0, 0, 0xfffeff, 0xfffeff), Buffer.alloc(48)]);
  const threadedFace = Buffer.concat([
    table, Buffer.alloc(132), words(8, 100, 2, 3),
    Buffer.from(new Float32Array([0, 0, 0, 0.015875, 0, 0]).buffer), Buffer.alloc(48),
    words(1, 0xffffffff), Buffer.from([1, 128]), words(0xc0, 0, 0, 0x06fffeff),
    Buffer.from('Thread', 'utf16le'), words(0xfffeff), Buffer.alloc(48),
  ]);
  const data = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'),
    words(0x805030, 0, 0, 0x07fffeff), Buffer.from('texture', 'utf16le'), words(0xfffeff),
    Buffer.from(new Float64Array([1, 1, 0.5, 0.3, transparency, 0]).buffer),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([multiple ? 2 : 3, 0]),
    // 类和对象共享序号。面类为 5，首面为 6，首面定义的外观为 7。
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    ...(thread ? [threadedFace] : [face, words(1, 0xffffffff), red]),
    Buffer.from([5, 128]), face, words(1, 0xffffffff), Buffer.from([multiple ? 0 : 7, 0]),
    ...(multiple ? [] : [Buffer.from([5, 128]), face, words(1, 0xffffffff), Buffer.from([0, 0])]),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([multiple ? 7 : 0, 0]), words(1, 6),
    ...(multiple ? [
      Buffer.from([3, 128, 3, 0, 5, 128]), face, words(1, 0xffffffff), red,
      // 基础材质是暗红色，渲染外观覆盖为纯红色，后一个面复用该外观。
      Buffer.alloc(24), words(0xfffeff, 1, 1, 5, 0, 0x0dfffeff), Buffer.from('polishedsteel', 'utf16le'),
      Buffer.from([3, 255, 0, 0, 0]), words(0x3f800000),
      Buffer.from([5, 128]), face, words(1, 0xffffffff), Buffer.from([13, 0]),
      Buffer.from([5, 128]), face, words(2, 1), red, words(0xffffffff, 2), Buffer.from([0, 0]),
      Buffer.from([9, 128, 0, 0]), words(1, 6),
    ] : []),
  ]);
  return Buffer.concat([
    words(1, 0x4000000), block('Contents/DisplayLists', data, padding, corrupt),
    ...(thread ? [block('Contents/Config-11', Buffer.concat([
      words(0x05fffeff), Buffer.from('#4-40', 'utf16le'), words(11),
      words(0x05fffeff), Buffer.from('#3-48', 'utf16le'), words(0),
    ]))] : []),
    ...(multiple ? [block('ThirdPtyStore/VisualStates', Buffer.concat([
      Buffer.from('visStateKeyData_c'), words(5, 1, 1, 0, 2, 1),
    ]))] : []),
  ]);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  经零件工作线程导入并逐三角形读取实际绑定的材质。
//Params: [IN] page 查看器页面
//        [IN] file 零件字节
//        [IN] property 需要检查的网格或材质属性，默认读取 RGBA
//Result: 按请求返回材质、顶点或闭合性与包围盒统计，拒绝加载时返回 null
async function readFaces(page, file, property = 'rgba') {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  return page.evaluate(async ({bytes, property}) => {
    const importer = new window.PartImporter();
    const loaded = await new Promise(resolve => importer.Import('part.sldprt', 'sldprt', new Uint8Array(bytes).buffer, {
      getDefaultLineMaterialColor: () => new window.OV.Engine.RGBColor(0, 0, 0),
      getDefaultMaterialColor: () => new window.OV.Engine.RGBColor(200, 200, 200),
      onSuccess: () => resolve(true),
      onError: () => resolve(false),
      onComplete: () => {},
    }));
    if (!loaded) return null;
    const model = importer.GetModel();
    const mesh = model.GetMesh(0);
    if (property === 'geometry') {
      // 不同面的法向可不同，按纳米精度合并同一空间点再检查有向边。
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      const vertices = Array.from({length: mesh.VertexCount()}, (_, i) => {
        const {x, y, z} = mesh.GetVertex(i);
        return [x, y, z].map((v, axis) => {
          min[axis] = Math.min(min[axis], v);
          max[axis] = Math.max(max[axis], v);
          return Math.round(v * 1e6);
        }).join(',');
      });
      const edges = new Map();
      for (let i = 0; i < mesh.TriangleCount(); i++) {
        const {v0, v1, v2} = mesh.GetTriangle(i);
        const tri = [vertices[v0], vertices[v1], vertices[v2]];
        for (let j = 0; j < 3; j++) {
          const a = tri[j];
          const b = tri[(j + 1) % 3];
          const key = a < b ? a + '|' + b : b + '|' + a;
          const counts = edges.get(key) ?? [0, 0];
          counts[a < b ? 0 : 1]++;
          edges.set(key, counts);
        }
      }
      let unpaired = 0;
      for (const [forward, reverse] of edges.values()) {
        if (forward !== 1 || reverse !== 1) unpaired++;
      }
      return {min, max, edges: edges.size, unpaired};
    }
    if (property === 'vertices') {
      return Array.from({length: mesh.VertexCount()}, (_, i) => {
        const {x, y, z} = mesh.GetVertex(i);
        return [x, y, z];
      });
    }
    return Array.from({length: mesh.TriangleCount()}, (_, i) => {
      const mat = model.GetMaterial(mesh.GetTriangle(i).mat);
      if (property === 'image') return mat.diffuseMap?.IsValid() ? [...new Uint8Array(mat.diffuseMap.buffer)] : null;
      if (property === 'thread') {
        const t = mesh.GetTriangle(i);
        return mat.diffuseMap?.IsValid() ? [t.u0, t.u1, t.u2].map(u => mesh.GetTextureUV(u).y) : null;
      }
      if (property === 'sides') return mat.doubleSided !== false;
      return [mat.color.r, mat.color.g, mat.color.b, Math.round(mat.opacity * 255)];
    });
  }, {bytes: Array.from(file), property});
}

test('SLDPRT 零件显示状态的透明度作用于独立着色面和复用面', async ({page}) => {
  const src = displayPart(Buffer.alloc(0));
  const data = inflateRawSync(src.subarray(8 + 26 + 'Contents/DisplayLists'.length));
  const part = Buffer.concat([
    data, words(0, 1, 0), utf16('Fillet9'), words(0, 1, 0xffffffff),
    Buffer.from([1, 128]), visualRecord([48, 80, 128], '', 0.6),
  ]);
  const file = Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', part)]);
  // 导出和属性查询仍需原始面色。显示状态只在绘制时作用于单独指定色相的面。
  expect(await readFaces(page, file)).toEqual([[192, 0, 0, 255], [192, 0, 0, 255], [48, 80, 128, 102]]);
  const colors = await page.evaluate(async bytes => {
    const proto = window.OV.Engine.Viewer.prototype, set = proto.SetMainObject;
    const colors = [];
    proto.SetMainObject = function (object) {
      object.traverse(mesh => {
        if (!mesh.isMesh) return;
        for (const mat of mesh.material) {
          colors.push([mat.color.getHex('srgb-linear'), Math.round(mat.opacity * 255), mat.transparent, mat.depthWrite]);
        }
      });
      return set.call(this, object);
    };
    try {
      const model = new File([new Uint8Array(bytes)], 'colors.sldprt');
      await window.modelViewer.openFile(model, model.name);
      return colors;
    } finally {
      proto.SetMainObject = set;
    }
  }, [...file]);
  expect(colors).toEqual(expect.arrayContaining([[0xc00000, 102, true, false], [0x305080, 102, true, false]]));
});

for (const ext of ['sldprt', 'sldasm']) {
  test(ext + ' 半透明外壳只混合最近表面，旋转后显示另一侧颜色', async ({page}) => {
    // 内嵌装配与独立零件使用相同的两片显示网格。两面颜色不同，正反查看时应分别只看见靠前一面。
    const dl = Buffer.concat([
      // 共存的草图会使实体启用深度偏移，斜看时深度预绘制与着色必须仍然重合。
      ...(ext === 'sldprt' ? [
        words(0xfffeff, 1, 3, 0, 1 << 16),
        words(80, 4), Buffer.from(new Float64Array([0, 0, 0, 0, .01, 0]).buffer), Buffer.alloc(1),
        words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
      ] : []),
      Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
      ...(ext === 'sldasm' ? [
        Buffer.from([255, 255, 1, 0, 23, 0]), Buffer.from('uoTempAssemblySHDData_c'),
        asmRecordHeader('cover-1@root', 'C:\\cad\\cover.SLDPRT'),
        Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c'), Buffer.from([1, 0]),
      ] : []),
      Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([2, 0]),
      Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
      triFaceTable(), Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([1, 128]), visualRecord([255, 0, 0], '', 0.65),
      Buffer.from([ext === 'sldasm' ? 9 : 5, 128]), triFaceTable([0, 0, 0.002, 0.01, 0, 0.002, 0, 0.01, 0.002]),
      Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([1, 128]), visualRecord([0, 0, 255], '', 0.65),
      Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]), words(1, 6),
    ]);
    const file = Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', dl)]);
    await page.goto('/3d/website/index.html');
    await page.waitForFunction(() => Boolean(window.modelViewerTest));
    const {pixels, black, white} = await page.evaluate(async ({ext, bytes}) => {
      const input = new File([new Uint8Array(bytes)], 'cover.' + ext);
      await window.modelViewer.openFile(input, input.name);
      const gl = document.getElementById('viewer').getContext('webgl2');
      if (ext === 'sldprt' && window.modelViewerTest.getModelSummary().lineCount !== 1) throw new Error('缺少草图');
      //////////////////////////////////////////////////////////////////////////
      //Desc:  按给定观察方向和底色采样半透明外壳中心的像素。
      //Params: [IN] sign 正面为 1，背面为 -1
      //        [IN] background 四通道背景色，分量范围 0 至 255
      //Result: WebGL 绘制后的 RGBA 字节数组
      const sample = (sign, background) => {
        window.modelViewerTest.setOrthographicView({
          center: [2, 2, 1], up: [0, 1, 0], right: [0.8 * sign, 0, -0.6 * sign], size: [128, 128],
          unit: 0.1, background, unlit: ext === 'sldasm',
        });
        // 当帧读取三角形内部一个像素，避免边界抗锯齿影响不透明度。
        const rgba = new Uint8Array(4);
        gl.readPixels(64, 64, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        return [...rgba];
      };
      return {
        pixels: [1, -1, 1].map(sign => sample(sign, [0, 0, 0, 0])),
        black: sample(1, [0, 0, 0, 255]),
        white: sample(1, [255, 255, 255, 255]),
      };
    }, {ext, bytes: [...file]});
    expect(pixels.map(p => p[3])).toEqual([89, 89, 89]);
    expect(pixels[0][2]).toBeGreaterThan(pixels[0][0]);
    expect(pixels[1][0]).toBeGreaterThan(pixels[1][2]);
    expect(pixels[2]).toEqual(pixels[0]);
    // 透明度 65% 的同一表面从黑底换成白底，每个显示通道应增加约 166。
    for (let c = 0; c < 3; c++) {
      expect(Math.abs(white[c] - black[c] - 166)).toBeLessThanOrEqual(2);
    }
  });
}

test('SLDPRT 不透明面保留原始 sRGB，复用外观与带纹理名称的透明材质分开绑定', async ({page}) => {
  const faces = await readFaces(page, displayPart(Buffer.alloc(0)));
  expect.soft(faces?.[0]).toEqual([192, 0, 0, 255]);
  expect.soft(faces?.[1]).toEqual([192, 0, 0, 255]);
  expect(faces?.[2]).toEqual([48, 80, 128, 102]);
});

test('SLDPRT 全透明面不改变不透明边缘的抗锯齿颜色', async ({page}) => {
  // 两个重合的暗红三角形及一个完全透明的面。让左边缘平分像素，背景为深蓝色。
  const file = displayPart(Buffer.alloc(0), false, false, false, false, 1);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const pixels = await page.evaluate(async bytes => {
    await window.modelViewer.openFile(new File([new Uint8Array(bytes)], 'edge.sldprt'));
    const gl = document.getElementById('viewer').getContext('webgl2');
    window.modelViewerTest.setOrthographicView({
      center: [-.5, 200, 0], up: [0, 1, 0], right: [1, 0, 0], size: [128, 128],
      unit: 1, background: [0, 0, 128, 255], unlit: true,
    });
    const rgba = new Uint8Array(12);
    gl.readPixels(63, 64, 3, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    return [...rgba];
  }, [...file]);
  expect(pixels).toEqual([0, 0, 128, 255, 96, 0, 64, 255, 192, 0, 0, 255]);
});

test('SLDPRT 螺纹只作用于带纹理坐标的面，按当前配置的 40 牙每英寸重复', async ({page}) => {
  const faces = await readFaces(page, displayPart(Buffer.alloc(0), false, false, false, true), 'thread');
  expect(faces[0]).not.toBeNull();
  expect(Math.max(...faces[0])).toBeCloseTo(25, 4);
  expect(faces.slice(1)).toEqual([null, null]);
});

test('SLDPRT 接受压缩流后的零填充并继续检查 CRC 和尾部数据', async ({page}) => {
  expect(await readFaces(page, displayPart(Buffer.alloc(64)))).toHaveLength(3);
  expect(await readFaces(page, displayPart(Buffer.alloc(64), true))).toBeNull();
  expect(await readFaces(page, displayPart(Buffer.from([1, 0, 0])))).toBeNull();
});

test('SLDPRT 有显示网格的图形体无需转成实体，其他分区错误仍应提示', async ({page}) => {
  const graphics = block('Contents/Config-0-ResolvedFeatures', Buffer.concat([
    Buffer.from([255, 255, 1, 0, 26, 0]), Buffer.from('moFeatGraphicsBodyFolder_c'),
  ]));
  // 取夹具第二个块中的空配置分区，排除第一个块里的倒圆角实体。
  const fixture = readFileSync(new URL('../fixtures/revolved-fillet.sldprt', import.meta.url));
  const partition = fixture.subarray(8 + 26 + fixture.readUInt32LE(30) + fixture.readUInt32LE(22));
  const display = displayPart(Buffer.alloc(0));
  expect(await readFaces(page, Buffer.concat([display, partition, graphics]))).toHaveLength(3);
  await expect(page.locator('#part_warning')).toHaveText('');
  expect(await readFaces(page, Buffer.concat([display, graphics]))).toHaveLength(3);
  await expect(page.locator('#part_warning')).toContainText('部分数据无法解析');
});

test('SLDPRT 面继承所在实体的颜色，跨实体复用外观并读取当前显示状态', async ({page}) => {
  const faces = await readFaces(page, displayPart(Buffer.alloc(0), false, true));
  expect(faces).toEqual([[192, 0, 0, 255], [192, 0, 0, 255], [255, 0, 0, 255], [255, 0, 0, 255], [48, 80, 128, 102]]);
});

test('SLDPRT 不透明封闭实体剔除背面，独立显示面保留双面', async ({page}) => {
  const display = displayPart(Buffer.alloc(0));
  const solid = readFileSync(new URL('../fixtures/smd-button.sldprt', import.meta.url));
  expect(await readFaces(page, display, 'sides')).toEqual([true, true, true]);
  const opaque = displayPart(Buffer.alloc(0), false, false, false, false, 0);
  expect(await readFaces(page, Buffer.concat([solid, opaque.subarray(8)]), 'sides')).toEqual([false, false, false]);
  // 混合材质中透明面只混合一次，另两个不透明面可以透过它看到。
  expect(await readFaces(page, Buffer.concat([solid, display.subarray(8)]), 'sides')).toEqual([true, true, false]);
});

test('SLDPRT 透明前盖保留后方不透明内壁的颜色和遮挡', async ({page}) => {
  const solid = readFileSync(new URL('../fixtures/smd-button.sldprt', import.meta.url));
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([2, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    // 从正面看，红色内壁是背向相机的三角形，前方覆盖半透明蓝色面。
    triFaceTable([0, 0, 0, 0, 0.01, 0, 0.01, 0, 0]),
    Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([1, 128]), visualRecord([255, 0, 0]),
    Buffer.from([5, 128]), triFaceTable([0, 0, 0.002, 0.01, 0, 0.002, 0, 0.01, 0.002]),
    Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([1, 128]), visualRecord([0, 0, 255], '', 0.4),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]), words(1, 6),
  ]);
  const file = Buffer.concat([solid, block('Contents/DisplayLists', dl)]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const pixel = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'cover.sldprt');
    await window.modelViewer.openFile(input, input.name);
    const gl = document.getElementById('viewer').getContext('webgl2');
    window.modelViewerTest.setOrthographicView({
      center: [2, 2, 1], up: [0, 1, 0], right: [1, 0, 0], size: [128, 128],
      unit: 0.1, background: [0, 0, 0, 0], unlit: true,
    });
    const rgba = new Uint8Array(4);
    gl.readPixels(64, 64, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    return [...rgba];
  }, [...file]);
  expect(pixel[3]).toBe(255);
  expect(pixel[0]).toBeGreaterThan(0);
  expect(pixel[2]).toBeGreaterThan(pixel[0]);
});

//////////////////////////////////////////////////////////////////////////
//Desc:  将显示列表写入普通扇区链，验证单段及跨段的面外观。
//Params: [IN] splitStream 是否在第二张面表中间分段
//Result: 仅包含 Contents/DisplayLists__ZLB 的 OLE 零件
function compoundPart(splitStream = true) {
  const data = inflateRawSync(displayPart(Buffer.alloc(0), false, false, true).subarray(8 + 26 + 'Contents/DisplayLists'.length));
  const split = data.indexOf(Buffer.from([5, 128, 1, 0, 0, 0])) + 32;
  const stream = [Buffer.from('231dd571da8148a2a85898b21b89ef99', 'hex')];
  for (const part of splitStream ? [data.subarray(0, split), data.subarray(split)] : [data]) {
    const compressed = zlib(part);
    stream.push(words(part.length, compressed.length), compressed);
  }
  return compoundDisplay('DisplayLists__ZLB', Buffer.concat(stream));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用普通扇区链封装不同版本的 OLE 显示列表。
//Params: [IN] streamName 显示列表目录项名称
//        [IN] stream 编码后的显示列表，最多 4096 字节
//Result: 仅包含指定显示列表的复合文档
function compoundDisplay(streamName, stream) {
  expect(stream.length).toBeLessThanOrEqual(4096);
  const file = Buffer.alloc(11 * 512);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(file);
  Buffer.from('3e000300feff09000600', 'hex').copy(file, 24);
  const end = 0xfffffffe;
  const free = 0xffffffff;
  words(1, 1, 0, 4096, end, 0, end, 0, 0).copy(file, 44);
  file.fill(255, 80, 1024);
  words(0xfffffffd, end, 3, 4, 5, 6, 7, 8, 9, end).copy(file, 512);
  for (const [index, name, type, child, start, size] of [
    [0, 'Root Entry', 5, 1, end, 0],
    [1, 'Contents', 1, 2, 0, 0],
    [2, streamName, 2, free, 2, 4096],
  ]) {
    const at = 1024 + index * 128;
    Buffer.from(name, 'utf16le').copy(file, at);
    file.writeUInt16LE(2 * (name.length + 1), at + 64);
    file[at + 66] = type;
    file[at + 67] = 1;
    words(free, free, child).copy(file, at + 68);
    words(start, size).copy(file, at + 116);
  }
  stream.copy(file, 1536);
  return file;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 DCL 二进制字面量格式生成一个压缩成员，不依赖外部压缩工具。
//Params: [IN] data 未压缩的记录
//Result: 包含字典声明和结束标记的 DCL 成员
function dclMember(data) {
  const stream = Buffer.alloc(4 + Math.ceil(data.length * 9 / 8));
  stream[1] = 6;
  // 每个字节前的一位 0 表示字面量。结束拷贝码由 1、七个 0 和八个 1 组成。
  for (let i = 0; i < data.length; i++) {
    const bit = 16 + i * 9 + 1;
    const byte = bit >> 3;
    stream.writeUInt16LE(stream.readUInt16LE(byte) | (data[i] << (bit % 8)), byte);
  }
  const end = 16 + data.length * 9;
  for (const offset of [0, 8, 9, 10, 11, 12, 13, 14, 15]) {
    stream[(end + offset) >> 3] |= 1 << ((end + offset) % 8);
  }
  return stream;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  封装旧版显示流。
//Params: [IN] data 未压缩的显示列表
//Result: 包含 DisplayLists__Zip 的 OLE 零件
function legacyDisplay(data) {
  return compoundDisplay('DisplayLists__Zip', dclMember(data));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用已有零件的建模分区生成旧版双成员分区和没有代码页字段的 ASCII 属性表。
//Result: 包含显示网格、建模分区和文件名属性的 OLE 文件，并返回后两者的字节位置供损坏测试使用。
function legacyPartitionPart() {
  const fixture = readFileSync(new URL('../fixtures/revolved-fillet.sldprt', import.meta.url));
  const partition = fixture.subarray(8 + 26 + fixture.readUInt32LE(30) + fixture.readUInt32LE(22));
  const frames = inflateRawSync(partition.subarray(26 + partition.readUInt32LE(22)));
  const members = [];
  for (let at = 0; at < frames.length;) {
    const end = at + 4 + frames.readUInt32LE(at);
    const member = dclMember(inflateSync(frames.subarray(at + 28, end)));
    members.push(words(member.length), member);
    at = end;
  }
  const body = Buffer.concat(members);
  const info = Buffer.concat([
    words(0xfffe, 0x20105), Buffer.from('02d5cdd59c2e1b10939708002b2cf9ae', 'hex'), words(1),
    Buffer.from('05d5cdd59c2e1b10939708002b2cf9ae', 'hex'), words(48),
    words(72, 2, 2, 24, 0, 36), words(30, 2, 65), words(2, 0, 1), Buffer.alloc(1),
    words(2, 13), Buffer.from('SW-File Name\0'), Buffer.alloc(2),
  ]);
  // 原有目录扩展一个扇区。第 11 号扇区放 MiniFAT，12、13 号扇区容纳两个短流。
  const file = Buffer.concat([compoundPart(false), Buffer.alloc(4 * 512)]);
  const end = 0xfffffffe, free = 0xffffffff;
  words(11, 1).copy(file, 60);
  words(10).copy(file, 512 + 4);
  words(end, end, 13, end).copy(file, 512 + 40);
  words(12, 1024).copy(file, 1024 + 116);
  file.fill(255, 12 * 512, 13 * 512);
  const start = 13 * 512;
  const prop = Math.ceil(body.length / 64);
  expect(prop + 2).toBeLessThanOrEqual(16);
  for (const [node, parent, name, first, data] of [
    [1024 + 3 * 128, 2, 'Config-0-Partition', 0, body],
    [11 * 512, 1, 'ISolidWorksInformation', prop, info],
  ]) {
    file.writeUInt32LE(parent === 2 ? 3 : 4, 1024 + parent * 128 + 72);
    Buffer.from(name, 'utf16le').copy(file, node);
    file.writeUInt16LE(2 * (name.length + 1), node + 64);
    file[node + 66] = 2;
    words(free, free, free).copy(file, node + 68);
    words(first, data.length).copy(file, node + 116);
    const limit = first + Math.ceil(data.length / 64);
    for (let i = first; i < limit; i++) file.writeUInt32LE(i + 1 < limit ? i + 1 : end, 12 * 512 + i * 4);
    data.copy(file, start + first * 64);
  }
  return {file, delta: start + 4 + members[1].length, name: start + prop * 64 + 80};
}

test('SLDPRT 旧版双段分区和无代码页英文属性可读取，损坏记录仍告警', async ({page}) => {
  const {file, delta, name} = legacyPartitionPart();
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  for (const corrupt of [null, delta, name]) {
    const bytes = Buffer.from(file);
    if (corrupt !== null) bytes[corrupt] = 0xff;
    const view = await page.evaluate(async data => {
      const part = new File([new Uint8Array(data)], 'part.sldprt');
      await window.modelViewer.openFile(part, part.name);
      return window.modelViewerTest.getModelSummary();
    }, [...bytes]);
    expect(view.triangleCount).toBe(3);
    expect(view.warning).toBe(corrupt === null ? '' : '部分数据无法解析，请核对原图。');
  }
});

test('SLDPRT 旧版 DCL 显示流保留三张面及独立透明度', async ({page}) => {
  const part = displayPart(Buffer.alloc(0), false, false, true);
  const data = inflateRawSync(part.subarray(8 + 26 + 'Contents/DisplayLists'.length));
  expect(await readFaces(page, legacyDisplay(data))).toEqual([[192, 0, 0, 255], [192, 0, 0, 255], [48, 80, 128, 102]]);
  // 旧版没有组名前缀，线段后有四字节标志，线型名从第 16 字节开始。
  const lines = Buffer.concat([
    words(1, 3, 1, 5 << 16), words(32, 9, 15, 15, 0, 0, 0, 99),
    words(36, 12, 0x808080, 0), utf16('CHAIN'),
    words(64, 4), Buffer.from(new Float64Array([0, 0, 0, 0, .012, 0]).buffer), words(0),
    words(102, 10), Buffer.from(new Float64Array([.002]).buffer), Buffer.alloc(24), utf16('Century Gothic'), Buffer.alloc(16),
    words(126, 18), Buffer.from(new Float64Array([0, .012, 0]).buffer), Buffer.alloc(12), utf16('Plane1'),
    Buffer.from([1, 0]), words(6), Buffer.from(new Float32Array(6).fill(.002).buffer),
    words(1, 1), Buffer.from([3, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
  ]);
  const result = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'legacy.sldprt');
    await window.modelViewer.openFile(input, input.name);
    return [window.modelViewerTest.getModelSummary().lineCount, window.modelViewerTest.getAnnotationGeometry().chainLengths.length];
  }, [...legacyDisplay(Buffer.concat([lines, data]))]);
  expect(result).toEqual([1, 1]);
});

test('SLDASM 旧版 DCL 显示流恢复内嵌组件与三角面', async ({page}) => {
  const data = Buffer.concat([
    // 同一装配体在非爆炸视图下第二个组标志为零，参考线仍然可见。
    words(1, 3, 0, 2 << 16), words(32, 9, 15, 15, 0, 0, 0, 99),
    words(64, 4), Buffer.from(new Float64Array([0, 0, 0, 0, .012, 0]).buffer), words(0),
    words(1, 1), Buffer.from([6, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
    Buffer.from([255, 255, 1, 0, 23, 0]), Buffer.from('uoTempAssemblySHDData_c'),
    asmRecordHeader('cover-1@root', 'cover.SLDPRT'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    triFaceTable(), Buffer.alloc(196),
  ]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const summary = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'legacy.sldasm');
    await window.modelViewer.openFile(input, input.name);
    return window.modelViewerTest.getModelSummary();
  }, [...legacyDisplay(data)]);
  expect(summary.lineCount).toBe(1);
  expect(summary.meshInstanceCount).toBe(2);
  expect(summary.triangleCount).toBe(1);
});

test('SLDPRT 零标志显示组保留原点轴线和实心箭头', async ({page}) => {
  const part = displayPart(Buffer.alloc(0));
  const group = Buffer.concat([
    words(0xfffeff, 0, 3, 1, 3 << 16), words(60, 9, 15, 15), Buffer.alloc(26),
    words(80, 4), Buffer.from(new Float64Array([0, 0, 0, 0, .012, 0]).buffer), Buffer.alloc(1),
    words(120, 6, 1, 3), Buffer.from(new Float64Array([0, .012, 0, -.002, .008, 0, .002, .008, 0]).buffer),
    words(1, 1), Buffer.from([5, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
  ]);
  const data = Buffer.concat([group,
    inflateRawSync(part.subarray(8 + 26 + 'Contents/DisplayLists'.length)),
  ]);
  const raw = Buffer.concat([part.subarray(0, 8), block('Contents/DisplayLists', data)]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const result = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'origin.sldprt');
    await window.modelViewer.openFile(input, input.name);
    return [window.modelViewerTest.getModelSummary().lineCount, window.modelViewerTest.getAnnotationGeometry().arrows];
  }, [...raw]);
  expect(result).toEqual([1, 1]);

  // 同一个建模分区可以只显示原点。实体计数为零与没有显示缓存的情形不同。
  const solid = readFileSync(new URL('../fixtures/smd-button.sldprt', import.meta.url));
  for (const count of [1, 0]) {
    const info = Buffer.concat([
      group, Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
      words(0x3f800000, 0x3f800000), utf16(''), utf16(''), utf16(''), Buffer.from([count, 0]),
      words(1, 0xffffffff), Buffer.from([1, 128]), visualRecord([192, 192, 192]),
    ]);
    const file = Buffer.concat([solid, block('Contents/DisplayLists', info)]);
    const view = await page.evaluate(async bytes => {
      const input = new File([new Uint8Array(bytes)], 'origin.sldprt');
      await window.modelViewer.openFile(input, input.name);
      return [window.modelViewerTest.getModelSummary().triangleCount > 0, window.modelViewerTest.getAnnotationGeometry().arrows];
    }, [...file]);
    expect(view).toEqual([count !== 0, 1]);
  }
});

test('正交回放保留位于取景中心前后的零件', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const pixels = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'depth.sldprt');
    await window.modelViewer.openFile(input, input.name);
    const gl = document.getElementById('viewer').getContext('webgl2');
    return [0, -5000, 5000].map(z => {
      window.modelViewerTest.setOrthographicView({
        center: [250, 250, z], up: [0, 1, 0], right: [1, 0, 0], size: [128, 128],
        unit: 1, background: [0, 0, 0, 0], unlit: true,
      });
      const rgba = new Uint8Array(4);
      gl.readPixels(64, 64, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      return [...rgba];
    });
  }, [...displayPart(Buffer.alloc(0))]);
  expect(pixels[0][3]).toBeGreaterThan(0);
  expect(pixels.slice(1)).toEqual([pixels[0], pixels[0]]);
});

test('SLDPRT 旧版 OLE 目录连续红节点仍能读取，目录环和乱序仍拒绝', async ({page}) => {
  const file = Buffer.concat([compoundPart(), Buffer.alloc(512)]);
  // 追加第二个目录扇区，在 DisplayLists__ZLB 左侧挂入两个连续的红色兄弟树节点。
  file.writeUInt32LE(10, 512 + 4);
  file.writeUInt32LE(0xfffffffe, 512 + 40);
  file.writeUInt32LE(3, 1024 + 2 * 128 + 68);
  for (const [at, name, left] of [[1408, 'BB', 4], [5632, 'A', 0xffffffff]]) {
    Buffer.from(name, 'utf16le').copy(file, at);
    file.writeUInt16LE(2 * (name.length + 1), at + 64);
    file[at + 66] = 1;
    words(left, 0xffffffff, 0xffffffff).copy(file, at + 68);
  }
  expect(await readFaces(page, file)).toEqual([[192, 0, 0, 255], [192, 0, 0, 255], [48, 80, 128, 102]]);
  file.writeUInt32LE(3, 5632 + 68);
  expect(await readFaces(page, file)).toBeNull();
  file.writeUInt32LE(0xffffffff, 5632 + 68);
  Buffer.from('CCC', 'utf16le').copy(file, 5632);
  file.writeUInt16LE(8, 5632 + 64);
  expect(await readFaces(page, file)).toBeNull();
});

test('SLDPRT 旧版单实体面没有独立外观表时继承文档色', async ({page}) => {
  const dl = inflateRawSync(displayPart(Buffer.alloc(0)).subarray(8 + 26 + 'Contents/DisplayLists'.length));
  const face = dl.indexOf('uoTempFaceTessData_c') + 20;
  const header = dl.subarray(0, face);
  header.writeUInt16LE(1, face - 28);
  // 旧版显示列表在轮廓通道和空 UV 表后直接结束，未写入 uoBodyPropInfo_c。
  const data = Buffer.concat([header, triFaceTable(),
    Buffer.alloc(104), words(4, 8, 1, 1, 0), Buffer.alloc(36),
    words(8, 100, 2, 0, 1, 12, 100, 2, 0, 12, 100, 2, 0, 0, 0)]);
  const file = Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', data)]);
  expect(await readFaces(page, file)).toEqual([[48, 80, 128, 102]]);
  // 非空 UV 通道后也能定义面色，下一张面引用同一外观时应与首面一致。
  header.writeUInt16LE(2, face - 28);
  const mapped = Buffer.concat([triFaceTable(), Buffer.alloc(136), words(1, 8, 100, 2, 3),
    Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1]).buffer), words(1, 12, 100, 2, 0, 12, 100, 2, 0, 0)]);
  const colored = Buffer.concat([header, mapped, Buffer.from([1, 128]), visualRecord([0, 0, 192]),
    Buffer.from([5, 128]), mapped, Buffer.from([7, 0])]);
  const battery = Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', colored)]);
  expect(await readFaces(page, battery)).toEqual([[0, 0, 192, 255], [0, 0, 192, 255]]);
});

test('SLDPRT 旧版 OLE 零件跨 ZLB 分段的面和后续面均保留', async ({page}) => {
  expect(await readFaces(page, compoundPart())).toEqual([[192, 0, 0, 255], [192, 0, 0, 255], [48, 80, 128, 102]]);
});

// 仅保留连接器端头和倒圆角所在的单个导入体及空配置分区。
for (const name of ['pin-tip', 'ball-tip', 'revolved-fillet']) {
  test('SLDPRT 圆弧旋转面在正确一侧封口 ' + name, async ({page}) => {
    const file = readFileSync(new URL('../fixtures/' + name + '.sldprt', import.meta.url));
    const vertices = await readFaces(page, file, 'vertices');
    if (name === 'pin-tip') {
      expect(Math.min(...vertices.map(p => p[2]))).toBeCloseTo(-1.25, 3);
    } else if (name === 'ball-tip') {
      expect(Math.max(...vertices.map(p => p[1]))).toBeCloseTo(1.25, 3);
    } else {
      const fillet = vertices.filter(([x, y, z]) => z > 0.751 && z < 0.799 && x < 1 && y < 1);
      expect(fillet.length).toBeGreaterThan(0);
      expect(Math.max(...vertices.map(p => p[2]))).toBeCloseTo(0.8, 3);
      for (const [x, y, z] of fillet) {
        expect(Math.hypot(Math.hypot(x - 0.6, y - 0.6) - 0.15, z - 0.8)).toBeCloseTo(0.05, 3);
      }
    }
    await expect(page.locator('#part_warning')).not.toContainText('无法显示');
  });
}

// 两个夹具仅保留 rib3 和 SMDButton 中触发缺面的几何分区。
for (const [name, minimum] of [['rib-round', 11012], ['smd-button', 559]]) {
  test('SLDPRT 无显示列表时恢复完整曲面边界 ' + name, async ({page}) => {
    const file = readFileSync(new URL('../fixtures/' + name + '.sldprt', import.meta.url));
    const faces = await readFaces(page, file);
    expect(faces.length).toBeGreaterThanOrEqual(minimum);
    await expect(page.locator('#part_warning')).not.toContainText('无法显示');
  });
}

test('SLDPRT 单段 OLE 显示列表中复用的面色不继承相邻透明外观', async ({page}) => {
  expect(await readFaces(page, compoundPart(false))).toEqual([[192, 0, 0, 255], [192, 0, 0, 255], [48, 80, 128, 102]]);
});

// 在发布版 WASM 上校验整件，弯头螺纹不得越过端面，风扇叶尖与轮毂不得开缝。
for (const [name, lower, upper] of [
  ['thread-runout', [-9.1, -6.7, -9.1], [9.1, 2, 9.1]],
  ['fan-rotor', [-59.75, -59.75, -19], [59.75, 59.75, 19]],
]) {
  test('SLDPRT 整件网格闭合且不超出端面 ' + name, async ({page}) => {
    const file = readFileSync(new URL('../fixtures/' + name + '.sldprt', import.meta.url));
    const mesh = await readFaces(page, file, 'geometry');
    expect(mesh.edges).toBeGreaterThan(0);
    expect(mesh.unpaired).toBe(0);
    for (let axis = 0; axis < 3; axis++) {
      expect(mesh.min[axis]).toBeCloseTo(lower[axis], 4);
      expect(mesh.max[axis]).toBeCloseTo(upper[axis], 4);
    }
    await expect(page.locator('#part_warning')).toHaveText('');
  });
}

//////////////////////////////////////////////////////////////////////////
//Desc:  构造同配置的两个实例，一个嵌套在子装配中，另一个旋转平移并复用首件。
//Params: [IN] storage 网格来自内联表、独立缓存、外部零件或仅由装配树引用的零件
//        [IN] exploded 是否模拟另存前的展开显示记录与压缩装配树并存
//Result: 含共享原型及绝对位姿的装配文件
function assemblyFile(storage, exploded = false) {
  const text = value => Buffer.concat([words(0xfffeff + value.length * 0x1000000), Buffer.from(value, 'utf16le')]);
  const paths = ['sub-1@root/pin-1@sub', 'pin-2@root'];
  if (storage === 'inline') paths.push('pin-3@root');
  if (exploded) paths[1] = 'pin-2@original';
  const entries = paths.map((name, i) => Buffer.concat([
    text(name), Buffer.from([i ? 1 : 0]),
    Buffer.from(new Float64Array(i ? [0, 1, 0, -1, 0, 0, 0, 0, 1, 2, 0, 0, 1] : [0, 0, 0.01, 1]).buffer),
    exploded && i ? Buffer.concat([Buffer.alloc(73), Buffer.from(new Float64Array([1]).buffer), Buffer.alloc(2)])
      : Buffer.alloc(83),
    text('Default'), Buffer.alloc(12), text('pin'), text(storage === 'inline' && !i ? 'D:\\old\\pin.SLDPRT' : 'C:\\cad\\pin.SLDPRT'),
    // 有实体范围的隐藏实例和活动实例只在显示标志上不同。
    exploded && i ? words(0, 0, 6, 0, 0, i === 2 ? 0 : 1, 0, 1, 0) : Buffer.alloc(0),
  ]));
  const data = inflateRawSync(displayPart(Buffer.alloc(0)).subarray(8 + 26 + 'Contents/DisplayLists'.length));
  const chunks = [];
  if (storage === 'inline' || storage === 'tree') {
    // 另存后子装配的显示记录仍使用旧路径，装配树中两个实例指向同一个配置。
    const tree = `<?xml version="1.0" encoding="UTF-8"?>
    <swSolidWorks swVersion="17000" xmlns="http://www.solidworks.com/sw2003/schema">
      <swHeader>
        <swFile id="3" swDocType="ASSEMBLY" swPath="root.SLDASM"/>
        <swFile id="6" swDocType="ASSEMBLY" swPath="sub.SLDASM"/>
        <swFile id="9" swDocType="PART" swPath="pin.SLDPRT"/>
      </swHeader>
      <swModelList>
        <swModel id="8" swName="pin" swConfigurationName="Default" swFileRef="9"/>
        <swModel id="5" swName="sub" swConfigurationName="Default" swFileRef="6">
          <swReference id="14" swName="pin" swReferenceNumber="1" swModelRef="8" swTransform="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0.01 1"/>
        </swModel>
        <swModel id="2" swName="root" swConfigurationName="Default" swFileRef="3">
          <swReference id="4" swName="sub" swReferenceNumber="1" swModelRef="5" swTransform="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>
          <swReference id="7" swName="pin" swReferenceNumber="2" ${exploded ? 'swHidden="YES" swSuppressed="YES"' : ''} swModelRef="8" swTransform="0 1 0 0 -1 0 0 0 0 0 1 0 2 0 0 1"/>
          <swReference id="10" swName="pin" swReferenceNumber="3" swModelRef="8" swHidden="YES" swTransform="0 1 0 0 -1 0 0 0 0 0 1 0 2 0 0 1"/>
        </swModel>
      </swModelList>
      <swConfigurationList>
        <swConfiguration id="1" swName="Default" swMostRecentConfiguration="YES" swModelRef="2"/>
      </swConfigurationList>
    </swSolidWorks>`;
    chunks.push(block('swXmlContents/COMPINSTANCETREE', Buffer.from(tree)));
    // 部分装配仅保存组件树，两个可见放置应从同一伴随零件恢复。
    if (storage === 'tree') return Buffer.concat([words(1, 0x4000000), ...chunks]);
    // 显示记录夹有空表和只有三个通道的辅助数据，都不占用三角面序号。
    const next = data.indexOf(Buffer.from([5, 128]), data.indexOf('uoTempFaceTessData_c') + 20);
    const empty = words(4, 8, 2, 0, 12, 100, 2, 0, 12, 100, 2, 0, 4, 8, 2, 0, 4, 8, 2, 0, 1, 8, 2, 0);
    entries.splice(1, 0, data.subarray(0, next), empty, words(4, 8, 2, 1, 3, 12, 100, 2, 0, 12, 100, 2, 0), data.subarray(next));
  } else if (storage === 'separate') {
    entries.splice(1, 0, Buffer.concat([
      words(1, 0xffffffff), Buffer.from([52, 128]), words(0xb78c6b, 0, 0, 0xfffeff, 0xfffeff), Buffer.alloc(48),
    ]));
    const id = words(12, 34);
    const directory = Buffer.concat([
      words(2, 1, 2, 1), text(paths[0]), Buffer.alloc(20), id, text('000-000-001'), words(0, 0),
      words(2), text(paths[1]), Buffer.alloc(12), id, words(56, 78), text(''), words(0, 0),
    ]);
    chunks.push(block('FaceTessellations/Directory', directory),
      block('FaceTessellations/000-000-001', Buffer.concat([
        words(0), id, words(3), data.subarray(data.indexOf('uoTempFaceTessData_c') + 20),
      ])));
  }
  return Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', Buffer.concat(entries)), ...chunks]);
}

function light(type, ambient, diffuse, color, direction, disabled = 0) {
  const doubles = (...values) => Buffer.from(new Float64Array(values).buffer);
  return Buffer.concat([
    Buffer.from([255, 255, 1, 0, type.length, 0]), Buffer.from(type),
    doubles(ambient, diffuse, 0), words(color, disabled, 1, 0, 1), utf16('Saved'), utf16('Light'),
    words(0, 0, 0), doubles(1), words(1), doubles(16), words(0, 12),
    direction ? Buffer.concat([doubles(...direction), Buffer.alloc(8)]) : Buffer.alloc(0),
  ]);
}

// 读取实际进入场景的灯光，同时验证切换文档时不残留前一份文件的照明。
async function checkSavedLights(page, extension, original) {
  const start = 8 + 26 + 'Contents/DisplayLists'.length;
  const end = start + original.readUInt32LE(8 + 14);
  const table = Buffer.concat([words(1, 1), Buffer.from([2, 0]),
    light('moAmbientLight_c', .25, 0, 0x0000ff),
    light('moDirectionLight_c', .125, .5, 0x00ff00, [0, 2, 0])]);
  const disabled = Buffer.concat([words(1, 1), Buffer.from([1, 0]),
    light('moAmbientLight_c', 1, 0, 0xffffff, null, 1)]);
  const display = inflateRawSync(original.subarray(start, end));
  const withTable = data => Buffer.concat([original.subarray(0, 8),
    block('Contents/DisplayLists', Buffer.concat([data,
      Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]), display])), original.subarray(end)]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  const result = await page.evaluate(async ({files, extension}) => {
    const snapshots = [];
    const proto = window.OV.Engine.Viewer.prototype, render = proto.Render;
    let viewer;
    proto.Render = function () { viewer = this; render.call(this); };
    try {
      for (const bytes of files) {
        await window.modelViewer.openFile(new File([new Uint8Array(bytes)], `same.${extension}`));
        const lights = [];
        viewer.scene.traverseVisible(o => {
          if (o.isLight) lights.push([o.type, ...o.color.toArray().map(v => v * o.intensity / Math.PI)]);
        });
        snapshots.push(lights);
      }
    } finally { proto.Render = render; }
    return snapshots;
  }, {extension, files: [original, withTable(table), withTable(table.subarray(0, table.length - 16)), withTable(disabled), original].map(b => [...b])});
  expect(result[1]).toEqual([['AmbientLight', .25, 0, 0], ['DirectionalLight', 0, .5, 0], ['HemisphereLight', 0, .125, 0]]);
  expect(result[0]).not.toEqual(result[1]);
  expect(result[2]).toEqual(result[0]);
  expect(result[3]).toEqual([['AmbientLight', 0, 0, 0]]);
  expect(result[4]).toEqual(result[0]);
}

test('SLDASM 使用保存的环境光和方向光，切换无灯光装配时恢复查看器照明', async ({page}) => {
  await checkSavedLights(page, 'sldasm', assemblyFile('inline'));
});

test('SLDPRT 同色相邻面按各自光泽度显示方向光高光，关闭照明保留本色', async ({page}) => {
  const face = (x, gloss, diffuse = 1) => {
    const material = visualRecord([20, 20, 20]);
    // 材质名称之后依次为环境、漫反射、镜面反射、光泽、透明和自发光系数。
    material.writeDoubleLE(diffuse, material.length - 44);
    material.writeDoubleLE(.8, material.length - 36);
    material.writeDoubleLE(gloss, material.length - 28);
    return Buffer.concat([triFaceTable([x, 0, 0, x + .01, 0, 0, x, .01, 0]),
      Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([1, 128]), material]);
  };
  const data = Buffer.concat([
    words(1, 1), Buffer.from([1, 0]), light('moDirectionLight_c', 0, .9, 0xffffff, [.6, 0, .8]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([3, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    face(0, .1), Buffer.from([5, 128]), face(.01, .4), Buffer.from([5, 128]), face(.02, .4, .7),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]), words(1, 6),
  ]);
  const file = Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', data)]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const pixels = await page.evaluate(async bytes => {
    await window.modelViewer.openFile(new File([new Uint8Array(bytes)], 'finish.sldprt'));
    const gl = document.getElementById('viewer').getContext('webgl2');
    return [false, true].map(unlit => {
      window.modelViewerTest.setOrthographicView({
        center: [12, 2, 0], up: [0, 1, 0], right: [1, 0, 0], size: [128, 128],
        unit: .2, background: [0, 0, 0, 0], unlit,
      });
      return [14, 64, 114].map(x => {
        const rgba = new Uint8Array(4);
        gl.readPixels(x, 64, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        return [...rgba];
      });
    });
  }, [...file]);
  expect(pixels[1]).toEqual([[20, 20, 20, 255], [20, 20, 20, 255], [20, 20, 20, 255]]);
  expect(pixels[0][0][0]).toBeGreaterThan(85);
  expect(pixels[0][0][0]).toBeLessThan(110);
  expect(pixels[0][1][0]).toBeGreaterThan(20);
  expect(pixels[0][1][0]).toBeLessThan(35);
  // 后两面仅漫反射系数相差 0.3，镜面项不应跟着缩放。
  const falloff = pixels[0][1][0] - pixels[0][2][0];
  expect(falloff).toBeGreaterThanOrEqual(4);
  expect(falloff).toBeLessThanOrEqual(5);
});

test('SLDPRT 独立零件使用保存的有色光源，残缺灯表恢复默认照明', async ({page}) => {
  await checkSavedLights(page, 'sldprt', displayPart(Buffer.alloc(0)));
});

test('SLDPRT 扩展面表按重复的三顶点带恢复独立三角形并校验数量', async ({page}) => {
  const part = count => Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    // 形式 3 的表头给出总带数，第一通道只保存一次带长 3。
    words(count, count, 3, 0, 0, 0x120894, 0, 0, 0, 0, 4, 8, 2, 1, 3, 12, 100, 2, 6),
    Buffer.from(new Float32Array([0, 0, 0, 0.001, 0, 0, 0, 0.001, 0, 0.002, 0, 0, 0.003, 0, 0, 0.002, 0.001, 0]).buffer),
    words(12, 100, 2, 6), Buffer.from(new Float32Array(Array(6).fill([0, 0, 1]).flat()).buffer),
    words(4, 8, 2, 0, 4, 8, 2, 0, 1, 8, 2, 0), Buffer.alloc(196),
  ]))]);
  const geometry = await readFaces(page, part(2), 'geometry');
  expect(geometry).toMatchObject({edges: 6, unpaired: 6, min: [0, 0, 0]});
  expect(geometry.max[0]).toBeCloseTo(3);
  expect(geometry.max[1]).toBeCloseTo(1);
  expect(await readFaces(page, part(3), 'geometry')).toBeNull();
});

test('SLDPRT 空显示列表区分无几何与文件损坏', async ({page}) => {
  const data = Buffer.concat([words(0xfffeff, 1, 3, 1, 0), words(1, 1),
    Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c')]);
  await page.goto('/3d/website/index.html');
  for (const corrupt of [false, true]) {
    const bytes = Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', data, Buffer.alloc(0), corrupt)]);
    await expect(page.evaluate(async content => {
      const file = new File([new Uint8Array(content)], 'empty.sldprt');
      await window.modelViewer.openFile(file, file.name);
    }, [...bytes])).rejects.toThrow(corrupt ? '无法解析该零件' : '没有可显示的三维零件或草图');
  }
});

for (const ext of ['sldprt', 'sldasm']) {
  test(ext.toUpperCase() + ' 可见草图与已有三角面共存且只绘制一次', async ({page}) => {
    const file = ext === 'sldprt' ? displayPart(Buffer.alloc(0)) : assemblyFile('separate');
    const start = 8 + 26 + 'Contents/DisplayLists'.length;
    const end = start + file.readUInt32LE(8 + 14);
    // 在 YZ 平面上画直径 4 毫米的整圆，并添加一条超出实体边界的直线。
    const curves = Buffer.concat([
      // 旧版分组只占 38 字节。两种文档标志下都可能保存当前可见的线段。
      // 保存视图的横轴为 Z、纵轴为 Y，视图比例 1:2 时，12 毫米的面名从 Z=50 向外延伸 24 毫米。
      Buffer.from(new Float64Array([0, 0, -1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1]).buffer), Buffer.alloc(26),
      Buffer.from(new Float64Array([0.5]).buffer), Buffer.alloc(1),
      words(0xfffeff, 1, 3, ext === 'sldprt' ? 0 : 1, 29 << 16),
      words(56, 9, 15, 15), Buffer.alloc(22),
      words(126, 10), Buffer.from(new Float64Array([-1]).buffer), words(12), Buffer.alloc(20), utf16('Century Gothic'),
      Buffer.from(new Float64Array([1, 0]).buffer),
      // 旧版标签在字宽数组后直接结束，后续尺寸引用有四个 UTF-16 字段。
      words(174, 18), Buffer.from(new Float64Array([0, 0, .05]).buffer), Buffer.alloc(16),
      utf16('Plane1'), Buffer.from([1, 0]), words(6), Buffer.from(new Float32Array(6).fill(.002).buffer),
      words(66, 29, 200, 1, 1), Buffer.alloc(16), words(2, 0), utf16(''), utf16('; <1>'), utf16(''), utf16('objID1'),
      words(24, 27),
      // 带旋转矩阵的尺寸文字与普通平面标签的字符串起点不同。
      words(156, 18), Buffer.alloc(28), Buffer.from([1]), Buffer.alloc(117), utf16('1'),
      Buffer.from([1, 0]), words(1), Buffer.alloc(16),
      words(104, 28), Buffer.alloc(76),
      // 隐藏尺寸的延长线不应计入外框，结束标记后的可见草图仍要保留。
      words(80, 4), Buffer.from(new Float64Array([0, 0, 0, 0, 0, -1]).buffer), Buffer.alloc(1),
      words(56, 30), Buffer.alloc(28),
      // XY 平面上的可见尺寸，侧视时只应隐藏该尺寸，不影响下面的草图。
      words(66, 29, 200, 1, 1), Buffer.alloc(16), words(1, 0), utf16(''), utf16('; <1>'), utf16(''), utf16('objID1'),
      // 尺寸文字使用自身的轴，逆时针转 90° 后字高沿负 X 方向展开。
      words(156, 18), Buffer.from(new Float64Array([-.03, 0, 0]).buffer), words(1), Buffer.from([1]),
      Buffer.from(new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]).buffer),
      Buffer.alloc(1), Buffer.from(new Float64Array([Math.PI / 2]).buffer), words(0),
      utf16('5'), Buffer.from([1, 0]), words(1), Buffer.from(new Float32Array([.003]).buffer), Buffer.alloc(12),
      // 反向观察时应绕尺寸锚点翻转文字，不能沿字框中心原地镜像。
      words(104, 28), Buffer.from(new Float64Array([-.03, .01, 0, 0, 0, 1, -1, 0, 0]).buffer), words(1),
      words(80, 4), Buffer.from(new Float64Array([0, 0, 0, 0, .001, 0]).buffer), Buffer.alloc(1),
      // 带填充标志的三个点组成实心箭头，不能当成两条普通线段。
      words(120, 6, 1, 3), Buffer.from(new Float64Array([0, .001, 0, -.001, 0, 0, .001, 0, 0]).buffer),
      words(56, 30), Buffer.from(new Float64Array([0, 0, 1]).buffer), words(1),
      // 短尺寸头直接接下一条命令。双引用尺寸的两个组件名分别占用 UTF-16 字节。
      ...(ext === 'sldprt' ? [words(40, 29, 201, 1, 1, 0, 0, 0, 0)] : [
        words(54, 29, 200, 1, 2, 0, 1, 11, 0, 0, 3, 1), utf16('part-1@asm'), utf16(''), utf16(''), utf16(''),
        words(0, 1, 12, 0, 0, 3, 1), utf16('part-2@asm'), utf16(''), utf16(''), utf16(''), utf16('objID'),
      ]),
      words(56, 30), Buffer.alloc(28),
      // 尺寸结束后的独立箭头即使沿标注平面观察，也应保留底边投影。
      words(120, 6, 1, 3), Buffer.from(new Float64Array([-.010, .004, 0, -.012, 0, 0, -.008, 0, 0]).buffer),
      // 明细表的横竖线分段存储，底板应覆盖整个表格，不能盖住表格后的独立草图。
      // 旧版表头在表名之后直接进入表格范围，没有格式串。
      ...(ext === 'sldasm' ? [words(94, 23, 1, 1, 1), utf16('Bill of Materials1')] :
        [words(134, 23, 1, 1, 1), utf16('Bill of Materials1'), words(199, 0), utf16(';<1.000000>')]),
      words(28, 25, 42),
      ...[[0, 0, 0, 0, .01, 0], [.02, 0, 0, .02, .01, 0], [0, 0, 0, .02, 0, 0], [0, .01, 0, .02, .01, 0]]
        .flatMap(coords => [words(80, 4), Buffer.from(new Float64Array(coords).buffer), Buffer.alloc(1)]),
      words(28, 26, 42),
      // 整圆保存的重合端点不是中心线长划的起点。
      words(68, 12, 0xff0000, 0), Buffer.from([128, 191]), words(0xffffffff, 0), utf16('CHAIN'),
      words(128, 2),
      Buffer.from(new Float64Array([0, .002, 0, 0, .002, 0, 0, 0, 0, 1, 0, 0]).buffer), words(0),
      words(68, 12, 0x0000ff, 0), Buffer.from([128, 191]), words(0xffffffff, 0), utf16('CHAIN'),
      words(96, 5, 2), Buffer.from(new Float64Array([0, 0, 0, 0, 0, -.02]).buffer), words(0),
      words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
    ]);
    const raw = Buffer.concat([file.subarray(0, 8),
      block('Contents/DisplayLists', Buffer.concat([curves, inflateRawSync(file.subarray(start, end))])),
      file.subarray(end)]);
    await page.goto('/3d/website/index.html');
    const summary = await page.evaluate(async ({ext, bytes}) => {
      const model = new File([new Uint8Array(bytes)], 'test.' + ext);
      await window.modelViewer.openFile(model, model.name);
      return window.modelViewerTest.getModelSummary();
    }, {ext, bytes: [...raw]});
    expect(summary.triangleCount).toBe(ext === 'sldprt' ? 3 : 6);
    expect.soft(summary.lineCount).toBe(7);
    const views = await page.evaluate(() => {
      const probe = window.modelViewerTest;
      return [[1, 0, 0], [0, 0, -1], [-1, 0, 0], [1, 0, 0]].map(right => {
        probe.setOrthographicView({center: [0, 0, 0], up: [0, 1, 0], right, unit: 1, size: [256, 256]});
        return {segments: probe.getVisibleSegmentCount(), ...probe.getAnnotationGeometry()};
      });
    });
    // 从正面看，直径 4 mm 的圆投影往返共 8 mm，沿 Z 轴的直线缩为一点。
    for (const view of [views[0], views[2]]) {
      expect(view.chainLengths).toHaveLength(2);
      expect(view.chainLengths[0]).toBeCloseTo(8);
      expect(view.chainLengths[1]).toBeCloseTo(0);
    }
    expect.soft(views[0].tables).toEqual([{width: 20, height: 10, opacity: 0.5}]);
    expect.soft(views[0].dimensionY).toBeCloseTo(0);
    expect.soft(views[2].dimensionY).toBeCloseTo(20);
    expect.soft(views[3].dimensionY).toBeCloseTo(0);
    const annotations = views[1];
    expect.soft(annotations.arrows).toBe(2);
    const coverage = await page.evaluate(() => {
      const gl = document.getElementById('viewer').getContext('webgl2');
      return [[0, 0, -1], [0, 1, 0]].map(up => {
        window.modelViewerTest.setOrthographicView({
          center: [-10, 0, 0], up, right: [1, 0, 0], size: [128, 128],
          unit: .05, background: [0, 0, 0, 0],
        });
        const pixels = new Uint8Array(64 * 40 * 4);
        gl.readPixels(32, 62, 64, 40, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels.filter((alpha, i) => i % 4 === 3 && alpha > 0).length;
      });
    });
    expect(coverage[0]).toBeGreaterThanOrEqual(64);
    expect(coverage[0]).toBeLessThanOrEqual(128);
    expect(coverage[1]).toBeGreaterThan(1800);
    expect(annotations.chainLengths).toHaveLength(2);
    expect(annotations.chainLengths[0]).toBeCloseTo(4 * Math.PI);
    expect(annotations.chainLengths[1]).toBeCloseTo(20);
    expect(annotations.start).toEqual([0, 0, -2]);
    expect(annotations.next[1]).toBeLessThan(0);
    const segments = views.map(view => view.segments);
    // 整圆离散为 120 段，另有 4 条表格线、1 条普通直线和 1 条随视角显隐的尺寸线。
    expect.soft(segments).toEqual([126, 125, 126, 126]);
    expect(summary.materials.map(m => m.color)).toEqual(expect.arrayContaining([[0, 0, 255], [255, 0, 0]]));
    expect.soft(summary.sceneBox.max[2]).toBeCloseTo(74);
    expect.soft(summary.sceneBox.min[0]).toBeCloseTo(-30 - 24 * 25.4 / 72);
    expect(summary.sceneBox.min[2]).toBeCloseTo(-20);
    expect(summary.sceneBox.min[1]).toBeCloseTo(-2);
  });
}

for (const storage of ['inline', 'separate', 'external', 'tree']) {
  const external = storage === 'external' || storage === 'tree';
  test('SLDASM 复用同配置网格并按绝对位姿放置嵌套实例 ' + storage, async ({page}) => {
    await page.goto('/3d/website/index.html');
    await page.waitForFunction(() => Boolean(window.modelViewer));
    const result = await page.evaluate(async ({bytes, part}) => {
      const importer = new window.PartImporter();
      if (!importer.CanImportExtension('sldasm')) return 'unsupported';
      const loaded = await new Promise(resolve => importer.Import('root.sldasm', 'sldasm', new Uint8Array(bytes).buffer, {
        getDefaultLineMaterialColor: () => new window.OV.Engine.RGBColor(0, 0, 0),
        getDefaultMaterialColor: () => new window.OV.Engine.RGBColor(200, 200, 200),
        getFileBuffer: path => part && path === 'pin.SLDPRT' ? new Uint8Array(part).buffer : null,
        onSuccess: () => resolve(true),
        onError: () => resolve(false),
        onComplete: () => {},
      }));
      if (!loaded) return importer.GetErrorMessage();
      const model = importer.GetModel();
      const vertices = new Set();
      model.EnumerateVertices(({x, y, z}) => vertices.add([x, y, z].map(Math.round).join(',')));
      const color = model.GetMaterial(model.GetMesh(0).GetTriangle(2).mat).color;
      const warning = document.getElementById('part_warning').textContent;
      return [model.MeshCount(), model.TriangleCount(), [...vertices].sort(), [color.r, color.g, color.b], warning];
    }, {bytes: [...assemblyFile(storage)], part: external ? [...displayPart(Buffer.alloc(0))] : null});
    expect(result).toEqual([
      1, 6, ['0,0,10', '0,1000,10', '1000,0,0', '1000,0,10', '2000,0,0', '2000,1000,0'],
      storage === 'separate' ? [107, 140, 183] : [48, 80, 128],
      // 外部样本只有显示列表，保留独立零件解码器对缺失分区的告警。
      external ? '部分数据无法解析，请核对原图。' : '',
    ]);
  });
}

//////////////////////////////////////////////////////////////////////////
//Desc:  长构造线从视口外起划。只改变视口尺寸，检查中心附近的长划、间隔和短划。
test('SLDPRT 长点划线按正交视口短边的像素中心间距保持划点位置', async ({page}) => {
  const file = displayPart(Buffer.alloc(0));
  const start = 8 + 26 + 'Contents/DisplayLists'.length;
  const data = Buffer.concat([
    Buffer.alloc(68), words(0xfffeff, 1, 3, 1, 2 << 16),
    words(60, 9, 15, 15, 0, 6, 0), Buffer.from([128, 191]), words(99, 0, 0),
    words(80, 4), Buffer.from(new Float64Array([-1.024, -.0299375, 0, 1.024, -.0299375, 0]).buffer), Buffer.alloc(1),
    words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
    inflateRawSync(file.subarray(start)),
  ]);
  const raw = Buffer.concat([file.subarray(0, 8), block('Contents/DisplayLists', data)]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const rows = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'axis.sldprt');
    await window.modelViewer.openFile(input, input.name);
    return [[512, 256], [256, 512], [512, 512]].map(([w, h]) => {
      window.modelViewerTest.setOrthographicView({
        center: [0, -30, 0], up: [0, 1, 0], right: [1, 0, 0], size: [w, h],
        unit: .125, background: [0, 0, 0, 0],
      });
      const gl = document.getElementById('viewer').getContext('webgl2');
      const pixel = new Uint8Array(4);
      return [1, 3, 4, 5, 7].map(mm => {
        gl.readPixels(w / 2 + mm * 8, h / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return pixel[3];
      });
    });
  }, [...raw]);
  expect(rows[0]).toEqual([255, 0, 255, 0, 255]);
  expect(rows[1]).toEqual(rows[0]);
  expect(rows[2]).toEqual([0, 0, 0, 255, 255]);
});

test('SLDPRT 正视时保留贴面草图线，遮挡实体后方的线', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const file = displayPart(Buffer.alloc(0), false, false, false, false, 0);
  const start = 8 + 26 + 'Contents/DisplayLists'.length;
  const end = start + file.readUInt32LE(8 + 14);
  // 实体三角面在 z=0。模拟草图与面缓存间的微小舍入差，另放一条相距 1 mm 的隐藏线。
  const data = Buffer.concat([
    Buffer.alloc(68), words(0xfffeff, 1, 3, 1, 7 << 16),
    words(60, 9, 15, 15, 0, 0, 0), Buffer.from([128, 191]), words(99, 0, 0),
    ...[0.001, -1e-7, -0.001].flatMap((z, i) => {
      const y = (230.5 + 20 * i) / 1000;
      return [words(80, 4), Buffer.from(new Float64Array([.22, y, z, .28, y, z]).buffer), Buffer.alloc(1)];
    }),
    // 粗线以三角形绘制，须覆盖同深度的浅灰细线。
    words(80, 4), Buffer.from(new Float64Array([.22, .2905, 0, .28, .2905, 0]).buffer), Buffer.alloc(1),
    words(78, 12, 0, 1), Buffer.from([128, 191]), words(0xffffffff, 0), utf16('CONTINUOUS'),
    words(80, 4), Buffer.from(new Float64Array([.22, .2905, 0, .28, .2905, 0]).buffer), Buffer.alloc(1),
    words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
    inflateRawSync(file.subarray(start, end)),
  ]);
  const raw = Buffer.concat([file.subarray(0, 8), block('Contents/DisplayLists', data), file.subarray(end)]);
  const {pixels, oblique} = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'surface.sldprt');
    await window.modelViewer.openFile(input, input.name);
    window.modelViewerTest.setOrthographicView({
      center: [250, 250, 0], up: [0, 1, 0], right: [1, 0, 0], size: [128, 128], unit: 1,
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const read = y => {
      const pixel = new Uint8Array(4);
      gl.readPixels(64, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return [...pixel];
    };
    const pixels = [44, 64, 84, 100, 104].map(read);
    // 斜视时仍对准后方细线的像素中心。相邻两行都是实体底色。
    window.modelViewerTest.setOrthographicView({
      center: [250, 270.5 - 1.5 * Math.SQRT1_2, -1], up: [0, Math.SQRT1_2, -Math.SQRT1_2],
      right: [1, 0, 0], size: [128, 128], unit: 1.5,
    });
    return {pixels, oblique: [64, 67].map(read)};
  }, [...raw]);
  expect(pixels[0]).toEqual([192, 192, 192, 255]);
  expect(pixels[1]).toEqual(pixels[0]);
  expect(pixels[2]).toEqual(pixels[3]);
  expect(pixels[2]).not.toEqual(pixels[0]);
  expect.soft(pixels[4]).toEqual([0, 0, 0, 255]);
  expect.soft(oblique[0]).toEqual(oblique[1]);
});

//////////////////////////////////////////////////////////////////////////
//Desc:  在实体范围外读取草图像素，检查组默认色、显式覆盖、切组恢复、CENTER 线型及基准面转角的点划线。
//Params: [IN] page 已启用查看器测试接口的浏览器页面
test('SLDPRT 与 SLDASM 按显示组还原浅灰基准线和黑色圆弧组线色', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  for (const ext of ['sldprt', 'sldasm']) {
    const file = ext === 'sldprt' ? displayPart(Buffer.alloc(0)) : assemblyFile('inline');
    const start = 8 + 26 + 'Contents/DisplayLists'.length;
    const end = start + file.readUInt32LE(8 + 14);
    const data = Buffer.concat([
      Buffer.alloc(68), words(0xfffeff, 1, 3, 1, 17 << 16),
      ...[[15, 0], [48, 1], [48, 3], [15, 6]].flatMap(([group, type], i) => {
        // 线段落在像素中心，排除边缘混色。第三条线由蓝色线型覆盖分组颜色。
        const y = (-30 + (i * 20 - 29.5) * .25) / 1000;
        return [
          words(60, 9, group, group, 0, type, 0), Buffer.from([128, 191]), words(99, 0, 0),
          ...(i === 2 ? [words(78, 12, 0xff0000, 1), Buffer.from([128, 191]), words(0xffffffff, 0), utf16('CONTINUOUS')] : []),
          words(80, 4), Buffer.from(new Float64Array([-.01, y, 0, .01, y, 0]).buffer), Buffer.alloc(1),
        ];
      }),
      // 同色三像素线，下一条 CENTER 必须恢复默认线宽。
      words(78, 12, 0xff0000, 2), Buffer.from([128, 191]), words(0xffffffff, 0), utf16('CONTINUOUS'),
      words(80, 4), Buffer.from(new Float64Array([-.01, -.017375, 0, .01, -.017375, 0]).buffer), Buffer.alloc(1),
      // 普通草图显式指定 CENTER，长划和基准轴一致，不能沿用 CHAIN 的短周期。
      words(70, 12, 0, 0), Buffer.from([128, 191]), words(0xffffffff, 0), utf16('CENTER'),
      words(80, 4), Buffer.from(new Float64Array([-.009875, -.024875, 0, .010125, -.024875, 0]).buffer), Buffer.alloc(1),
      // PHANTOM 每一长划后有两段短划。
      words(72, 12, 0, 1), Buffer.from([128, 191]), words(0xffffffff, 0), utf16('PHANTOM'),
      words(80, 4), Buffer.from(new Float64Array([-.009875, -.019875, 0, .010125, -.019875, 0]).buffer), Buffer.alloc(1),
      // 随基准轴分组保存的平面框。第一条边长 12 mm，第二条边不能从头起划。
      words(60, 9, 0xffffffff, 0xffffffff, 0, 2, 0), Buffer.from([128, 191]), words(ext === 'sldprt' ? 33 : 34, 0, 0),
      words(168, 6, 0, 5), Buffer.from(new Float64Array([
        -.009875, -.042875, 0, .002125, -.042875, 0, .002125, -.034875, 0,
        -.009875, -.034875, 0, -.009875, -.042875, 0,
      ]).buffer),
      words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
      inflateRawSync(file.subarray(start, end)),
    ]);
    const raw = Buffer.concat([file.subarray(0, 8), block('Contents/DisplayLists', data), file.subarray(end)]);
    const {colors, axis, center, chain, widths, phantom, centers} = await page.evaluate(async ({bytes, ext}) => {
      const input = new File([new Uint8Array(bytes)], 'groups.' + ext);
      await window.modelViewer.openFile(input, input.name);
      window.modelViewerTest.setOrthographicView({
        center: [0, -30, 0], up: [0, 1, 0], right: [1, 0, 0], size: [128, 128],
        unit: .25, background: [0, 0, 0, 0],
      });
      const gl = document.getElementById('viewer').getContext('webgl2');
      const colors = [34, 54, 74, 94].map(y => {
        const pixel = new Uint8Array(4);
        // 第四条为短点划线，原取色点 x=64 位于间隙，改在第一段长划上核对组色。
        gl.readPixels(y === 94 ? 40 : 64, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return [...pixel];
      });
      // 从起点累计 14.25、16、17.25、18.5、19.5 mm，依次落在长划、间隙、短划、间隙和下一长划。
      const axis = [21, 28, 33, 38, 42].map(y => {
        const pixel = new Uint8Array(4);
        gl.readPixels(72, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return pixel[3];
      });
      const phantom = [44, 52, 57, 62, 67, 72, 78].map(x => {
        const pixel = new Uint8Array(4);
        gl.readPixels(x, 104, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return pixel[3];
      });
      const center = [81, 88, 93, 98, 102].map(x => {
        const pixel = new Uint8Array(4);
        gl.readPixels(x, 84, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return pixel[3];
      });
      // 从起点沿线投影 5.125、7.125、8.125、9.625、10.125 和 11.125 mm。
      // 分别覆盖第一段长划、两侧间隙、短划和下一段长划，保留原取样点的透明度检查。
      const chain = [44, 52, 56, 62, 64, 68].map(x => {
        const pixel = new Uint8Array(4);
        gl.readPixels(x, 94, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return pixel[3];
      });
      // 累计相邻行的覆盖率，验证线宽编号 1 和 2 的蓝线实际占据的像素宽度。
      const widths = [74, 114].map(y => {
        const strip = new Uint8Array(5 * 4);
        gl.readPixels(40, y - 2, 1, 5, gl.RGBA, gl.UNSIGNED_BYTE, strip);
        return (strip[3] + strip[7] + strip[11] + strip[15] + strip[19]) / 255;
      });
      // 将同一条两像素线转成竖线，再沿横向平移。按像素覆盖面积计算笔画中心。
      const centers = [728.445, 428.445, 128.445].map(x => {
        window.modelViewerTest.setOrthographicView({
          center: [0, -27.375 - (x - 384) * .25, 0], right: [0, 1, 0], up: [-1, 0, 0],
          size: [768, 768], unit: .25, background: [0, 0, 0, 0],
        });
        const first = Math.floor(x) - 3;
        const pixels = new Uint8Array(6 * 4);
        gl.readPixels(first, 384, 6, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        const alpha = [...pixels].filter((_, i) => i % 4 === 3);
        return alpha.reduce((sum, a, i) => sum + a * (first + i + .5), 0) / alpha.reduce((a, b) => a + b);
      });
      return {colors, axis, center, chain, widths, phantom, centers};
    }, {bytes: [...raw], ext});
    for (const [i, expected] of [727.5, 728, 728.25].entries()) {
      expect(Math.abs(centers[i] + i * 300 - expected), ext).toBeLessThan(.15);
    }
    expect.soft(widths[0], ext).toBeCloseTo(2, 1);
    expect.soft(widths[1], ext).toBeCloseTo(3, 1);
    expect.soft(chain, ext).toEqual([255, 0, 255, 0, 0, 255]);
    expect.soft(phantom, ext).toEqual([255, 0, 255, 0, 255, 0, 255]);
    expect.soft(center, ext).toEqual([255, 0, 255, 0, 255]);
    expect.soft(axis, ext).toEqual([255, 0, 255, 0, 255]);
    expect.soft(colors, ext).toEqual([[192, 192, 192, 255], [0, 0, 0, 255], [0, 0, 255, 255], [192, 192, 192, 255]]);
  }
});

test('SLDPRT 与 SLDASM 的质心标记按文档坐标显示且保留同组线段', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  for (const ext of ['sldprt', 'sldasm']) {
    const file = ext === 'sldprt' ? displayPart(Buffer.alloc(0)) : assemblyFile('inline');
    const start = 8 + 26 + 'Contents/DisplayLists'.length;
    const end = start + file.readUInt32LE(8 + 14);
    const data = Buffer.concat([
      Buffer.alloc(68), words(0xfffeff, 1, 3, 1, (ext === 'sldprt' ? 4 : 3) << 16),
      ...[0, 2, 4].map((style, i) => Buffer.concat([
        words(80, 33), Buffer.from(new Float64Array([(i - 1) * .024, -.03, 0]).buffer),
        words(style), Buffer.from(new Float64Array([1]).buffer), words(0), Buffer.from(new Float64Array([.1]).buffer),
      ])),
      // 零件追加一条普通草图，装配仅有标记也必须能独立显示。
      ...(ext === 'sldprt' ? [words(80, 4), Buffer.from(new Float64Array([0, 0, 0, 0, .01, 0]).buffer), Buffer.alloc(1)] : []),
      words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
      inflateRawSync(file.subarray(start, end)),
    ]);
    const raw = Buffer.concat([file.subarray(0, 8), block('Contents/DisplayLists', data), file.subarray(end)]);
    const result = await page.evaluate(async ({bytes, ext}) => {
      const input = new File([new Uint8Array(bytes)], 'center.' + ext);
      await window.modelViewer.openFile(input, input.name);
      const gl = document.getElementById('viewer').getContext('webgl2');
      const {triangleCount, lineCount} = window.modelViewerTest.getModelSummary();
      const views = [1, -1].map(sign => {
        window.modelViewerTest.setOrthographicView({
          center: [0, -30, 0], up: [0, 1, 0], right: [sign, 0, 0], size: [256, 128],
          unit: .25, background: [0, 0, 0, 0], unlit: true,
        });
        return [32, 128, 224].map(x => {
          const rgba = new Uint8Array(24 * 24 * 4);
          gl.readPixels(x - 12, 52, 24, 24, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
          let white = 0, yellow = 0, green = 0;
          for (let i = 0; i < rgba.length; i += 4) {
            if (rgba[i + 3] < 128 || rgba[i + 1] < 180) continue;
            if (rgba[i + 2] > 180) white++;
            else if (rgba[i] > 180) yellow++;
            else green++;
          }
          return white > 30 ? 'white' : green > 30 ? 'green' : yellow > 30 ? 'yellow' : 'missing';
        });
      });
      return {triangleCount, lineCount, views};
    }, {bytes: [...raw], ext});
    expect.soft(result).toEqual({
      triangleCount: ext === 'sldprt' ? 3 : 6, lineCount: ext === 'sldprt' ? 1 : 0,
      views: [['white', 'yellow', 'green'], ['green', 'yellow', 'white']],
    });
  }
});

//////////////////////////////////////////////////////////////////////////
//Desc:  生成并打开含一行标注的最小零件。
//Params: [IN] page 查看器页面
//        [IN] font 显示列表字体名
//        [IN] text 包括两端空格的原文
//        [IN] widths 文档逐字宽度，单位为米
//        [IN] dimension 为真时使用物理字高的尺寸，否则使用 12 点基准面名称
//        [IN] flags 字体命令中的样式位，默认常规字形
//        [IN] axis 为真时使用基准轴样式组
//        [IN] lang 加载模型前设置的网页语言
//        [IN] transparency 测试实体的透明度，0 表示完全不透明
//Result: 字框实际高度，单位为毫米
async function openLabel(page, font, text, widths, dimension, flags, axis = false, lang, transparency = 0.6) {
  const file = displayPart(Buffer.alloc(0), false, false, false, false, transparency);
  const start = 8 + 26 + 'Contents/DisplayLists'.length;
  const em = dimension ? .0035 * 4 / 3 : 12 * .0254 / 72;
  const style = dimension ? .0035 : -1;
  const data = Buffer.concat([
    Buffer.from(new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]).buffer),
    Buffer.alloc(26), Buffer.from(new Float64Array([1]).buffer), Buffer.alloc(1),
    words(0xfffeff, 1, 3, 1, 3 << 16),
    ...(axis ? [words(60, 9, 0xffffffff, 0xffffffff, 0, 2, 0), Buffer.from([128, 191]), words(34, 0, 0)]
      : [words(60, 9, 15, 15), Buffer.alloc(26)]),
    words(98 + font.length * 2, 10), Buffer.from(new Float64Array([style]).buffer), words(dimension ? 0 : 12), Buffer.alloc(16), words(flags),
    utf16(font), Buffer.from(new Float64Array([1, 0]).buffer),
    // 尺寸带有自己的坐标系，基准面名称沿保存视图排版。
    words(146 + text.length * 10, 18), Buffer.from(new Float64Array([0, -.03, 0]).buffer),
    ...(dimension ? [words(1), Buffer.from([1]),
      Buffer.from(new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]).buffer), Buffer.alloc(13)] : [Buffer.alloc(16)]),
    utf16(text), Buffer.from([1, 0]), words(text.length), Buffer.from(new Float32Array(widths).buffer),
    words(0), Buffer.from(new Float64Array([1]).buffer),
    words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
    inflateRawSync(file.subarray(start)),
  ]);
  const raw = Buffer.concat([file.subarray(0, 8), block('Contents/DisplayLists', data)]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  if (lang) await page.evaluate(value => { document.documentElement.lang = value; }, lang);
  await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'plane.sldprt');
    await window.modelViewer.openFile(input, input.name);
  }, [...raw]);
  return em * 1000;
}

// 在实体外以 128 像素字高渲染一行标注，读取墨迹边界及像素数。
async function labelBounds(page, font, text, widths, dimension = false, flags = 0) {
  const size = await openLabel(page, font, text, widths, dimension, flags);
  return page.evaluate(height => {
    // 字框原点位于左下角起算的 (32, 64)，一个字框高占 128 像素。
    window.modelViewerTest.setOrthographicView({
      center: [2 * height, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
      size: [576, 256], unit: height / 128, background: [0, 0, 0, 0], unlit: false,
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const rgba = new Uint8Array(576 * 256 * 4);
    gl.readPixels(0, 0, 576, 256, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    let top = 0, right = 0, ink = 0;
    for (let i = 0; i < 576 * 256; i++) {
      if (rgba[i * 4 + 3] < 128) continue;
      ink++;
      if (i % 576 < 176) top = Math.max(top, Math.floor(i / 576));
      right = Math.max(right, i % 576);
    }
    return {top, right, ink};
  }, size);
}

test('SLDPRT 无半透明外壳时标注按显示色混合到背景', async ({page}) => {
  const height = await openLabel(page, 'Century Gothic', 'O', [.004], false, 0, false, undefined, 0);
  const {ink, count, error} = await page.evaluate(height => {
    const [mask, black] = [0, 255].map(alpha => {
      window.modelViewerTest.setOrthographicView({
        center: [height / 2, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
        size: [256, 256], unit: height / 256, background: [0, 0, 0, alpha],
      });
      const gl = document.getElementById('viewer').getContext('webgl2');
      const rgba = new Uint8Array(256 * 256 * 4);
      gl.readPixels(0, 0, 256, 256, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      return [...rgba].filter((_, i) => i % 4 === (alpha ? 0 : 3));
    });
    // 灰色文字覆盖黑底，边缘亮度应和字形遮罩的覆盖率成正比。
    const ink = Math.max(...black);
    const errors = mask.flatMap((a, i) => a > 50 && a < 200 ? [Math.abs(black[i] - ink * a / 255)] : []);
    return {ink, count: errors.length, error: Math.max(...errors)};
  }, height);
  expect(ink).toBe(192);
  expect(count).toBeGreaterThan(100);
  expect(error).toBeLessThanOrEqual(1);
});

test('SLDPRT 无光照回放保留基准面名称的笔画和透明留白', async ({page}) => {
  const height = await openLabel(page, 'Century Gothic', 'O', [.004], false, 0);
  const rows = await page.evaluate(height => [false, true, true, false].map(unlit => {
    window.modelViewerTest.setOrthographicView({
      center: [height / 2, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
      size: [256, 256], unit: height / 256, background: [0, 0, 0, 0], unlit,
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const rgba = new Uint8Array(256 * 4);
    gl.readPixels(0, 128, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    return [...rgba].filter((_, i) => i % 4 === 3 && rgba[i] >= 128).length;
  }), height);
  // 横穿字母 O 的一行像素只能覆盖左右两笔。
  expect(rows[0]).toBeGreaterThan(10);
  expect(rows[0]).toBeLessThan(70);
  expect(rows.slice(1)).toEqual([rows[0], rows[0], rows[0]]);
});

test('SLDPRT 基准轴名称放大后按正交视口短边保持字距和基线', async ({page}) => {
  const height = await openLabel(page, 'Century Gothic', 'AxisSC',
    [533, 346, 144, 279, 359, 585].map(width => width / 720 * 12 * .0254 / 72), false, 0, true);
  const bounds = await page.evaluate(height => {
    // 保持字框高 512 像素，平移相机让最后一个 C 完整落入画面。
    return [[512, 1536], [1536, 512], [1536, 1536], [512, 1536]].map(([w, h]) => {
      window.modelViewerTest.setOrthographicView({
        center: [(1220 + w / 2) * height / 512, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
        size: [w, h], unit: height / 512, background: [0, 0, 0, 0],
      });
      const gl = document.getElementById('viewer').getContext('webgl2');
      const pixels = new Uint8Array(512 * 512 * 4);
      gl.readPixels(0, h / 2 - 256, 512, 512, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let right = 0, bottom = 512;
      for (let i = 0; i < 512 * 512; i++) {
        if (pixels[i * 4 + 3] < 128) continue;
        right = Math.max(right, 1220 + i % 512 + 1);
        bottom = Math.min(bottom, Math.floor(i / 512));
      }
      return {right, bottom};
    });
  }, height);
  expect(bounds[1]).toEqual(bounds[0]);
  expect(bounds[3]).toEqual(bounds[0]);
  expect(Math.abs(bounds[0].right - 1646)).toBeLessThanOrEqual(1);
  expect(Math.abs(bounds[2].right - 1642)).toBeLessThanOrEqual(1);
  for (const {bottom} of bounds) expect(Math.abs(bottom - 101)).toBeLessThanOrEqual(1);
});

test('SLDPRT 基准名称中的小写 s 保持字顶高度和基线下沿', async ({page}) => {
  // 取 AxisSC 中 s 的完整轮廓。重复观察同一位置，检查纹理换档后的字形。
  const height = await openLabel(page, 'Century Gothic', 'AxisSC',
    [533, 346, 144, 279, 359, 585].map(width => width / 720 * 12 * .0254 / 72), false, 0, true);
  const edges = await page.evaluate(height => {
    const gl = document.getElementById('viewer').getContext('webgl2');
    return [1024, 512, 1024].map(size => {
      window.modelViewerTest.setOrthographicView({
        center: [1680 * height / 1024, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
        size: [768, 768], unit: height / size, background: [0, 0, 0, 0],
      });
      const width = size === 1024 ? 400 : 200;
      const pixels = new Uint8Array(width * 768 * 4);
      gl.readPixels(size === 1024 ? 230 : 307, 0, width, 768, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let top = 0, bottom = 768;
      for (let i = 0; i < width * 768; i++) {
        if (pixels[i * 4 + 3] < 128) continue;
        const y = Math.floor(i / width);
        top = Math.max(top, y + 1);
        bottom = Math.min(bottom, y);
      }
      return [top, bottom];
    });
  }, height);
  expect(edges[2]).toEqual(edges[0]);
  for (const [i, top, bottom] of [[0, 685, 82], [1, 534, 233]]) {
    expect.soft(Math.abs(edges[i][0] - top)).toBeLessThanOrEqual(2);
    expect.soft(Math.abs(edges[i][1] - bottom)).toBeLessThanOrEqual(2);
  }
});

test('SLDPRT 基准轴名称中同一存档宽度的字母仍保留各自的步进', async ({page}) => {
  const starts = [];
  for (const letter of ['H', 'a']) {
    const height = await openLabel(page, 'Century Gothic', letter.repeat(14),
      Array(14).fill(492 / 720 * 12 * .0254 / 72), false, 0, true, undefined, 0);
    starts.push(await page.evaluate(height => {
      const unit = height / 256;
      window.modelViewerTest.setOrthographicView({
        center: [(2170 + 384) * unit, -30 + height / 2, 0],
        right: [1, 0, 0], up: [0, 1, 0], size: [768, 768], unit, background: [0, 0, 0, 0],
      });
      // 第十三个字母前有留白。沿竖向统计笔画，以免横线或圆弧影响左界。
      const pixels = new Uint8Array(160 * 256 * 4);
      const gl = document.getElementById('viewer').getContext('webgl2');
      gl.readPixels(20, 256, 160, 256, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      for (let x = 0; x < 160; x++) {
        for (let y = 0; y < 256; y++) {
          if (pixels[(y * 160 + x) * 4 + 3] >= 128) return 2190 + x;
        }
      }
      return -1;
    }, height));
  }
  expect(Math.abs(starts[0] - 2233)).toBeLessThanOrEqual(2);
  expect(Math.abs(starts[1] - 2205)).toBeLessThanOrEqual(2);
});

test('SLDPRT 轴名 x 和 i 的主笔画在高倍率下等高', async ({page}) => {
  const height = await openLabel(page, 'Century Gothic', 'Axis1',
    [533, 346, 144, 279, 399].map(width => width / 720 * 12 * .0254 / 72), false, 0, true);
  const edges = await page.evaluate(height => [1.025, 1.38].map(offset => {
    window.modelViewerTest.setOrthographicView({
      center: [offset * height, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
      size: [768, 768], unit: height / 1024, background: [0, 0, 0, 0],
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const ink = new Uint8Array(480 * 768 * 4);
    gl.readPixels(144, 0, 480, 768, gl.RGBA, gl.UNSIGNED_BYTE, ink);
    let top = 768, bottom = 0;
    for (let i = 0; i < 480 * 768; i++) {
      if (ink[4 * i + 3] < 128 || (offset > 1.1 && Math.abs(i % 480 - 240) > 15)) continue;
      const y = 767 - Math.floor(i / 480);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    return [top, bottom];
  }), height);
  for (const [top, bottom] of edges) {
    expect(Math.abs(top - 99), String(edges)).toBeLessThanOrEqual(1);
    expect(Math.abs(bottom - 672), String(edges)).toBeLessThanOrEqual(1);
  }
});

test('SLDPRT 小字号公差末位按数字、小数点和正负号的步进定位', async ({page}) => {
  const text = ' 4.50±0.50 ';
  const height = await openLabel(page, 'Century Gothic', text,
    Array.from(text, c => /[. ]/.test(c) ? .00117 : .002346), true, 0);
  const end = await page.evaluate(height => {
    window.modelViewerTest.setOrthographicView({
      center: [0, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
      size: [768, 768], unit: height / 35.9, background: [0, 0, 0, 0],
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const ink = new Uint8Array(200 * 40 * 4);
    gl.readPixels(384, 364, 200, 40, gl.RGBA, gl.UNSIGNED_BYTE, ink);
    let right = 0;
    for (let i = 0; i < 8000; i++) if (ink[i * 4 + 3] >= 128) right = Math.max(right, i % 200 + 1);
    return right;
  }, height);
  expect(Math.abs(end - 171), String(end)).toBeLessThanOrEqual(1);
});

test('SLDPRT Symbol 求和使用原字体的上下衬线和字高', async ({page}) => {
  const height = await openLabel(page, 'Symbol', 'S', [12], true, 0);
  const bounds = await page.evaluate(height => {
    window.modelViewerTest.setOrthographicView({
      center: [height / 2, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
      size: [256, 256], unit: height / 128, background: [0, 0, 0, 0],
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const ink = new Uint8Array(128 * 128 * 4);
    gl.readPixels(64, 64, 128, 128, gl.RGBA, gl.UNSIGNED_BYTE, ink);
    let right = 0, top = 0, bottom = 128;
    for (let i = 0; i < 128 * 128; i++) {
      if (ink[i * 4 + 3] < 128) continue;
      right = Math.max(right, i % 128 + 1);
      top = Math.max(top, i >> 7);
      bottom = Math.min(bottom, i >> 7);
    }
    return [right, top - bottom + 1];
  }, height);
  expect(Math.abs(bounds[0] - 79), String(bounds)).toBeLessThanOrEqual(3);
  expect(Math.abs(bounds[1] - 96), String(bounds)).toBeLessThanOrEqual(2);
});

test('SLDPRT 基准名称随投影字高切换字距并保留下划线宽度', async ({page}) => {
  for (const ch of ['o', '_']) {
    const height = await openLabel(page, 'Century Gothic', ch.repeat(7) + 'I',
      [...Array(7).fill(ch === '_' ? .00211667 : .0027693), .000958], false, 0, false, undefined, 0);
    // 单独读取末尾 I 的上半截，避开小写字母和下划线。缩回初始倍率时应恢复原字距。
    const ends = await page.evaluate(height => [40, 32, 60, 90, 40].map((h, i) => {
      const tilted = i === 4;
      const unit = height / h;
      window.modelViewerTest.setOrthographicView({
        center: [360 * unit, -30 + height / 2, 0],
        right: [1, 0, 0], up: tilted ? [0, .5, Math.sqrt(.75)] : [0, 1, 0], size: [768, 768], unit, background: [0, 0, 0, 0],
      });
      const gl = document.getElementById('viewer').getContext('webgl2');
      const pixels = new Uint8Array(768 * 4);
      gl.readPixels(0, 384 + Math.round(h * (tilted ? .2 : .4)), 768, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let sum = 0, ink = 0;
      for (let x = 0; x < 768; x++) {
        const alpha = pixels[4 * x + 3];
        sum += (x + .5) * alpha;
        ink += alpha;
      }
      return sum / ink;
    }), height);
    const centers = ch === 'o' ? [212.25, 182.39, 316.5, 467, 212.25] : [179.41, 147.30, 255.38, 365.5, 179.41];
    for (const [i, x] of centers.entries()) expect.soft(Math.abs(ends[i] - x), ch + ' ' + ends).toBeLessThanOrEqual(1);
  }
});

test('SLDPRT 基准名称基线越过视口上沿后不残留孤立下划线', async ({page}) => {
  const height = await openLabel(page, 'Century Gothic', 'P_P', [.0025, .0021, .0025], false, 0, false, undefined, 0);
  const result = await page.evaluate(height => [5, 8, 5].map(distance => {
    const unit = height / 160;
    window.modelViewerTest.setOrthographicView({
      center: [height, -30 + height * .22 - (256 + distance) * unit, 0],
      up: [0, 1, 0], right: [1, 0, 0], size: [512, 512], unit, background: [0, 0, 0, 0],
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const pixels = new Uint8Array(48 * 24 * 4);
    gl.readPixels(212, 488, 48, 24, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return pixels.some((a, i) => i % 4 === 3 && a > 128);
  }), height);
  expect(result).toEqual([true, false, true]);
});

test('SLDPRT 长基准面名称放大后各字母的间距不累积漂移', async ({page}) => {
  const widths = [466, 468, 439, 244, 468, 217, 471, 226, 484, 217, 471, 438, 439, 493];
  const height = await openLabel(page, 'Century Gothic', 'centerofground',
    widths.map(width => width / 720 * 12 * .0254 / 72), false, 0, false, undefined, 0);
  const edges = await page.evaluate(height => {
    // 正对字框，沿 n 和 d 的中部横穿四条竖笔，记录它们相对于文字原点的左界。
    const unit = height / 512;
    window.modelViewerTest.setOrthographicView({
      center: [(3430 + 384) * unit, -30 + height * .54256, 0],
      right: [1, 0, 0], up: [0, 1, 0], size: [768, 768], unit, background: [0, 0, 0, 0],
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const pixels = new Uint8Array(768 * 4);
    gl.readPixels(0, 384, 768, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const starts = [];
    for (let i = 1; i < 768; i++) {
      if (pixels[i * 4 + 3] >= 128 && pixels[i * 4 - 1] < 128) starts.push(3430 + i);
    }
    return starts;
  }, height);
  expect(edges).toHaveLength(4);
  for (const [i, x] of [3470, 3681, 3788, 4047].entries()) {
    expect(Math.abs(edges[i] - x)).toBeLessThanOrEqual(2);
  }
});

test('SLDPRT 基准面末位跟随正交视口短边排版，横竖视口保持同一锚点', async ({page}) => {
  const em = 12 * .0254 / 72;
  const height = await openLabel(page, 'Century Gothic', 'Plane1',
    [426, 144, 492, 439, 468, 399].map(width => width / 720 * em), false, 0, false, undefined, 0);
  const spans = await page.evaluate(height => {
    const gl = document.getElementById('viewer').getContext('webgl2');
    // 保持字框高 512 像素，沿字框中线量末位竖笔相对于标注锚点的位置。
    return [[320, 128], [1024, 512], [512, 1024], [1536, 1536], [320, 128]].map(([w, h]) => {
      const unit = height / 512;
      window.modelViewerTest.setOrthographicView({
        center: [(1500 + w / 2) * unit, -30 + height / 2, 0],
        up: [0, 1, 0], right: [1, 0, 0], size: [w, h], unit, background: [0, 0, 0, 0],
      });
      const pixels = new Uint8Array(240 * 4);
      gl.readPixels(0, h / 2, 240, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      const alpha = pixels.filter((_, i) => i % 4 === 3);
      return 1501 + alpha.findLastIndex(a => a >= 128);
    });
  }, height);
  expect(Math.abs(spans[0] - 1663)).toBeLessThanOrEqual(2);
  expect(Math.abs(spans[1] - 1644)).toBeLessThanOrEqual(2);
  expect(spans[2]).toBe(spans[1]);
  expect(Math.abs(spans[3] - 1639)).toBeLessThanOrEqual(2);
  expect(spans[4]).toBe(spans[0]);
});

test('SLDPRT 斜视基准面名称保留字母下沿的位置', async ({page}) => {
  const em = 12 * .0254 / 72;
  await openLabel(page, 'Century Gothic', 'Plane1',
    [426, 144, 492, 439, 468, 399].map(width => width / 720 * em), false, 0, false, undefined, 0);
  const edges = await page.evaluate(() => {
    // 将零件的右视方向转换到文字坐标系，检查斜投影下弧形笔画与留白的分界。
    window.modelViewerTest.setOrthographicView({
      center: [7.334851562, -30 + 2.320589203, .650302443],
      right: [.220943394, .891110830, -.396365362], up: [.303762889, .323318280, .896210575],
      size: [768, 768], unit: .004836646743, background: [0, 0, 0, 0],
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const pixels = new Uint8Array(6 * 24 * 4);
    gl.readPixels(511, 768 - 576, 6, 24, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return Array.from({length: 6}, (_, x) => {
      for (let y = 0; y < 24; y++) {
        if (pixels[((23 - y) * 6 + x) * 4 + 3] >= 128) return 552 + y;
      }
      return -1;
    });
  });
  for (const y of edges) expect(Math.abs(y - 556)).toBeLessThanOrEqual(2);
});

test('SLDPRT 缩小基准面名称时保留细笔画的实心部分和宽度', async ({page}) => {
  const em = 12 * 0.0254 / 72;
  const height = await openLabel(page, 'Century Gothic', 'I', [em * .25], false, 0, false, undefined, 0);
  const profiles = await page.evaluate(height => {
    const gl = document.getElementById('viewer').getContext('webgl2');
    function sample(pixels, shift) {
      window.modelViewerTest.setOrthographicView({
        center: [height / 8 + shift * height / pixels, -30 + height / 2, 0],
        up: [0, 1, 0], right: [1, 0, 0], size: [256, 128], unit: height / pixels, background: [0, 0, 0, 0],
      });
      const rgba = new Uint8Array(256 * 4);
      gl.readPixels(0, 64, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      const alpha = rgba.filter((_, i) => i % 4 === 3);
      return {peak: Math.max(...alpha), width: alpha.reduce((sum, a) => sum + a, 0) / 255};
    }
    return [512, 24, 40, 48].map(size => [0, .25, .5, .75].map(shift => sample(size, shift)));
  }, height);
  // 24 像素字框中的直笔画约宽 1.8 像素。平移一整像素期间至少能完整覆盖一列。
  const [large, small] = profiles;
  expect(Math.max(...small.map(row => row.peak))).toBeGreaterThanOrEqual(242);
  for (const [index, size] of [24, 40, 48].entries()) {
    for (const {width} of profiles[index + 1]) expect(Math.abs(width - large[0].width * size / 512)).toBeLessThan(.35);
  }
});

test('SLDPRT 基准面名称移出视口时末位直笔画不拖出竖线', async ({page}) => {
  const em = 12 * .0254 / 72;
  const height = await openLabel(page, 'Century Gothic', 'Plane1',
    [426, 144, 492, 439, 468, 399].map(width => width / 720 * em), false, 0, false, undefined, 0);
  const samples = await page.evaluate(height => {
    const gl = document.getElementById('viewer').getContext('webgl2');
    // 原厂 768 像素分区在此字号使用 62 像素字形，前五字累计步进 235。小视口同步调整字框投影，使末位竖笔在距起点 183.35 像素处。
    return [[768, 768, 57.44], [256, 128, 56.69]].map(([w, h, pixels]) => {
      const unit = height / pixels;
      return [1, 0, -1, 1].map(shift => {
        window.modelViewerTest.setOrthographicView({
          center: [(183.35 + w / 2 - shift) * unit, -30 + height / 2, 0],
          up: [0, 1, 0], right: [1, 0, 0], size: [w, h], unit, background: [0, 0, 0, 0],
        });
        const rgba = new Uint8Array(16 * 4);
        gl.readPixels(0, h / 2 - 8, 1, 16, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        return [...rgba].filter((_, i) => i % 4 === 3);
      });
    });
  }, height);
  for (const rows of samples) {
    expect(Math.min(...rows[0])).toBeGreaterThan(230);
    expect(Math.max(...rows[1])).toBeLessThanOrEqual(15);
    expect(Math.max(...rows[2])).toBe(0);
    expect(rows[3]).toEqual(rows[0]);
  }
});

test('SLDPRT 放大基准面名称时直笔画边缘保持清晰', async ({page}) => {
  const em = 12 * 0.0254 / 72;
  const height = await openLabel(page, 'Century Gothic', 'I', [em * .25], false, 0);
  // 在字干中部读取横截面。放大后笔画变宽，但两侧的半透明过渡仍只占少数像素。
  const rows = await page.evaluate(height => [128, 1024, 8192, 128].map(pixels => {
    window.modelViewerTest.setOrthographicView({
      center: [height / 8, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
      size: [1024, 256], unit: height / pixels, background: [0, 0, 0, 0], unlit: false,
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    const rgba = new Uint8Array(1024 * 4);
    gl.readPixels(0, 128, 1024, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    const alpha = rgba.filter((_, i) => i % 4 === 3);
    return {ink: alpha.filter(a => a >= 128).length, edge: alpha.filter(a => a > 12 && a < 243).length};
  }), height);
  expect(rows[0].ink).toBeGreaterThan(4);
  expect(Math.abs(rows[1].ink - 8 * rows[0].ink)).toBeLessThanOrEqual(8);
  expect(rows[1].edge).toBeLessThanOrEqual(6);
  // 超过字形纹理的 8 倍重绘上限后，笔画应继续按投影放大，边缘过渡不能一起放大。
  expect(Math.abs(rows[2].ink - 8 * rows[1].ink)).toBeLessThanOrEqual(8);
  expect(rows[2].edge).toBeLessThanOrEqual(6);
  expect(rows[3]).toEqual(rows[0]);
});

// 远端符号距原点 5 米，跨度不足 4 mm，覆盖远端顶点的局部坐标转换。
for (const [name, z, projected] of [['近处', -.03, false], ['远处', 5, false], ['旧版投影', -.03, true]]) {
  test('SLDPRT ' + name + '直径和公差符号绕尺寸锚点翻转，引线保持原位', async ({page}) => {
    const file = displayPart(Buffer.alloc(0));
    const start = 8 + 26 + 'Contents/DisplayLists'.length;
    const doubles = (...values) => Buffer.from(new Float64Array(values).buffer);
    // 圆心在锚点左侧 7 mm，斜线沿右上方穿过圆心。引线位于锚点右侧 3 mm。
    const data = Buffer.concat([
      Buffer.alloc(12), Buffer.alloc(25), doubles(1), Buffer.alloc(35),
      words(0xfffeff, 1, 3, 1, 8 << 16), words(60, 9, 15, 15), Buffer.alloc(26),
      ...(projected ? [words(40, 29, 199, 1, 1), Buffer.alloc(16)] :
        [words(66, 29, 200, 1, 1), Buffer.alloc(16), words(1, 0), utf16(''), utf16('; <1>'), utf16(''), utf16('objID1')]),
      words(370, 19), doubles(-.039, -.032, z), Buffer.alloc(38), doubles(0, .004), utf16('MOD'), utf16('DIAM'), words(2),
      words(128, 101), doubles(-.037, -.02888, z, -.037, -.02888, z, -.037, -.03, z, 0, 0, 1), words(0),
      words(80, 4), doubles(-.03764, -.0316, z, -.03636, -.0284, z), Buffer.alloc(1),
      // 两个形位公差符号位于锚点左侧，符号的线和实心箭头均应随文字翻转。
      words(148, 19), doubles(-.041, -.034, z), Buffer.alloc(38), doubles(0, .002), utf16('GTOL'), utf16('PERP'),
      words(148, 19), doubles(-.041, -.028, z), Buffer.alloc(38), doubles(0, .002), utf16('GTOL'), utf16('BETW'),
      words(104, 28), doubles(-.03, -.03, z, 0, 0, 1, 0, 1, 0), words(1),
      words(80, 4), doubles(-.027, -.032, z, -.027, -.028, z), Buffer.alloc(1),
      words(56, 30), doubles(0, 0, 1), words(1),
      words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'), inflateRawSync(file.subarray(start)),
    ]);
    const raw = Buffer.concat([file.subarray(0, 8), block('Contents/DisplayLists', data)]);
    await page.goto('/3d/website/index.html');
    const views = await page.evaluate(async ({bytes, z}) => {
      const input = new File([new Uint8Array(bytes)], 'diameter.sldprt');
      await window.modelViewer.openFile(input, input.name);
      const gl = document.getElementById('viewer').getContext('webgl2');
      return [1, -1, -1, 1].map(sign => {
        window.modelViewerTest.setOrthographicView({center: [-30, -30, z * 1000], up: [0, 1, 0], right: [sign, 0, 0],
          size: [480, 200], unit: .05, background: [0, 0, 0, 0], unlit: false});
        const ink = (x, y) => {
          const rgba = new Uint8Array(5 * 5 * 4);
          gl.readPixels(x - 2, y - 2, 5, 5, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
          return rgba.some((a, i) => i % 4 === 3 && a >= 64);
        };
        // 圆的左端、斜线上段、错误的镜像位置和引线。
        return [ink(78, 100), ink(112, 130), ink(380, 100), ink(240 + sign * 60, 100),
          ink(56, 45), ink(40, 160), ink(72, 160), ink(440, 160)];
      });
    }, {bytes: [...raw], z});
    expect(views).toEqual(Array(4).fill([true, true, false, true, true, true, true, false]));
    const side = await page.evaluate(z => {
      window.modelViewerTest.setOrthographicView({center: [-30, -30, z * 1000], up: [0, 0, -1], right: [1, 0, 0],
        size: [480, 200], unit: .05, background: [0, 0, 0, 0]});
      const gl = document.getElementById('viewer').getContext('webgl2');
      const pixels = new Uint8Array(60 * 6 * 4);
      gl.readPixels(70, 97, 60, 6, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return pixels.some((a, i) => i % 4 === 3 && a >= 64);
    }, z);
    expect(side).toBe(projected);
  });
}

test('SLDPRT 倾斜尺寸的文字箭头和引线跟随关联标注视图显隐', async ({page}) => {
  const file = displayPart(Buffer.alloc(0));
  const start = 8 + 26 + 'Contents/DisplayLists'.length;
  const c = Math.SQRT1_2;
  const data = [words(3)];
  // 两个单位矩阵视图的开关相反，第三个的观察方向为 +Y。
  for (const [name, id, enabled] of [['A', 199, 1], ['B', 200, 0], ['C', 201, 1]]) {
    data.push(utf16(name), words(id, enabled, 0, 0), utf16('name=' + name),
      id === 201 ? Buffer.concat([Buffer.from([1]), Buffer.from(new Float64Array([1, 0, 0, 0, 0, 1, 0, -1, 0]).buffer)]) : Buffer.alloc(1),
      Buffer.alloc(24), Buffer.from(new Float64Array([1]).buffer), Buffer.alloc(35),
      utf16('templatewidth=0.279400,templateheight=0.215900'), words(0));
  }
  data.push(Buffer.alloc(12), Buffer.alloc(25), Buffer.from(new Float64Array([1]).buffer), Buffer.alloc(35),
    words(0xfffeff, 1, 3, 1, 14 << 16), words(60, 9, 15, 15), Buffer.alloc(26),
    words(126, 10), Buffer.from(new Float64Array([.0035]).buffer), words(0), Buffer.alloc(20), utf16('Century Gothic'),
    Buffer.from(new Float64Array([1, 0]).buffer));
  // 三组尺寸位于相同斜面，沿 X 分开，以便分别检查文字、箭头、引线和另外两个视图的线段。
  for (const [id, x] of [[199, -.03], [200, -.025], [201, -.02]]) {
    data.push(words(66, 29, id, 1, 1), Buffer.alloc(16), words(1, 0), utf16(''), utf16('; <1>'), utf16(''), utf16('objID1'));
    if (id === 199) {
      data.push(words(156, 18), Buffer.from(new Float64Array([-.041, -.03, -.03]).buffer), words(1), Buffer.from([1]),
        Buffer.from(new Float64Array([1, 0, 0, 0, c, c, 0, -c, c, 0, 0, 0, 1]).buffer), Buffer.alloc(13),
        utf16('5'), Buffer.from([1, 0]), words(1), Buffer.from(new Float32Array([.003]).buffer), Buffer.alloc(12),
        words(104, 28), Buffer.from(new Float64Array([-.041, -.03, -.03, 0, -.5, Math.sqrt(.75), 1, 0, 0]).buffer), words(1),
        words(120, 6, 1, 3), Buffer.from(new Float64Array([-.035, -.027, -.027, -.036, -.03, -.03, -.034, -.03, -.03]).buffer));
    }
    data.push(words(80, 4), Buffer.from(new Float64Array([x, -.03, -.03, x, -.027, -.027]).buffer), Buffer.alloc(1),
      words(56, 30), Buffer.from(new Float64Array([0, -c, c]).buffer), words(1));
  }
  data.push(words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'), inflateRawSync(file.subarray(start)));
  const raw = Buffer.concat([file.subarray(0, 8), block('Contents/DisplayLists', Buffer.concat(data))]);
  await page.goto('/3d/website/index.html');
  const views = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'dimension.sldprt');
    await window.modelViewer.openFile(input, input.name);
    const gl = document.getElementById('viewer').getContext('webgl2');
    // 文字排版面倾斜 45°，尺寸锚点法向倾斜 30°。从锚点平面两侧跨过近侧视区。
    const nearSide = [-57, -58, -62, -63].map(a => [0, Math.cos(a * Math.PI / 180), Math.sin(a * Math.PI / 180)]);
    return [[0, 1, 0], [0, 0, -1], ...nearSide, [0, 1, 0]].map(up => {
      window.modelViewerTest.setOrthographicView({center: [-30, -30, -30], up, right: [1, 0, 0],
        size: [500, 200], unit: .05, background: [0, 0, 0, 0], unlit: false});
      const pixels = new Uint8Array(500 * 200 * 4);
      gl.readPixels(0, 0, 500, 200, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      const ink = [false, false, false, false, false];
      for (let i = 0; i < 500 * 200; i++) {
        if (pixels[i * 4 + 3] >= 128) ink[Math.floor(i % 500 / 100)] = true;
      }
      return ink;
    });
  }, [...raw]);
  const front = [true, true, true, false, false];
  const both = [true, true, true, false, true];
  const withoutText = [false, true, true, false, true];
  expect(views).toEqual([front, [false, false, false, false, true], both, withoutText, withoutText, both, front]);
});

test('SLDPRT 宋体基准面名称保留首字上沿及末尾数字的完整跨度', async ({page}) => {
  const em = 12 * 0.0254 / 72;
  const bounds = await labelBounds(page, '宋体', '基准面4', [em, em, em, em / 2]);
  expect.soft(bounds.top).toBeGreaterThanOrEqual(206);
  expect.soft(bounds.top).toBeLessThanOrEqual(214);
  expect.soft(bounds.right).toBeGreaterThanOrEqual(529);
  expect(bounds.right).toBeLessThanOrEqual(537);
});

//////////////////////////////////////////////////////////////////////////
//Desc:  核对 12 点西里尔字母的首字高度与末尾数字位置，防止整行等比缩小。
//Params: [IN] page 启用模型查看器测试接口的页面
test('SLDPRT 西里尔字母的 Times New Roman 基准面名称保留字高和跨度', async ({page}) => {
  // 相邻的 к 和 о 在工程文字中各占独立字距，浏览器的自动字偶距会把两笔连在一起。
  const pair = await labelBounds(page, 'Times New Roman', 'ко', [.0020579, .0021167]);
  expect(pair.right).toBeGreaterThanOrEqual(166);
  expect(pair.right).toBeLessThanOrEqual(170);
  const bounds = await labelBounds(page, 'Times New Roman', 'Плоск1',
    [.0030574, .0021108, .0021167, .0018815, .0020579, .0021167]);
  expect.soft(bounds.top).toBeGreaterThanOrEqual(185);
  expect.soft(bounds.top).toBeLessThanOrEqual(191);
  expect.soft(bounds.right).toBeGreaterThanOrEqual(463);
  expect(bounds.right).toBeLessThanOrEqual(472);
});

//////////////////////////////////////////////////////////////////////////
//Desc:  校验相同字号在两种存档字宽下的实际墨迹，防止尺寸末位逐字偏移。
//Params: [IN] page 启用模型查看器测试接口的页面
test('SLDPRT 尺寸和基准面文字不随存档字宽拉伸或压缩', async ({page}) => {
  // 128 像素高的字框从 x=32 开始，末位数字的右边界由字体决定。
  for (const [font, dimension, width, edge] of [
    ['Arial', true, .00267361, 473],
    ['Century Gothic', true, .00258611, 471],
    ['Times New Roman', false, .00211667, 461],
  ]) {
    for (const ratio of [1, .65]) {
      const bounds = await labelBounds(page, font, '000000', Array(6).fill(width * ratio), dimension);
      expect.soft(Math.abs(bounds.right - edge), `${font} × ${ratio}，末位右缘 ${bounds.right}`).toBeLessThanOrEqual(2);
    }
  }
});

// 分两次独立排字，检查回退字形与原字体数字的墨迹总量。
async function mixedLabelInk(page, text, digit, offset) {
  return page.evaluate(({text, digit, offset}) => {
    const canvas = document.createElement('canvas');
    canvas.width = 540;
    canvas.height = 160;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.font = '134px "Arial Unicode MS", sans-serif';
    ctx.fillText(text, 0, 130);
    ctx.font = '134px "Century Gothic", sans-serif';
    ctx.fillText(digit, offset, 130);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let ink = 0;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] >= 128) ink++;
    }
    return ink;
  }, {text, digit, offset});
}

test('SLDPRT 基准面汉字使用默认字形，不随网页语言替换笔画', async ({page}) => {
  const em = 12 * .0254 / 72;
  for (const lang of ['zh-CN', 'en']) {
    const height = await openLabel(page, 'Century Gothic', '准1', [em, em / 2], false, 0, false, lang);
    const strokes = await page.evaluate(height => {
      const gl = document.getElementById('viewer').getContext('webgl2');
      return [1, 4].map(scale => {
        window.modelViewerTest.setOrthographicView({
          center: [height / 2, -30 + height / 2, 0], up: [0, 1, 0], right: [1, 0, 0],
          size: [640, 640], unit: height / (128 * scale), background: [0, 0, 0, 0],
        });
        // Arial Unicode MS 默认字形的第二撇在字框上方从右向左落笔。
        const alpha = x => {
          const pixel = new Uint8Array(4);
          gl.readPixels(320 + (x - 64) * scale, 320 + 70 * scale, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          return pixel[3];
        };
        return [alpha(81), alpha(98)];
      });
    }, height);
    for (const [left, right] of strokes) {
      expect.soft(left, lang).toBeLessThan(32);
      expect.soft(right, lang).toBeGreaterThan(223);
    }
  }
});

test('SLDPRT 中文基准面名称按原字体保留数字并匹配汉字笔画', async ({page}) => {
  const em = 12 * .0254 / 72;
  const bounds = await labelBounds(page, 'Century Gothic', '基准面1', [em, em, em, em / 2]);
  const ink = await mixedLabelInk(page, '基准面', '1', 402);
  expect(Math.abs(bounds.ink - ink)).toBeLessThan(ink * .01);
});

test('SLDPRT 韩文基准面名称末尾数字保留混排字距', async ({page}) => {
  // Century Gothic 的数字与回退字体的韩文字形共用一条基线。
  const bounds = await labelBounds(page, 'Century Gothic', '평면2', [.0037747, .0037747, .002346]);
  // 면 的左框与右侧两横应分开。按本机字库独立绘制参照，避免依赖外部图片。
  const expectedInk = await mixedLabelInk(page, '평면', '2', 280);
  expect(Math.abs(bounds.ink - expectedInk)).toBeLessThan(expectedInk * .01);
  expect(bounds.right).toBeGreaterThanOrEqual(365);
  expect(bounds.right).toBeLessThanOrEqual(373);
});

test('SLDPRT 尺寸字体粗体标志增加笔画覆盖而不拉长标注', async ({page}) => {
  const args = [page, 'Century Gothic', '250.00', [.0026, .0026, .0026, .0013, .0026, .0026], true];
  const regular = await labelBounds(...args);
  const bold = await labelBounds(...args, 8);
  expect(regular.ink).toBeGreaterThan(0);
  expect(bold.ink).toBeGreaterThan(regular.ink * 1.3);
  // 粗体字框内 5 个整宽数字和半宽小数点共 392 像素，右端不得越过文档字宽。
  expect(bold.right).toBeGreaterThanOrEqual(415);
  expect(bold.right).toBeLessThanOrEqual(424);
});

test('SLDPRT 长仿宋尺寸保留正负号两侧字距及小数末位', async ({page}) => {
  const space = .00153125, digit = .0015361;
  const bounds = await labelBounds(page, '汉仪长仿宋体', ' 40 ±0.50 ',
    [space, digit, digit, space, space * 2, digit, space, digit, digit, space], true);
  expect(bounds.right).toBeGreaterThanOrEqual(525);
  expect(bounds.right).toBeLessThanOrEqual(535);
});

for (const rolled of [false, true]) test('SLDASM 无引线多行注释在正视右视及俯视时均保持朝向和行距' + (rolled ? '（保存视图旋转）' : ''), async ({page}) => {
  const file = assemblyFile('inline');
  const start = 8 + 26 + 'Contents/DisplayLists'.length;
  const end = start + file.readUInt32LE(8 + 14);
  // 绕保存视向旋转时横轴在屏幕上指向左上方，行距仍为 5 毫米。
  const [c, s] = rolled ? [-0.6, 0.8] : [1, 0];
  const lines = [0.01, 0.005].map(y => Buffer.concat([
    words(140, 18), Buffer.from(new Float64Array([0, .05*s + y*c, .05*c - y*s]).buffer), Buffer.alloc(16),
    utf16('X'), Buffer.from([1, 0]), words(1), Buffer.from(new Float32Array([.002, -1]).buffer),
  ]));
  const data = Buffer.concat([
    Buffer.from(new Float64Array([0, 0, -1, s, c, 0, c, -s, 0, 0, 0, 0, 1]).buffer),
    Buffer.alloc(26), Buffer.from(new Float64Array([.5]).buffer), Buffer.alloc(1),
    words(0xfffeff, 1, 3, 1, 6 << 16),
    words(40, 29, 200, 2, 1, 0, 1, 0xfffffdd5, 0, 0),
    words(126, 10), Buffer.from(new Float64Array([.003]).buffer), Buffer.alloc(24),
    utf16('Century Gothic'), Buffer.from(new Float64Array([1, 0]).buffer),
    ...lines, words(56, 30), Buffer.alloc(28),
    words(80, 4), Buffer.from(new Float64Array([0, 0, 0, 0, .01, 0]).buffer), Buffer.alloc(1),
    words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
    inflateRawSync(file.subarray(start, end)),
  ]);
  const raw = Buffer.concat([file.subarray(0, 8), block('Contents/DisplayLists', data), file.subarray(end)]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const views = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'notes.sldasm');
    await window.modelViewer.openFile(input, input.name);
    const proto = window.OV.Engine.Viewer.prototype, render = proto.Render;
    let viewer;
    proto.Render = function () { viewer = this; render.call(this); };
    try {
      return [[[1,0,0],[0,1,0]], [[0,0,-1],[0,1,0]], [[1,0,0],[0,0,-1]]].map(([right, up]) => {
        window.modelViewerTest.setOrthographicView({center: [0, 0, 0], up, right, unit: 10, size: [256, 256]});
        const rows = [];
        viewer.scene.traverseVisible(mesh => {
          if (!mesh.userData.annotation || !mesh.material[0].alphaMap) return;
          const pos = mesh.geometry.attributes.position;
          const local = viewer.camera.matrixWorldInverse.clone().multiply(mesh.matrixWorld);
          const points = [0, 1].map(i => mesh.position.clone().fromBufferAttribute(pos, i).applyMatrix4(local));
          rows.push({x: points[0].x, y: points[0].y, dx: points[1].x - points[0].x, dy: points[1].y - points[0].y});
        });
        return rows;
      });
    } finally {
      proto.Render = render;
    }
  }, [...raw]);
  for (const lines of views) {
    expect(lines).toHaveLength(2);
    const width = Math.hypot(lines[0].dx, lines[0].dy);
    expect(width).toBeGreaterThan(1.9);
    expect(lines[0].dx / width).toBeCloseTo(c);
    expect(lines[0].dy / width).toBeCloseTo(s);
    expect(lines[0].x - lines[1].x).toBeCloseTo(-5 * s);
    expect(lines[0].y - lines[1].y).toBeCloseTo(5 * c);
  }
});

test('SLDASM 另存的展开视图保留活动实体并排除隐藏实例', async ({page}) => {
  await page.goto('/3d/website/index.html');
  const summary = await page.evaluate(async bytes => {
    const file = new File([new Uint8Array(bytes)], 'root.SLDASM');
    await window.modelViewer.openFile(file, file.name);
    return window.modelViewerTest.getModelSummary();
  }, [...assemblyFile('inline', true)]);
  expect(summary.meshInstanceCount).toBe(2);
  expect(summary.triangleCount).toBe(6);
  expect(summary.sceneBox.max[0]).toBeCloseTo(2000);
});

test('SLDASM 同色透明外部实体仅混合正面并保留内嵌显示面的双面材质', async ({page}) => {
  const solid = readFileSync(new URL('../fixtures/smd-button.sldprt', import.meta.url));
  const display = displayPart(Buffer.alloc(0));
  const part = Buffer.concat([solid, display.subarray(8)]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  const faces = await page.evaluate(async ({bytes, part}) => {
    const importer = new window.PartImporter();
    const loaded = await new Promise(resolve => importer.Import('root.sldasm', 'sldasm', new Uint8Array(bytes).buffer, {
      getDefaultLineMaterialColor: () => new window.OV.Engine.RGBColor(0, 0, 0),
      getDefaultMaterialColor: () => new window.OV.Engine.RGBColor(200, 200, 200),
      getFileBuffer: path => path === 'attached.SLDPRT' ? new Uint8Array(part).buffer : null,
      onSuccess: () => resolve(true),
      onError: () => resolve(false),
      onComplete: () => {},
    }));
    if (!loaded) return importer.GetErrorMessage();
    const model = importer.GetModel();
    // 两个零件的末面同为半透明蓝色，只有外部原件包含封闭实体拓扑。
    return Array.from({length: model.MeshCount()}, (_, i) => {
      const mat = model.GetMaterial(model.GetMesh(i).GetTriangle(2).mat);
      return [mat.color.r, mat.color.g, mat.color.b, Math.round(mat.opacity * 255), mat.doubleSided !== false];
    });
  }, {bytes: [...assemblyWithReference('缺失外部件')], part: [...part]});
  expect(faces).toEqual([[48, 80, 128, 102, true], [48, 80, 128, 102, false]]);
});

test('SLDASM 外部零件随主文件打开，缺失时明确拒绝空装配', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
  const result = await page.evaluate(async ({bytes, part}) => {
    const file = new File([new Uint8Array(bytes)], 'root.SLDASM');
    const pin = new File([new Uint8Array(part)], 'pin.SLDPRT');
    let message = '';
    try {
      await window.modelViewer.openFile(file);
    } catch (error) {
      message = error.message;
    }
    await window.modelViewer.openFile(file, file.name, {extraFiles: [pin]});
    const {meshCount, meshInstanceCount, triangleCount} = window.modelViewerTest.getModelSummary();
    return {message, meshCount, meshInstanceCount, triangleCount};
  }, {bytes: [...assemblyFile('external')], part: [...displayPart(Buffer.alloc(0))]});
  expect(result.message).toContain('没有可显示的三维网格');
  expect(result).toMatchObject({meshCount: 1, meshInstanceCount: 2, triangleCount: 6});
});

//////////////////////////////////////////////////////////////////////////
//Desc:  构造改名子装配中的压缩实例，或不同几何范围和面缓存状态的虚拟件、导入件和外部引用。
//Params: [IN] state 指定保存的组件状态
//Result: 两个可见实例外加待检查记录的装配文件
function assemblyWithReference(state) {
  const text = value => Buffer.concat([words(0xfffeff + value.length * 0x1000000), Buffer.from(value, 'utf16le')]);
  const base = assemblyFile('inline');
  const start = 8 + 26 + 'Contents/DisplayLists'.length;
  const display = inflateRawSync(base.subarray(start, start + base.readUInt32LE(8 + 14)));
  const suppressed = state === '压缩组件';
  const cached = state.startsWith('独立空目录');
  const linked = state.startsWith('多来源');
  const reuse = state.startsWith('复用类') || cached;
  const bounded = state.startsWith('有范围') || state.startsWith('复用类外部');
  const namedState = cached || state.startsWith('有范围带显示状态') || (reuse && bounded);
  const external = state.endsWith('外部件网格丢失');
  const virtualImport = state.startsWith('有范围虚拟导入');
  const imported = virtualImport || state.startsWith('导入');
  const partTable = reuse || (bounded && !imported) || state === '内联无实体零件' || state === '内联零件网格丢失';
  const extended = state.startsWith('扩展字段');
  const configured = state.startsWith('带配置名');
  const inline = extended || configured || state === '内联空虚拟件' || state === '内联虚拟件网格丢失';
  const virtual = linked || (reuse && !bounded && !cached) || virtualImport || inline || state === '空虚拟件' || state === '虚拟件缓存丢失';
  const name = virtual ? 'unused^sub' : 'attached';
  const path = 'old-1@root/' + name + '-1@old';
  const record = Buffer.concat([
    text(path), Buffer.from([0]), Buffer.from(new Float64Array([0, 0, 0, 1]).buffer),
    Buffer.from([0]), Buffer.from(new Float64Array([0, 0, 0, -1, -1, -1, 1, 1, 1, bounded ? 2 : -2]).buffer), Buffer.alloc(2),
    text('Default'), Buffer.alloc(12), text(name), text('C:\\cad\\' + name + '.SLDPRT'),
    words(0, 0, 6), Buffer.from(new Float64Array([1000]).buffer),
    words(1, Number(suppressed), 1, suppressed ? 0xffffffff : 0, suppressed || external ? 1 : 33, 0, 0, 32, 0xffffffff, Number(virtual)),
    // 草图零件没有实体，仍有外部路径和配置名。声明了实体但网格缺失时应继续告警。
    ...(partTable ? [text(''), text(''), text(name), text('Default'), words(0, 0, 0, 1, 0, 0, 0, 0, 1, 4, 0),
      Buffer.alloc(2),
      // 带显示状态名的路径零件在零件类声明前另存一个空名称及三个整数字段。
      ...(namedState ? [words(0), text(''), words(0, 0, 0), text('<Default>_Display State 1')] : []),
      reuse ? Buffer.from([45, 128]) : Buffer.concat([Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c')]),
      Buffer.from([Number(state.endsWith('网格丢失')), 0]), words(1, 0xffffffff, 0)] : []),
    // 导入记录比外部引用多出原型、来源和显示状态名。目录为空时仍须核对实体数。
    ...(imported ? [text(''), text(''), text(name), text('默认'), words(0, 1), text(name + '.Part'), words(1),
      text(virtualImport ? 'front.Part' : 'C:\\cad\\motor.stp'), words(0, 1, 0, 0, 0, 0, 1, 3, 0, 0), Buffer.alloc(2), text(''), words(0, 0, 0),
      text('<默认>_显示状态 1'), Buffer.from([64, 128, Number(state.endsWith('实体网格丢失')), 0]), words(1, 0xffffffff, 0)] : []),
    // 外部图形体可能只有原件保存了三角面，空目录和零实体占位表不能免除缺件告警。
    ...(external ? [text(''), text(''), text(name), text('默认'), words(0, 0, 0, 1, 0, 0, 0, 0, 1, 3, 0),
      Buffer.alloc(6), text(''), words(0, 0, 0), text('<默认>_显示状态 1'), Buffer.alloc(5),
      Buffer.from([59, 128, 0, 0]), words(1, 0xffffffff, 0)] : []),
    ...(linked ? [text(''), text(''), text(name), text('Default'), words(0, 1), text(name + '.Part'),
      words(2), text('left.Part'), text('right.Part'), words(0, 1, 0, 0, 0, 0, 0, 3, 0, 0),
      Buffer.alloc(2), text(''), words(0, 0), Buffer.from([45, 128, Number(state.endsWith('网格丢失')), 0]),
      words(1, 0xffffffff, 0)] : []),
    ...(inline ? [text(''), text(''), text(name),
      ...(configured ? [text('Default'), words(0, 0, 0, 1, 0, 0, 0, 0, 1, 3, 0), Buffer.alloc(6), text(''), words(0, 0)]
        : extended ? [words(0, 0, 0, 1, 0, 0)] : [words(0, 0, 0)]),
      Buffer.from([45, 128, Number(state.endsWith('网格丢失')), 0]), words(1, 0xffffffff, 0)] : []),
  ]);
  // 配置名布局中首个实体紧邻零件类声明，第二张面复用的类号比零件类大 4。
  if (configured) {
    let at = display.indexOf('uoTempFaceTessData_c') + 20;
    for (let i = 0; i < 2; i++) {
      at = display.indexOf(Buffer.from([5, 128]), at);
      display[at] = 49;
      at += 2;
    }
  }
  // 另一种布局先声明空零件，首个有实体的零件再复用该类。
  const body = display.indexOf('uoTempBodyTessData_c') - 6;
  const table = inline || reuse || linked ? Buffer.concat([display.subarray(0, body),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c'),
    Buffer.from(configured ? [1, 0] : [0, 0, 45, 128, 1, 0]), display.subarray(body)]) : display;
  const directory = Buffer.concat([
    words(2, 1, 1, 1), text(path), words(102, 0, 0, 0, 0, 12, 34),
    ...(cached || state === '空虚拟件' || state === '独立缓存外部件网格丢失' || (imported && !state.endsWith('有块名网格丢失'))
      ? [text(''), words(0xffffffff, 0)] : [text('000-000-001'), words(0, 0)]),
  ]);
  return Buffer.concat([
    words(1, 0x4000000), block('Contents/DisplayLists', Buffer.concat([table, record])),
    base.subarray(start + base.readUInt32LE(8 + 14)),
    ...((virtual && !inline && !reuse && !linked) || external || imported || cached ? [block('FaceTessellations/Directory', directory)] : []),
  ]);
}

for (const state of ['压缩组件', '空虚拟件', '虚拟件缓存丢失', '内联空虚拟件', '内联虚拟件网格丢失', '内联无实体零件', '内联零件网格丢失', '缺失外部件',
  '独立空目录零实体', '独立空目录网格丢失', '多来源虚拟空零件', '多来源虚拟件网格丢失',
  '复用类虚拟空零件', '复用类虚拟件网格丢失', '复用类外部空零件', '复用类外部件实体网格丢失',
  '扩展字段空虚拟件', '扩展字段虚拟件网格丢失', '带配置名空虚拟件', '带配置名虚拟件网格丢失',
  '有范围虚拟导入空零件', '有范围虚拟导入件实体网格丢失', '有范围虚拟导入件有块名网格丢失',
  '导入空零件', '导入件实体网格丢失', '导入件有块名网格丢失',
  '有范围带显示状态草图零件', '有范围带显示状态零件网格丢失',
  '有范围草图零件', '有范围零件网格丢失', '独立缓存外部件网格丢失', '有块名外部件网格丢失']) {
  test('SLDASM 缺网格告警区分组件状态 ' + state, async ({page}) => {
    await page.goto('/3d/website/index.html');
    await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));
    const result = await page.evaluate(async bytes => {
      await window.modelViewer.openFile(new File([new Uint8Array(bytes)], 'top.SLDASM'));
      const {meshInstanceCount, triangleCount} = window.modelViewerTest.getModelSummary();
      const warning = document.getElementById('part_warning');
      return {meshInstanceCount, triangleCount, message: warning.textContent, hidden: warning.hidden};
    }, [...assemblyWithReference(state)]);
    const missing = state === '缺失外部件' || state === '虚拟件缓存丢失' || state.endsWith('网格丢失');
    expect(result).toEqual({
      meshInstanceCount: 2, triangleCount: 6, hidden: !missing,
      message: missing ? '有 1 个组件缺少可用网格，请核对装配引用。' : '',
    });
  });
}

//////////////////////////////////////////////////////////////////////////
//Desc:  构造 MFC UTF-16LE 字符串、视觉属性记录、单三角形面表及完整原生 ZIP 容器。
function utf16(text) {
  const units = Buffer.from(text, 'utf16le');
  const len = units.length / 2;
  return len < 255
    ? Buffer.concat([Buffer.from([0xff, 0xfe, 0xff, len]), units])
    : Buffer.concat([Buffer.from([0xff, 0xfe, 0xff, 255, len & 0xff, len >> 8]), units]);
}

function visualRecord(rgb, tex = '', transp = 0, threadScale = null) {
  const scalars = Buffer.from(new Float64Array([1, 1, 0.5, 0.3, transp, 0]).buffer);
  const extra = threadScale === null
    ? words(0)
    : Buffer.concat([words(1), Buffer.from(new Float64Array([threadScale, threadScale]).buffer), Buffer.alloc(16)]);
  return Buffer.concat([
    Buffer.from([rgb[0], rgb[1], rgb[2], 0]), Buffer.alloc(8),
    utf16(tex), utf16('Steel'), scalars, extra,
  ]);
}

function triFaceTable(verts = [0, 0, 0, 0.01, 0, 0, 0, 0.01, 0]) {
  return Buffer.concat([
    words(1, 1, 4, 8, 2, 1, 3, 12, 100, 2, 3),
    Buffer.from(new Float32Array(verts).buffer),
    words(12, 100, 2, 0, 4, 8, 2, 0, 4, 8, 2, 1, 4, 1, 8, 2, 0),
  ]);
}

function asmRecordHeader(path, file, overrideVis = null) {
  return Buffer.concat([
    utf16(path), Buffer.from([0]),
    Buffer.from(new Float64Array([0, 0, 0, 1]).buffer),
    Buffer.from([0]),
    Buffer.from(new Float64Array([0, 0, 0, 1, 1, 1, 0.5, 0.5, 0.5, 1]).buffer),
    overrideVis ? Buffer.concat([Buffer.from([1, 0x80]), overrideVis]) : Buffer.from([0, 0]),
    utf16('Default'), Buffer.alloc(12), utf16('part'), utf16(file),
  ]);
}

function nativeZipContainer(entries) {
  const parts = [Buffer.from([1, 0, 0, 0, 0, 0, 0, 4])];
  const locals = [];
  let offset = 8;
  for (const [name, data] of entries) {
    const swapped = Buffer.from(name, 'utf8').map(b => ((b << 4) | (b >> 4)) & 0xff);
    const comp = deflateSync(data);
    const sum = crc32(data);
    const markerOff = offset + 4;
    const local = Buffer.concat([
      Buffer.from('PK\x03\x04'), Buffer.from([20, 0, 6, 0, 8, 0]),
      words(0x41, sum, comp.length, data.length, swapped.length),
      swapped, comp,
    ]);
    parts.push(local);
    locals.push({markerOff, swapped, sum, compLen: comp.length, uncompLen: data.length});
    offset += local.length;
  }
  const cdStart = offset;
  for (const {markerOff, swapped, sum, compLen, uncompLen} of locals) {
    const cd = Buffer.concat([
      Buffer.from('PK\x01\x02'), Buffer.from([0, 0]), Buffer.from([20, 0, 6, 0, 8, 0]),
      words(0x41, sum, compLen, uncompLen),
      Buffer.from([swapped.length & 0xff, swapped.length >> 8]),
      Buffer.alloc(12), words(markerOff - 12), swapped,
    ]);
    parts.push(cd);
    offset += cd.length;
  }
  const cdSize = offset - cdStart;
  const eocd = Buffer.alloc(22);
  Buffer.from('PK\x05\x06').copy(eocd, 0);
  eocd.writeUInt16LE(locals.length, 8);
  eocd.writeUInt16LE(locals.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdStart - 8, 16);
  parts.push(eocd);
  return Buffer.concat(parts);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  原生显示列表超过辅助流上限时，仍须用完整面表关联组件并还原面色。
test('SLDASM 超过 64 MiB 的原生显示列表保留实例网格和面色', async ({page}) => {
  const base = assemblyFile('inline');
  const start = 8 + 26 + 'Contents/DisplayLists'.length;
  const display = inflateRawSync(base.subarray(start, start + base.readUInt32LE(8 + 14)));
  // 只扩充显示流尾部，保持两处实例共用的三角面、位姿和外观记录不变。
  const large = Buffer.concat([display, Buffer.alloc(64 * 1024 * 1024)]);
  // 全零数据会先触发容器的解压倍率保护。写入连续索引，单独验证显示列表长度。
  for (let i = 0; i < 300000; i++) large.writeUInt32LE(i, large.length - (i + 1) * 4);
  const file = Buffer.concat([base.subarray(0, 8), block('Contents/DisplayLists', large),
    base.subarray(start + base.readUInt32LE(8 + 14))]);
  const meshes = await readAssemblyMeshes(page, file);
  expect(meshes).toHaveLength(1);
  expect(meshes[0]).toHaveLength(3);
  expect(meshes[0][2].rgba).toEqual([48, 80, 128, 102]);
});

//////////////////////////////////////////////////////////////////////////
//Desc:  经零件工作线程导入装配文件并返回各网格的材质 RGBA、透明度与螺纹 UV 统计。
async function readAssemblyMeshes(page, file) {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  return page.evaluate(async bytes => {
    const importer = new window.PartImporter();
    const loaded = await new Promise(resolve => importer.Import('asm.sldasm', 'sldasm', new Uint8Array(bytes).buffer, {
      getDefaultLineMaterialColor: () => new window.OV.Engine.RGBColor(0, 0, 0),
      getDefaultMaterialColor: () => new window.OV.Engine.RGBColor(200, 200, 200),
      onSuccess: () => resolve(true),
      onError: () => resolve(false),
      onComplete: () => {},
    }));
    if (!loaded) return null;
    const model = importer.GetModel();
    return Array.from({length: model.MeshCount()}, (_, m) => {
      const mesh = model.GetMesh(m);
      return Array.from({length: mesh.TriangleCount()}, (_, i) => {
        const tri = mesh.GetTriangle(i);
        const mat = model.GetMaterial(tri.mat);
        const threadV = mat.diffuseMap?.IsValid() ? [tri.u0, tri.u1, tri.u2].map(u => mesh.GetTextureUV(u).y) : null;
        return {
          rgba: [mat.color.r, mat.color.g, mat.color.b, Math.round(mat.opacity * 255)],
          threadV,
        };
      });
    });
  }, [...file]);
}

function triangleComponent(name, rotation, offset, rgb, vertices) {
  return Buffer.concat([
    utf16(name + '-1@root'), Buffer.from([1]),
    Buffer.from(new Float64Array([0, rotation, 0, -rotation, 0, 0, 0, 0, 1, ...offset, 1]).buffer),
    Buffer.alloc(83), utf16('Default'), Buffer.alloc(12), utf16(name), utf16(name + '.SLDPRT'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    triFaceTable(vertices), Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord(rgb),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
  ]);
}

test('SLDASM 点划线贴面斜视时保留长短划和间隙，背面的线不可见', async ({page}) => {
  const blue = [48, 80, 128, 255];
  const data = Buffer.concat([
    Buffer.alloc(68), words(0xfffeff, 1, 3, 1, 4 << 16),
    words(60, 9, 15, 15, 0, 0, 0), Buffer.from([128, 191]), words(99, 0, 0),
    words(68, 12, 0x808080, 0), Buffer.from([128, 191]), words(0xffffffff, 0), utf16('CHAIN'),
    ...[0, -.0005].flatMap((z, i) => {
      const y = .25 + .004 * i;
      return [words(80, 4), Buffer.from(new Float64Array([.240125, y, z, .260125, y, z]).buffer), Buffer.alloc(1)];
    }),
    words(1, 1), Buffer.from([4, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    triangleComponent('plate', 1, [.75, 0, 0], blue.slice(0, 3), [0, 0, 0, 1, 0, 0, 0, 1, 0]),
  ]);
  const raw = nativeZipContainer([['Contents/DisplayLists', data]]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const [surface, hidden, face] = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'chain.sldasm');
    await window.modelViewer.openFile(input, input.name);
    window.modelViewerTest.setOrthographicView({
      center: [250, 250 - .125 * Math.SQRT2, 0], up: [0, Math.SQRT1_2, -Math.SQRT1_2],
      right: [1, 0, 0], size: [128, 128], unit: .25, unlit: true,
    });
    const gl = document.getElementById('viewer').getContext('webgl2');
    // 从线段起点沿投影取 5、7、8、9.5、11 mm，第 64、77 行对应贴面线和背面线，第 70 行只取底色。
    return [64, 77, 70].map(y => [44, 52, 56, 62, 68].map(x => {
      const pixel = new Uint8Array(4);
      gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return [...pixel];
    }));
  }, [...raw]);
  expect(face).toEqual(Array(5).fill(blue));
  expect(hidden).toEqual(face);
  expect([surface[1], surface[3]]).toEqual([blue, blue]);
  // 斜视时灰线和蓝色底面会按多重采样覆盖率混色。
  for (const i of [0, 2, 4]) {
    const [r, g, b] = surface[i];
    expect(r).toBeGreaterThan(blue[0]);
    expect(r).toBeLessThanOrEqual(128);
    const coverage = (r - blue[0]) / (128 - blue[0]);
    expect(Math.abs(g - (blue[1] + coverage * (128 - blue[1])))).toBeLessThanOrEqual(1);
    expect(b).toBe(128);
  }
});

test('SLDASM 同级实例名互为后缀时独立旋转，重叠区域按观察方向遮挡', async ({page}) => {
  // 两个直角三角形分别绕 Z 轴旋转 ±90°。面间隔 0.001 mm，足以区分前后顺序。
  const red = [210, 40, 40], green = [40, 180, 60];
  const data = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    triangleComponent('round_pipe', 1, [.01, 0, .000001], red),
    triangleComponent('pipe', -1, [.004, .01, 0], green),
  ]);
  const raw = nativeZipContainer([['Contents/DisplayLists', data]]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const colors = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'siblings.sldasm');
    await window.modelViewer.openFile(input, input.name);
    const gl = document.getElementById('viewer').getContext('webgl2');
    return [1, -1].map(sign => {
      window.modelViewerTest.setOrthographicView({
        center: [7, 5, 0], up: [0, 1, 0], right: [sign, 0, 0], size: [128, 128], unit: .125, unlit: true,
      });
      // 左右各取一个独占点，中间取重叠点，避免仅检查装配总包围盒。
      return [[3, 1], [11, 9], [7, 5]].map(([x, y]) => {
        const pixel = new Uint8Array(4);
        gl.readPixels(64 + sign * (x - 7) * 8, 64 + (y - 5) * 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return [...pixel.slice(0, 3)];
      });
    });
  }, [...raw]);
  expect(colors).toEqual([[red, green, red], [red, green, green]]);
});

test('SLDASM 正交回放只采集模型像素并保留缺件告警', async ({page, baseURL}, testInfo) => {
  const file = testInfo.outputPath('partial.sldasm');
  const data = assemblyWithReference('缺失外部件');
  writeFileSync(file, data);
  const sha256 = sha256Bytes(data);
  // 合成取景让三角形位于画面中央，告警条在上方的空白区，与几何互不重叠。
  const view = {view: 'front', center: [0, 0, 0], up: [0, 1, 0], right: [1, 0, 0],
    unit: .01, size: [512, 512], unlitPng: true};
  const result = await replayModel(page, baseURL, {file, sha256},
    {engine: ENGINES.EDRAWINGS, frames: [{view}]}, testInfo.outputDir);
  expect(result.summary.warning).toContain('1 个组件缺少可用网格');
  await expect(page.locator('#part_warning')).toBeVisible();
  for (const name of ['front.png', 'front.unlit.png']) {
    const image = PNG.sync.read(readFileSync(testInfo.outputPath('viewer', 'primary', sha256, name)));
    const alpha = image.data.filter((_, i) => i % 4 === 3);
    expect.soft(alpha.subarray(0, 512 * 128).some(a => a > 0)).toBe(false);
    expect(alpha.subarray(512 * 128).some(a => a > 0)).toBe(true);
  }
});

test('SLDPRT 长杆装饰螺纹在两档取景下保留明暗条带和间距', async ({page}) => {
  // 取液压缸拉杆的长度和面纹理缩放，单个长三角面即可观察轴向条带。
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'),
    visualRecord([165, 158, 150]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    triFaceTable([0, 0, 0, .02, 0, 0, 0, .534, 0]), Buffer.alloc(132), words(8, 100, 2, 3),
    Buffer.from(new Float32Array([0, 0, 0, 0, 0, .534]).buffer), Buffer.alloc(48),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([165, 158, 150], 'Thread', 0, 2.3622047244),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
  ]);
  const file = nativeZipContainer([['Contents/DisplayLists', dl]]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const bands = await page.evaluate(async bytes => {
    await window.modelViewer.openFile(new File([new Uint8Array(bytes)], 'rod.sldprt'));
    const gl = document.getElementById('viewer').getContext('webgl2');
    return [2.223365, .555841].map(unit => {
      window.modelViewerTest.setOrthographicView({
        center: [3, 220, 0], up: [0, 1, 0], right: [1, 0, 0],
        size: [64, 160], unit, background: [0, 0, 0, 0],
      });
      const pixels = new Uint8Array(160 * 4);
      gl.readPixels(32, 0, 1, 160, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      const values = pixels.filter((_, i) => i % 4 === 0);
      const min = Math.min(...values), max = Math.max(...values), mid = (min + max) / 2;
      const peaks = values.filter((v, i) => i && values[i - 1] < mid && v >= mid).length;
      return {contrast: max - min, peaks};
    });
  }, [...file]);
  // 同一拉杆在原厂全景缩采样后约每 4.15 像素出现一个亮带，放大后周期约 3.22 像素。
  for (const [i, expected] of [39, 50].entries()) {
    expect.soft(bands[i].contrast).toBeGreaterThan(55);
    expect.soft(Math.abs(bands[i].peaks - expected)).toBeLessThanOrEqual(1);
  }
});

test('SLDPRT 装饰焊缝保留直径和短节间隙', async ({page}) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const points = [0, 0.002, 0.004, 0.006, 0.008].flatMap(x => [x, 0.012, 0]);
  const tangents = points.map((_, i) => i % 3 === 0 ? 1 : 0);
  const weld = Buffer.concat([words(0, 31, 5), Buffer.from(new Float64Array([0.001]).buffer), words(99),
    Buffer.from(new Float64Array([...points, ...tangents]).buffer), utf16('Fillet Weld')]);
  weld.writeUInt32LE(weld.length + 54);
  const dl = Buffer.concat([
    utf16(''), words(1, 3), Buffer.alloc(6), Buffer.from([1, 0]), weld,
    words(1, 1), Buffer.from([2, 0, 255, 255, 1, 0, 16, 0]), Buffer.from('moAmbientLight_c'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'), triFaceTable(),
  ]);
  const file = nativeZipContainer([['Contents/DisplayLists', dl]]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const pixels = await page.evaluate(async bytes => {
    const input = new File([new Uint8Array(bytes)], 'weld.sldprt');
    await window.modelViewer.openFile(input, input.name);
    const gl = document.getElementById('viewer').getContext('webgl2');
    window.modelViewerTest.setOrthographicView({
      center: [4, 12, 0], up: [0, 1, 0], right: [1, 0, 0], size: [128, 128], unit: 0.1, background: [0, 0, 0, 0],
    });
    // 两段的中轴分别在第 54、94 列，半径 10 像素，不能跨越中间的间隔。
    return [[54, 64], [54, 72], [54, 76], [74, 64], [94, 64]].map(([x, y]) => {
      const rgba = new Uint8Array(4);
      gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      return rgba[3];
    });
  }, [...file]);
  expect(errors).toEqual([]);
  expect(pixels).toEqual([255, 255, 0, 0, 255]);
});

test('SLDPRT 内嵌 OLE 图片在切换视角后仍固定在屏幕原位', async ({page}) => {
  const png = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 8;
    const context = canvas.getContext('2d');
    context.fillStyle = '#ff0000';
    context.fillRect(2, 2, 4, 4);
    return canvas.toDataURL().split(',')[1];
  }), 'base64');
  const dl = Buffer.concat([
    Buffer.from(new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]).buffer), Buffer.alloc(67),
    utf16(''), words(1, 3), Buffer.alloc(8), words(1, 1), Buffer.from([2, 0, 255, 255, 1, 0, 16, 0]),
    Buffer.from('moAmbientLight_c'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'), triFaceTable(),
  ]);
  // 图片位于 10 毫米零件的右上角。旋转到侧视图时实体退化为线，图片仍以原取景为准。
  // 让左边框落在整像素边界，避免多重采样把覆盖率混入底板颜色。
  const left = 0.005 + 24 * 0.0105 / 128;
  const green = PNG.sync.read(png);
  for (let i = 0; i < green.data.length; i += 4) {
    green.data[i + 1] = green.data[i];
    green.data[i] = 0;
  }
  const layout = (x1, x2) => Buffer.concat([utf16(''), utf16(''),
    Buffer.from(new Float64Array([x1, 0.009, 0, x2, 0.007, 0]).buffer), Buffer.from([1, 0, 0])]);
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  for (const count of [1, 2]) {
    // 按图号匹配左右两张图片，即使容器中的顺序相反。
    const file = nativeZipContainer([
      ['Contents/DisplayLists', dl],
      ...(count === 2 ? [['OleItemInformation/OLE_Item_Image_1', PNG.sync.write(green)]] : []),
      ['OleItemInformation/OLE_Item_Image_0', png],
      ['OleItemInformation/OLE_Item_Data', Buffer.concat([words(count), layout(left, 0.009),
        ...(count === 2 ? [layout(0.001, 0.010 - left)] : [])])],
    ]);
    const pixels = await page.evaluate(async bytes => {
      const input = new File([new Uint8Array(bytes)], 'picture.sldprt');
      await window.modelViewer.openFile(input, input.name);
      const gl = document.getElementById('viewer').getContext('webgl2');
      return [[1, 0, 0], [0, 0, -1]].flatMap(right => [false, true, false].map(unlit => {
        window.modelViewerTest.setOrthographicView({
          center: [5, 5, 0], up: [0, 1, 0], right, size: [128, 128], unit: 0.2, unlit, background: [0, 0, 0, 0],
        });
        const rgba = new Uint8Array(4);
        // 图片中心为红色，透明留白应显示在不透明的白色底板上，边缘有黑框。
        return [101, 91, 88, 27].map(x => {
          gl.readPixels(x, 101, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
          return [...rgba];
        });
      }));
    }, [...file]);
    for (const view of pixels) {
      expect(view.slice(0, 3)).toEqual([[255, 0, 0, 255], [255, 255, 255, 255], [0, 0, 0, 255]]);
      if (count === 2) expect(view[3]).toEqual([0, 255, 0, 255]);
    }
  }
});

test('SLDPRT 内嵌纹理按原路径匹配并为无 UV 的面生成坐标', async ({page}) => {
  const name = 'C:\\cad\\wood.jpg';
  const jpeg = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 2;
    return canvas.toDataURL('image/jpeg').split(',')[1];
  }), 'base64');
  const texture = Buffer.concat([
    words(1, 0xffffffff), Buffer.from([1, 128]), visualRecord([255, 255, 255], 'texture', 0, 1),
    Buffer.alloc(72), utf16(name), Buffer.alloc(42), utf16(''), words(1, 1, 2, 0), utf16('finish'),
    Buffer.from([3, 255, 255, 255, 0]), Buffer.from(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 0, 0]).buffer),
    words(4), Buffer.from(new Float32Array([0.05, 0]).buffer),
  ]);
  const face = Buffer.concat([triFaceTable(), Buffer.alloc(132), words(8, 100, 2, 0), Buffer.alloc(48)]);
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    face, texture,
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
  ]);
  for (const path of [name, 'D:\\other\\wood.jpg']) {
    const file = nativeZipContainer([
      ['Contents/DisplayLists', dl], ['UserTextures/TextureNameMap', Buffer.concat([words(1), utf16(path)])],
      ['UserTextures/Texture_0', jpeg],
    ]);
    expect(await readFaces(page, file, 'image')).toEqual([path === name ? [...jpeg] : null]);
    if (path === name) {
      const [v] = await readFaces(page, file, 'thread');
      expect(Math.max(...v) - Math.min(...v)).toBeCloseTo(0.2, 5);
    }
  }
  // 装配中几何在独立缓存，图片仍属于主文档，不能在建立局部显示列表时丢失。
  const component = 'plate-1@top';
  const id = words(0x1234, 0x5678);
  const assembly = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 23, 0]), Buffer.from('uoTempAssemblySHDData_c'),
    asmRecordHeader(component, 'C:\\cad\\plate.SLDPRT'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([2, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'), texture,
    Buffer.from([9, 128]), words(1, 0xffffffff), Buffer.from([0, 0]),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
    words(1, 0xffffffff), Buffer.from([1, 128]), visualRecord([192, 192, 192]),
  ]);
  const file = nativeZipContainer([
    ['Contents/DisplayLists', assembly],
    ['UserTextures/TextureNameMap', Buffer.concat([words(1), utf16(name)])], ['UserTextures/Texture_0', jpeg],
    ['FaceTessellations/Directory', Buffer.concat([utf16(component), Buffer.alloc(20), id, utf16('000-000-001'), Buffer.alloc(8)])],
    ['FaceTessellations/000-000-001', Buffer.concat([words(0), id, words(0), face, Buffer.from([9, 128]), triFaceTable(), Buffer.alloc(196)])],
  ]);
  const [[mapped, plain]] = await readAssemblyMeshes(page, file);
  expect(mapped.threadV).toHaveLength(3);
  expect(plain.threadV).toBeNull();
});

test('SLDPRT 渲染视觉缩放螺纹并拆分局部装饰螺纹的未攻丝区域', async ({page}) => {
  const splitPos = new Float32Array([
    0, 0.005, 0, 0.01, 0.005, 0, 0, 0.02, 0,
    0, 0, 0, 0.01, 0, 0, 0, 0.005, 0,
  ]);
  const splitNorm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'),
    visualRecord([0, 255, 255]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([2, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    // Face 0: 整面装饰螺纹，缩放系数为 2，轴向长度 10 毫米。
    triFaceTable(), Buffer.alloc(132), words(8, 100, 2, 3),
    Buffer.from(new Float32Array([0, 0, 0, 0.01, 0, 0]).buffer), Buffer.alloc(48),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([165, 158, 150], 'Thread', 0, 2.0),
    // Face 1: 局部装饰螺纹，缩放系数为 4，含拆分网格 [2,0,0,0,1,0,0,0] 与单状态 VisualStates 共存
    Buffer.from([5, 0x80]), triFaceTable([0, 0, 0, 0.01, 0, 0, 0, 0.02, 0]),
    Buffer.alloc(132), words(8, 100, 2, 6),
    Buffer.from(new Float32Array([0, 0.005, 0, 0.02, 0, 0.005, 0, 0, 0, 0, 0, 0]).buffer),
    words(1, 12, 100, 2, 0, 12, 100, 2, 0, 0, 1, 2, 2, 4, 100, 2, 2, 1, 1, 4, 100, 1, 2, 1, 0, 2, 4, 8, 2, 2, 3, 3, 12, 100, 2, 6),
    Buffer.from(splitPos.buffer), words(12, 100, 2, 6), Buffer.from(splitNorm.buffer),
    Buffer.alloc(32), words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([165, 158, 150], 'Thread', 0, 4.0),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
  ]);
  const vs = Buffer.concat([Buffer.from('visStateKeyData_c'), Buffer.alloc(8), words(1, 0, 1, 0)]);
  const file = nativeZipContainer([
    ['Contents/DisplayLists', dl],
    ['ThirdPtyStore/VisualStates', vs],
  ]);
  const threads = await readFaces(page, file, 'thread');
  const colors = await readFaces(page, file, 'rgba');
  expect(threads).toHaveLength(3);
  expect(Math.max(...threads[0])).toBeCloseTo(4.7267, 3);
  expect(threads[1]).toBeNull();
  expect(colors[1]).toEqual([0, 255, 255, 255]);
  expect(Math.max(...threads[2])).toBeCloseTo(18.9067, 3);
});

test('SLDASM 兼容原生容器中的 UTF-8 非 ASCII 成员名', async ({page}) => {
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 64, 32]),
    Buffer.from([255, 255, 1, 0, 23, 0]), Buffer.from('uoTempAssemblySHDData_c'),
    asmRecordHeader('finger-1@top', 'C:\\cad\\finger.SLDPRT'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    triFaceTable(), Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([0, 0]),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([192, 64, 32]),
  ]);
  const valid = nativeZipContainer([
    ['Contents/DisplayLists', dl],
    ['ImportedComp/Finger pad 指腹 L5325.SLDPRT', Buffer.from('imported-part-payload')],
  ]);
  const meshes = await readAssemblyMeshes(page, valid);
  expect(meshes).toHaveLength(1);
  expect(meshes[0][0].rgba).toEqual([192, 64, 32, 255]);

  // 破坏中央目录中 UTF-8 成员名与本地头的一致性时，必须拒绝解码。
  const tampered = Buffer.from(valid);
  const needle = Buffer.from('指腹', 'utf8').map(b => ((b << 4) | (b >> 4)) & 0xff);
  const last = tampered.lastIndexOf(needle);
  tampered[last] ^= 0x10;
  expect(await readAssemblyMeshes(page, tampered)).toBeNull();
});

test('SLDASM 还原独立面缓存的逐面外观、透明度与装饰螺纹', async ({page}) => {
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 23, 0]), Buffer.from('uoTempAssemblySHDData_c'),
    asmRecordHeader('clamp-1@top', 'C:\\cad\\clamp.SLDPRT'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([2, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([220, 40, 40]),
    Buffer.from([9, 0x80]), words(1, 0xffffffff), Buffer.from([0, 0]),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([1, 0x80]), visualRecord([40, 180, 60]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([202, 209, 238]),

    Buffer.from([3, 0x80]), asmRecordHeader('cover-1@top', 'C:\\cad\\cover.SLDPRT'),
    Buffer.from([5, 0x80, 1, 0, 7, 0x80, 1, 0, 9, 0x80]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([128, 128, 255], '', 0.75),
    Buffer.from([13, 0x80, 0, 0]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([128, 128, 255], '', 0),

    Buffer.from([3, 0x80]), asmRecordHeader('bolt-1@top', 'C:\\cad\\bolt.SLDPRT'),
    Buffer.from([5, 0x80, 1, 0, 7, 0x80, 1, 0, 9, 0x80]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([165, 158, 150], 'Thread', 0, 4.0),
    Buffer.from([13, 0x80, 0, 0]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([200, 200, 200]),
  ]);
  const ids = [words(0x1111, 0x2222), words(0x3333, 0x4444), words(0x5555, 0x6666)];
  const dir = Buffer.concat([
    utf16('clamp-1@top'), Buffer.alloc(20), ids[0], utf16('000-000-001'), Buffer.alloc(8),
    utf16('cover-1@top'), Buffer.alloc(20), ids[1], utf16('000-000-001'), Buffer.alloc(8),
    utf16('bolt-1@top'), Buffer.alloc(20), ids[2], utf16('000-000-001'), Buffer.alloc(8),
  ]);
  const cache = Buffer.concat([
    words(0), ids[0], words(0), triFaceTable(), Buffer.alloc(196), Buffer.from([9, 0x80]), triFaceTable(), Buffer.alloc(196),
    words(0), ids[1], words(0), triFaceTable(), Buffer.alloc(196),
    words(0), ids[2], words(0), triFaceTable(), Buffer.alloc(132), words(8, 100, 2, 3),
    Buffer.from(new Float32Array([0, 0, 0, 0.008, 0, 0]).buffer), Buffer.alloc(48),
  ]);
  const file = Buffer.concat([
    words(1, 0x4000000),
    block('Contents/DisplayLists', dl),
    block('FaceTessellations/Directory', dir),
    block('FaceTessellations/000-000-001', cache),
  ]);
  const meshes = await readAssemblyMeshes(page, file);
  expect(meshes).toHaveLength(3);
  const allTris = meshes.flat();
  expect(allTris.some(t => t.rgba[0] === 220 && t.rgba[1] === 40 && t.rgba[2] === 40 && t.rgba[3] === 255)).toBe(true);
  expect(allTris.some(t => t.rgba[0] === 40 && t.rgba[1] === 180 && t.rgba[2] === 60 && t.rgba[3] === 255)).toBe(true);
  expect(allTris.some(t => t.rgba[0] === 128 && t.rgba[1] === 128 && t.rgba[2] === 255 && Math.abs(t.rgba[3] - 64) <= 2)).toBe(true);
  const threadTri = allTris.find(t => t.threadV !== null);
  expect(threadTri).toBeTruthy();
  expect(Math.max(...threadTri.threadV)).toBeCloseTo(7.5627, 3);

  // 组件默认外观设为半透明时，面和实体各自保留原色，同时应能透过它们看到内部构件。
  const transparent = Buffer.from(dl);
  const at = transparent.indexOf(visualRecord([202, 209, 238]));
  expect(at).toBeGreaterThan(0);
  visualRecord([202, 209, 238], '', 0.5).copy(transparent, at);
  // 透明组件上的装饰螺纹不能用不透明贴图挡住内壁。
  const bolt = transparent.indexOf(visualRecord([200, 200, 200]));
  expect(bolt).toBeGreaterThan(0);
  visualRecord([200, 200, 200], '', 0.75).copy(transparent, bolt);
  const translucent = await readAssemblyMeshes(page, Buffer.concat([
    words(1, 0x4000000), block('Contents/DisplayLists', transparent),
    block('FaceTessellations/Directory', dir), block('FaceTessellations/000-000-001', cache),
  ]));
  expect(translucent.flat()).toContainEqual({rgba: [165, 158, 150, 64], threadV: null});
  expect(translucent.flat().map(t => t.rgba)).toEqual(expect.arrayContaining([
    [220, 40, 40, 128], [40, 180, 60, 128], [128, 128, 255, 64],
  ]));
});

test('SLDASM 组件尾部双显示状态带零尾标时保留两种状态共用的蓝色', async ({page}) => {
  const blue = Buffer.concat([Buffer.from([1, 0x80]), visualRecord([0, 0, 255])]);
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 23, 0]), Buffer.from('uoTempAssemblySHDData_c'),
    asmRecordHeader('shell-1@top', 'C:\\cad\\shell.SLDPRT'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    triFaceTable(), Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([0, 0]),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
    // 两个状态均为蓝色，前一条外观的 -1 和下一状态号 2 之间还有两个零字段。
    words(2, 1), blue, words(0xffffffff, 0, 0, 2), blue,
  ]);
  const meshes = await readAssemblyMeshes(page, Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', dl)]));
  expect(meshes.flat().map(t => t.rgba)).toEqual([[0, 0, 255, 255]]);
});

test('SLDASM 跨组件与子装配保留内联面外观引用及组件级透明覆盖', async ({page}) => {
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 26, 0]), Buffer.from('uoTempSubAssemblySHDData_c'), utf16('sub-1@top'),
    Buffer.from([255, 255, 1, 0, 23, 0]), Buffer.from('uoTempAssemblySHDData_c'),
    asmRecordHeader('sub-1@top/wing1-1@sub', 'C:\\cad\\w1.SLDPRT'),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([2, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    // Face 0 (id=12) 定义红外观 id=13 (0x000d)，Face 1 (id=14) 继承
    triFaceTable(), Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([177, 25, 25]),
    Buffer.from([11, 0x80]), triFaceTable(), Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([0, 0]),
    // uoBodyPropInfo_c class=15 (0x800f), obj=16 -> 引用 id=13，组件尾外观 id=17
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([13, 0]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([202, 209, 238]),

    // 中间插入空 MirrorComponent (obj=18, empty part obj=19) 与子装配记录 (obj=20)
    Buffer.from([5, 0x80]), asmRecordHeader('sub-1@top/Mirror-1@sub', 'C:\\cad\\m.SLDPRT'),
    Buffer.from([0, 0, 0, 0, 0xff, 0xfe, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 0x80, 0, 0]),
    Buffer.from([3, 0x80]), utf16('sub-2@top'),

    // wing2-1 (obj=21 asm, 22 part, 23 body, 24 face0 -> 跨组件引用 id=13)
    Buffer.from([5, 0x80]), asmRecordHeader('sub-2@top/wing2-1@sub', 'C:\\cad\\w2.SLDPRT'),
    Buffer.from([7, 0x80, 1, 0, 9, 0x80, 1, 0, 11, 0x80]),
    // 浮点通道中间出现 0f 80，不能将面截断或把紧随其后的字节当成新外观。
    triFaceTable(), Buffer.alloc(128), words(1, 8, 100, 2, 0, 1, 12, 100, 2, 0, 12, 100, 2, 0, 1),
    words(4, 100, 2, 3, 0, 0, 0x3f800000), words(4, 100, 2, 3, 0x40800fdb, 0x40800fcc, 0),
    words(0, 0, 1, 0xffffffff), Buffer.from([13, 0]),
    Buffer.from([15, 0x80, 0, 0]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([127, 127, 127]),

    // shell-1: 包围盒后带组件级半透明白色覆盖 (transp=0.65 => alpha≈89)
    Buffer.from([5, 0x80]), asmRecordHeader('sub-2@top/shell-1@sub', 'C:\\cad\\shell.SLDPRT', visualRecord([255, 255, 255], '', 0.65)),
    Buffer.from([7, 0x80, 1, 0, 9, 0x80, 1, 0, 11, 0x80]),
    triFaceTable(), Buffer.alloc(196), words(1, 0xffffffff), Buffer.from([0, 0]),
    Buffer.from([15, 0x80, 0, 0]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([202, 209, 238]),
  ]);
  const file = Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', dl)]);
  const meshes = await readAssemblyMeshes(page, file);
  expect(meshes).toHaveLength(3);
  const redCount = meshes.flat().filter(t => t.rgba[0] === 177 && t.rgba[1] === 25 && t.rgba[2] === 25 && t.rgba[3] === 255).length;
  expect(redCount).toBe(3);
  const translucentWhite = meshes.flat().filter(t => t.rgba[0] === 255 && t.rgba[1] === 255 && t.rgba[2] === 255 && Math.abs(t.rgba[3] - 89) <= 2).length;
  expect(translucentWhite).toBe(1);
});

test('SLDPRT 双显示状态的内联渲染外观可用零尾部衔接', async ({page}) => {
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([153, 153, 153]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    triFaceTable(), Buffer.alloc(196), words(2, 1), Buffer.from([51, 128]),
    visualRecord([192, 192, 255]), Buffer.alloc(12), words(2), Buffer.from([51, 128]),
    visualRecord([51, 51, 51], 'texture'),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
  ]);
  const states = Buffer.concat([Buffer.from('visStateKeyData_c'), words(5, 1, 1, 0, 2, 1)]);
  const file = Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', dl), block('ThirdPtyStore/VisualStates', states)]);
  expect(await readFaces(page, file)).toEqual([[51, 51, 51, 255]]);
});

test('SLDPRT 识别带 p2m 材质路径的渲染外观色与无单状态时的双状态一致继承面', async ({page}) => {
  const scalars = Buffer.from(new Float64Array([1, 1, 0.5, 0.3125, 0, 0]).buffer);
  const p2mVisual = Buffer.concat([
    Buffer.from([0, 0, 0, 0]), Buffer.alloc(8),
    utf16(''), utf16('Steel'), scalars,
    words(1), Buffer.alloc(104),
    utf16('C:\\data\\graphics\\materials\\metal\\steel\\satin finish stainless steel.p2m'),
    Buffer.alloc(46),
    Buffer.from([255, 254, 255, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
    words(51, 0),
    utf16('satinfinishstainlesssteel'),
    Buffer.from([2, 0xff, 0xf2, 0xe8, 0]),
  ]);
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), p2mVisual,
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    triFaceTable(), Buffer.alloc(196),
    // 双状态均继承 (0, 0)，不提供 VisualStates（模拟多配置零件）
    Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0]),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
  ]);
  const file = Buffer.concat([words(1, 0x4000000), block('Contents/DisplayLists', dl)]);
  const faces = await readFaces(page, file, 'rgba');
  expect(faces).toEqual([[255, 242, 232, 255]]);
});

test('SLDASM 装配级组件外观覆盖优先于独立面缓存中的零件逐面颜色', async ({page}) => {
  const dl = Buffer.concat([
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('moVisualProperties_c'), visualRecord([192, 192, 192]),
    Buffer.from([255, 255, 1, 0, 23, 0]), Buffer.from('uoTempAssemblySHDData_c'),
    asmRecordHeader('ring-1@top', 'C:\\cad\\ring.SLDPRT', visualRecord([0xbc, 0xc1, 0xc9])),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempPartTessData_c'), Buffer.from([1, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempBodyTessData_c'), Buffer.from([2, 0]),
    Buffer.from([255, 255, 1, 0, 20, 0]), Buffer.from('uoTempFaceTessData_c'),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([0, 255, 0]),
    Buffer.from([10, 0x80]), words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([0, 255, 0]),
    Buffer.from([255, 255, 1, 0, 16, 0]), Buffer.from('uoBodyPropInfo_c'), Buffer.from([0, 0]),
    words(1, 0xffffffff), Buffer.from([1, 0x80]), visualRecord([0, 255, 0]),
  ]);
  const id = words(0x4444, 0x5555);
  const dir = Buffer.concat([utf16('ring-1@top'), Buffer.alloc(20), id, utf16('000-000-001'), Buffer.alloc(8)]);
  const cache = Buffer.concat([
    words(0), id, words(0), triFaceTable(), Buffer.alloc(196),
    Buffer.from([10, 0x80]), triFaceTable(), Buffer.alloc(196),
  ]);
  const file = Buffer.concat([
    words(1, 0x4000000),
    block('Contents/DisplayLists', dl),
    block('FaceTessellations/Directory', dir),
    block('FaceTessellations/000-000-001', cache),
  ]);
  const meshes = await readAssemblyMeshes(page, file);
  expect(meshes).toHaveLength(1);
  expect(meshes[0].map(t => t.rgba)).toEqual([
    [188, 193, 201, 255],
    [188, 193, 201, 255],
  ]);
});
