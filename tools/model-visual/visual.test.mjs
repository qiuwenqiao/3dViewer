//////////////////////////////////////////////////////////////////////////
//Desc:  验证三维视觉回归套件的格式路由、正交投影矩阵校验、分层图像比对（轮廓/孔洞/本征色）与复核台账状态机。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {validateHost, validateFrame, views} from './inventor/validate.mjs';
import {PNG} from 'pngjs';
import {BACKGROUND_RGB, ENGINES, enginesCompatible, formatRule, isEdrawingsEngine, orthonormalBasis} from './formats.mjs';
import {classifyForeground, compareModelImages} from './compare.mjs';
import {detectCadUnitScaleToMm, verifyProjection} from './replay.mjs';
import {decideFrame, indexReviews, summarizeFrames} from './policy.mjs';
import {checkDefaultUpOrientation} from './audit.mjs';

function makeSolidImage(w, h, drawFn) {
  const png = new PNG({width: w, height: h});
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const rgba = drawFn(x, y) || [...BACKGROUND_RGB, 255];
      png.data[i] = rgba[0];
      png.data[i + 1] = rgba[1];
      png.data[i + 2] = rgba[2];
      png.data[i + 3] = rgba[3] ?? 255;
    }
  }
  return png;
}

test('formatRule 按三维格式精确路由主基准与双核仲裁基准，并拒绝暂未启用的 3dm', () => {
  assert.equal(formatRule('gear.SLDPRT').primary, ENGINES.EDRAWINGS);
  assert.equal(formatRule('gear.SLDPRT').expectedUp, 'Y');
  assert.equal(formatRule('assy.step').primary, ENGINES.EDRAWINGS);
  assert.equal(formatRule('assy.step').alternate, ENGINES.FREECAD);
  for (const ext of ['sldprt', 'sldasm', 'step', 'stp', 'igs', 'iges']) {
    assert.equal(formatRule('part.' + ext).primary, 'eDrawings 2027');
  }
  assert.equal(isEdrawingsEngine('eDrawings 2027'), true);
  assert.equal(enginesCompatible('eDrawings 2027', ENGINES.EDRAWINGS), true);
  assert.equal(enginesCompatible('Blender 4.2', ENGINES.EDRAWINGS), false);
  assert.equal(formatRule('helmet.glb').primary, ENGINES.BLENDER);
  assert.equal(formatRule('house.ifc').primary, ENGINES.FREECAD);
  assert.equal(formatRule('part.3mf').primary, ENGINES.F3D);
  assert.deepEqual(formatRule('part.IPT'), {
    extension: 'ipt', primary: 'Inventor 2027.2 Read-Only', alternate: null,
    expectedUp: 'Y', viewerUnitScale: 1, space: 'file',
  });
  assert.throws(() => formatRule('curve.3dm'), /未启用或不支持/);
});

//////////////////////////////////////////////////////////////////////////
//Desc:  正视与右视时，竖轴字母超出图标主体，但旁边的细小几何仍属于模型。
test('eDrawings 竖轴字母不会计入薄草图的前景像素', () => {
  for (const size of [512, 2048]) {
    const image = makeSolidImage(128, size, (x, y) => {
      if ([59, 60, 65, 66].includes(x) && y === size - 119) return [0, 0, 255, 255];
      return null;
    });
    assert.equal(classifyForeground(image).ink, 4);
    assert.equal(classifyForeground(image, {excludeEdrawingsTriad: true}).ink, 2);
  }
});

//////////////////////////////////////////////////////////////////////////
//Desc:  明细表的拖动手柄随视角移动，手柄旁的真实表格线和普通方框仍须检查。
test('仅排除 eDrawings 原厂图中完整的明细表四向手柄', () => {
  const options = {engine: ENGINES.EDRAWINGS};
  const black = [0, 0, 0], white = [255, 255, 255];
  for (const [left, top] of [[128, 32], [180, 90]]) {
    const table = (x, y) => x >= left + 14 && x < left + 74 &&
      (y === top + 14 || y === top + 26 || y === top + 38) ? black : null;
    const viewer = makeSolidImage(256, 256, table);
    const reference = arrows => makeSolidImage(256, 256, (x, y) => {
      const u = x - left, v = y - top;
      if (u < 0 || u >= 14 || v < 0 || v >= 14) return table(x, y);
      if (u === 0 || u === 13 || v === 0 || v === 13) return black;
      if (arrows && (u === 6 || u === 7 || v === 6 || v === 7)) return [32, 32, 64];
      if (arrows && (([2, 11].includes(u) && [5, 8].includes(v)) ||
        ([5, 8].includes(u) && [2, 11].includes(v)))) return [96, 96, 128];
      return white;
    });
    const native = reference(true);
    const result = compareModelImages(native, viewer, options);
    assert.equal(result.passed, true);
    assert.equal(result.metrics.nativeInk, 180);
    assert.ok(compareModelImages(reference(false), viewer, options).findings.missing);
    assert.ok(compareModelImages(native, viewer, {engine: ENGINES.FREECAD}).findings.missing);
    assert.ok(compareModelImages(viewer, native, options).findings.extra);
    const damaged = makeSolidImage(256, 256, (x, y) => y === top + 14 ? null : table(x, y));
    assert.ok(compareModelImages(native, damaged, options).findings.missing);
  }
});

//////////////////////////////////////////////////////////////////////////
//Desc:  深蓝背光面与固定背景仅差少量色阶，仍需分清对应面、真实孔洞及多画区域。
test('eDrawings 深蓝背光面参与轮廓和孔洞比对', () => {
  const options = {engine: ENGINES.EDRAWINGS};
  const native = makeSolidImage(256, 256, (x, y) =>
    x >= 128 && x < 192 && y >= 64 && y < 128 ? [17, 34, 59] : null);
  const viewer = makeSolidImage(256, 256, (x, y) =>
    x >= 128 && x < 192 && y >= 64 && y < 128 ? [30, 60, 104] : [0, 0, 0, 0]);
  assert.equal(compareModelImages(native, viewer, options).passed, true);
  const damaged = makeSolidImage(256, 256, (x, y) => {
    if (x >= 144 && x < 160 && y >= 80 && y < 96) return [0, 0, 0, 0];
    return x >= 128 && x < 208 && y >= 64 && y < 128 ? [30, 60, 104] : [0, 0, 0, 0];
  });
  const {findings} = compareModelImages(native, damaged, options);
  assert.ok(findings.missing && findings.extra);
});

//////////////////////////////////////////////////////////////////////////
//Desc:  透明壳体在原厂图中接近底色，回放图中只有约一成不透明度，两侧都不能丢弃。
test('eDrawings 能识别低不透明度外壳的保留、丢失和多画', () => {
  const options = {engine: ENGINES.EDRAWINGS};
  const native = makeSolidImage(256, 256, (x, y) => {
    if (x < 128 || x >= 192 || y < 64 || y >= 128) return null;
    return x < 160 ? [120, 120, 120] : [41, 51, 67];
  });
  for (const end of [160, 192, 224]) {
    const viewer = makeSolidImage(256, 256, (x, y) => {
      // 斜视文字的采样尾迹会在原厂未着色的区域留下极低覆盖率的像素。
      if (x >= 128 && x < 192 && y >= 144 && y < 147) return [191, 191, 191, 12];
      if (x < 128 || x >= end || y < 64 || y >= 128) return [0, 0, 0, 0];
      return x < 160 ? [120, 120, 120] : [142, 142, 142, 25];
    });
    const result = compareModelImages(native, viewer, options);
    assert.equal(result.passed, end === 192);
    if (end === 160) assert.ok(result.findings.missing);
    if (end === 224) assert.ok(result.findings.extra);
  }
});

//////////////////////////////////////////////////////////////////////////
//Desc:  两端着色采样相差一个像素时，窄齿和中心线仍保留两侧颜色。变色和丢线必须单独检出。
test('着色比图区分相邻分色边的采样错位和细线失色', () => {
  const cyan = [34, 210, 210];
  const purple = [155, 0, 155];
  const gray = [128, 128, 128];
  // 每个区块有多条交界线，逐像素比较会把相邻材质误认为整片失色。
  const stripes = (shift, line, tooth) => makeSolidImage(192, 192, (x, y) => {
    if (x < 32 || x >= 160 || y < 32 || y >= 160) return null;
    const k = (x - shift) % 16;
    if (k === 4) return line;
    return k >= 8 && k < 12 ? tooth : cyan;
  });
  const native = stripes(0, gray, purple);
  const shifted = stripes(1, gray, [110, 0, 110]);
  assert.equal(compareModelImages(native, shifted).passed, true);
  assert.ok(compareModelImages(native, shifted, {radius: 0}).findings.color);
  for (const changed of [stripes(1, cyan, purple), stripes(1, gray, gray), stripes(1, gray, [240, 50, 0])]) {
    assert.ok(compareModelImages(native, changed).findings.color);
    assert.ok(compareModelImages(changed, native).findings.color);
  }
});

//////////////////////////////////////////////////////////////////////////
//Desc:  灰色细线在棕色表面移动一格时，两侧仍能看到相同底色，局部 RGB 跨度小于 64。
test('着色比图核实低反差细线的线心和两侧底色，保留缺线、改色与错位告警', () => {
  const bronze = [136, 110, 81];
  const gray = [128, 128, 128];
  const stripe = (offset, line = gray, fringe = false) => makeSolidImage(128, 128, (x, y) => {
    const distance = Math.abs(y % 16 - 8 - offset);
    if (distance === 0) return line;
    return fringe && distance === 1 ? [134, 115, 93] : bronze;
  });
  const native = stripe(0);
  const shifted = stripe(-1, gray, true);
  for (const [a, b] of [[native, shifted], [shifted, native]]) {
    assert.equal(compareModelImages(a, b).passed, true);
    assert.ok(compareModelImages(a, b, {radius: 0}).findings.color);
  }
  for (const other of [stripe(0, bronze), stripe(-1, [90, 120, 153]), stripe(-1, [120, 120, 120]), stripe(2)]) {
    assert.ok(compareModelImages(native, other).findings.color);
    assert.ok(compareModelImages(other, native).findings.color);
  }
});

test('compareModelImages 容许不同引擎的光照明暗梯度与左下角 eDrawings 坐标轴，准确捕获缺面与颜色丢失', () => {
  // 原生图：金色矩形零件（带明暗渐变）+ 左下角 eDrawings 坐标轴噪点
  const native = makeSolidImage(256, 256, (x, y) => {
    if (x < 90 && y > 180) return [255, 0, 0, 255]; // 模拟 eDrawings 左下角 Triad
    if (x >= 70 && x <= 190 && y >= 60 && y <= 170) {
      const shade = 0.65 + 0.35 * ((x - 70) / 120);
      return [Math.round(230 * shade), Math.round(180 * shade), Math.round(50 * shade), 255];
    }
    return null;
  });

  // 查看器图 1：不同光照方向的金色同轮廓矩形（带 1px 边缘偏移）-> 应判定一致
  const viewerMatched = makeSolidImage(256, 256, (x, y) => {
    if (x >= 71 && x <= 190 && y >= 60 && y <= 171) {
      const shade = 0.70 + 0.25 * ((171 - y) / 111);
      return [Math.round(225 * shade), Math.round(176 * shade), Math.round(48 * shade), 255];
    }
    return null;
  });
  const okRes = compareModelImages(native, viewerMatched, {engine: ENGINES.EDRAWINGS});
  assert.equal(okRes.passed, true, JSON.stringify(okRes.findings));

  // 查看器图 2：轮廓正确但丢失零件颜色退化为默认浅灰 -> 应捕获 color 差异
  const viewerGray = makeSolidImage(256, 256, (x, y) => {
    if (x >= 70 && x <= 190 && y >= 60 && y <= 170) {
      return [190, 192, 195, 255];
    }
    return null;
  });
  const colorRes = compareModelImages(native, viewerGray, {engine: ENGINES.EDRAWINGS});
  assert.equal(colorRes.passed, false);
  assert.ok(colorRes.findings.color?.regions > 0);

  // 查看器图 3：中间缺失一块 20x20 孔洞 -> 应捕获 missing 差异
  const viewerHole = makeSolidImage(256, 256, (x, y) => {
    if (x >= 115 && x <= 140 && y >= 100 && y <= 125) return null;
    if (x >= 70 && x <= 190 && y >= 60 && y <= 170) {
      return [210, 165, 45, 255];
    }
    return null;
  });
  const holeRes = compareModelImages(native, viewerHole, {engine: ENGINES.EDRAWINGS});
  assert.equal(holeRes.passed, false);
  assert.ok(holeRes.findings.missing?.regions > 0);

  // 无光照纯色通道：容许高频贴图边缘 1px 采样微移，同时严格捕获面颜色错误
  const makeStripedUnlit = shiftX =>
    makeSolidImage(256, 256, (x, y) => {
      if (x < 70 || x > 190 || y < 60 || y > 170) return [0, 0, 0, 0];
      return ((x + shiftX) >> 2) % 2 === 0 ? [240, 240, 240, 255] : [25, 25, 25, 255];
    });
  const unlitShiftOk = compareModelImages(makeStripedUnlit(0), makeStripedUnlit(1), {
    engine: ENGINES.BLENDER,
    nativeUnlitImg: makeStripedUnlit(0),
    viewerUnlitImg: makeStripedUnlit(1),
  });
  assert.equal(unlitShiftOk.passed, true, JSON.stringify(unlitShiftOk.findings));

  // 平面模型侧视零厚度空画面 (planarEdgeOn) 应正常放行
  const emptyRgba = makeSolidImage(128, 128, () => [0, 0, 0, 0]);
  const planarOk = compareModelImages(emptyRgba, emptyRgba, {planarEdgeOn: true});
  assert.equal(planarOk.passed, true);
});

test('verifyProjection 严格核对三维世界坐标到画布像素的正交轴向与中心', () => {
  const {right, up} = orthonormalBasis([1, 1, 1], [0, 1, 0]);
  const unit = 0.5;
  const center = [10, 20, 30];
  const w = 512, h = 512;
  const ox = w / 2 - (right[0] * center[0] + right[1] * center[1] + right[2] * center[2]) / unit;
  const oy = h / 2 + (up[0] * center[0] + up[1] * center[1] + up[2] * center[2]) / unit;
  const actual = {
    rect: [0, 0, w, h],
    size: [w, h],
    pixelRatio: 1,
    x: [right[0] / unit, right[1] / unit, right[2] / unit, ox],
    y: [-up[0] / unit, -up[1] / unit, -up[2] / unit, oy],
  };
  verifyProjection({view: 'iso', size: [w, h], center, right, up, unit}, actual);
  assert.throws(
    () =>
      verifyProjection(
        {view: 'iso', size: [w, h], center, right, up, unit},
        {...actual, x: [actual.x[0], actual.x[1], actual.x[2], ox + 2.0]},
      ),
    /投影中心偏移/,
  );
});

test('checkDefaultUpOrientation 捕获 SolidWorks 零件被按 Z-up 错误旋转 90 度的问题', () => {
  const sldRule = formatRule('bracket.sldprt');
  assert.equal(checkDefaultUpOrientation(sldRule, {upVector: [0, 0, 0, 1]}), null);
  assert.match(
    checkDefaultUpOrientation(sldRule, {upVector: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2]}),
    /默认上方向错误/,
  );
});

test('2025 的历史复核可读取，但不能用于批准 2027 的新差异', () => {
  const id = 'b'.repeat(64), view = 'top';
  const evidence = {id, view, engine: 'eDrawings 2025'};
  const reviews = indexReviews([{evidence, category: 'minor-rendering', approved: true,
    reviewer: 'swz', reason: '边界抗锯齿'}]);
  const frame = {id, view, status: 'pending', evidence};
  assert.equal(decideFrame(frame, reviews).status, 'reviewed');
  assert.equal(decideFrame({...frame, evidence: {...evidence, engine: 'eDrawings 2027'}}, reviews).status, 'pending');
});

//////////////////////////////////////////////////////////////////////////
//Desc:  同一区块内整片失色与换色可能有相同的坐标和峰值，复核结论只能用于核过的回放图。
test('回放图改变但差异摘要相同时重新要求复核', () => {
  const id = 'd'.repeat(64), view = 'front';
  const native = makeSolidImage(64, 64, () => [180, 0, 0]);
  const frames = [[128, 128, 128], [0, 0, 180]].map(color => {
    const image = makeSolidImage(64, 64, () => color);
    const {findings, regions} = compareModelImages(native, image);
    assert.ok(findings.color);
    const viewer = createHash('sha256').update(PNG.sync.write(image)).digest('hex');
    return {id, view, viewer, status: 'pending', evidence: {id, view, engine: ENGINES.EDRAWINGS, findings, regions}};
  });
  assert.deepEqual(frames[0].evidence, frames[1].evidence);
  const row = {reviewer: 'swz', category: 'minor-rendering', approved: true, reason: '复核记录匹配测试',
    evidence: frames[0].evidence, viewer: frames[0].viewer};
  const reviews = indexReviews([row]);
  assert.equal(decideFrame(frames[0], reviews).status, 'reviewed');
  assert.equal(decideFrame(frames[1], reviews).status, 'pending');
  assert.equal(decideFrame({...frames[0], viewer: undefined}, reviews).status, 'pending');
  const updated = indexReviews([row, {...row, viewer: frames[1].viewer}], [row]);
  assert.equal(decideFrame(frames[1], updated).status, 'reviewed');
  const defect = {...row, viewer: frames[1].viewer, category: 'defect', approved: false};
  assert.equal(decideFrame(frames[0], indexReviews([row, defect])).status, 'pending');
  const fixed = {...defect, category: 'fixed', test: {file: 'tools/model-visual/visual.test.mjs',
    name: '回放图改变但差异摘要相同时重新要求复核'}};
  assert.throws(() => indexReviews([row, defect, {...fixed, viewer: undefined}]), /修复必须/);
  const resolved = indexReviews([row, defect, fixed]);
  assert.equal(decideFrame(frames[1], resolved).status, 'regressed');
  assert.equal(decideFrame(frames[0], resolved).status, 'reviewed');
  assert.throws(() => indexReviews([row, row]), /重复/);
  assert.throws(() => indexReviews([{...row, viewer: 'invalid'}]), /证据/);
});

test('policy 状态机强制要求 fixed 关联仓库中真实存在的回归测试用例', () => {
  const id = 'a'.repeat(64);
  const evidence = {id, view: 'iso', engine: ENGINES.EDRAWINGS, findings: {color: {regions: 1}}};
  const defectRow = {
    evidence,
    category: 'defect',
    approved: false,
    reviewer: 'swz',
    reason: '零件面颜色丢失',
  };
  const idx = indexReviews([defectRow]);
  const pending = decideFrame({id, view: 'iso', status: 'matched', evidence}, idx);
  assert.equal(pending.status, 'pending');
  assert.match(pending.error, /尚未登记修复及对应代码回归用例/);

  assert.throws(
    () =>
      indexReviews([
        defectRow,
        {
          evidence,
          category: 'fixed',
          approved: false,
          reviewer: 'swz',
          reason: '已修复',
          test: {file: 'tests/unit/nonexistent.test.mjs', name: 'missing'},
        },
      ]),
    /不存在/,
  );

  const summary = summarizeFrames(new Map([[id, ['iso']]]), [pending]);
  assert.equal(summary.verdict, 'blocked');
});

test('IGES 回放按全局段长度单位换算 eDrawings 取景，保留名称内的逗号', () => {
  const header = Buffer.from('1H,,1H;,3HA,B,5Ha.igs,4Htest,4Htest,32,38,6,308,15,4Htest,1.,'.padEnd(72) + 'G      1\n' +
    '1,4HINCH;'.padEnd(72) + 'G      2\n');
  for (const file of ['a.igs', 'b.iges']) {
    assert.equal(detectCadUnitScaleToMm(header, formatRule(file), {engine: ENGINES.EDRAWINGS}), 25.4);
    assert.equal(detectCadUnitScaleToMm(header, formatRule(file), {engine: ENGINES.FREECAD}), 1);
  }
});

test('STEP 回放按几何上下文的长度单位取景，不受密度单位和声明位置影响', () => {
  const units = Buffer.from(`
    #1=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.CENTI.,.METRE.));
    #2=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
    #3=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#2,#4)));
    #4=(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.));`);
  const primary = {engine: ENGINES.EDRAWINGS};
  assert.equal(detectCadUnitScaleToMm(units, formatRule('box.step'), primary), 1);
  const inch = Buffer.from(' '.repeat(270000) + `
    #5=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#4,#6)));
    #6=(CONVERSION_BASED_UNIT('INCH',#7) LENGTH_UNIT() NAMED_UNIT(#8));`);
  assert.equal(detectCadUnitScaleToMm(inch, formatRule('gear.stp'), primary), 25.4);
  assert.equal(detectCadUnitScaleToMm(inch, formatRule('gear.stp'), {engine: ENGINES.FREECAD}), 1);
});

test('无产品定义的 STEP 回放使用首个几何表示实际引用的长度单位', () => {
  const units = Buffer.from(`
    #1=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
    #2=(CONVERSION_BASED_UNIT('INCH',#7) LENGTH_UNIT() NAMED_UNIT(*));
    #3=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#2,#4)));
    #5=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#1,#4)));
    #6=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('part',(#8),#5);
    #9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('root',(#10),#3);`);
  assert.equal(detectCadUnitScaleToMm(units, formatRule('part.step'), {engine: ENGINES.EDRAWINGS}), 1);
});

test('IPT 只接受 2027.2 Build 334 只读宿主回执', () => {
  const host = {edition: 'kProductEditionInventorRO', Major: 31, Minor: 2, internalBuild: 312334000, build: 334};
  validateHost(host);
  for (const change of [{edition: 'kProductEditionInventor'}, {Minor: 0}, {internalBuild: 334}, {build: 192}])
    assert.throws(() => validateHost({...host, ...change}), /只读版/);
});

test('IPT 回读核对相机两轴范围、方向、中心和工作平面污染', () => {
  const axes = views.find(v => v.view === 'front');
  const bbox = {min: [-5,-1,-1], max: [5,1,1]};
  const actual = {perspective: false, width: 11.2, height: 11.2, target: [0,0,0], up: [0,1,0], eye: [0,0,20]};
  const frame = {...axes, actual, center: actual.target, size: [512,512], unit: 11.2/512};
  const image = y => PNG.sync.write(makeSolidImage(512, 512, (x,j) => x === 250 && j === y ? [255,255,255] : null));
  const png = image(256);
  assert.equal(validateFrame(frame, bbox, png), 1);
  for (const change of [{eye: [20,0,0]}, {target: [0,0,1]}, {perspective: true}, {width: 22.4}, {height: 22.4}])
    assert.throws(() => validateFrame({...frame, actual: {...actual, ...change}}, bbox, png), /相机|正交/);
  assert.throws(() => validateFrame(frame, bbox, image(50)), /包围盒投影/);
});

test('Inventor 局部复核必须绑定原生视角、相机记录及回放图，重拍后重新复核', () => {
  const id = 'a'.repeat(64), viewer = 'b'.repeat(64), view = 'front-roi1';
  const evidence = {id, view, engine: ENGINES.INVENTOR, native: 'c'.repeat(64),
    reference: 'd'.repeat(64), findings: {extra: {peak: 32, regions: 1, x: 420, y: 310}}};
  const row = {viewer, evidence, category: 'minor-rendering', approved: true,
    reviewer: 'reviewer', reason: '两侧同一圆弧的采样密度不同'};
  const index = indexReviews([row]);
  const frame = {id, viewer, evidence, view, status: 'pending'};
  assert.equal(decideFrame(frame, index).status, 'reviewed');
  for (const changed of [{reference: id}, {native: viewer}, {view: 'front-roi2'}]) {
    assert.equal(decideFrame({...frame, evidence: {...evidence, ...changed}}, index).status, 'pending');
  }
  assert.equal(decideFrame({...frame, viewer: id}, index).status, 'pending');
  for (const changed of [{native: undefined}, {reference: undefined}, {view: 'top-roi0'},
    {view: 'bad-roi1'}, {engine: ENGINES.EDRAWINGS}]) {
    assert.throws(() => indexReviews([{...row, evidence: {...evidence, ...changed}}]), /证据/);
  }
  assert.throws(() => indexReviews([{...row, viewer: undefined}]), /证据/);
});
