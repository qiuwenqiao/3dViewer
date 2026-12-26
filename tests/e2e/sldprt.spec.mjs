//////////////////////////////////////////////////////////////////////////
//Desc:  用最小 SolidWorks 显示列表验证实际 WASM 解码、面外观和查看器材质。
import {test, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {deflateSync} from 'fflate';
import {crc32, deflateSync as zlib, inflateRawSync} from 'node:zlib';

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
//Result: SLDPRT 文件字节
function displayPart(padding, corrupt = false, multiple = false, legacy = false, thread = false) {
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
    Buffer.from(new Float64Array([1, 1, 0.5, 0.3, 0.6, 0]).buffer),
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
      if (property === 'thread') {
        const t = mesh.GetTriangle(i);
        return mat.diffuseMap?.IsValid() ? [t.u0, t.u1, t.u2].map(u => mesh.GetTextureUV(u).y) : null;
      }
      if (property === 'sides') return mat.doubleSided !== false;
      return [mat.color.r, mat.color.g, mat.color.b, Math.round(mat.opacity * 255)];
    });
  }, {bytes: Array.from(file), property});
}

test('SLDPRT 不透明面保留原始 sRGB，复用外观与带纹理名称的透明材质分开绑定', async ({page}) => {
  const faces = await readFaces(page, displayPart(Buffer.alloc(0)));
  expect.soft(faces?.[0]).toEqual([192, 0, 0, 255]);
  expect.soft(faces?.[1]).toEqual([192, 0, 0, 255]);
  expect(faces?.[2]).toEqual([48, 80, 128, 102]);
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

test('SLDPRT 封闭实体的透明材质只混合正面，独立显示面保留双面', async ({page}) => {
  const display = displayPart(Buffer.alloc(0));
  const solid = readFileSync(new URL('../fixtures/smd-button.sldprt', import.meta.url));
  expect(await readFaces(page, display, 'sides')).toEqual([true, true, true]);
  expect(await readFaces(page, Buffer.concat([solid, display.subarray(8)]), 'sides')).toEqual([true, true, false]);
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
    [2, 'DisplayLists__ZLB', 2, free, 2, 4096],
  ]) {
    const at = 1024 + index * 128;
    Buffer.from(name, 'utf16le').copy(file, at);
    file.writeUInt16LE(2 * (name.length + 1), at + 64);
    file[at + 66] = type;
    file[at + 67] = 1;
    words(free, free, child).copy(file, at + 68);
    words(start, size).copy(file, at + 116);
  }
  Buffer.concat(stream).copy(file, 1536);
  return file;
}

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
